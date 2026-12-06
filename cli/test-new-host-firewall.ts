/**
 * A new host starts closed.
 *
 * The regression this guards: the server stacks opened SSH, 80/443 and
 * Coolify's dashboard port (8000) to the whole internet by default. A fresh
 * Coolify makes the first person to register its admin, and Docker publishes
 * 8000 past UFW, so the cloud firewall was the only control and it was open.
 *
 *   1. No server stack writes an inbound rule for everyone: every source
 *      list is a variable or a local.
 *   2. `ssh_source_ips` has no default (the operator chooses), 8000 is
 *      closed by default and refuses 0.0.0.0/0, 80/443 follow the proxy.
 *   3. Cloudflare's ranges exist once: the snapshot `hatchkit host updates`
 *      checks. The Terraform module reads that file; nothing under infra/
 *      holds a second copy.
 *   4. The generated tfvars names `ssh_source_ips`, and regenerating a file
 *      keeps what the operator set. A file from before the variable keeps
 *      port 22 as it was, so no apply closes SSH on a live server unasked.
 *   5. The UFW role turns on ufw-docker by default and reloads UFW when the
 *      script rewrote the rules file (it says so on stderr, not stdout).
 *
 * `terraform validate` is not run here (no terraform in CI's test job); the
 * checks read the files.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ProjectConfig } from "./src/prompts.js";
import { generateTfvars } from "./src/scaffold/infra.js";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");
const infra = join(repo, "infra");
const read = (...parts: string[]) => readFileSync(join(infra, ...parts), "utf-8");
const stack = (name: string, file: string) => read("terraform", "stacks", name, file);

const SERVER_STACKS = ["node-realtime", "gpu-inference", "hardened-vps"];
const COOLIFY_STACKS = ["node-realtime", "gpu-inference"];

/** The body of `variable "<name>" { … }`, up to its closing brace in column 0. */
function variable(source: string, name: string): string {
  const m = new RegExp(`^variable "${name}" \\{\\n([\\s\\S]*?)^\\}`, "m").exec(source);
  assert.ok(m, `variable ${name} is declared`);
  return m[1];
}

/** Every `rule { … }` / `dynamic "rule" { … }` block of a firewall. */
function ruleBlocks(source: string): string[] {
  return source.split(/^ {2}(?:dynamic "rule"|rule) \{$/m).slice(1);
}

// 1. No inbound rule is written for everyone.
for (const name of SERVER_STACKS) {
  const inbound = ruleBlocks(stack(name, "main.tf")).filter((b) => /direction\s*=\s*"in"/.test(b));
  assert.ok(inbound.length >= 3, `${name}: inbound rules found`);
  for (const block of inbound) {
    const port = /port\s*=\s*"(\d+)"/.exec(block)?.[1];
    if (/protocol\s*=\s*"udp"/.test(block)) continue; // Tailscale's direct UDP port
    assert.ok(
      !block.includes("0.0.0.0/0") && !block.includes("::/0"),
      `${name}: port ${port} is not open to everyone in the stack itself`,
    );
    assert.match(block, /source_ips\s*=\s*(var|local)\./, `${name}: port ${port} reads a variable`);
  }
}

// 2. The defaults.
for (const name of SERVER_STACKS) {
  const vars = stack(name, "variables.tf");
  assert.ok(
    !/^\s*default\s*=/m.test(variable(vars, "ssh_source_ips")),
    `${name}: ssh_source_ips has no default`,
  );
  assert.match(variable(vars, "ssh_source_ips"), /LOCK-OUT RISK/, `${name}: lock-out is described`);
  assert.match(
    variable(vars, "http_source_ips"),
    /default\s*=\s*null/,
    `${name}: 80/443 follow the proxy setting unless set`,
  );
  assert.match(
    stack(name, "main.tf"),
    /module\.cloudflare_ips\.cidrs/,
    `${name}: 80/443 can be locked to Cloudflare`,
  );
  // The example file must satisfy the required variable.
  assert.match(
    stack(name, "terraform.tfvars.example"),
    /^ssh_source_ips\s*=/m,
    `${name}: the example sets ssh_source_ips`,
  );
}
for (const name of COOLIFY_STACKS) {
  const vars = stack(name, "variables.tf");
  const bootstrap = variable(vars, "coolify_bootstrap_source_ips");
  assert.match(bootstrap, /default\s*=\s*\[\]/, `${name}: port 8000 is closed by default`);
  assert.match(bootstrap, /validation \{/, `${name}: port 8000 refuses the whole internet`);
  assert.match(bootstrap, /regex\("\/0\$", cidr\)/, `${name}: the validation rejects /0 ranges`);
  // Existing tfvars that set coolify_bootstrapped stay valid.
  variable(vars, "coolify_bootstrapped");
  const main = stack(name, "main.tf");
  assert.match(
    main,
    /coolify_bootstrap_source_ips = var\.coolify_bootstrapped \? \[\] : var\.coolify_bootstrap_source_ips/,
    `${name}: coolify_bootstrapped still closes the port`,
  );
  assert.match(
    main,
    /local\.dns_proxied \? module\.cloudflare_ips\.cidrs : \["0\.0\.0\.0\/0", "::\/0"\]/,
    `${name}: proxied DNS locks 80/443 to Cloudflare`,
  );
  assert.match(
    stack(name, "outputs.tf"),
    /ssh -L 8000:localhost:8000/,
    `${name}: tunnel in next steps`,
  );
}

// 3. One copy of Cloudflare's ranges.
{
  const pinned = join(
    repo,
    "cli",
    "src",
    "templates",
    "update-watch",
    "update-watch-cloudflare.json",
  );
  const moduleDir = join(infra, "terraform", "modules", "cloudflare-ips");
  const moduleMain = readFileSync(join(moduleDir, "main.tf"), "utf-8");
  const relative = /pinned\s*=\s*"\$\{path\.module\}\/([^"]+)"/.exec(moduleMain)?.[1];
  assert.ok(relative, "the module names the pinned snapshot");
  assert.equal(
    realpathSync(join(moduleDir, relative)),
    realpathSync(pinned),
    "the module reads the pinned snapshot",
  );
  const trackedInModule = execFileSync("git", ["ls-files", "--", moduleDir], {
    cwd: repo,
    encoding: "utf8",
  });
  assert.ok(!trackedInModule.includes(".json"), "no copy of the ranges is committed in the module");
  assert.match(
    readFileSync(join(repo, "cli", "scripts", "copy-templates.mjs"), "utf-8"),
    /update-watch-cloudflare\.json[\s\S]{0,200}modules", "cloudflare-ips", "cloudflare-ips\.json"/,
    "the published bundle gets the snapshot beside the module",
  );
  const first = JSON.parse(readFileSync(pinned, "utf-8")).ipv4[0] as string;
  const tracked = execFileSync("git", ["ls-files", "-z", "--", "infra"], {
    cwd: repo,
    encoding: "utf8",
  })
    .split("\0")
    .filter((f) => /\.(tf|tfvars|example|yml|yaml|sh|j2)$/.test(f));
  assert.ok(tracked.length > 20, "infra files were listed");
  for (const file of tracked) {
    assert.ok(
      !readFileSync(join(repo, file), "utf-8").includes(first),
      `${file} does not hold its own copy of Cloudflare's ranges`,
    );
  }
}

// 4. Generated tfvars.
{
  const config = {
    name: "app",
    domain: "app.example.com",
    baseDomain: "example.com",
    subdomain: "app",
    surfaces: "fullstack",
    deployTarget: "new",
    features: [],
    s3Provider: "none",
  } as unknown as ProjectConfig;

  const fresh = generateTfvars(config);
  assert.match(fresh, /^ssh_source_ips = \[\]$/m, "a new project names ssh_source_ips, closed");
  assert.ok(!fresh.includes("0.0.0.0/0"), "a new project opens nothing to everyone");
  assert.ok(!/^coolify_bootstrap/m.test(fresh), "a new project leaves port 8000 closed");
  assert.ok(!/^http_source_ips/m.test(fresh), "a new project lets 80/443 follow the proxy");
  assert.match(fresh, /^cloudflare_proxied = true$/m);

  // A file from before the variable: port 22 stays as the stack had it.
  const before = fresh.replace(/^# Who reaches SSH[\s\S]*?^ssh_source_ips = \[\]\n/m, "");
  assert.ok(!before.includes("ssh_source_ips ="), "fixture has no ssh_source_ips line");
  assert.match(
    generateTfvars(config, before),
    /^ssh_source_ips = \["0\.0\.0\.0\/0", "::\/0"\]$/m,
    "regenerating an older file does not close SSH",
  );

  // Hand-set values survive, multi-line lists included.
  const handSet = `${before}ssh_source_ips = [
  "203.0.113.7/32",
]
http_source_ips = ["0.0.0.0/0", "::/0"]
coolify_bootstrap_source_ips = ["203.0.113.7/32"]
coolify_bootstrapped = true
`;
  const regenerated = generateTfvars(config, handSet);
  assert.match(regenerated, /^ssh_source_ips = \[\n {2}"203\.0\.113\.7\/32",\n\]$/m);
  assert.match(regenerated, /^http_source_ips = \["0\.0\.0\.0\/0", "::\/0"\]$/m);
  assert.match(regenerated, /^coolify_bootstrap_source_ips = \["203\.0\.113\.7\/32"\]$/m);
  assert.match(regenerated, /^coolify_bootstrapped = true$/m);
  assert.equal(regenerated.match(/^ssh_source_ips/gm)?.length, 1, "one ssh_source_ips line");
  assert.equal(generateTfvars(config, regenerated), regenerated, "regenerating is a fixed point");

  // The DNS-only stack has no server and no firewall lines.
  const dnsOnly = generateTfvars({ ...config, deployTarget: "existing" } as ProjectConfig, handSet);
  assert.ok(!dnsOnly.includes("ssh_source_ips"), "dns-only tfvars has no firewall lines");
}

// 5. The UFW role.
{
  assert.match(
    read("ansible", "roles", "ufw", "defaults", "main.yml"),
    /^ufw_docker_mitigation: true$/m,
    "ufw-docker is on by default",
  );
  const tasks = read("ansible", "roles", "ufw", "tasks", "main.yml");
  assert.match(
    tasks,
    /changed_when: "'Backing up' in ufw_docker_install\.stderr"/,
    "a rewritten rules file reloads UFW",
  );
  assert.match(tasks, /iptables -S DOCKER-USER/, "the role checks the rules are loaded");
  assert.match(
    tasks,
    /not ufw_docker_replace_existing_rules/,
    "the role does not empty a DOCKER-USER chain it did not write",
  );
}

console.log("✓ a new host starts closed");

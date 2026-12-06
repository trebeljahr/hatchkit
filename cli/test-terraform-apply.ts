/** `create`'s Terraform step: the saved plan (it holds every variable
 *  value) lives in a private directory and is gone afterwards, and an
 *  apply replaces an existing DNS record only after the operator agreed.
 *  Terraform and Cloudflare are faked; no network. */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type ExistingRecord,
  planCheckApply,
  plannedRecordCreates,
  recordFqdn,
} from "./src/deploy/terraform-apply.js";

const REPO = join(import.meta.dirname, "..");

// Which records a plan creates.
const show = (changes: unknown[]) => JSON.stringify({ resource_changes: changes });
const record = (name: string, type: string, actions: string[], content?: string) => ({
  type: "cloudflare_record",
  change: { actions, after: { name, type, ...(content ? { content } : {}) } },
});
assert.deepEqual(
  plannedRecordCreates(
    show([
      record("app", "A", ["create"], "203.0.113.7"),
      record("api", "A", ["delete", "create"], "203.0.113.7"), // in state: a replacement
      record("old", "A", ["delete"]),
      record("same", "A", ["no-op"]),
      record("@", "AAAA", ["create"]), // content known after apply
      { type: "hcloud_server", change: { actions: ["create"], after: { name: "x", type: "cx22" } } },
    ]),
  ),
  [
    { name: "app", type: "A", content: "203.0.113.7" },
    { name: "@", type: "AAAA" },
  ],
);
assert.throws(() => plannedRecordCreates("Error: no plan"), /was not checked/);
assert.equal(recordFqdn("app", "example.com"), "app.example.com");
assert.equal(recordFqdn("@", "example.com"), "example.com");
assert.equal(recordFqdn("App.Example.com", "example.com"), "app.example.com");

const tmpRoot = mkdtempSync(join(tmpdir(), "hatchkit-tfapply-test-"));
const stackDir = join(tmpRoot, "stack");

interface Scenario {
  creates: unknown[];
  existing?: Record<string, ExistingRecord[]>;
  confirm?: ((message: string, defaultYes: boolean) => Promise<boolean>) | null;
  takeOverEnv?: string;
  failApply?: boolean;
  failPlan?: boolean;
}

async function runScenario(s: Scenario) {
  const calls: Array<{ args: string[]; overwrite?: string }> = [];
  const questions: string[] = [];
  const planSeen: Array<{ dir: string; dirMode: number; fileMode: number }> = [];
  const lines: string[] = [];
  let planFile = "";
  let error: Error | undefined;
  try {
    await planCheckApply({
      stackDir,
      tfvarsFile: join(stackDir, "demo.tfvars"),
      workspace: "demo",
      zoneName: "example.com",
      env: { TF_WORKSPACE: "demo" },
      tmpRoot,
      log: (line) => lines.push(line),
      run: async (args, env) => {
        calls.push({ args, overwrite: env.TF_VAR_dns_allow_overwrite });
        if (args[0] === "plan") {
          if (s.failPlan) return 1;
          planFile = String(args.find((a) => a.startsWith("-out="))).slice(5);
          // Terraform writes with the umask; the flow must tighten it.
          writeFileSync(planFile, "made-up-plan-with-a-token", { mode: 0o644 });
          return 0;
        }
        if (args[0] === "apply") {
          planSeen.push({
            dir: dirname(planFile),
            dirMode: statSync(dirname(planFile)).mode & 0o777,
            fileMode: statSync(planFile).mode & 0o777,
          });
          assert.equal(args[1], planFile);
          return s.failApply ? 1 : 0;
        }
        return 0;
      },
      capture: async () => ({ exitCode: 0, stdout: show(s.creates) }),
      existingRecords: async (fqdn, type) => s.existing?.[`${type} ${fqdn}`] ?? [],
      confirm:
        s.confirm === undefined
          ? null
          : s.confirm &&
            (async (message, defaultYes) => {
              questions.push(message);
              return (s.confirm as NonNullable<Scenario["confirm"]>)(message, defaultYes);
            }),
      takeOverEnv: s.takeOverEnv,
    });
  } catch (err) {
    error = err as Error;
  }
  return { calls, questions, planSeen, planFile, error, lines };
}

const leftovers = () => readdirSync(tmpRoot).filter((n) => n.startsWith("hatchkit-tfplan-"));
const foreign: Record<string, ExistingRecord[]> = {
  "A app.example.com": [{ name: "app.example.com", type: "A", content: "198.51.100.9" }],
};

try {
  // Nothing in the way, no terminal: plan (overwrite off), apply, plan deleted.
  let r = await runScenario({ creates: [record("app", "A", ["create"], "203.0.113.7")] });
  assert.equal(r.error, undefined);
  assert.deepEqual(r.calls.map((c) => c.args[0]), ["plan", "apply"]);
  assert.equal(r.calls[0].overwrite, "false");
  assert.equal(r.planSeen[0].dirMode, 0o700);
  assert.equal(r.planSeen[0].fileMode, 0o600);
  assert.notEqual(r.planSeen[0].dir, stackDir, "the plan is not written into the stack directory");
  assert.equal(existsSync(r.planFile), false, "the plan is deleted after apply");
  assert.deepEqual(leftovers(), []);

  // A terminal: one stop between plan and apply; "no" applies nothing.
  r = await runScenario({ creates: [], confirm: async () => false });
  assert.deepEqual(r.questions, ["Apply this plan?"]);
  assert.match(r.error?.message ?? "", /Stopped before apply/);
  assert.deepEqual(r.calls.map((c) => c.args[0]), ["plan"]);
  assert.deepEqual(leftovers(), [], "a declined plan is deleted too");

  // An existing record of the same name, no terminal, no override: refused.
  r = await runScenario({ creates: [record("app", "A", ["create"], "203.0.113.7")], existing: foreign });
  assert.match(r.error?.message ?? "", /A app\.example\.com already exists in example\.com/);
  assert.match(r.error?.message ?? "", /HATCHKIT_DNS_TAKE_OVER=1/);
  assert.deepEqual(r.calls.map((c) => c.args[0]), ["plan"], "nothing applied");
  assert.ok(r.lines.some((l) => l.includes("198.51.100.9") && l.includes("203.0.113.7")));
  assert.deepEqual(leftovers(), []);

  // The operator says no in a terminal: refused, default answer is no.
  let defaultSeen: boolean | undefined;
  r = await runScenario({
    creates: [record("app", "A", ["create"], "203.0.113.7")],
    existing: foreign,
    confirm: async (_m, d) => {
      defaultSeen = d;
      return false;
    },
  });
  assert.equal(defaultSeen, false);
  assert.match(r.error?.message ?? "", /were not replaced/);
  assert.deepEqual(r.calls.map((c) => c.args[0]), ["plan"]);

  // The operator agrees: a second plan with the take-over on, then apply.
  r = await runScenario({
    creates: [record("app", "A", ["create"], "203.0.113.7")],
    existing: foreign,
    confirm: async () => true,
  });
  assert.equal(r.error, undefined);
  assert.deepEqual(
    r.calls.map((c) => [c.args[0], c.overwrite]),
    [
      ["plan", "false"],
      ["plan", "true"],
      ["apply", undefined],
    ],
  );
  assert.deepEqual(r.questions, ["Replace these records with this project's?"]);

  // Same through the explicit override without a terminal.
  r = await runScenario({
    creates: [record("app", "A", ["create"], "203.0.113.7")],
    existing: foreign,
    takeOverEnv: "1",
  });
  assert.equal(r.error, undefined);
  assert.equal(r.calls[1].overwrite, "true");

  // A failed plan or apply still deletes the plan.
  r = await runScenario({ creates: [], failApply: true });
  assert.match(r.error?.message ?? "", /Terraform apply failed/);
  assert.equal(existsSync(r.planFile), false);
  r = await runScenario({ creates: [], failPlan: true });
  assert.match(r.error?.message ?? "", /Terraform plan failed/);
  assert.deepEqual(leftovers(), []);
} finally {
  rmSync(tmpRoot, { recursive: true, force: true });
}

// The module no longer overwrites by itself, and every stack passes the flag.
const module = readFileSync(join(REPO, "infra/terraform/modules/cloudflare-dns/main.tf"), "utf8");
assert.equal(/allow_overwrite\s*=\s*true/.test(module), false);
assert.equal(module.match(/allow_overwrite = var\.allow_overwrite/g)?.length, 2);
assert.equal(module.match(/ignore_changes = \[allow_overwrite\]/g)?.length, 2);
assert.match(
  readFileSync(join(REPO, "infra/terraform/modules/cloudflare-dns/variables.tf"), "utf8"),
  /variable "allow_overwrite" \{[^}]*default\s*=\s*false/,
);
for (const stack of ["dns-only-cloudflare", "gpu-inference", "node-realtime"]) {
  const dir = join(REPO, "infra/terraform/stacks", stack);
  assert.match(readFileSync(join(dir, "main.tf"), "utf8"), /allow_overwrite = var\.dns_allow_overwrite/, stack);
  assert.match(
    readFileSync(join(dir, "variables.tf"), "utf8"),
    /variable "dns_allow_overwrite" \{[^}]*default\s*=\s*false/,
    stack,
  );
}
// create's Terraform step goes through this flow and writes no plan beside the stack.
const caller = readFileSync(join(REPO, "cli/src/deploy/terraform.ts"), "utf8");
assert.match(caller, /planCheckApply\(/);
assert.equal(/-out=/.test(caller), false);

console.log("✓ terraform apply: private plan, deleted after; DNS take-over only with consent");

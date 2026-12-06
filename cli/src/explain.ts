/*
 * `hatchkit explain` — one-page mental model. Written so a human with
 * zero context (or an agent encountering hatchkit for the first time)
 * can read it top-to-bottom and understand what the CLI does, what it
 * owns, and the canonical workflow.
 *
 * Update the `CONCEPTS` / `COMMANDS` / `WORKFLOW` blocks in one place
 * and both the human text and the JSON payload stay in sync.
 */

import chalk from "chalk";

interface ExplainModel {
  tagline: string;
  what_it_does: string[];
  concepts: Array<{ name: string; description: string }>;
  commands: Array<{ name: string; summary: string; when: string }>;
  workflow: string[];
  provider_glossary: Array<{ name: string; role: string }>;
  state_locations: Array<{ what: string; where: string }>;
}

const MODEL: ExplainModel = {
  tagline: "Scaffold, deploy, and provision full-stack projects on your own infra.",
  what_it_does: [
    "Scaffolds opinionated full-stack projects (web + optional desktop/mobile + optional host-free client kit + optional ML) from a starter template.",
    "Wires them up to your own infra: Hetzner (server), Cloudflare DNS (optional INWX registrar setup), Coolify (deploys), GitHub (repo).",
    "Provisions per-project clients/sites in third-party services (GlitchTip errors, Plausible analytics, Listmonk+SES email, Email Routing, Search Console).",
    "Manages per-project dotenvx private keys in your OS keychain.",
  ],
  concepts: [
    {
      name: "Provider",
      description:
        "An external service (GitHub, Hetzner, Coolify, DNS, S3, GPU, GlitchTip, Plausible, Listmonk + SES, Search Console). Each is configured once; credentials go to the OS keychain, metadata to ~/<conf-dir>/config.json.",
    },
    {
      name: "Project",
      description:
        "A scaffolded repo with a .hatchkit.json manifest. Has a name (kebab-case), a domain, a feature set (workspaces/desktop/mobile/client-core/extension/s3/ml), and per-project ports.",
    },
    {
      name: "Client",
      description:
        "A per-project credential/site in a provider — e.g. a Listmonk list, a GlitchTip DSN or a Plausible site. `hatchkit add` creates or wires the project-scoped resource.",
    },
    {
      name: "Manifest",
      description:
        ".hatchkit.json at the project root (= the enclosing git root). Records which features were scaffolded so `hatchkit update` knows what's already there. When the deployable lives in a subfolder of a larger repo (CLI + sibling marketing site, monorepo apps/<app>), the optional `projectSubdir` field captures that path — Coolify's Base Directory, the GitHub Actions workflow's `context:`, and every later `keys push` / `sync` / `regen-infra` then resolve relative to that subdir.",
    },
    {
      name: "Where a project runs",
      description:
        'Manifest `deploymentMode`, `clientHost` and `clientRelease`. `coolify` (default): Coolify apps; with `clientHost: "cloudflare"` the client is an assets-only Worker on Workers routes and the API stays on Coolify (`migrate-client`). `cloudflare` alone: the static site `hatchkit cloudflare` set up on a Custom Domain. `cloudflare` with `clientHost: "cloudflare"`: no server; the whole site is an assets-only Worker attached by routes `<host>/*` (Worker: `clientWorker`, else wrangler.jsonc `name`). When the hosts are not all on one Worker, `clientWorkers` maps each host to its Worker (null: no route, hatchkit\'s redirect rule answers the host) and each extra route pattern, an API Worker\'s say, to its Worker; `status --json` prints the resolved map as `project.deployment.workers`. Nothing is on Coolify, so `sync`, `regen-infra`, `dns publish` and `rename-domain` leave it alone and `doctor` checks the routes, the Worker and the HTTPS rule. `clientRelease: "repo"`: the repo\'s CI owns the wrangler config, `_headers` and the release workflow, and no hatchkit command writes or deletes them. `hatchkit status --json` prints all of it under `project.deployment`.',
    },
    {
      name: "dotenvx key",
      description:
        "Per-project private key for encrypted .env.production. Generated at scaffold time and stored in the OS keychain under service `hatchkit`. `keys push` sends it to Coolify and/or GitHub Actions when that deployment needs it; current runtime images receive resolved environment values.",
    },
    {
      name: "Deferred step",
      description:
        "An optional step the user skipped ('I don't have that credential right now') or that failed with a recoverable provider error. Recorded in .hatchkit.json under `deferred[]`. `status` and `doctor` show a follow-up command only when hatchkit builds it itself from the step's key; `.hatchkit.json` is repository content, so its own command text is shown as quoted data (`recorded`) and is not a command to run. Does not abort the run or automatically roll back earlier successes. Partial resources can remain; inspect the ledger before retrying or using destroy. Clears itself once the step succeeds. Surfaced by `hatchkit status` and `hatchkit doctor`.",
    },
  ],
  commands: [
    {
      name: "hatchkit backup <configure|hosts|add-host|remove-host|install|timer|register|sources|update-source|deregister|run|status|snapshots|restore|restore-check|scripts|plan|bundle|alerts|alert-test>",
      summary:
        "Keep backup-bucket credentials in the OS keychain; manage encrypted daily data backups through Tailscale. Retain 30 verified generations per project by default; keep a separate protected history.",
      when: "Configure once; add more backup hosts with `add-host` (same bucket and keychain credential, own daily start). Each project lives in one host's policy: `--host` picks the host, otherwise commands find the project's host, and `register` on another host moves the project there in one guarded step. New create deployments register standard databases on the host of their Coolify server; register existing projects and custom file paths explicitly. Status reports missing, failed and stale backups, and `backup sources` (also in status and doctor) names every registered source that no longer matches a running container, with the exact `update-source`/`deregister` fix. A missing source still fails that project's run. `destroy` and `migrate-runtime --cleanup` remove the sources of what they delete. Project package scripts list verified snapshots and select an isolated recovery; production cutover is separate.",
    },
    {
      name: "hatchkit host integrity [--cpu-window <s>] | install|uninstall [--dry-run] | test",
      summary:
        "Read-only scan of the backup host for signs of a compromised container: deleted binaries, process names the image does not explain, new files in /tmp, /var/tmp and /dev/shm, a container above 50 % of a core, and outbound peers outside private ranges and Cloudflare that stay connected (sampled once a minute).",
      when: "`hatchkit doctor` runs it with a 10 s CPU sample (a CPU finding there only warns). `install` adds quick checks every five minutes and a daily timer that averages CPU over one hour and mails findings through the backup-alert SMTP; it needs `backup install` and `backup alerts` first. Never prints env values, command lines or file contents. Exceptions go in /etc/hatchkit-backups/host-integrity.json; each finding in --json carries the entry that would allow it.",
    },
    {
      name: "hatchkit host updates [--host <name>] | install|uninstall --host <name> [--dry-run] | test --host <name>",
      summary:
        "Read-only check of the shared services on every backup host (Coolify, Traefik, Plausible CE, Listmonk, Uptime Kuma, GlitchTip, ClickHouse): the running version, resolved from labels or the binary when the tag floats, against each GitHub repository's security advisories and latest release. Flags every high or critical advisory that covers the running version, and Coolify's auto-update failing.",
      when: "`hatchkit doctor` shows it as one row (GitHub read through the local gh login). `install` adds a four-hour advisory timer and a daily final-image Grype scan. It needs `backup install`, `backup alerts`, and a verified Grype binary on that host first. New or changed findings and daily overdue reminders go through backup-alert SMTP. Node/CA runtime checks, host engine advisories, KEV matching and remediation deadlines appear in the saved report. GlitchTip publishes no advisories and is compared with its latest tag only.",
    },
    {
      name: "hatchkit audit cloudflare [--json] [--hours <n>] | accept|forget <kind>:<value> | deploy --from <addr> [--dry-run] | publish | set-token | set-ses-key | test-mail",
      summary:
        "Read-only check of the Cloudflare account against what hatchkit created: API tokens it has no record of (by id), audit-log entries by the operator token outside a recorded hatchkit run or by an unknown credential, and Workers, R2 buckets, zones, Email Routing destinations and rules, members and OAuth clients nobody accepted.",
      when: "The Worker hatchkit-audit runs it every 6 h (cron 17 */6 * * *) with its own read-only user token and mails Rico through SES only when something unexpected happened; hatchkit writes the signed expected state and its operator-token run windows to the bucket hatchkit-audit. Run it locally after a scare: it also checks the Worker is still the one hatchkit deployed and ran in the last 8 h. `deploy` and `publish` write with the operator token (ask first); `accept`/`forget` change only the local config.",
    },
    {
      name: "hatchkit auth providers [dir] [--provider google|apple|github|discord] [--dry-run] [--verify]",
      summary:
        "Take the OAuth sign-in buttons `update --auth-options` wrote from hidden to live: register each provider's app and store its client ID (plain) and secret (encrypted) in .env.production. GitHub gets a sign-in-only GitHub App through the manifest flow; Google, Apple and Discord have no API, so it prints each dashboard URL and the values to paste, then reads every value from the clipboard on Enter.",
      when: "After `hatchkit update --features auth-account-security --auth-options google-oauth,…`. Interactive; `--dry-run` prints the steps and the GitHub App manifest, `--verify` asks the deployed server for each sign-in URL and checks its client_id and redirect_uri. It offers `hatchkit sync --deploy` once values are stored.",
    },
    {
      name: "hatchkit mac-runner status|on|off|serve [--run <id>]|run <workflow> [--repo <owner/name>]",
      summary:
        "Run a repo's Apple jobs (macOS and iOS builds) on this Mac instead of GitHub's macOS runners, which bill 10x Linux minutes in a private repo. The jobs read the repo variable APPLE_RUNNER: unset, they run on GitHub; set to a label, they wait for this Mac. Artifacts, TestFlight, Steam, itch and draft releases stay in the same workflow.",
      when: "`on` once per private repo (it refuses a public one: a fork's pull request could run code here, and public macOS minutes are free). Then `run <workflow>` dispatches and hosts the run, or `serve` hosts the runs the gh user pushed or dispatched (other runs are refused; `--allow-actor <login>` adds a person). A just-in-time runner exists only while serve runs; a job nobody serves fails after 24 hours. Jobs get a throwaway home directory and none of the operator's tokens, but run as the operator's user: not a sandbox. `off` sends the jobs back to GitHub.",
    },
    {
      name: "hatchkit migrate-client [--dry-run|--repo-only|--rollback|--cleanup]",
      summary:
        "Serve a deployed fullstack project's client from Cloudflare Workers static assets; the API stays on Coolify on the same hostname.",
      when: 'A project on the image runtime whose client builds as a static export. Workers routes send `<domain>/api/*` (and Traefik\'s ACME path) to Coolify and `<domain>/*` to an assets-only Worker; asset requests are free. Writes `clientHost: "cloudflare"` only after the cutover checks pass. The Coolify client app keeps running until `--cleanup`, so `--rollback` is one route deletion.',
    },
    {
      name: "hatchkit setup",
      summary: "One-time onboarding — wires up GitHub + Coolify + Hetzner + DNS + optional extras.",
      when: "First time you ever use hatchkit on a machine.",
    },
    {
      name: "hatchkit status",
      summary: "Show which providers are configured and what's the next best step.",
      when: "To get oriented, or after setup to confirm state.",
    },
    {
      name: "hatchkit doctor",
      summary:
        "Live-verify every configured provider with a read-only API call; contextual fix hints on failures.",
      when: "When something's broken, before a deploy, or as a CI sanity check.",
    },
    {
      name: "hatchkit create",
      summary:
        "Scaffold (and optionally deploy) a new project. Interactive by default; every prompt (name, domain, surfaces, deployment mode, deploy target, features, analytics providers, services, email, email forwarding, S3, database engine/provider, ML services, GPU platforms, scaffold/GitHub/install/deploy) has a matching flag. Supplying a flag skips its prompt; `--yes` / `--non-interactive` takes defaults for the rest and hard-fails instead of prompting. `hatchkit create --help` lists every flag with its valid values.",
      when: "Starting a new project. Use the flags (or `--yes`) to drive it from a script or CI.",
    },
    {
      name: "hatchkit adopt",
      summary:
        "Bring an existing (non-hatchkit) project under management — detects layout / .env / dotenvx, writes a manifest, imports the dotenvx private key into the keychain, optionally provisions GlitchTip / Plausible / Listmonk + SES / Email Routing / Search Console.",
      when: "`cd <project-dir>` first; the project wasn't created by hatchkit.",
    },
    {
      name: "hatchkit update",
      summary:
        "Add features (workspaces, desktop, mobile, client-core, extension, release, i18n, raycast, mcp, auth-account-security) to an already-scaffolded project. `i18n` writes a second language into the client (and the server catalogs) without touching the existing features. `auth-account-security` adds two-factor, account controls and sign-in methods — Google, Apple, GitHub, Discord, any OAuth/OIDC provider, Steam, guest accounts, usernames, email codes, magic links, passkeys — each env-gated, with account linking under Settings → Sign-in methods.",
      when: "`cd <project-dir>` first; expands an existing scaffold.",
    },
    {
      name: "hatchkit add <project>",
      summary:
        "Provision GlitchTip / Plausible / Listmonk + SES / Email Routing / Search Console for an existing project.",
      when: "After the scaffold is live and you're ready to wire up observability / email.",
    },
    {
      name: "hatchkit assets <seed|push|pull|migrate|list>",
      summary:
        "Move bytes between the project's local S3-compatible bucket and its production S3 bucket. Streams cross-provider, so `migrate` works against any S3-compatible source for adoption.",
      when: "After `hatchkit adopt`, to copy existing assets into the new prod bucket; or routinely to seed local dev data (`seed`) and push staged content to prod (`push`).",
    },
    {
      name: "hatchkit keys show <project>",
      summary: "Print the project's DOTENV_PRIVATE_KEY_PRODUCTION from the keychain.",
      when: "To hand the key to CI / another machine / manually paste into Coolify.",
    },
    {
      name: "hatchkit keys check <project>",
      summary:
        "Report where the dotenvx private key is stored, whether it is there, and whether it fits the project's public key and .env.keys. Never prints the key.",
      when: "To diagnose a decrypt failure, or from an agent: this is what the MCP tool `hatchkit_keys_check` runs.",
    },
    {
      name: "hatchkit keys push <project>",
      summary:
        "Push the private key to Coolify (default), GitHub Actions (--target gh), or both. --dry-run prints the targets without reading credentials or writing.",
      when: "When the selected deployment target needs the dotenvx key, or after key rotation.",
    },
    {
      name: "hatchkit config add <provider>",
      summary:
        "Configure one provider (coolify / coolify-github-app / ghcr / hetzner / cloudflare / dns / cloudflare-workers / s3 / modal / runpod / hf / replicate / glitchtip / plausible / listmonk / ses / search-console / stripe).",
      when: "Rotating a token, or adding an optional provider you skipped during setup.",
    },
    {
      name: "hatchkit explain",
      summary: "This screen. `--json` for a structured payload.",
      when: "Anytime a zero-context reader (human or agent) needs the mental model.",
    },
  ],
  workflow: [
    "1. `hatchkit setup` — configure credentials once (per machine).",
    "2. `hatchkit status` — confirm everything's green.",
    "3. `hatchkit create` — scaffold a new project; pick features, deploy target, ML services. Pass any answer as a flag to skip its prompt, or `--yes` to run it unattended.",
    "4. `hatchkit add <project>` — provision per-project clients/sites (GlitchTip, Plausible, Listmonk + SES, Email Routing, Search Console).",
    "5. `hatchkit keys push <project>` — send the dotenvx key to a deployment target that needs it.",
    "6. `hatchkit doctor` — sanity-check before/after anything risky.",
    "7. `hatchkit update` (from project dir) — extend an existing project with new features.",
  ],
  provider_glossary: [
    {
      name: "GitHub",
      role: "Hosts the project repo. Uses the `gh` CLI for auth.",
    },
    {
      name: "Coolify",
      role: "Self-hosted PaaS. Deploys apps on your Hetzner box.",
    },
    {
      name: "Hetzner Cloud",
      role: "VMs (and optional S3 object storage) for new deploy targets.",
    },
    {
      name: "DNS (Cloudflare; INWX registrar support)",
      role: "Cloudflare manages DNS records; INWX can manage registrar nameservers.",
    },
    {
      name: "S3 (Hetzner / AWS / R2)",
      role: "Optional object storage — picked per-project.",
    },
    {
      name: "GPU (Modal / RunPod / HF / Replicate)",
      role: "Optional inference backends for ML services.",
    },
    {
      name: "GlitchTip",
      role: "Self-hostable Sentry-compatible error tracking.",
    },
    {
      name: "Plausible",
      role: "Privacy-friendly web analytics and dashboard sites.",
    },
    {
      name: "Listmonk + AWS SES",
      role: "Self-hosted mailing-list manager (Listmonk) backed by SES for delivery. Hatchkit verifies the SES sending subdomain, publishes DKIM into Cloudflare, routes its bounces + complaints through the shared ses-feedback-listmonk SNS topic to Listmonk's SES webhook, creates per-project lists + tx/campaign templates, gives the project its own Listmonk API user (user role + list role; needs the hatchkit-admin credential in keychain listmonk:admin-api-token, else the project gets hatchkit's own user), and renders LISTMONK_* + SES_FROM_EMAIL / SES_REGION env so the app sends transactional + broadcast mail through Listmonk's API. `hatchkit listmonk user <project>` moves an existing project to its own user. These Listmonk roles retain shared relay/subscriber authority. `hatchkit ses isolate <project-directory> --dry-run` plans a restricted direct SES sender with an IAM-required project tenant; activation is explicit and does not migrate the shared newsletter boundary.",
    },
  ],
  state_locations: [
    {
      what: "Operator-token run windows",
      where: "~/<conf-dir>/cloudflare-operator-uses.jsonl (30 days; read by `audit cloudflare`)",
    },
    {
      what: "Provider metadata (no secrets)",
      where: "~/<conf-dir>/config.json via the `conf` package",
    },
    {
      what: "Secrets (tokens, keys)",
      where: "OS keychain under service `hatchkit` (macOS Keychain / libsecret)",
    },
    {
      what: "Provisioned env blocks",
      where: "~/<conf-dir>/provisioned/<project>.{dev,prod}.env",
    },
    { what: "Project manifest", where: "<project-dir>/.hatchkit.json" },
  ],
};

export function renderExplain(opts: { json: boolean }): string {
  if (opts.json) {
    return JSON.stringify(MODEL, null, 2);
  }
  const out: string[] = [];
  const b = (s: string) => chalk.bold(s);
  const dim = (s: string) => chalk.dim(s);

  out.push(b("  hatchkit — the mental model"));
  out.push(`  ${MODEL.tagline}`);
  out.push("");

  out.push(b("  What it does"));
  for (const line of MODEL.what_it_does) out.push(`    · ${line}`);
  out.push("");

  out.push(b("  Concepts"));
  for (const c of MODEL.concepts) {
    out.push(`    ${chalk.cyan(c.name)}`);
    out.push(`      ${c.description}`);
  }
  out.push("");

  out.push(b("  Commands"));
  for (const c of MODEL.commands) {
    out.push(`    ${chalk.cyan(c.name.padEnd(30))} ${c.summary}`);
    out.push(`      ${dim(`when: ${c.when}`)}`);
  }
  out.push("");

  out.push(b("  Canonical workflow"));
  for (const line of MODEL.workflow) out.push(`    ${line}`);
  out.push("");

  out.push(b("  Providers at a glance"));
  for (const p of MODEL.provider_glossary) {
    out.push(`    ${chalk.cyan(p.name.padEnd(32))} ${p.role}`);
  }
  out.push("");

  out.push(b("  Where state lives"));
  for (const s of MODEL.state_locations) {
    out.push(`    ${chalk.cyan(s.what.padEnd(32))} ${s.where}`);
  }
  out.push("");
  out.push(
    dim(
      "  Tip: `hatchkit status --json` and `hatchkit doctor --json` give agents a machine-readable view.",
    ),
  );
  out.push("");
  return out.join("\n");
}

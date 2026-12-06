# @hatchkit/mcp

Model Context Protocol server for [hatchkit](../README.md). Exposes the
machine-readable subset of the CLI as MCP tools so any MCP-compatible
client (Claude Desktop, Cursor, Claude Code) can inspect the user's
hatchkit state without scraping CLI output.

This is the **operator MCP server**. The optional `mcp` feature generated
inside an app is a separate server for that app's `/api/v1` records. The
two servers have separate credentials and can be installed independently.
See the [MCP guide](https://hatchkit.trebeljahr.com/docs/mcp) for a comparison.

## Tools

| Tool | Returns |
|---|---|
| `hatchkit_status` | `StatusSnapshot` — providers, next step, suggestions |
| `hatchkit_doctor` | `{ summary, checks[] }` with fix hints and explicit skipped/unverified checks |
| `hatchkit_explain` | Mental model: concepts, commands, workflows, state |
| `hatchkit_keys_check` | Where the project's dotenvx private key is stored, whether it is there (`found`, `null` when access is denied), and whether it fits `DOTENV_PUBLIC_KEY_PRODUCTION` and `.env.keys`. Never the key |

No tool returns a secret. A tool result goes to a model and into its
transcript, so the private key stays in the terminal: `hatchkit keys show
<project>`. Until 0.3.1 this server had a `hatchkit_keys_show` tool that
returned the key; a host that still calls it gets the `hatchkit_keys_check`
answer.

The server is **read-only**. Destructive commands (`create`, `setup`,
`config add`, `config reset`) are deliberately not exposed — those are
interactive and state-mutating; the user runs them directly.

## Install

```bash
# From a Hatchkit source checkout:
pnpm install --frozen-lockfile
pnpm --filter hatchkit run build
pnpm --filter @hatchkit/mcp run build
node mcp/dist/index.js
```

Earlier releases published only the CLI. If npm cannot find the operator package, use the source build above. Configure your host with `node` plus the absolute path to `mcp/dist/index.js`. The server finds `cli/dist/index.js` beside `mcp/` by itself; set `HATCHKIT_BIN` to use another CLI. The release flow publishes CLI and operator packages together.

## Host configuration

For hosts that use an `mcpServers` JSON object:

```json
{
  "mcpServers": {
    "hatchkit": {
      "command": "hatchkit-mcp",
      "env": { "HATCHKIT_KEYCHAIN_ACCESS": "deny" }
    }
  }
}
```

The server looks for the CLI in this order: `HATCHKIT_BIN`, the `hatchkit`
package installed beside `@hatchkit/mcp` (or `cli/dist` in a source checkout),
then the absolute folders of `PATH`. Relative `PATH` entries such as `.` or
`node_modules/.bin` are skipped, because a repository can put a file there.
To name the CLI yourself, set `HATCHKIT_BIN`:

```json
{
  "mcpServers": {
    "hatchkit": {
      "command": "hatchkit-mcp",
      "env": {
        "HATCHKIT_BIN": "/Users/you/.local/bin/hatchkit",
        "HATCHKIT_KEYCHAIN_ACCESS": "deny"
      }
    }
  }
}
```

The bridge starts the CLI without interactive stdin and with
`HATCHKIT_KEYCHAIN_ACCESS=deny` unless you set `allow`. Stored credentials are
therefore denied by default, in the OS keychain and in the opt-in secret file
(`HATCHKIT_SECRET_STORE=file`), including when launched from a terminal. Status
and explain remain available; doctor marks blocked credential checks as
unverified, and the key check answers `found: null`. A configured provider is not
necessarily verified.

If the operator explicitly authorizes this host to read stored credentials,
they can change its `HATCHKIT_KEYCHAIN_ACCESS` value to `allow` and restart the
server. This permits native keychain access; it does not bypass OS access
controls. Do not enable it automatically or retry a denied read. For a single
credential-dependent diagnosis, the operator can instead run the CLI in an
interactive terminal. `allow` lets doctor verify credentials; it does not make
any tool return one.

## How it works

The server shells out to the `hatchkit` binary with `--json` and parses
stdout. Kept intentionally thin — the CLI is the source of truth, and
upgrading hatchkit automatically extends the MCP payloads with any new
fields.

Valid JSON is returned even when doctor reports failures or a requested key is
absent. If the CLI produces no JSON, the tool returns its exit status and a
bounded diagnostic with common credential forms redacted. Requested key JSON
is intentionally preserved as a secret-bearing result.

## Dev

```bash
cd mcp
pnpm install
pnpm run dev        # tsx src/index.ts (stdio)
pnpm run build      # tsc → dist/
pnpm run typecheck
pnpm test            # local CLI bridge behavior; no provider credentials
```

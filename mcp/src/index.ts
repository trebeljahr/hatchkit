#!/usr/bin/env node
/*
 * @hatchkit/mcp — Model Context Protocol server for hatchkit.
 *
 * Exposes a small set of read-only, machine-readable tools that any
 * MCP-compatible client (Claude Desktop, Cursor, etc.) can call to
 * inspect the user's hatchkit state without scraping CLI output.
 *
 * Implementation: shells out to the `hatchkit` binary with `--json`.
 * Kept intentionally thin — the CLI is the source of truth. If the
 * user upgrades hatchkit, the MCP server automatically inherits any
 * new fields in the JSON payloads.
 *
 * Destructive commands (`create`, `setup`, `config add`, `config reset`)
 * are deliberately NOT exposed — those are interactive and state-
 * mutating; the user runs them directly. No tool returns a secret: a
 * tool result goes to a model and into its transcript.
 */

import { readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  parseHatchkitResult,
  runHatchkit,
  scrubCliDiagnostic,
  withoutKeyMaterial,
} from "./cli-bridge.js";

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

const TOOLS = [
  {
    name: "hatchkit_status",
    description:
      "Returns a StatusSnapshot — which providers are configured, the next best step, and suggested commands. Run this first when the user asks about their hatchkit state.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hatchkit_doctor",
    description:
      "Runs read-only provider, project and host health checks. Returns per-check health and contextual `hint` arrays. Native keychain access is denied by default under MCP, so credential-dependent checks can be skipped and unverified. Do not treat an unverified check as healthy or enable credential access without the user's authorization.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hatchkit_explain",
    description:
      "Returns the hatchkit mental model — concepts, commands, canonical workflows, provider glossary, state locations. Useful for orienting an agent that has no prior context.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "hatchkit_keys_check",
    description:
      "Reports where a project's dotenvx private key is stored, whether it is there, and whether it fits the project's DOTENV_PUBLIC_KEY_PRODUCTION and .env.keys. Never returns the key: no tool of this server returns a secret. With stored-credential access denied (the default under MCP) `found` is null and only the file checks are answered. The user reads the key itself with `hatchkit keys show <project>` in their own terminal.",
    inputSchema: {
      type: "object",
      properties: {
        project: {
          type: "string",
          description: "Kebab-case project name (matches the scaffolded directory name).",
        },
        dir: {
          type: "string",
          description:
            "Absolute path of the project directory, for the .env.production and .env.keys checks. Optional.",
        },
      },
      required: ["project"],
      additionalProperties: false,
    },
  },
] as const;

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = new Server(
  {
    name: "hatchkit-mcp",
    version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version,
  },
  { capabilities: { tools: {} } },
);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: TOOLS,
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args } = req.params;

  try {
    if (name === "hatchkit_status") {
      return jsonToolResponse(parseHatchkitResult(await runHatchkit(["status", "--json"])));
    }
    if (name === "hatchkit_doctor") {
      const res = await runHatchkit(["doctor", "--json"]);
      // doctor exits non-zero when checks fail — still return the parsed payload.
      return jsonToolResponse(parseHatchkitResult(res));
    }
    if (name === "hatchkit_explain") {
      return jsonToolResponse(parseHatchkitResult(await runHatchkit(["explain", "--json"])));
    }
    // `hatchkit_keys_show` is the tool's name before 0.4: it returned the
    // private key to the model. A host that still calls it gets the check.
    if (name === "hatchkit_keys_check" || name === "hatchkit_keys_show") {
      const { project, dir } = (args ?? {}) as { project?: unknown; dir?: unknown };
      if (typeof project !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(project)) {
        throw new Error("`project` (a project name) is required");
      }
      if (dir !== undefined && (typeof dir !== "string" || !isAbsolute(dir))) {
        throw new Error("`dir` must be an absolute path");
      }
      const res = await runHatchkit(["keys", "check", project, "--json"], {
        cwd: typeof dir === "string" ? dir : undefined,
      });
      const payload = withoutKeyMaterial(parseHatchkitResult(res));
      return jsonToolResponse(
        name === "hatchkit_keys_show"
          ? {
              note: "hatchkit_keys_show no longer returns the key. This is hatchkit_keys_check. The user reads the key with `hatchkit keys show <project>` in a terminal.",
              ...(payload as Record<string, unknown>),
            }
          : payload,
      );
    }
    throw new Error(`Unknown tool: ${name}`);
  } catch (err) {
    const message = scrubCliDiagnostic(err instanceof Error ? err.message : String(err));
    return {
      isError: true,
      content: [{ type: "text", text: message }],
    };
  }
});

function jsonToolResponse(data: unknown) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Server runs until stdin closes. No stdout logging — reserved for MCP traffic.
}

main().catch((err) => {
  console.error(`hatchkit-mcp failed to start: ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});

import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { MCP_FILES, MCP_VERSION } from "./mcp-embed.js";

/**
 * The bridge travels inside this bundle as source text and is written into the
 * plugin's own data folder, which is the only place a plugin process may
 * write. The Claude CLI then spawns that copy with node.
 */

let entry: string | null = null;

export function mcpEntryPath(): string | null {
  return entry;
}

export async function materializeMcp(ctx: PluginContext): Promise<string> {
  const base = join(await ctx.files.dataDir(), "mcp");
  const stamp = join(base, ".version");

  const current = spawnSync(
    process.platform === "win32" ? "cmd.exe" : "/bin/sh",
    process.platform === "win32"
      ? ["/c", "type", stamp]
      : ["-c", `cat ${JSON.stringify(stamp)}`],
    { encoding: "utf8", timeout: 5000 },
  );
  if (current.status === 0 && (current.stdout || "").trim() === MCP_VERSION) {
    entry = join(base, "bin", "termix-mcp.mjs");
    return entry;
  }

  for (const [name, content] of Object.entries(MCP_FILES)) {
    const full = join(base, name);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  writeFileSync(stamp, MCP_VERSION, "utf8");
  entry = join(base, "bin", "termix-mcp.mjs");
  return entry;
}

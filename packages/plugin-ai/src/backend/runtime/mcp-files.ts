import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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

/**
 * The working directory the CLI runs in.
 *
 * Claude Code keeps its sessions under the current directory, so this has to
 * be a writable, stable path inside the plugin's own data folder. Running in
 * the install directory silently loses every session, and then every turn is
 * a fresh conversation with no memory of the last one.
 */
export function claudeWorkDir(): string | null {
  const entry = mcpEntryPath();
  if (!entry) return null;
  const dir = join(dirname(dirname(entry)), "work");
  try {
    mkdirSync(dir, { recursive: true });
    return dir;
  } catch {
    return null;
  }
}

/**
 * A writable home for Claude Code.
 *
 * The plugin process runs in Termix's sandbox, which cannot write to
 * ~/.claude: the CLI's transcript writes fail with EPERM, so no session is
 * ever saved and --resume can never work. Pointing CLAUDE_CONFIG_DIR at a
 * folder inside the plugin's own data directory fixes that, and the settings
 * cc-switch wrote are copied in so the model mapping still applies.
 */
export function claudeConfigDir(): string | null {
  const entry = mcpEntryPath();
  if (!entry) return null;
  const dir = join(dirname(dirname(entry)), "claude-home");
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return null;
  }

  // Copy cc-switch's settings once: the CLI reads its provider config there.
  const settings = join(dir, "settings.json");
  if (!existsSync(settings)) {
    try {
      const home = process.env.USERPROFILE || process.env.HOME || "";
      const read = spawnSync(
        process.platform === "win32" ? "cmd.exe" : "/bin/sh",
        process.platform === "win32"
          ? ["/c", "type", join(home, ".claude", "settings.json")]
          : ["-c", `cat ${JSON.stringify(join(home, ".claude", "settings.json"))}`],
        { encoding: "utf8", timeout: 5000 },
      );
      if (read.status === 0 && read.stdout.trim()) {
        writeFileSync(settings, read.stdout, "utf8");
      }
    } catch {
      // Without it the CLI falls back to its own defaults.
    }
  }
  return dir;
}

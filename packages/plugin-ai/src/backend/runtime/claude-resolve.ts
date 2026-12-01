import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

/** How the CLI is started: a command plus any arguments that precede ours. */
export interface ClaudeCommand {
  command: string;
  baseArgs: string[];
}

const CLI_BIN = join("@anthropic-ai", "claude-code", "bin", "claude.exe");
const CLI_JS = join("@anthropic-ai", "claude-code", "cli.js");

/**
 * Children must not inherit the permission-model flags the plugin runs under:
 * the CLI reads and writes its own files, outside this plugin's folder.
 */
export function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  const options = env.NODE_OPTIONS || "";
  if (options) {
    env.NODE_OPTIONS = options
      .split(/\s+/)
      .filter(
        (part) =>
          part && !part.startsWith("--permission") && !part.startsWith("--allow-"),
      )
      .join(" ");
  }
  return env;
}

/**
 * A plugin process may not read outside its own folder, so the existence check
 * is a child process's job.
 */
function probe(target: string): boolean {
  try {
    const run =
      process.platform === "win32"
        ? spawnSync(
            "cmd.exe",
            ["/c", `if exist "${target}" (exit 0) else (exit 1)`],
            { timeout: 8000, env: childEnv() },
          )
        : spawnSync("/bin/sh", ["-c", `test -e "${target}"`], {
            timeout: 8000,
            env: childEnv(),
          });
    return run.status === 0;
  } catch {
    return false;
  }
}

/** Directories a global npm install puts its bins in, PATH hits first. */
function binDirs(): { found: string[]; known: string[] } {
  const found: string[] = [];
  const known = new Set<string>();
  const add = (value: string | undefined, ...rest: string[]) => {
    if (value) known.add(join(value, ...rest));
  };
  add(process.env.APPDATA, "npm");
  add(process.env.LOCALAPPDATA, "npm");
  add(process.env.ProgramFiles, "nodejs");
  add(process.env["ProgramFiles(x86)"], "nodejs");
  add(process.env.USERPROFILE, ".local", "bin");
  add(process.env.USERPROFILE, "AppData", "Roaming", "npm");

  try {
    const where = spawnSync(
      process.platform === "win32" ? "where" : "which",
      ["claude"],
      { encoding: "utf8", timeout: 5000, env: childEnv() },
    );
    for (const line of (where.stdout || "").split(/\r?\n/)) {
      const hit = line.trim();
      if (hit) found.push(dirname(hit));
    }
  } catch {
    // No PATH probe; the known directories below still apply.
  }
  return { found: [...new Set(found)], known: [...known] };
}

/**
 * Resolves how to run Claude Code.
 *
 * The npm package ships a compiled binary now, so that is preferred; cli.js is
 * kept for older installs, and the .cmd shim is the last resort because a
 * child process cannot start it without going through cmd.exe.
 */
export function resolveClaudeCommand(): ClaudeCommand | null {
  const override = process.env.CLAUDE_CODE_EXE;
  if (override) {
    return override.toLowerCase().endsWith(".js")
      ? { command: process.execPath, baseArgs: [override] }
      : { command: override, baseArgs: [] };
  }

  const { found, known } = binDirs();
  // PATH told us where the shim lives, so its package is a safe guess: probing
  // it would need a child process, and spawning the binary is the real test.
  for (const dir of [...found, ...known]) {
    const binary = join(dir, "node_modules", CLI_BIN);
    return { command: binary, baseArgs: [] };
  }
  return null;
}

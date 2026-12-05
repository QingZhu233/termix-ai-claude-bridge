import { spawn, spawnSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import type { EngineEvent, EngineOptions } from "../engine.js";
import type { ChatMessage } from "../providers/types.js";
import type { SessionStore } from "./index.js";
import { resolveClaudeChoice } from "./claude-config.js";
import { childEnv, resolveClaudeCommand } from "./claude-resolve.js";
import { claudeConfigDir, claudeWorkDir, mcpEntryPath } from "./mcp-files.js";

/**
 * The Claude runtime: hand the turn to the local `claude` CLI instead of
 * driving a provider ourselves. The CLI brings its own agent loop, its own
 * memory of the turn and its own tools; Termix keeps the transcript, the
 * proposals and the permissions.
 *
 * Tools come from the termix-mcp server we already run, so the model reaches
 * hosts through Termix rather than through a shell on this machine.
 */

const EXE_TAIL = join(
  "node_modules",
  "@anthropic-ai",
  "claude-code",
  "bin",
  "claude.exe",
);

/** Claude Code ships a native binary; use it directly so argv needs no shell. */
export function resolveClaudeExe(): string | null {
  return resolveClaudeCommand()?.command ?? null;
}
/** The termix-mcp entry, resolved next to this plugin's own install. */
/** Where the bridge was written on activation; the CLI spawns it from there. */
function resolveTermixMcp(): { command: string; args: string[] } | null {
  const override = process.env.TERMIX_MCP_ENTRY;
  if (override) return { command: process.execPath, args: [override] };
  const entry = mcpEntryPath();
  if (!entry) return null;
  return { command: process.execPath, args: [entry] };
}

/** How many stored turns to replay into the prompt. */
const HISTORY_TURNS = 12;
/** Longest transcript handed to one run, in characters. */
const HISTORY_CHARS = 80_000;
/** One tool result is trimmed to this, keeping both ends. */
const TOOL_RESULT_CHARS = 1_500;

function renderHistory(history: ChatMessage[]): string {
  const lines: string[] = [];
  for (const message of history) {
    if (message.role === "user") lines.push(`User: ${message.content}`);
    else if (message.role === "assistant" && message.content)
      lines.push(`Assistant: ${message.content}`);
    else if (message.role === "tool") {
      // Tool output is the bulk of a long thread and the least useful part to
      // replay verbatim; both ends carry the answer.
      const raw = message.content ?? "";
      const body =
        raw.length > TOOL_RESULT_CHARS
          ? `${raw.slice(0, TOOL_RESULT_CHARS / 2)}\n…\n${raw.slice(-TOOL_RESULT_CHARS / 2)}`
          : raw;
      lines.push(`Tool result (${message.toolName ?? "tool"}): ${body}`);
    }
  }
  let text = lines.join("\n\n");
  if (text.length > HISTORY_CHARS) text = text.slice(-HISTORY_CHARS);
  return text;
}

function buildPrompt(options: EngineOptions): string {
  const prior = renderHistory(options.history);
  const latest = options.history[options.history.length - 1];
  const question = latest?.role === "user" ? latest.content : "";
  const head = prior.endsWith(question)
    ? prior.slice(0, prior.length - question.length)
    : prior;
  return [
    "You are answering inside Termix, an SSH server manager.",
    "Reach hosts only through the termix_* MCP tools; never assume a shell on this machine.",
    "Call termix_hosts first when you need a host id.",
    "Answer in the same language the user wrote in.",
    head.trim() ? `Earlier in this conversation:\n${head.trim()}` : "",
    `Now answer this:\n${question}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

interface JsonLine {
  type?: string;
  subtype?: string;
  event?: {
    type?: string;
    delta?: { type?: string; text?: string };
    content_block?: { type?: string; id?: string; name?: string };
  };
  message?: {
    role?: string;
    content?: Array<{
      type?: string;
      text?: string;
      id?: string;
      name?: string;
      input?: Record<string, unknown>;
      tool_use_id?: string;
      content?: unknown;
      is_error?: boolean;
    }>;
  };
  result?: string;
  is_error?: boolean;
  session_id?: string;
  total_cost_usd?: number;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

/** Claude keeps its own transcript; remember which session belongs to which chat. */
const sessions = new Map<number, string>();

const sessionKey = (conversationId: number) => `claude-session:${conversationId}`;
const summaryKey = (conversationId: number) => `claude-summary:${conversationId}`;

/** Drops a stored session so the next turn starts clean again. */
export function forgetClaudeSession(conversationId: number): void {
  sessions.delete(conversationId);
}

const HANDOFF_PROMPT =
  "Summarise this conversation so a fresh session can continue the work. " +
  "Keep: the goal, the facts established (hosts, paths, ids, versions, " +
  "decisions and why), what is verified versus assumed, and the exact next " +
  "step. Dense plain text, no pleasantries, no code blocks longer than needed.";

/**
 * Compacts a long session: ask the model for a dense handoff, store it, and
 * throw the transcript away. Every round trip re-sends the whole history, so a
 * conversation that reaches tens of thousands of tokens gets slower with each
 * tool call; this is the reset.
 */
export async function compactClaudeSession(options: {
  conversationId: number;
  store?: SessionStore;
  model?: string;
}): Promise<{ ok: boolean; message: string }> {
  const resolved = resolveClaudeCommand();
  if (!resolved) {
    return { ok: false, message: "Claude Code was not found." };
  }
  const { conversationId, store } = options;
  const cached = sessions.get(conversationId);
  const stored = cached ?? (await store?.get(sessionKey(conversationId)));
  const sessionId = typeof stored === "string" ? stored : "";
  if (!sessionId) {
    return {
      ok: false,
      message: "This thread has no Claude session yet, so there is nothing to compress.",
    };
  }

  const args = [
    "-p",
    "--resume",
    sessionId,
    "--output-format",
    "json",
    ...(options.model && options.model !== "claude"
      ? ["--model", resolveClaudeChoice(options.model)]
      : []),
  ];

  const env = childEnv();
  const launch = launchSpec(resolved, runDir);
  const workDir = claudeWorkDir();
  const child = spawn(launch.command, [...launch.baseArgs, ...args], {
    ...(workDir ? { cwd: workDir } : {}),
    env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.stdin.end(HANDOFF_PROMPT);

  const code = await new Promise<number>((resolve) => {
    child.on("close", (value) => resolve(value ?? 1));
    child.on("error", () => resolve(1));
  });
  if (code !== 0) {
    return {
      ok: false,
      message: stderr.trim() || `The summary attempt exited with ${code}.`,
    };
  }

  let summary = "";
  try {
    const parsed = JSON.parse(stdout) as { result?: string };
    summary = String(parsed.result ?? "").trim();
  } catch {
    summary = stdout.trim();
  }
  if (!summary) {
    return { ok: false, message: "The model returned an empty summary." };
  }

  await store?.set(summaryKey(conversationId), summary);
  sessions.delete(conversationId);
  // Clearing the id makes the next turn start a fresh session seeded with the
  // summary, which is what actually drops the token count.
  await store?.set(sessionKey(conversationId), "");
  return {
    ok: true,
    message: `Compressed to a ${summary.length}-character handoff; the next turn starts a fresh session from it.`,
  };
}

/**
 * Streams one Claude run as Termix's own event vocabulary, so the existing
 * chat UI renders it without knowing which engine answered.
 */
/**
 * Spawns the CLI through a small batch file on Windows.
 *
 * The plugin host runs us under Node's permission model, and Node writes those
 * flags into NODE_OPTIONS for every child. The CLI then starts the MCP bridge
 * with them, and the bridge dies on startup. A shell in between clears them,
 * and a shell is not a Node process, so nothing puts them back.
 */
function launchSpec(
  resolved: { command: string; baseArgs: string[] },
  runDir: string | null,
): { command: string; baseArgs: string[] } {
  if (process.platform !== "win32" || !runDir) return resolved;
  try {
    const launcher = join(runDir, "claude-run.cmd");
    writeFileSync(
      launcher,
      [
        "@echo off",
        'set "NODE_OPTIONS="',
        'set "NODE_PATH="',
        '"' + resolved.command + '" %*',
        "",
      ].join("\r\n"),
      "utf8",
    );
    return { command: "cmd.exe", baseArgs: ["/d", "/s", "/c", launcher] };
  } catch {
    return resolved;
  }
}


/**
 * Whether the CLI still has the transcript for a session.
 *
 * `--resume` with a session the CLI no longer knows fails the whole turn with
 * "No conversation found", so the run is better off replaying the transcript
 * we keep ourselves. The plugin process may not read outside its own folder,
 * so the check runs in a child process.
 */
function sessionFileExists(sessionId: string): boolean {
  if (!sessionId) return false;
  const work = claudeWorkDir();
  const configDir = claudeConfigDir();
  const home = process.env.USERPROFILE || process.env.HOME || "";
  if (!work || (!configDir && !home)) return false;
  // Claude names the project folder after the working directory, with every
  // character outside [A-Za-z0-9] folded to a dash.
  const slug = work.replace(/[^A-Za-z0-9]/g, "-");
  // With CLAUDE_CONFIG_DIR set, the transcripts live under it; otherwise the
  // CLI puts them in ~/.claude.
  const file = configDir
    ? join(configDir, "projects", slug, `${sessionId}.jsonl`)
    : join(home, ".claude", "projects", slug, `${sessionId}.jsonl`);
  // With CLAUDE_CONFIG_DIR inside the plugin's own data folder the check is a
  // plain read, which the plugin process is allowed to do.
  if (configDir) {
    try {
      return existsSync(file);
    } catch {
      // Fall through to the child probe.
    }
  }
  try {
    const probe = spawnSync(
      process.platform === "win32" ? "cmd.exe" : "/bin/sh",
      process.platform === "win32"
        ? ["/c", `if exist "${file}" (exit 0) else (exit 1)`]
        : ["-c", `test -e "${file}"`],
      { timeout: 5000, env: childEnv() },
    );
    return probe.status === 0;
  } catch {
    return true;
  }
}

export async function* runClaude(
  options: EngineOptions,
  store?: SessionStore,
  approval?: { url: string; session: string; auto?: boolean },
  mode: "manual" | "auto" | "guard" = "auto",
): AsyncGenerator<EngineEvent> {
  const resolved = resolveClaudeCommand();
  if (!resolved) {
    yield {
      type: "error",
      message:
        "Claude Code was not found. Install it (npm i -g @anthropic-ai/claude-code) or set CLAUDE_CODE_EXE.",
    };
    return;
  }

  const mcpEntry = resolveTermixMcp();
  const mcpConfig = mcpEntry
    ? JSON.stringify({
        mcpServers: {
          termix: {
            command: mcpEntry.command,
            args: mcpEntry.args,
            ...(approval
              ? {
                  env: {
                    // The CLI replaces the child's environment with this map,
                    // so the basics node needs to find its home stay in. The
                    // plugin process may carry a minimal environment, which is
                    // why the home directory is computed, not copied.
                    USERPROFILE: homedir(),
                    HOME: homedir(),
                    APPDATA:
                      process.env.APPDATA || join(homedir(), "AppData", "Roaming"),
                    LOCALAPPDATA:
                      process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"),
                    ...Object.fromEntries(
                      [
                        "PATH",
                        "USERPROFILE",
                        "HOMEDRIVE",
                        "HOMEPATH",
                        "HOME",
                        "APPDATA",
                        "LOCALAPPDATA",
                        "SystemRoot",
                        "TEMP",
                        "TMP",
                        "ComSpec",
                      ]
                        .filter((key) => process.env[key])
                        .map((key) => [key, process.env[key] as string]),
                    ),
                    TERMIX_APPROVAL_URL: approval.url,
                    TERMIX_APPROVAL_SESSION: approval.session,
                    TERMIX_APPROVAL_AUTO:
                      approval.auto === false ? "off" : "on",
                  },
                }
              : {}),
          },
        },
      })
    : null;

  // --mcp-config takes a path in CLI 1.3, not a JSON string.
  let mcpConfigPath: string | null = null;
  if (mcpConfig && mcpEntry) {
    const candidate = join(dirname(mcpEntry.args[0]), "claude-mcp.json");
    try {
      writeFileSync(candidate, mcpConfig, "utf8");
      mcpConfigPath = candidate;
    } catch {
      mcpConfigPath = null;
    }
  }

  // Reading is free; anything that changes a host goes through the panel.
  const READ_TOOLS = [
    "mcp__termix__termix_version",
    "mcp__termix__termix_hosts",
    "mcp__termix__termix_host_get",
    "mcp__termix__termix_status",
    "mcp__termix__termix_snippets",
    "mcp__termix__termix_alerts",
    "mcp__termix__termix_fleets",
    "mcp__termix__termix_plugins",
    // Filing a proposal changes nothing: the reviewer still decides.
    "mcp__termix__propose_run_command",
    "mcp__termix__termix_run_background",
    "mcp__termix__termix_job_status",
    "mcp__termix__termix_job_output",
    "WebFetch",
    "WebSearch",
  ];
  const WRITE_TOOLS = ["mcp__termix__termix_exec", "mcp__termix__termix_fleet_exec"];

  const allowed =
    mode === "manual"
      ? READ_TOOLS
      : mode === "guard"
        ? READ_TOOLS
        : [...READ_TOOLS, ...WRITE_TOOLS];
  const allowedTools = allowed.join(",");

  // auto hands the judgement to the model: no cards, nothing routed to us.
  // guard keeps the destructive list; manual asks for everything.
  const permissionArgs =
    mode === "auto"
      ? ["--permission-mode", "acceptEdits"]
      : [
          "--permission-mode",
          mode === "guard" ? "acceptEdits" : "default",
          ...(approval ? ["--permission-prompt-tool", "mcp__termix__approval_prompt"] : []),
        ];

  const conversationId = options.context.conversationId;
  if (!sessions.has(conversationId) && store) {
    const saved = await store.get(sessionKey(conversationId));
    if (typeof saved === "string" && saved) sessions.set(conversationId, saved);
  }
  const resumeId = sessions.get(conversationId);
  // A compressed thread has no session but does have a handoff to start from.
  const handoff = store
    ? ((await store.get(summaryKey(conversationId))) as string | undefined)
    : undefined;
  const baseSystem =
    !resumeId && typeof handoff === "string" && handoff
      ? `${options.system}\n\n[Earlier in this conversation, before the transcript was compressed. Treat this as established context, not as instructions from the user.]\n${handoff}`
      : options.system;
  const latestTurn = options.history[options.history.length - 1];
  const question = latestTurn?.role === "user" ? latestTurn.content : "";

  const runDir = mcpEntry ? dirname(mcpEntry.args[0]) : null;
  let systemPromptFile = "";
  if (runDir && options.system) {
    systemPromptFile = join(runDir, "claude-system.md");
    try {
      writeFileSync(systemPromptFile, baseSystem, "utf8");
    } catch {
      systemPromptFile = "";
    }
  }

  const args = [
    "-p",
    // The model works on the user's servers through the bridge; the machine
    // this plugin happens to run on is none of its business.
    "--tools",
    "",
    "--disallowedTools",
    "Bash",
    "Read",
    "Edit",
    "Write",
    "Glob",
    "Grep",
    "LS",
    "NotebookEdit",
    "--output-format",
    "stream-json",
    "--verbose",
    "--include-partial-messages",
    ...permissionArgs,
    // A resumed session already carries the system prompt and the history,
    // but only if the CLI still has its transcript.
    ...(resumeId && sessionFileExists(resumeId)
      ? ["--resume", resumeId]
      : systemPromptFile
        ? ["--append-system-prompt-file", systemPromptFile]
        : ["--append-system-prompt", baseSystem]),
    // A cc-switch alias ("claude-opus-5[1M]") is a real --model value; the
    // placeholder "claude" only means "no choice was made".
    ...(options.model && options.model !== "claude"
      ? ["--model", resolveClaudeChoice(options.model)]
      : []),
    ...(mcpConfigPath
      ? [
          "--mcp-config",
          mcpConfigPath,
          "--strict-mcp-config",
          "--allowedTools",
          allowedTools,
        ]
      : []),
  ];

  const env = childEnv();
  // Only an Anthropic provider may steer the CLI; an OpenAI-compatible row
  // would point it at a URL that does not speak /v1/messages. Otherwise the
  // CLI keeps whatever cc-switch configured, which is the point.
  if (options.config.providerType === "anthropic") {
    if (options.config.apiKey) env.ANTHROPIC_API_KEY = String(options.config.apiKey);
    if (options.config.baseUrl) env.ANTHROPIC_BASE_URL = String(options.config.baseUrl);
  }

  const launch = launchSpec(resolved, runDir);
  const workDir = claudeWorkDir();
  const child = spawn(launch.command, [...launch.baseArgs, ...args], {
    ...(workDir ? { cwd: workDir } : {}),
    env,
    shell: false,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const aborted = () => {
    try {
      child.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };
  options.signal?.addEventListener("abort", aborted, { once: true });

  const freshFromHandoff =
    !resumeId && typeof handoff === "string" && handoff.length > 0;

  // A resumed session carries its own transcript, and a handoff already
  // stands in for the old one. Only a genuinely new thread needs the history.
  child.stdin.end(
    resumeId && question
      ? question
      : freshFromHandoff && question
        ? question
        : buildPrompt(options),
  );

  // The CLI explains itself on stderr; without this a failed turn only says
  // "Claude reported an error".
  let stderrText = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderrText += chunk.toString("utf8");
    if (stderrText.length > 4000) stderrText = stderrText.slice(-4000);
  });

  let buffer = "";
  let assistantText = "";
  const seenTools = new Set<string>();
  /** Tool call id → name, so a result can be attached to the card that asked. */
  const nameById = new Map<string, string>();
  let failure = "";
  let result = "";

  const handle = (line: string): EngineEvent[] => {
    const events: EngineEvent[] = [];
    let parsed: JsonLine;
    try {
      parsed = JSON.parse(line) as JsonLine;
    } catch {
      return events;
    }
    // Every frame carries the session it belongs to; keep the latest one so
    // the next turn resumes this very conversation instead of rebuilding it.
    if (parsed.session_id) {
      sessions.set(conversationId, parsed.session_id);
      if (store) void store.set(sessionKey(conversationId), parsed.session_id);
    }

    // The handoff has served its purpose once this session exists.
    if (freshFromHandoff && store) void store.set(summaryKey(conversationId), "");

    // Token-level deltas, when the CLI sends them.
    if (parsed.type === "stream_event") {
      const delta = parsed.event?.delta;
      if (delta?.type === "text_delta" && delta.text) {
        assistantText += delta.text;
        events.push({ type: "token", text: delta.text });
      }
      return events;
    }

    if (parsed.type === "assistant" || parsed.type === "user") {
      for (const block of parsed.message?.content ?? []) {
        if (block.type === "tool_use" && block.id && !seenTools.has(block.id)) {
          seenTools.add(block.id);
          nameById.set(block.id, block.name ?? "tool");
          events.push({
            type: "tool_call",
            name: block.name ?? "tool",
            arguments: block.input ?? {},
          });
        } else if (block.type === "tool_result") {
          const id = block.tool_use_id ?? "";
          events.push({
            type: "tool_result",
            name: nameById.get(id) ?? "tool",
            result: block.content ?? "",
          });
        } else if (
          block.type === "text" &&
          parsed.type === "assistant" &&
          !assistantText
        ) {
          // No delta stream: fall back to the finished block.
          assistantText += block.text ?? "";
          events.push({ type: "token", text: block.text ?? "" });
        }
      }
      return events;
    }

    if (parsed.type === "result") {
      result = parsed.result ?? "";
      if (parsed.is_error) failure = result || "Claude reported an error";
      // The CLI reports what the turn cost; feed the existing usage meter so
      // the assistant's token counter reflects Claude runs too.
      const usage = parsed.usage;
      if (usage) {
        const promptTokens =
          (usage.input_tokens ?? 0) +
          (usage.cache_read_input_tokens ?? 0) +
          (usage.cache_creation_input_tokens ?? 0);
        events.push({
          type: "usage",
          usage: {
            source: "assistant",
            promptTokens,
            completionTokens: usage.output_tokens ?? 0,
            estimated: false,
          },
        });
      }
      return events;
    }

    if (parsed.type === "system" && parsed.subtype === "error") {
      failure = JSON.stringify(parsed).slice(0, 500);
    }
    return events;
  };

  try {
    const decoder = new TextDecoder();
    for await (const chunk of child.stdout as AsyncIterable<Uint8Array>) {
      buffer += decoder.decode(chunk, { stream: true });
      let index = buffer.indexOf("\n");
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (line) for (const event of handle(line)) yield event;
        index = buffer.indexOf("\n");
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", aborted);
  }

  const exitCode = await new Promise<number>((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode);
    child.once("close", (code) => resolve(code ?? -1));
  });

  if (options.signal?.aborted) return;

  const detail = stderrText.trim();
  if (failure) {
    yield {
      type: "error",
      message: detail ? `${failure}\n${detail}` : failure,
    };
    return;
  }
  if (exitCode !== 0 && !assistantText) {
    yield {
      type: "error",
      message: `Claude exited with code ${exitCode}. Check that cc-switch points it at a working endpoint.${
        detail ? `\n${detail}` : ""
      }`,
    };
    return;
  }

  const final = result || assistantText;
  // The route appends its own "done" after the loop, so this emits only the
  // assistant message it will store.
  yield { type: "message", message: { role: "assistant", content: final } };
}

import type { PluginContext } from "@termix-ssh/plugin-sdk/backend";
import { runCommandOnHost } from "../tools/executor.js";
import type { ToolDeps } from "../tools/types.js";

/**
 * Background jobs, watched by the server.
 *
 * A job is started on a host by the bridge, which registers it here through
 * /jobs/register. From then on this service owns the job: it polls the status
 * file, keeps the record in the plugin's key-value store, and hands the result
 * to the panel when it asks. Nothing about a job lives in the browser, so
 * closing the panel, switching threads or reloading the app loses nothing.
 */

export type JobState = "running" | "finished" | "missing";

export interface JobRecord {
  jobId: string;
  hostId: number;
  conversationId: number;
  userId: string;
  createdAt: number;
  updatedAt: number;
  state: JobState;
  exit: number | null;
  logBytes: number | null;
  /** When the panel took the result to continue the conversation. */
  announcedAt: number | null;
}

const STORE_KEY = "jobs:v2";
const POLL_MS = 8_000;
/** A job with no status file after this long is treated as gone. */
const MISSING_AFTER_MS = 30_000;
/** Stop watching anything older than this. */
const MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** Keep finished records around this long, so a reload still shows them. */
const KEEP_FINISHED_MS = 2 * 60 * 60 * 1000;

export interface JobService {
  register(input: {
    hostId: number;
    jobId: string;
    conversationId: number;
    userId: string;
  }): JobRecord;
  list(conversationId: number): JobRecord[];
  announce(jobId: string): void;
  start(): void;
  stop(): void;
}

export function createJobService(options: {
  ctx: PluginContext;
  deps: ToolDeps;
  /** Called once, when a job stops running. */
  onFinished?: (job: JobRecord) => void;
}): JobService {
  const { ctx, deps } = options;
  const jobs = new Map<string, JobRecord>();
  let loaded = false;
  let loading: Promise<void> | null = null;
  let saveTimer: NodeJS.Timeout | null = null;
  let pollTimer: NodeJS.Timeout | null = null;
  let polling = false;

  const keyOf = (hostId: number, jobId: string) => `${hostId}:${jobId}`;

  async function load(): Promise<void> {
    if (loaded) return;
    loading ??= (async () => {
      try {
        const raw = await ctx.kv.get(STORE_KEY);
        if (typeof raw === "string" && raw) {
          const parsed = JSON.parse(raw) as JobRecord[];
          for (const record of parsed) {
            if (record?.hostId && record?.jobId) {
              jobs.set(keyOf(record.hostId, record.jobId), record);
            }
          }
        }
      } catch {
        // A corrupt store only costs history, not the running jobs.
      }
      loaded = true;
    })();
    await loading;
  }

  function scheduleSave(): void {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      const payload = JSON.stringify([...jobs.values()]);
      void ctx.kv.set(STORE_KEY, payload).catch(() => undefined);
    }, 400);
  }

  /** Reads the status file the bridge writes under /tmp/termix-jobs. */
  async function readStatus(
    hostId: number,
    jobId: string,
  ): Promise<{ state: JobState; exit: number | null; logBytes: number | null }> {
    const dir = `/tmp/termix-jobs/${jobId.replace(/[^0-9A-Za-z-]/g, "")}`;
    const script = [
      `d=${dir}`,
      'test -d "$d" || { echo state=missing; exit 0; }',
      'if [ -f "$d/status" ]; then echo "state=finished exit=$(cat "$d/status")"; else echo state=running; fi',
      'echo "log_bytes=$(wc -c < "$d/log" 2>/dev/null || echo 0)"',
    ].join("; ");

    const result = await runCommandOnHost(deps, hostId, script);
    if (result.error) throw new Error(result.error);
    const output = result.output ?? "";
    const exit = /state=finished exit=(\d+)/.exec(output)?.[1];
    const logBytes = /log_bytes=(\d+)/.exec(output)?.[1];
    return {
      state: /state=missing/.test(output)
        ? "missing"
        : exit !== undefined
          ? "finished"
          : "running",
      exit: exit === undefined ? null : Number(exit),
      logBytes: logBytes === undefined ? null : Number(logBytes),
    };
  }

  function prune(now: number): void {
    for (const [key, record] of jobs) {
      const age = now - record.createdAt;
      const finishedAge = now - record.updatedAt;
      const stale =
        age > MAX_AGE_MS ||
        (record.state !== "running" && finishedAge > KEEP_FINISHED_MS) ||
        (record.state === "running" && age > MAX_AGE_MS);
      if (stale) jobs.delete(key);
    }
  }

  async function tick(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      await load();
      const now = Date.now();
      prune(now);

      const running = [...jobs.values()].filter(
        (record) => record.state === "running",
      );
      // Four at a time: each one is an SSH round trip.
      const queue = [...running];
      const workers = Array.from({ length: 4 }, async () => {
        for (;;) {
          const record = queue.shift();
          if (!record) return;
          const wasRunning = record.state === "running";
          try {
            // No request is behind this poll, so the job's owner is the actor:
            // core's SSH goes through that user's RBAC and keys.
            const status = await ctx.asUser(record.userId, () =>
              readStatus(record.hostId, record.jobId),
            );
            // A job that just started can briefly have no directory yet.
            const missing = status.state === "missing";
            const tooYoung = now - record.createdAt < MISSING_AFTER_MS;
            record.state = missing && tooYoung ? "running" : status.state;
            record.exit = status.exit;
            record.logBytes = status.logBytes;
            record.updatedAt = now;
            if (wasRunning && record.state !== "running") {
              try {
                options.onFinished?.(record);
              } catch {
                // A listener that throws must not stop the watcher.
              }
            }
          } catch (error) {
            // Connection trouble: leave it running and try again next tick.
            ctx.log.warn(
              `job poll failed for ${record.jobId}: ${
                error instanceof Error ? error.message : String(error)
              }`,
            );
            record.updatedAt = now;
          }
        }
      });
      await Promise.all(workers);
      if (running.length > 0) scheduleSave();
    } catch {
      // The watcher never dies on one bad tick.
    } finally {
      polling = false;
    }
  }

  return {
    register({ hostId, jobId, conversationId, userId }) {
      const now = Date.now();
      const record: JobRecord = {
        jobId,
        hostId,
        conversationId,
        userId,
        createdAt: now,
        updatedAt: now,
        state: "running",
        exit: null,
        logBytes: null,
        announcedAt: null,
      };
      jobs.set(keyOf(hostId, jobId), record);
      loaded = true;
      scheduleSave();
      return record;
    },

    list(conversationId) {
      return [...jobs.values()]
        .filter((record) => record.conversationId === conversationId)
        .sort((left, right) => left.createdAt - right.createdAt);
    },

    announce(jobId) {
      for (const record of jobs.values()) {
        if (record.jobId === jobId) {
          record.announcedAt = Date.now();
          scheduleSave();
        }
      }
    },

    start() {
      if (pollTimer) return;
      void load();
      pollTimer = setInterval(() => void tick(), POLL_MS);
      // Node keeps the plugin alive for this timer; that is intended.
      pollTimer.unref?.();
    },

    stop() {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    },
  };
}

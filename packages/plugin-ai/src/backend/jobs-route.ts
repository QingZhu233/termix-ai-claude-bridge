import type { Request, Response, Router } from "express";
import type { RequestHandler } from "express";
import { runCommandOnHost } from "./tools/executor.js";
import type { ToolDeps } from "./tools/types.js";
import type { JobService } from "./jobs/service.js";
import { getErrorMessage } from "./errors.js";

/**
 * Background job bookkeeping.
 *
 * The bridge registers a job here the moment it starts one, so the server —
 * not the browser — is what keeps track of it. The panel reads this list to
 * draw its cards and to know when a job is worth continuing the conversation
 * for, which means a reload or a closed panel no longer loses a running job.
 */
export function registerJobRoutes(
  router: Router,
  options: {
    requireUse: RequestHandler;
    gate: RequestHandler;
    toolDeps: ToolDeps;
    jobs: JobService;
    /** Which conversation a running turn belongs to. */
    contextOf: (session: string) => {
      conversationId: number;
      userId: string;
    } | null;
  },
): void {
  const { requireUse, gate, toolDeps, jobs, contextOf } = options;

  /**
   * @openapi
   * /plugin-api/ai/jobs/register:
   *   post:
   *     summary: Register a background job the bridge just started
   *     tags:
   *       - AI
   *     requestBody:
   *       required: true
   *       content:
   *         application/json:
   *           schema:
   *             type: object
   *             properties:
   *               session:
   *                 type: string
   *               hostId:
   *                 type: string
   *               jobId:
   *                 type: string
   *     responses:
   *       200:
   *         description: The stored job.
   */
  // Called by the bridge, which carries the run's approval session. The
  // session is the credential: it is a uuid only that run ever saw.
  router.post("/jobs/register", async (req: Request, res: Response) => {
    const { session, hostId, jobId } = req.body ?? {};
    const context =
      typeof session === "string" && session ? contextOf(session) : null;
    if (!context) {
      return res.status(401).json({ error: "Unknown session" });
    }
    const id = typeof jobId === "string" ? jobId.trim() : "";
    const host = Number(hostId);
    if (!id || !Number.isFinite(host)) {
      return res.status(400).json({ error: "hostId and jobId are required" });
    }
    const record = jobs.register({
      hostId: host,
      jobId: id,
      conversationId: context.conversationId,
      userId: String(context.userId),
    });
    res.json({ ok: true, job: record });
  });

  /**
   * @openapi
   * /plugin-api/ai/jobs:
   *   get:
   *     summary: List the background jobs of one thread
   *     tags:
   *       - AI
   *     responses:
   *       200:
   *         description: The thread's jobs.
   */
  // What the panel draws: the jobs of one thread, newest state included.
  router.get(
    "/jobs",
    requireUse,
    gate,
    async (req: Request, res: Response) => {
      const conversationId = Number(req.query.conversationId);
      if (!Number.isFinite(conversationId)) {
        return res.status(400).json({ error: "conversationId is required" });
      }
      res.json({ jobs: jobs.list(conversationId) });
    },
  );

  /**
   * @openapi
   * /plugin-api/ai/jobs/{jobId}/announce:
   *   post:
   *     summary: Mark a job as handed to the model
   *     tags:
   *       - AI
   *     responses:
   *       200:
   *         description: Acknowledged.
   */
  // The panel took a result and is continuing the conversation: do not hand
  // the same job out twice.
  router.post(
    "/jobs/:jobId/announce",
    requireUse,
    gate,
    async (req: Request, res: Response) => {
      const jobId = String(req.params.jobId).replace(/[^0-9A-Za-z-]/g, "");
      if (!jobId) return res.status(400).json({ error: "jobId is required" });
      jobs.announce(jobId);
      res.json({ ok: true });
    },
  );

  /**
   * @openapi
   * /plugin-api/ai/jobs/{hostId}/{jobId}:
   *   get:
   *     summary: Read one job's status from its host
   *     tags:
   *       - AI
   *     responses:
   *       200:
   *         description: The job's current state.
   */
  // A live probe, for a card that was just opened.
  router.get(
    "/jobs/:hostId/:jobId",
    requireUse,
    gate,
    async (req: Request, res: Response) => {
      const hostId = Number(req.params.hostId);
      const jobId = String(req.params.jobId).replace(/[^0-9A-Za-z-]/g, "");
      if (!Number.isFinite(hostId) || !jobId) {
        return res
          .status(400)
          .json({ error: "hostId and jobId are required" });
      }

      const dir = `/tmp/termix-jobs/${jobId}`;
      const script = [
        `d=${dir}`,
        'test -d "$d" || { echo state=missing; exit 0; }',
        'if [ -f "$d/status" ]; then echo "state=finished exit=$(cat "$d/status")"; else echo state=running; fi',
        'echo "log_bytes=$(wc -c < "$d/log" 2>/dev/null || echo 0)"',
      ].join("; ");

      try {
        const result = await runCommandOnHost(toolDeps, hostId, script);
        if (result.error) {
          return res.status(502).json({ error: result.error });
        }
        const output = result.output ?? "";
        const exit = /state=finished exit=(\d+)/.exec(output)?.[1];
        const state = /state=missing/.test(output)
          ? "missing"
          : exit !== undefined
            ? "finished"
            : "running";
        const logBytes = /log_bytes=(\d+)/.exec(output)?.[1];
        res.json({
          state,
          exit: exit === undefined ? null : Number(exit),
          logBytes: logBytes === undefined ? null : Number(logBytes),
        });
      } catch (error) {
        res
          .status(502)
          .json({ error: getErrorMessage(error, "Failed to read the job") });
      }
    },
  );
}

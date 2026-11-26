import type { Request, Response, Router } from "express";
import type { RequestHandler } from "express";
import { runCommandOnHost } from "./tools/executor.js";
import type { ToolDeps } from "./tools/types.js";
import { getErrorMessage } from "./errors.js";

/**
 * Progress of a background job that an approved proposal started.
 *
 * The job itself lives on the host under /tmp/termix-jobs/<id>; this only
 * reads its status file and log size so the panel can show it ticking without
 * asking the model.
 */
export function registerJobRoutes(
  router: Router,
  options: {
    requireUse: RequestHandler;
    gate: RequestHandler;
    toolDeps: ToolDeps;
  },
): void {
  const { requireUse, gate, toolDeps } = options;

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

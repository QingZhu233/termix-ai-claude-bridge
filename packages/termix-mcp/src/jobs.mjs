/**
 * Background jobs on a host.
 *
 * A slow install should not hold a turn hostage: these tools start a detached
 * job, return its id at once, and let the model keep working. It can then poll
 * the status and read the log, which is what "run it and check back" looks
 * like for an agent.
 */

import { checkCommand } from "./guard.mjs";
import { runTermix } from "./cli.mjs";

const JOBS_DIR = "/tmp/termix-jobs";

function safeId(value) {
  return String(value ?? "").replace(/[^0-9A-Za-z-]/g, "");
}

/**
 * Tells the plugin a job exists, so the server watches it instead of the
 * browser. The approval session doubles as the credential; when the bridge
 * runs outside a plugin turn there is nobody to tell, and the job still runs.
 */
async function registerJob(hostId, jobId) {
  const base = process.env.TERMIX_APPROVAL_URL;
  const session = process.env.TERMIX_APPROVAL_SESSION;
  if (!base || !session) return;
  try {
    await fetch(base + "/jobs/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session, hostId: String(hostId), jobId }),
      signal: AbortSignal.timeout(4000),
    });
  } catch {
    // The job keeps running on the host either way.
  }
}

export function jobTools({ config, assertHost, truncate, redact }) {
  const check = (command) => {
    const verdict = checkCommand(command, config.allowExec);
    if (!verdict.ok) throw new Error(verdict.reason);
  };

  return [
    {
      name: "termix_run_background",
      title: "Start a command in the background",
      description:
        "Starts a command on a host as a detached job and returns its job id immediately. Use this for anything slow (installs, downloads, long scans) so the turn is not blocked; then poll termix_job_status and read termix_job_output. The job keeps running even if the SSH connection drops.",
      inputSchema: {
        type: "object",
        properties: {
          hostId: { type: "string", description: "Host id from termix_hosts." },
          command: {
            type: "string",
            description: "Shell command to run in the background.",
          },
        },
        required: ["hostId", "command"],
        additionalProperties: false,
      },
      run: async ({ hostId, command } = {}) => {
        assertHost(config, hostId);
        check(command);
        const encoded = Buffer.from(String(command), "utf8").toString("base64");
        const script = [
          "set -e",
          "id=$(date +%s)-$RANDOM",
          `d=${JOBS_DIR}/$id`,
          'mkdir -p "$d"',
          `printf %s '${encoded}' | base64 -d > "$d/cmd.sh"`,
          'chmod +x "$d/cmd.sh"',
          `setsid bash -c 'bash "$0" > "$1/log" 2>&1; echo $? > "$1/status"' "$d/cmd.sh" "$d" >/dev/null 2>&1 < /dev/null &`,
          'echo "$id"',
        ].join("\n");
        const result = await runCommand(config, hostId, script);
        if (result.code !== 0) {
          throw new Error(describe(result));
        }
        const id = result.stdout.trim().split(/\s+/).pop();
        await registerJob(hostId, id);
        return [
          `job ${id} started on host ${hostId}.`,
          `Poll it with termix_job_status(hostId="${hostId}", jobId="${id}"), then read termix_job_output.`,
        ].join("\n");
      },
    },
    {
      name: "termix_job_status",
      title: "Check a background job",
      description:
        "Reports whether a background job is still running, its exit code once finished, and the size of its log.",
      inputSchema: {
        type: "object",
        properties: {
          hostId: { type: "string" },
          jobId: { type: "string" },
        },
        required: ["hostId", "jobId"],
        additionalProperties: false,
      },
      run: async ({ hostId, jobId } = {}) => {
        assertHost(config, hostId);
        const dir = `${JOBS_DIR}/${safeId(jobId)}`;
        const script = [
          `test -d ${dir} || { echo 'missing job ${safeId(jobId)}'; exit 0; }`,
          `if [ -f ${dir}/status ]; then echo "state=finished exit=$(cat ${dir}/status)"; else echo state=running; fi`,
          `echo "log_bytes=$(wc -c < ${dir}/log 2>/dev/null || echo 0)"`,
        ].join("; ");
        const result = await runCommand(config, hostId, script);
        if (result.code !== 0) throw new Error(describe(result));
        return truncate(redact(result.stdout.trim(), config), config.maxOutput);
      },
    },
    {
      name: "termix_job_output",
      title: "Read a background job's output",
      description: "Returns the last lines of a background job's log.",
      inputSchema: {
        type: "object",
        properties: {
          hostId: { type: "string" },
          jobId: { type: "string" },
          lines: {
            type: "number",
            description: "How many lines to return (default 40, max 500).",
          },
        },
        required: ["hostId", "jobId"],
        additionalProperties: false,
      },
      run: async ({ hostId, jobId, lines } = {}) => {
        assertHost(config, hostId);
        const dir = `${JOBS_DIR}/${safeId(jobId)}`;
        const count = Math.min(Math.max(Math.trunc(Number(lines) || 40), 1), 500);
        const result = await runCommand(
          config,
          hostId,
          `tail -n ${count} ${dir}/log 2>/dev/null || echo '(no log yet)'`,
        );
        if (result.code !== 0) throw new Error(describe(result));
        return truncate(redact(result.stdout.trim() || "(empty)", config), config.maxOutput);
      },
    },
  ];

  function runCommand(cfg, hostId, script) {
    return runTermix(["exec", String(hostId), script], cfg);
  }

  function describe(result) {
    return `exit ${result.code}: ${result.stderr.trim() || result.stdout.trim()}`;
  }
}

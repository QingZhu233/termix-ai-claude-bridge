/**
 * Files a change proposal with the Termix panel.
 *
 * A proposal is not a permission request: nothing runs and nothing is
 * approved here. The plugin stores it, the panel shows a card, and the person
 * reviewing it decides. Only then does the change happen, through Termix's own
 * apply path.
 */

import { loadConfig } from "./config.mjs";

function channel() {
  const url = process.env.TERMIX_APPROVAL_URL;
  const session = process.env.TERMIX_APPROVAL_SESSION;
  if (!url || !session) return null;
  let authorization = "";
  try {
    const apiKey = loadConfig().apiKey;
    if (apiKey) authorization = `Bearer ${apiKey}`;
  } catch {
    // Without a key the plugin refuses the call, which is the safe outcome.
  }
  return { url: url.replace(/\/+$/, ""), session, authorization };
}

export async function submitProposal({ kind, summary, payload }) {
  const chan = channel();
  if (!chan) {
    return {
      ok: false,
      error:
        "No proposal channel is configured. This run cannot file a change proposal; report the plan instead of applying it.",
    };
  }

  try {
    const response = await fetch(`${chan.url}/proposals`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Approval-Session": chan.session,
        ...(chan.authorization ? { Authorization: chan.authorization } : {}),
      },
      body: JSON.stringify({ kind, summary, payload }),
    });
    if (!response.ok) {
      return { ok: false, error: `HTTP ${response.status}` };
    }
    const body = await response.json();
    return { ok: true, id: body.id };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

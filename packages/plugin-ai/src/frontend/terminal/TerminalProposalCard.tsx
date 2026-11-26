import type { AiProposal } from "../ai-api";
import { ProposalCard } from "../ProposalCard";

interface TerminalProposalCardProps {
  proposal: AiProposal;
  /** Kept for the caller's signature; the card no longer types into the pty. */
  hostId?: number;
  onRunInTerminal?: (command: string) => void;
  onResolved: (
    id: number,
    status: "applied" | "rejected",
    resultSummary?: string,
  ) => void;
  onFailed?: (id: number, message: string) => void;
}

/**
 * Proposals inside the terminal-docked assistant.
 *
 * Everything, run_command included, goes through the server-side apply: the
 * command runs on its own connection, its output comes back to the transcript,
 * and the user's interactive terminal is left untouched. Typing a multi-line
 * script into a live shell used to leave it half-executed and blind to the
 * result.
 */
export function TerminalProposalCard({
  proposal,
  onResolved,
  onFailed,
}: TerminalProposalCardProps) {
  return (
    <ProposalCard
      proposal={proposal}
      onResolved={onResolved}
      onFailed={onFailed}
    />
  );
}

/**
 * Boot recall rule shared by every successor seed builder (E6). The query
 * itself stays conditional so complete handoff docs do not pay a
 * full-transcript pass; the rule just makes the handoff doc's Recall block
 * impossible to ignore when context is thin. Phrased without quote
 * characters so argv seeds keep their no-double-quotes pin.
 */
export const SEED_RECALL_RULE =
  "If the handoff mentions open user threads or your context feels thin, run the session_query recall from its Recall block before starting work."

/**
 * One-line plain seed for the `herdr agent start` argv. herdr rejects any
 * agent argument containing a real newline (`invalid_agent_argument`), so
 * argv seeds must be single-line and double-quote-free — see SEEDARG D5fix.
 * The multiline variant (`buildNewSessionPrompt`) stays for the in-process
 * `ctx.newSession` path, where the seed goes through `sendUserMessage`, not
 * a shell argv.
 */
export function buildPlainLaunchSeed(handoffPath: string): string {
  return [
    `Continue from this handoff: ${handoffPath} — read it, load any suggested skills, then continue the work.`,
    SEED_RECALL_RULE,
  ].join(" ")
}

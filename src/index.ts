import { randomUUID } from "node:crypto"
import type { AgentMessage } from "@earendil-works/pi-agent-core"
import type { Message } from "@earendil-works/pi-ai/compat"
import {
  generateRename,
  getUserMessageContext,
  resolveInitialModelConfig,
  sanitizeRenameText,
} from "./rename/naming.js"
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  SlashCommandInfo,
} from "@earendil-works/pi-coding-agent"
import {
  BorderedLoader,
  convertToLlm,
  serializeConversation,
  SessionManager,
  sessionEntryToContextMessages,
} from "@earendil-works/pi-coding-agent"
import { completeText } from "./complete-text.js"
import { resolveHandoffBackend } from "./backend.js"
import {
  delay,
  getCommandError,
  herdrAgentEngaged,
  waitForEngagement,
  type HerdrCommandResult,
} from "./herdr-prompt.js"
import {
  buildWorkIdLaunchSeed,
  buildWorkIdRosterLines,
  buildWorkIdSeedPrompt,
  claimWorkIdForSuccessor,
  extractNextSessionFocus,
  isWorkIdModeEnabled,
  planWorkIdHandoff,
  workIdRef,
  type WorkIdPlan,
} from "./workid.js"
import { buildPlainLaunchSeed, SEED_RECALL_RULE } from "./launch-seed.js"

export { resolveHandoffBackend } from "./backend.js"
export type { HandoffBackend } from "./backend.js"
import { existsSync, type Dirent } from "node:fs"
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

const HANDOFF_SKILL_COMMAND = "skill:handoff"
const HANDOFF_BRIDGE_COMMAND = "__pi-handoff-session"
export const HANDOFF_SESSION_PREFIX = "[handoff] "

export function formatHandoffSessionName(baseName: string): string {
  return `${HANDOFF_SESSION_PREFIX}${baseName}`
}

const HANDED_OFF_SESSION_PREFIX = "[handed-off] "
const HANDOFF_TAB_CLOSE_DELAY_MS = 3_000

export type HandoffReason = "budget" | "voluntary"

const HANDOFF_REASON_ARG_RE = /^--reason=(budget|voluntary)(?:\s+|$)/
export const HANDOFF_WORK_ID_ARG_RE = /^--work-id=(\S+)(?:\s+|$)/

const HANDOFF_SYSTEM_PROMPT = `You are a context transfer assistant. Generate a handoff markdown document for a fresh coding agent.

Follow the provided handoff skill instructions as the document policy.

Requirements:
- Base the handoff only on the supplied conversation and session metadata.
- Tail preservation: the most recent exchanges are the most valuable material — open questions, late decisions, and in-flight work live there; never trade them away for brevity.
- Tailoring the document to the next session focus means ordering and leading with what matters, never omitting content the successor needs.
- Never point at "the transcript" for content the successor needs: the successor sees only this document.
- Open user questions and late decisions MUST appear in the document (under OPEN USER THREADS / DECISIONS headings when your policy defines them).
- Include concrete decisions, files, commands/checks, blockers, and next steps when relevant.
- Include a "Suggested skills" section.
- Reference existing artifacts by path or URL instead of duplicating their content.
- Redact sensitive information such as API keys, passwords, tokens, and personally identifiable information.
- Keep it concise and actionable.
- Include a "Verify first" section near the top of the document. List only the exact one-line commands the next session should run before trusting this document's state claims: git log and git status for every touched repository, the task board, pipeline or CI status, and the live-session inventory. Commands only, no prose.
- Include a "Governing decisions" section listing every binding owner or user decision that constrains the next session, including decisions made in sibling or concurrent sessions. Put each decision on one line with the decision, its source (who ruled, which session or thread), and the date. If there are none, the section body is exactly \`None recorded.\`
- Verify every checkable factual claim — branch state, commit SHAs, task IDs, agent or model names, file paths, pipeline or build status, and any landed, deployed, or green assertion — before stating it as fact. Attach the exact command used to verify the claim and the observed result inline in backticks on the same line or directly beneath it. If a claim could not be verified from the supplied conversation and session metadata, mark it \`UNVERIFIED\`; never present unverified state as fact.
- Keep every section terse for token economy: commands and one-line facts only, with no narrative padding and no restating of file contents; reference artifacts by path.
- Output only markdown for the handoff document. Do not include a preamble or closing note.`

type HandoffSkill = {
  path: string
  instructions: string
}

/**
 * Policy used when no `handoff` skill is discoverable. The extension used to
 * refuse to run at all in that case ("install a skill named exactly `handoff`,
 * then /reload"), which made the package unusable straight after install.
 * The built-in policy keeps the document structure the successor needs; a real
 * skill still wins, so teams can customize without forking this file.
 */
export const BUILT_IN_HANDOFF_SKILL: HandoffSkill = {
  path: "(built in: pi-handoff default handoff policy)",
  instructions: [
    "Write a handoff document for a fresh coding agent that will continue this work.",
    "",
    "Required sections, in order:",
    "1. `# Handoff: <focus>` — one line naming what the next session is for.",
    "2. `## Verify first` — exact one-line commands only (no prose): git status and git log per touched repo, the task board, CI/pipeline status, live-session inventory.",
    "3. `## State` — what is done, what is in flight, with SHAs, paths, task IDs.",
    "4. `## Governing decisions` — every binding decision, one line each, with source and date; if none, exactly `None recorded.`",
    "5. `## Next steps` — ordered, concrete, smallest safe increments first.",
    "6. `## Suggested skills` — skills the successor should load.",
    "7. `## Open questions` — what is unverified or undecided.",
    "",
    "Rules:",
    "- Use only the supplied conversation and session metadata; never invent state.",
    "- Mark anything you could not verify as `UNVERIFIED` instead of asserting it.",
    "- Attach the exact checking command inline in backticks for every factual claim about state (branch, SHA, test/CI result, path).",
    "- Reference artifacts by path or URL; do not duplicate file contents.",
    "- Redact secrets, tokens, credentials, and personal data.",
    "- Be terse: commands and one-line facts, no narrative padding.",
    "- Output markdown only, with no preamble or closing note.",
  ].join("\n"),
}

async function loadHandoffSkill(
  pi: ExtensionAPI,
): Promise<HandoffSkill | undefined> {
  const command = pi
    .getCommands()
    .find(
      (candidate: SlashCommandInfo) =>
        candidate.source === "skill" &&
        candidate.name === HANDOFF_SKILL_COMMAND,
    )
  if (!command?.sourceInfo.path) return undefined

  return {
    path: command.sourceInfo.path,
    instructions: await readFile(command.sourceInfo.path, "utf8"),
  }
}

function dateStamp(): string {
  const [date] = new Date().toISOString().split("T")
  return date ?? "handoff"
}

async function nextHandoffPath(slug: string): Promise<string> {
  const directory = join(tmpdir(), "pi-handoffs")
  await mkdir(directory, { recursive: true })

  const baseName = `pi-handoff-${dateStamp()}-${slug}`
  for (let index = 1; index < 1000; index += 1) {
    const suffix = index === 1 ? "" : `-${index}`
    const path = join(directory, `${baseName}${suffix}.md`)
    if (!existsSync(path)) return path
  }

  throw new Error("Could not allocate a unique handoff file path")
}

export async function resolveHandoffBaseName(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  messages: readonly AgentMessage[],
  focus: string,
): Promise<string> {
  // Priority: an explicit focus states what the next session does; a named
  // parent carries the lineage of the work (stable across chained handoffs);
  // the rename model generalizes over the parent conversation. The raw
  // last-user-message fallback is what produced names like
  // "new-intercom-message-above" and is no longer reachable from here.
  if (focus !== DEFAULT_HANDOFF_FOCUS) {
    const focusName = sanitizeRenameText(focus)
    if (focusName) return focusName
  }

  const parentName = pi.getSessionName()?.trim()
  if (parentName) {
    const stripped = parentName.startsWith(HANDOFF_SESSION_PREFIX)
      ? parentName.slice(HANDOFF_SESSION_PREFIX.length)
      : parentName
    if (stripped) return stripped
  }

  const context = getUserMessageContext(messages)
  if (!context) return sanitizeRenameText(focus) || "handoff-session"

  const result = await generateRename(ctx, resolveInitialModelConfig(), context)
  return result?.name ?? "handoff-session"
}

/** One-line plain seed for the `herdr agent start` argv — see src/launch-seed.ts. */
export { buildPlainLaunchSeed, SEED_RECALL_RULE } from "./launch-seed.js"

function buildNewSessionPrompt(handoffPath: string): string {
  return [
    "Continue from this handoff:",
    handoffPath,
    "Read the handoff, load any suggested skills, then continue the work.",
    SEED_RECALL_RULE,
  ].join("\n\n")
}

type HerdrTabCreateResponse = {
  result?: {
    root_pane?: {
      pane_id?: unknown
    }
  }
}

function getHerdrWorkspaceId(): string | undefined {
  if (process.env["HERDR_ENV"] !== "1") return undefined

  // A herdr-flavoured environment without a workspace id used to throw, which
  // aborted the whole handoff before the in-process fallback could run. Treat
  // it as "not available here" and let the caller take the plain path.
  return process.env["HERDR_WORKSPACE_ID"]?.trim() || undefined
}

function getHerdrRootPaneId(stdout: string): string | undefined {
  try {
    const response = JSON.parse(stdout) as HerdrTabCreateResponse
    const paneId = response.result?.root_pane?.pane_id
    return typeof paneId === "string" && paneId.trim() ? paneId : undefined
  } catch {
    return undefined
  }
}

const HERDR_AGENT_START_ATTEMPTS = 20
const HERDR_AGENT_START_RETRY_DELAY_MS = 250

export function startHerdrAgentWithRetry(
  start: () => Promise<HerdrCommandResult>,
): Promise<void> {
  async function attemptStart(attempt: number): Promise<void> {
    const result = await start()
    if (result.code === 0) return

    const error = getCommandError(result.stdout, result.stderr)
    if (
      !error.includes("agent_pane_busy") ||
      attempt === HERDR_AGENT_START_ATTEMPTS - 1
    ) {
      throw new Error(`Could not start Pi in Herdr tab: ${error}`)
    }

    await new Promise<void>((resolve) => {
      setTimeout(resolve, HERDR_AGENT_START_RETRY_DELAY_MS)
    })
    return attemptStart(attempt + 1)
  }

  return attemptStart(0)
}

async function startHandoffInHerdr(options: {
  pi: ExtensionAPI
  ctx: ExtensionCommandContext
  handoffPath: string
  parentSession: string | undefined
  sessionName: string
  workspaceId: string
  workIdPlan?: WorkIdPlan
  fallbackBaseName: () => Promise<string>
  nextSessionFocus?: string
}): Promise<void> {
  const childSessionManager = SessionManager.create(
    options.ctx.cwd,
    undefined,
    options.parentSession
      ? { parentSession: options.parentSession }
      : undefined,
  )
  const childSessionPath = childSessionManager.getSessionFile()
  const childSessionHeader = childSessionManager.getHeader()
  if (!childSessionPath || !childSessionHeader) {
    throw new Error("Could not create a persisted handoff session")
  }
  await mkdir(childSessionManager.getSessionDir(), { recursive: true })
  await writeFile(childSessionPath, `${JSON.stringify(childSessionHeader)}\n`, {
    flag: "wx",
  })

  // Mode-on: claim the successor generation now that the child session path
  // exists (claim-after-retire bumps to the planned generation). A failed
  // claim keeps the handoff going on the derived (non-work-id) name only.
  let successorName = options.sessionName
  let workIdCommitted = false
  if (options.workIdPlan) {
    workIdCommitted = await claimWorkIdForSuccessor(options.workIdPlan, {
      sessionId: childSessionPath,
      sessionName: options.sessionName,
      cwd: options.ctx.cwd,
      startedAt: childSessionHeader.timestamp,
    })
    if (!workIdCommitted) {
      successorName = formatHandoffSessionName(await options.fallbackBaseName())
    }
  }

  const createdTab = await options.pi.exec(
    "herdr",
    [
      "tab",
      "create",
      "--workspace",
      options.workspaceId,
      "--cwd",
      options.ctx.cwd,
      "--label",
      successorName,
    ],
    { timeout: 5_000 },
  )
  if (createdTab.code !== 0) {
    throw new Error(
      `Could not create Herdr tab: ${getCommandError(createdTab.stdout, createdTab.stderr)}`,
    )
  }

  const rootPaneId = getHerdrRootPaneId(createdTab.stdout)
  if (!rootPaneId) {
    throw new Error("Could not find the new Herdr tab's root pane")
  }

  const agentName = `handoff-${randomUUID().slice(0, 8)}`
  const model = options.ctx.model!

  // SEEDARG: the seed is pi's positional initial prompt, delivered through
  // the launch argv below. The old delivery (`herdr agent prompt` right after
  // start) had its Enter swallowed while the successor TUI was still
  // initializing, so the seed sat as editor prefill — and because a prompt
  // never clears the prefill, any later prompt concatenated onto it.
  // D5fix: herdr rejects agent args containing newlines
  // (`invalid_agent_argument`), so the work-id argv seed is one line that
  // points at the handoff doc instead of the multiline seed prompt.
  const seedPrompt =
    workIdCommitted && options.workIdPlan
      ? buildWorkIdLaunchSeed({
          workIdRef: workIdRef(
            options.workIdPlan.workId,
            options.workIdPlan.generation,
          ),
          handoffPath: options.handoffPath,
        })
      : buildPlainLaunchSeed(options.handoffPath)

  await startHerdrAgentWithRetry(() =>
    options.pi.exec(
      "herdr",
      [
        "agent",
        "start",
        agentName,
        "--kind",
        "pi",
        "--pane",
        rootPaneId,
        "--",
        "--session",
        childSessionPath,
        "--name",
        successorName,
        "--provider",
        model.provider,
        "--model",
        model.id,
        // SEEDARG: final positional AGENT_ARG — pi auto-submits it as the
        // initial prompt once the TUI finishes initializing.
        seedPrompt,
      ],
      { timeout: 35_000 },
    ),
  )

  // SEEDARG: verification is warn-only. pi owns the submit now, so never
  // re-send — a second prompt would concatenate onto the delivered seed.
  const engaged = await waitForEngagement(() =>
    herdrAgentEngaged(options.pi, agentName),
  )
  if (!engaged) {
    console.error(
      `Handoff successor ${agentName} seed prompt not confirmed engaged; the successor may need a manual submit.`,
    )
  }
}

type HerdrSelfAgent = { name?: string; tabId?: string }

async function findHerdrSelfAgent(
  pi: ExtensionAPI,
  parentSession: string,
): Promise<HerdrSelfAgent | undefined> {
  const listed = await pi.exec("herdr", ["agent", "list"], { timeout: 5_000 })
  if (listed.code !== 0) return undefined
  try {
    const agents = (
      JSON.parse(listed.stdout) as {
        result?: {
          agents?: Array<{
            name?: unknown
            tab_id?: unknown
            agent_session?: { value?: unknown }
          }>
        }
      }
    )?.result?.agents
    const self = agents?.find(
      (candidate) => candidate?.agent_session?.value === parentSession,
    )
    if (!self) return undefined
    return {
      name: typeof self.name === "string" ? self.name : undefined,
      tabId: typeof self.tab_id === "string" ? self.tab_id : undefined,
    }
  } catch {
    return undefined
  }
}

async function retireParentInHerdr(options: {
  pi: ExtensionAPI
  parentSession: string
  baseSessionName: string
}): Promise<string | undefined> {
  const currentName = options.pi.getSessionName()?.trim()
  const stripped = (currentName ?? options.baseSessionName)
    .replace(HANDED_OFF_SESSION_PREFIX, "")
    .replace(HANDOFF_SESSION_PREFIX, "")
  try {
    options.pi.setSessionName(`${HANDED_OFF_SESSION_PREFIX}${stripped}`)
  } catch (error) {
    console.error("Could not mark the handed-off session name:", error)
  }

  const self = await findHerdrSelfAgent(options.pi, options.parentSession)
  if (self?.name) {
    try {
      await options.pi.exec(
        "herdr",
        [
          "agent",
          "rename",
          self.name,
          `handed-off-${self.name.replace(/^handoff-/, "")}`,
        ],
        { timeout: 5_000 },
      )
    } catch (error) {
      console.error("Could not rename the handed-off agent:", error)
    }
  }
  return self?.tabId
}

export type InflightRun = {
  runId: string
  mode: string
  state: string
  startedAt: number
  lastActivityAt: number
  agentName?: string
}

export class SubagentRunsUnreadableError extends Error {
  readonly artifactsDir: string

  constructor(artifactsDir: string) {
    super("Subagent run state unreadable")
    this.name = "SubagentRunsUnreadableError"
    this.artifactsDir = artifactsDir
  }
}

const SUBAGENT_RUNS_DIR_NAME = "async-subagent-runs"
const ACTIVE_SUBAGENT_RUN_STATES = new Set(["queued", "running"])
const SUBAGENT_RUN_STATUS_REREAD_DELAY_MS = 50
const AGENT_NAME_KEYS = [
  "agentName",
  "agentDisplayName",
  "agent",
  "name",
] as const

function resolveSubagentRunsRoot(): string {
  const envRoot = process.env["PI_SUBAGENTS_TEMP_ROOT"]
  if (envRoot) return join(envRoot, SUBAGENT_RUNS_DIR_NAME)
  return join(
    tmpdir(),
    `pi-subagents-uid-${process.getuid?.() ?? 0}`,
    SUBAGENT_RUNS_DIR_NAME,
  )
}

function sessionArtifactsDir(sessionFilePath: string | undefined): string {
  if (!sessionFilePath) {
    return "~/.pi/agent/sessions/<project>/subagent-artifacts/"
  }
  return join(dirname(sessionFilePath), "subagent-artifacts")
}

async function readSubagentRunStatus(
  statusPath: string,
): Promise<Record<string, unknown> | undefined> {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    let raw: string
    try {
      raw = await readFile(statusPath, "utf8")
    } catch {
      // Retention deletes runs between listing and read.
      return undefined
    }
    try {
      return JSON.parse(raw) as Record<string, unknown>
    } catch {
      // Atomic writes rename into place; a torn read is retried once.
      if (attempt === 2) return undefined
    }
    await delay(SUBAGENT_RUN_STATUS_REREAD_DELAY_MS)
  }
  return undefined
}

function readAgentName(record: Record<string, unknown>): string | undefined {
  for (const key of AGENT_NAME_KEYS) {
    const value = record[key]
    if (typeof value === "string" && value.trim()) return value.trim()
  }
  return undefined
}

/**
 * Collects background subagent runs that pi-subagents records as still active
 * (state `queued` or `running`), scoped to `sessionFilePath` when provided; a
 * session-scoped empty result is returned even when other sessions have active
 * runs. Individual unreadable runs are skipped; throws
 * {@link SubagentRunsUnreadableError} when the runs root itself cannot be
 * listed — render the recovery hint from `error.artifactsDir`.
 */
export async function collectInflightRuns(
  sessionFilePath: string | undefined,
): Promise<InflightRun[]> {
  const runsRoot = resolveSubagentRunsRoot()
  let dirents: Dirent[]
  try {
    dirents = await readdir(runsRoot, { withFileTypes: true })
  } catch {
    throw new SubagentRunsUnreadableError(sessionArtifactsDir(sessionFilePath))
  }

  const runs: InflightRun[] = []
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue
    const record = await readSubagentRunStatus(
      join(runsRoot, dirent.name, "status.json"),
    )
    if (!record) continue
    const { state, mode, startedAt, lastActivityAt } = record
    if (
      typeof state !== "string" ||
      !ACTIVE_SUBAGENT_RUN_STATES.has(state) ||
      typeof mode !== "string" ||
      typeof startedAt !== "number" ||
      typeof lastActivityAt !== "number"
    ) {
      continue
    }
    if (
      sessionFilePath !== undefined &&
      record["sessionId"] !== sessionFilePath
    ) {
      continue
    }
    const agentName = readAgentName(record)
    runs.push({
      runId: typeof record["runId"] === "string" ? record["runId"] : dirent.name,
      mode,
      state,
      startedAt,
      lastActivityAt,
      ...(agentName ? { agentName } : {}),
    })
  }

  return runs.sort((a, b) => a.startedAt - b.startedAt)
}

function formatInflightRun(run: InflightRun): string {
  const agentName = run.agentName ? ` | ${run.agentName}` : ""
  return [
    `- ${run.runId} | ${run.mode} | ${run.state} | started ${new Date(run.startedAt).toISOString()} | last activity ${new Date(run.lastActivityAt).toISOString()}${agentName}`,
    `  recovery: reply to the supervisor request first, then wait with bg_wait({ id: "${run.runId}" }); do not resume or launch a replacement while any child remains detached.`,
  ].join("\n")
}

async function buildInflightRunsSection(
  sessionFilePath: string | undefined,
): Promise<string> {
  let body: string
  try {
    const runs = await collectInflightRuns(sessionFilePath)
    body =
      runs.length === 0
        ? "None at handoff time."
        : runs.map(formatInflightRun).join("\n")
  } catch (error) {
    if (!(error instanceof SubagentRunsUnreadableError)) throw error
    body = `Subagent run state unreadable — check parent session artifacts at ${error.artifactsDir}.`
  }
  return ["## In-flight subagent runs", "", body].join("\n")
}

/**
 * Mechanical recall floor (E3): the successor always gets a ready scoped
 * `session_query` against the predecessor transcript plus a grep fallback,
 * independent of what the generation produced.
 */
export function buildRecallBlock(parentSession: string | undefined): string {
  const transcript = parentSession ?? "not available"
  return [
    "## Recall",
    "",
    `- Transcript: \`${transcript}\``,
    "- Recall: run `session_query` on that file with question 'last user instructions, open questions, decisions reached, and research findings' (session_query serializes the full transcript — this one scoped question is the cheap path; open-ended re-reads are not).",
    "- Fallback: `grep -n` the transcript for keywords if `session_query` is unavailable.",
  ].join("\n")
}

/**
 * `## Next session focus` body on a degraded generation: points at the brief
 * the `# Handoff:` block carries, and never repeats it. Also lands in the
 * work-id seed prompt via extractNextSessionFocus, so it must read as a
 * pointer there too.
 */
const DEGRADED_NEXT_SESSION_FOCUS =
  "The predecessor's brief is the `# Handoff:` block at the top of this document; generation failed, so it is not repeated here."

export function buildDocumentWithMetadata(options: {
  generated: string
  focus: string
  handoffSkillPath: string
  parentSession: string | undefined
  reason: HandoffReason
  inflightRunsSection?: string
  /**
   * Degraded generation: `generated` is the mechanical skeleton and the focus
   * brief is the only synthesized content in the document. The `# Handoff:`
   * block carries it once; `## Next session focus` points at that block
   * instead of printing the brief a second time.
   */
  degraded?: boolean
}): string {
  const previousSession = options.parentSession
    ? [
        "## Previous session",
        "",
        `- Session file: \`${options.parentSession}\``,
        `- Handoff reason: ${options.reason}`,
      ].join("\n")
    : [
        "## Previous session",
        "",
        "- No persisted previous session file was available.",
        `- Handoff reason: ${options.reason}`,
      ].join("\n")

  return [
    `# Handoff: ${options.focus}`,
    "",
    "## Next session focus",
    "",
    options.degraded ? DEGRADED_NEXT_SESSION_FOCUS : options.focus,
    "",
    previousSession,
    "",
    buildRecallBlock(options.parentSession),
    "",
    "## Handoff policy",
    "",
    "- Skill: `handoff`",
    `- Source: \`${options.handoffSkillPath}\``,
    "",
    ...(options.inflightRunsSection ? [options.inflightRunsSection, ""] : []),
    options.generated.trim(),
    "",
  ].join("\n")
}

export const LARGE_CONVERSATION_CHARS = 20_000
export const DEGRADED_BODY_MIN_CHARS = 400
const TAIL_WINDOW_MESSAGES = 40

/**
 * Policy-independent generation gate (E4): a body is degraded when it is
 * empty, when the model did not end its own turn (length/error/toolUse/...),
 * or when a large conversation produced a tiny body. Small conversations are
 * exempt from the size floor — a short session legitimately yields a short
 * handoff.
 */
export function isDegradedGeneration(
  text: string | null,
  stopReason: string,
  conversationChars: number,
): boolean {
  if (text === null || text.trim() === "") return true
  if (stopReason !== "stop" && stopReason !== "end_turn") return true
  if (
    conversationChars > LARGE_CONVERSATION_CHARS &&
    text.trim().length < DEGRADED_BODY_MIN_CHARS
  ) {
    return true
  }
  return false
}

/**
 * Mechanical fallback body (E4): written when both the full generation and
 * the tail-window retry are degraded. It carries no synthesized claims —
 * only the two moves a successor can make without them.
 */
export function buildFallbackBody(reason: string): string {
  return [
    "## GENERATION DEGRADED",
    "",
    `Generation failed (stop reason: ${reason}). Everything below this banner is a mechanical skeleton, not a synthesized handoff.`,
    "",
    "## Verify first",
    "",
    "- `git status` and `git log --oneline -10` in every repository this work touched — the repo paths are not recorded here, so check each one you know about.",
    "- Check the task board and any CI/pipeline state the work relied on.",
    "",
    "## Next steps",
    "",
    "1. Run the recall query in the Recall block above on the predecessor transcript.",
    "2. Re-derive the working state from the predecessor transcript.",
  ].join("\n")
}

export interface GenerationOutcome {
  /** Null only when the request was aborted. */
  text: string | null
  stopReason: string
  conversationChars: number
  error?: string
}

function buildGenerationUserMessage(options: {
  handoffSkill: HandoffSkill
  focus: string
  parentSession: string | undefined
  conversationText: string
  tailWindow: boolean
}): Message {
  return {
    role: "user",
    content: [
      {
        type: "text",
        text: [
          "## Handoff Skill Instructions",
          "",
          options.handoffSkill.instructions,
          "",
          "## Session Metadata",
          "",
          `- Previous session file: ${options.parentSession ?? "not available"}`,
          `- Handoff skill path: ${options.handoffSkill.path}`,
          "",
          "## Next Session Focus",
          "",
          options.focus,
          "",
          ...(options.tailWindow
            ? [
                "Note: earlier history omitted; the predecessor transcript path is in the metadata above. Recover anything missing from it via the Recall block, not from this prompt.",
                "",
              ]
            : []),
          "## Conversation History",
          "",
          options.conversationText,
        ].join("\n"),
      },
    ],
    timestamp: Date.now(),
  }
}

async function generateHandoffDocument(options: {
  ctx: ExtensionCommandContext
  handoffSkill: HandoffSkill
  messages: AgentMessage[]
  focus: string
  parentSession: string | undefined
  /** Retry mode: serialize only the last ~40 messages, not the full conversation. */
  tailWindow?: boolean
  signal?: AbortSignal
}): Promise<GenerationOutcome> {
  const model = options.ctx.model
  if (!model) throw new Error("No model selected")

  const fullConversationText = serializeConversation(
    convertToLlm(options.messages),
  )
  const conversationText = options.tailWindow
    ? serializeConversation(
        convertToLlm(options.messages.slice(-TAIL_WINDOW_MESSAGES)),
      )
    : fullConversationText
  const userMessage = buildGenerationUserMessage({
    handoffSkill: options.handoffSkill,
    focus: options.focus,
    parentSession: options.parentSession,
    conversationText,
    tailWindow: options.tailWindow === true,
  })

  const { text, stopReason } = await completeText(
    options.ctx,
    model,
    HANDOFF_SYSTEM_PROMPT,
    userMessage,
    options.signal,
  )
  return { text, stopReason, conversationChars: fullConversationText.length }
}

const DEFAULT_HANDOFF_FOCUS = "continue the current work"
const HANDOFF_REQUEST_RE = /(^|\s)-handoff(?=\s|$)/

function getHandoffFocus(text: string): string | undefined {
  if (!HANDOFF_REQUEST_RE.test(text)) return undefined
  return text.replace(HANDOFF_REQUEST_RE, " ").trim() || DEFAULT_HANDOFF_FOCUS
}

export interface ParsedHandoffArgs {
  reason: HandoffReason
  workId?: string
  focus: string
}

/**
 * Bridge command arguments: `--reason=<budget|voluntary>` and
 * `--work-id=<id>` in either order, each only at the start of the remaining
 * string; the rest is the focus (the default when empty).
 */
export function parseHandoffArgs(args: string): ParsedHandoffArgs {
  let rest = args
  let reason: HandoffReason = "voluntary"
  let workId: string | undefined
  for (;;) {
    const reasonMatch = HANDOFF_REASON_ARG_RE.exec(rest)
    if (reasonMatch) {
      reason = reasonMatch[1] as HandoffReason
      rest = rest.slice(reasonMatch[0].length)
      continue
    }
    const workIdMatch = HANDOFF_WORK_ID_ARG_RE.exec(rest)
    if (workIdMatch) {
      workId = workIdMatch[1]
      rest = rest.slice(workIdMatch[0].length)
      continue
    }
    break
  }
  const focus = rest.trim() || DEFAULT_HANDOFF_FOCUS
  return workId === undefined ? { reason, focus } : { reason, workId, focus }
}

export async function runHandoff(
  pi: ExtensionAPI,
  ctx: ExtensionCommandContext,
  focus: string,
  reason: HandoffReason = "voluntary",
  workId?: string,
): Promise<void> {
  if (!ctx.model) {
    ctx.ui.notify("No model selected.", "error")
    return
  }

  const discoveredSkill = await loadHandoffSkill(pi)
  if (!discoveredSkill) {
    ctx.ui.notify(
      "No `handoff` skill found — using the built-in handoff policy.",
      "warning",
    )
  }
  const handoffSkill = discoveredSkill ?? BUILT_IN_HANDOFF_SKILL

  const messages = ctx.sessionManager
    .buildContextEntries()
    .flatMap(sessionEntryToContextMessages)
  if (messages.length === 0) {
    ctx.ui.notify("No conversation to hand off.", "error")
    return
  }

  const parentSession = ctx.sessionManager.getSessionFile() ?? undefined
  const outcome = await ctx.ui.custom<GenerationOutcome | null>(
    (tui, theme, _kb, done) => {
      const model = ctx.model
      const modelLabel = model
        ? `${model.provider}/${"id" in model ? model.id : "selected"}`
        : "selected model"
      const loader = new BorderedLoader(
        tui,
        theme,
        `Generating handoff with ${modelLabel}...`,
      )
      loader.onAbort = () => done(null)

      const generate = (tailWindow: boolean) =>
        generateHandoffDocument({
          ctx,
          handoffSkill,
          messages,
          focus,
          parentSession,
          ...(tailWindow ? { tailWindow: true } : {}),
          signal: loader.signal,
        })

      generate(false)
        // One bounded retry on a tail window only (E4/H-9): re-billing the
        // full serialized conversation under budget exhaustion is the exact
        // failure mode being repaired, so the retry never sees it.
        .then(async (first) => {
          if (
            first.text === null ||
            !isDegradedGeneration(
              first.text,
              first.stopReason,
              first.conversationChars,
            )
          ) {
            return first
          }
          return generate(true)
        })
        .then(done)
        .catch((error) => {
          console.error("Handoff generation failed:", error)
          done({
            text: null,
            stopReason: "error",
            conversationChars: 0,
            error: error instanceof Error ? error.message : String(error),
          })
        })

      return loader
    },
  )

  if (outcome === null) {
    ctx.ui.notify("Handoff session cancelled.", "warning")
    return
  }
  if (outcome.error) {
    ctx.ui.notify(outcome.error, "error")
    return
  }
  if (outcome.text === null) {
    ctx.ui.notify("Handoff session cancelled.", "warning")
    return
  }
  const degraded = isDegradedGeneration(
    outcome.text,
    outcome.stopReason,
    outcome.conversationChars,
  )
  const generated = degraded ? buildFallbackBody(outcome.stopReason) : outcome.text

  // Mode-on work-id plan (PI_WORKID_MODE). Unset mode keeps this block inert
  // and every downstream path byte-identical to the pre-workid behavior.
  let workIdPlan: WorkIdPlan | undefined
  if (isWorkIdModeEnabled()) {
    workIdPlan = await planWorkIdHandoff({ parentSession, focus, workId })
  }
  const fallbackBaseName = () => resolveHandoffBaseName(pi, ctx, messages, focus)

  let baseSessionName: string
  let handoffPath: string
  if (!workIdPlan) {
    baseSessionName = await fallbackBaseName()
    handoffPath = await nextHandoffPath(baseSessionName)
  } else {
    baseSessionName = workIdRef(workIdPlan.workId, workIdPlan.generation)
    handoffPath = await nextHandoffPath(
      `${workIdPlan.workId}-g${workIdPlan.generation}`,
    )
    if (workIdPlan.inherited) {
      try {
        await workIdPlan.store.retire(workIdPlan.workId, reason, {
          handoffDoc: handoffPath,
        })
      } catch (error) {
        console.error(
          `work-id retire failed for "${workIdPlan.workId}"; continuing with derived naming:`,
          error,
        )
        workIdPlan = undefined
        baseSessionName = await fallbackBaseName()
        handoffPath = await nextHandoffPath(baseSessionName)
      }
    }
  }
  const sessionName = formatHandoffSessionName(baseSessionName)
  const inflightRunsSection =
    reason === "budget"
      ? await buildInflightRunsSection(parentSession)
      : undefined
  const document = buildDocumentWithMetadata({
    generated,
    focus,
    handoffSkillPath: handoffSkill.path,
    parentSession,
    reason,
    inflightRunsSection,
    degraded,
  })
  await writeFile(handoffPath, document, "utf8")
  const nextSessionFocus = extractNextSessionFocus(document) ?? focus

  const backend = resolveHandoffBackend()
  const herdrWorkspaceId =
    backend === "in-process" ? undefined : getHerdrWorkspaceId()
  if (backend === "tab" && !herdrWorkspaceId) {
    ctx.ui.notify(
      "PI_HANDOFF_BACKEND=tab requested but no herdr workspace was detected — opening the successor session in-process instead.",
      "warning",
    )
  }
  if (herdrWorkspaceId) {
    await startHandoffInHerdr({
      pi,
      ctx,
      handoffPath,
      parentSession,
      sessionName,
      workspaceId: herdrWorkspaceId,
      ...(workIdPlan ? { workIdPlan } : {}),
      fallbackBaseName,
      nextSessionFocus,
    })
    const tabId = parentSession
      ? await retireParentInHerdr({ pi, parentSession, baseSessionName })
      : undefined
    if (reason === "budget" && process.env["PI_HANDOFF_KEEP_TAB"] !== "1") {
      ctx.ui.notify(
        `Handoff opened in a new Herdr tab: ${handoffPath}. Budget wrap-up: this tab closes shortly.`,
        "info",
      )
      await delay(HANDOFF_TAB_CLOSE_DELAY_MS)
      if (tabId) {
        try {
          await pi.exec("herdr", ["tab", "close", tabId], { timeout: 5_000 })
        } catch (error) {
          console.error("Could not close the handed-off tab:", error)
        }
      }
      return
    }
    ctx.ui.notify(
      `Handoff opened in a new Herdr tab: ${handoffPath}. This tab is marked [handed-off].`,
      "info",
    )
    return
  }

  let workIdCommitted = false
  await ctx.newSession({
    ...(parentSession ? { parentSession } : {}),
    setup: async (sessionManager) => {
      let name = sessionName
      if (workIdPlan) {
        workIdCommitted = await claimWorkIdForSuccessor(workIdPlan, {
          sessionId: sessionManager.getSessionFile() ?? "",
          sessionName,
          cwd: ctx.cwd,
          startedAt: new Date().toISOString(),
        })
        if (!workIdCommitted) {
          name = formatHandoffSessionName(await fallbackBaseName())
        }
      }
      sessionManager.appendSessionInfo(name)
    },
    withSession: async (newCtx) => {
      newCtx.ui.notify(`Handoff written: ${handoffPath}`, "info")
      await newCtx.sendUserMessage(
        workIdCommitted && workIdPlan
          ? buildWorkIdSeedPrompt({
              handoffPath,
              workId: workIdPlan.workId,
              generation: workIdPlan.generation,
              focus: nextSessionFocus,
              rosterLines: buildWorkIdRosterLines(
                workIdPlan.store.list(),
                ctx.cwd,
              ),
            })
          : buildNewSessionPrompt(handoffPath),
      )
    },
  })
}

export default function (pi: ExtensionAPI): void {
  pi.registerCommand(HANDOFF_BRIDGE_COMMAND, {
    description: "Internal handoff bridge; use the -handoff marker instead.",
    handler: async (args, ctx) => {
      const { reason, workId, focus } = parseHandoffArgs(args)
      try {
        await runHandoff(pi, ctx, focus, reason, workId)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error("Handoff session failed:", error)
        ctx.ui.notify(message, "error")
      }
    },
  })

  pi.on("input", (event, ctx) => {
    if (event.source === "extension" || ctx.mode !== "tui") {
      return { action: "continue" }
    }

    const focus = getHandoffFocus(event.text)
    if (focus === undefined) return { action: "continue" }

    pi.sendUserMessage(`/${HANDOFF_BRIDGE_COMMAND} ${focus}`, {
      expandPromptTemplates: true,
    })
    return { action: "handled" }
  })
}

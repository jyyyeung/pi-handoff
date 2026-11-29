import { SEED_RECALL_RULE } from "./launch-seed.ts"
import {
  WORK_ID_RE,
  WorkIdStore,
  type SessionInfo,
  type WorkIdEntry,
} from "pi-workid/src/store.ts"

/**
 * Work-ID identity for handoffs, gated by PI_WORKID_MODE. Unset or an explicit
 * off value keeps pi-handoff's pre-workid behavior; any other value activates
 * registry-backed identity. All registry access goes through the pi-workid
 * package; PI_WORKID_HOME is honored by that package's store.
 */

export const WORK_ID_FALLBACK_SLUG = "handoff-session"
const WORK_ID_MAX_CHARS = 40
const WORK_ID_MODE_OFF_VALUES = new Set(["", "0", "false", "off", "no"])

/** Cap at the registry limit and trim the dash the cap can leave behind. */
function capSlug(slug: string): string {
  return slug.slice(0, WORK_ID_MAX_CHARS).replace(/-+$/u, "")
}

/** The capped slug, or the fallback when it is not registry-valid. */
function validSlugOrFallback(slug: string): string {
  const capped = capSlug(slug)
  return WORK_ID_RE.test(capped) ? capped : WORK_ID_FALLBACK_SLUG
}

/** True when PI_WORKID_MODE enables work-id identity for this handoff. */
export function isWorkIdModeEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const value = env["PI_WORKID_MODE"]?.trim().toLowerCase()
  return value !== undefined && !WORK_ID_MODE_OFF_VALUES.has(value)
}

/**
 * Normalize a caller-supplied work-id: trim, lowercase, `[_\s/]+` → `-`,
 * drop every other non-slug char, collapse and trim dashes, cap at 40.
 * Null when the result is not registry-valid (too short, no slug chars left).
 */
export function normalizeWorkId(input: string): string | null {
  const slug = capSlug(
    input
      .trim()
      .toLowerCase()
      .replace(/[_\s/]+/gu, "-")
      .replace(/[^a-z0-9-]/gu, "")
      .replace(/-+/gu, "-")
      .replace(/^-+|-+$/gu, ""),
  )
  return WORK_ID_RE.test(slug) ? slug : null
}

const PARENTHETICAL_RE = /\([^)]*\)/gu

// Role openers name the predecessor, not the work; stripped while one matches.
const ROLE_OPENER_RES = [
  /^\s*you are (?:the |a )?(?:successor|heir|continuation) of (?:agent |session )?[\w.-]+(?:\s+(?:in|of|for)\s+[\w./~-]+)?[\s,.;:]*/u,
  /^\s*[\w.-]+ successor (?:in|of|for) [\w./-]+[\s,.;:]*/u,
]
const LEAD_VERB_RE =
  /^\s*(?:continue|finish|wrap up|close out|pick up|resume|take over|carry on)\b(?:\s+(?:working|work|on|the|this|with))*[\s,.;:]*/u

interface IdTokenMatcher {
  re: RegExp
  prefix: (match: RegExpExecArray) => string
}

// Id tokens are lifted out of the body; the first (by position) is the prefix.
// Regexes run over lowercased text only.
const ID_TOKEN_MATCHERS: readonly IdTokenMatcher[] = [
  {
    re: /\bspecs?\/(?:\d{8}-\d{6}-)?([a-z0-9][a-z0-9-]*)\/?/gu,
    prefix: (match) => `spec-${match[1]}`,
  },
  {
    re: /\bspec\b[:\s/-]*(?:(\d{8}-\d{6})(?:[-\s/]+([a-z][a-z0-9-]*))?|([a-z][a-z0-9-]*))/gu,
    // Slug after the timestamp wins, then a bare slug, then the timestamp.
    prefix: (match) => `spec-${match[2] ?? match[3] ?? match[1]}`,
  },
  { re: /\badr[-\s]?(\d{1,5})\b/gu, prefix: (match) => `adr-${match[1]}` },
  {
    re: /\b(issue|epic|mr)[-\s:#]*(\d{1,7})\b/gu,
    prefix: (match) => `${match[1]}-${match[2]}`,
  },
  {
    re: /(?<![\w!#])[#!](\d{1,7})\b/gu,
    prefix: (match) => `${match[0].startsWith("!") ? "mr" : "issue"}-${match[1]}`,
  },
  { re: /\bbd-([a-z0-9]{2,12})\b/gu, prefix: (match) => `bd-${match[1]}` },
]

interface IdToken {
  index: number
  end: number
  prefix: string
}

/** Id tokens in position order; one overlapping an earlier match is dropped. */
function findIdTokens(text: string): IdToken[] {
  const found: Array<IdToken & { order: number }> = []
  ID_TOKEN_MATCHERS.forEach((matcher, order) => {
    for (const match of text.matchAll(matcher.re)) {
      found.push({
        index: match.index,
        end: match.index + match[0].length,
        prefix: matcher.prefix(match),
        order,
      })
    }
  })
  found.sort((a, b) => a.index - b.index || b.end - a.end || a.order - b.order)
  const tokens: IdToken[] = []
  let cursor = 0
  for (const token of found) {
    if (token.index < cursor) continue
    tokens.push(token)
    cursor = token.end
  }
  return tokens
}

/**
 * Derive a registry-valid `<id>-<task>` slug from free text. Role openers,
 * parentheticals and lead verbs are dropped first; the first id token
 * (spec/adr/issue/epic/mr/#n/!n/bd-) becomes the prefix and every id token
 * is removed from the body. Bare numbers are never promoted to ids. Falls
 * back on any mismatch.
 */
export function deriveWorkIdSlug(focus: string): string {
  let text = focus.toLowerCase().replace(PARENTHETICAL_RE, " ")
  let opener = ROLE_OPENER_RES.find((re) => re.test(text))
  while (opener) {
    text = text.replace(opener, "")
    opener = ROLE_OPENER_RES.find((re) => re.test(text))
  }
  text = text.replace(LEAD_VERB_RE, "")

  const tokens = findIdTokens(text)
  const prefix = tokens[0]?.prefix
  let body = ""
  let cursor = 0
  for (const token of tokens) {
    body += text.slice(cursor, token.index)
    cursor = token.end
  }
  body += text.slice(cursor)

  body = body
    .trim()
    .replace(/^(?:the|a|an)\b/u, "")
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "")

  return validSlugOrFallback(
    prefix && body ? `${prefix}-${body}` : (prefix ?? body),
  )
}

/** Addressable ref form: `<workId>#g<generation>`. */
export function workIdRef(workId: string, generation: number): string {
  return `${workId}#g${generation}`
}

/** Most recently updated active entry owned by `sessionId`, if any. */
export function findActiveOwnedEntry(
  store: WorkIdStore,
  sessionId: string,
): WorkIdEntry | undefined {
  const owned = store
    .list()
    .filter(
      (entry) =>
        entry.status === "active" && entry.current?.sessionId === sessionId,
    )
  owned.sort((a, b) => {
    const byUpdate = Date.parse(b.updatedAt) - Date.parse(a.updatedAt)
    if (byUpdate !== 0) return byUpdate
    return a.workId < b.workId ? -1 : 1
  })
  return owned[0]
}

export interface WorkIdPlan {
  store: WorkIdStore
  workId: string
  generation: number
  /** True when the workId was inherited from the parent session's entry. */
  inherited: boolean
  /** True when the inherited entry was renamed to the explicit workId. */
  renamed: boolean
}

/**
 * Plan the successor's work-id: inherit the parent session's active workId
 * (generation + 1) or derive a fresh slug at generation 1. Not read-only: an
 * explicit `workId` that differs from the parent entry's key renames that
 * entry in place (status/generation/lineage/current/taskRef preserved) so
 * the successor inherits under the new key; a taken or invalid target keeps
 * the inherited id. Registry read failures return undefined so the caller
 * falls back to derived naming.
 */
export async function planWorkIdHandoff(options: {
  parentSession?: string
  focus: string
  workId?: string
}): Promise<WorkIdPlan | undefined> {
  const explicit = options.workId ? normalizeWorkId(options.workId) : null
  if (options.workId && explicit === null) {
    console.error(
      `Invalid work-id ${JSON.stringify(options.workId)}; ignoring it and deriving the work-id from the focus instead.`,
    )
  }
  try {
    const store = await WorkIdStore.open()
    const parentEntry = options.parentSession
      ? findActiveOwnedEntry(store, options.parentSession)
      : undefined
    if (parentEntry?.current) {
      const inherited: WorkIdPlan = {
        store,
        workId: parentEntry.workId,
        generation: parentEntry.generation + 1,
        inherited: true,
        renamed: false,
      }
      if (!explicit || explicit === parentEntry.workId) return inherited
      if (store.get(explicit)) {
        console.error(
          `work-id "${explicit}" is already registered; keeping the inherited "${parentEntry.workId}".`,
        )
        return inherited
      }
      try {
        await store.rename(parentEntry.workId, explicit)
      } catch (error) {
        console.error(
          `work-id rename "${parentEntry.workId}" -> "${explicit}" failed; keeping the inherited id:`,
          error,
        )
        return inherited
      }
      return { ...inherited, workId: explicit, renamed: true }
    }
    return {
      store,
      workId: explicit ?? deriveWorkIdSlug(options.focus),
      generation: 1,
      inherited: false,
      renamed: false,
    }
  } catch (error) {
    console.error("work-id registry unavailable; continuing with derived naming:", error)
    return undefined
  }
}

/** Best-effort successor claim; false means continue without registry identity. */
export async function claimWorkIdForSuccessor(
  plan: WorkIdPlan,
  session: SessionInfo,
): Promise<boolean> {
  try {
    await plan.store.claim(plan.workId, session, null)
    return true
  } catch (error) {
    console.error(
      `work-id claim failed for "${workIdRef(plan.workId, plan.generation)}"; continuing with derived naming:`,
      error,
    )
    return false
  }
}

/** Roster lines for active entries owned in `cwd`: `workId#gN — sessionName`. */
export function buildWorkIdRosterLines(
  entries: readonly WorkIdEntry[],
  cwd: string,
): string[] {
  return entries
    .filter(
      (entry) => entry.status === "active" && entry.current?.cwd === cwd,
    )
    .sort((a, b) => (a.workId < b.workId ? -1 : 1))
    .map((entry) => {
      const owner = entry.current?.sessionName ?? ""
      return `${workIdRef(entry.workId, entry.generation)} — ${owner}`
    })
}

/** Body of the handoff document's `## Next session focus` section, if present. */
export function extractNextSessionFocus(document: string): string | undefined {
  const lines = document.split("\n")
  const start = lines.findIndex(
    (line) => line.trim() === "## Next session focus",
  )
  if (start === -1) return undefined
  const body: string[] = []
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith("## ")) break
    body.push(line)
  }
  const text = body.join("\n").trim()
  return text || undefined
}

export const MAX_SEED_PROMPT_CHARS = 2048
const MAX_FOCUS_CHARS = 400
const MAX_ROSTER_LINES = 10

export interface WorkIdSeedPromptInput {
  handoffPath: string
  workId: string
  generation: number
  focus?: string
  rosterLines?: readonly string[]
}

/**
 * Mode-on successor seed prompt: ownership first, doc path, recall rule,
 * focus, roster. The recall rule sits before focus/roster and is never the
 * section the 2048-char cap trims — focus and roster shrink instead.
 */
export function buildWorkIdSeedPrompt(input: WorkIdSeedPromptInput): string {
  const head = [
    `You own workid ${workIdRef(input.workId, input.generation)} — peers address you by that id.`,
    `Continue from this handoff:\n${input.handoffPath}`,
    SEED_RECALL_RULE,
  ].join("\n\n")

  const sections: string[] = []
  let remaining = MAX_SEED_PROMPT_CHARS - head.length

  const append = (section: string): void => {
    const cost = section.length + (sections.length === 0 ? 0 : 2)
    if (cost > remaining) return
    sections.push(section)
    remaining -= cost
  }

  const focus = input.focus?.trim().slice(0, MAX_FOCUS_CHARS).trim()
  if (focus) {
    const label = "Next session focus:\n"
    const room = remaining - (sections.length === 0 ? 0 : 2) - label.length
    if (room > 0) {
      const clipped = focus.slice(0, room).trim()
      if (clipped) append(label + clipped)
    }
  }

  const rosterLines = input.rosterLines?.slice(0, MAX_ROSTER_LINES) ?? []
  if (rosterLines.length > 0) {
    const label = "Live roster (active work in this directory):\n"
    const room = remaining - (sections.length === 0 ? 0 : 2) - label.length
    if (room > 0) {
      const kept: string[] = []
      let used = 0
      for (const line of rosterLines) {
        const cost = line.length + (kept.length === 0 ? 0 : 1)
        if (used + cost > room) break
        kept.push(line)
        used += cost
      }
      if (kept.length > 0) append(label + kept.join("\n"))
    }
  }

  append("Read the handoff, load any suggested skills, then continue the work.")

  const tail = sections.join("\n\n")
  return tail ? `${head}\n\n${tail}` : head
}

export interface WorkIdLaunchSeedInput {
  workIdRef: string
  handoffPath: string
}

/**
 * One-line successor seed for the `herdr agent start` argv. herdr rejects any
 * agent argument containing a newline (`invalid_agent_argument`), and double
 * quotes complicate shell encoding, so the argv seed carries neither; the
 * full handoff content lives in the handoff document the seed points at.
 */
export function buildWorkIdLaunchSeed(input: WorkIdLaunchSeedInput): string {
  return [
    `You own workid ${input.workIdRef}. Read ${input.handoffPath} and continue from it.`,
    "If the handoff mentions open user threads or your context feels thin, run the session_query recall from its Recall block before starting work.",
  ].join(" ")
}

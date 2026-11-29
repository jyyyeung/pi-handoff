import assert from "node:assert/strict"
import { chmod, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createJiti } from "jiti"
import { WorkIdStore } from "pi-workid/src/store.ts"
import {
  buildWorkIdRosterLines,
  buildWorkIdSeedPrompt,
  deriveWorkIdSlug,
  extractNextSessionFocus,
  isWorkIdModeEnabled,
  MAX_SEED_PROMPT_CHARS,
  planWorkIdHandoff,
  WORK_ID_FALLBACK_SLUG,
} from "../src/workid.ts"

// Work-ID identity tests. Registry tests point PI_WORKID_HOME at a mkdtemp
// home so the real ~/.pi/agent/workid is never touched; runHandoff and
// parseHandoffArgs are loaded through jiti because src/index.ts uses .js
// specifiers for intra-package imports (the same loader pi uses).

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
})

type RunHandoff = (
  pi: unknown,
  ctx: unknown,
  focus: string,
  reason?: string,
  workId?: string,
) => Promise<void>

interface ParsedHandoffArgs {
  reason: string
  workId?: string
  focus: string
}

interface HandoffModule {
  runHandoff: RunHandoff
  parseHandoffArgs: (args: string) => ParsedHandoffArgs
}

async function loadHandoffModule(): Promise<HandoffModule> {
  const mod = (await jiti.import(join(root, "src", "index.ts"))) as HandoffModule
  assert.equal(typeof mod.runHandoff, "function")
  assert.equal(typeof mod.parseHandoffArgs, "function")
  return mod
}

async function loadRunHandoff(): Promise<RunHandoff> {
  return (await loadHandoffModule()).runHandoff
}

interface Recording {
  sessionName?: string
  prompt?: string
}

function makeHarness(options: { cwd: string; parentSessionFile?: string }) {
  const recorded: Recording = {}
  const childSessionFile = join(options.cwd, "child-session.jsonl")

  const childSessionManager = {
    getSessionFile: () => childSessionFile,
    appendSessionInfo: (name: string) => {
      recorded.sessionName = name
      return "info-1"
    },
  }
  const childCtx = {
    ui: { notify: () => {} },
    sendUserMessage: async (text: string) => {
      recorded.prompt = text
    },
  }
  const ctx = {
    cwd: options.cwd,
    model: { provider: "test-provider", id: "test-model" },
    sessionManager: {
      buildContextEntries: () => [
        {
          type: "message" as const,
          id: "entry-1",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: {
            role: "user" as const,
            content: [{ type: "text" as const, text: "ship the checkout fix" }],
            timestamp: Date.now(),
          },
        },
      ],
      getSessionFile: () => options.parentSessionFile,
    },
    ui: {
      notify: () => {},
      custom: async () => ({
        text: "Generated handoff body.",
        stopReason: "stop",
        conversationChars: 1_000,
      }),
    },
    newSession: async (options: {
      setup?: (sessionManager: unknown) => Promise<void>
      withSession?: (ctx: unknown) => Promise<void>
    }) => {
      await options.setup?.(childSessionManager)
      await options.withSession?.(childCtx)
      return { cancelled: false }
    },
  }
  const pi = {
    getCommands: () => [],
    getSessionName: () => undefined,
    setSessionName: () => undefined,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  }
  return { ctx, pi, recorded, childSessionFile }
}

function clearWorkIdEnv(): void {
  delete process.env["PI_WORKID_MODE"]
  delete process.env["PI_WORKID_HOME"]
}

/** Force the in-process backend regardless of the host herdr environment. */
function forceInProcessBackend(t: { after: (fn: () => void) => void }): void {
  const saved = {
    HERDR_ENV: process.env["HERDR_ENV"],
    HERDR_WORKSPACE_ID: process.env["HERDR_WORKSPACE_ID"],
  }
  delete process.env["HERDR_ENV"]
  delete process.env["HERDR_WORKSPACE_ID"]
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  })
}

/** Collect console.error lines (Errors reduced to their message) for assertions. */
function captureConsoleError(t: { after: (fn: () => void) => void }): string[] {
  const lines: string[] = []
  const original = console.error
  console.error = (...args: unknown[]) => {
    lines.push(
      args.map((arg) => (arg instanceof Error ? arg.message : String(arg))).join(" "),
    )
  }
  t.after(() => {
    console.error = original
  })
  return lines
}

test("mode off (env unset): session name and prompt match pre-workid behavior", async (t) => {
  t.after(clearWorkIdEnv)
  clearWorkIdEnv()
  forceInProcessBackend(t)
  const runHandoff = await loadRunHandoff()

  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-off-"))
  const { ctx, pi, recorded } = makeHarness({
    cwd,
    parentSessionFile: join(cwd, "parent.jsonl"),
  })
  await runHandoff(pi, ctx, "Fix the checkout guard", "voluntary")

  assert.equal(recorded.sessionName, "[handoff] fix-the-checkout-guard")
  assert.ok(recorded.prompt, "no prompt recorded")
  const [open, handoffPath, close, recallRule] = recorded.prompt!.split("\n\n")
  assert.equal(open, "Continue from this handoff:")
  assert.equal(close, "Read the handoff, load any suggested skills, then continue the work.")
  assert.equal(
    recallRule,
    "If the handoff mentions open user threads or your context feels thin, run the session_query recall from its Recall block before starting work.",
    "in-process seed carries the E6 recall rule",
  )
  const document = await readFile(handoffPath, "utf8")
  assert.ok(document.startsWith("# Handoff: Fix the checkout guard"))
  assert.ok(
    document.includes("## Recall"),
    "handoff document always carries the mechanical Recall block",
  )
  assert.ok(document.includes(join(cwd, "parent.jsonl")),
    "Recall block points at the predecessor transcript",
  )
})

test("mode on: inherits parent workId, retires with handoffDoc, claims successor", async (t) => {
  t.after(clearWorkIdEnv)
  forceInProcessBackend(t)
  const home = await mkdtemp(join(tmpdir(), "pi-handoff-home-"))
  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-cwd-"))
  process.env["PI_WORKID_MODE"] = "1"
  process.env["PI_WORKID_HOME"] = home

  const parentSessionFile = join(cwd, "parent-session.jsonl")
  const seed = await WorkIdStore.open()
  await seed.claim("fix-checkout-guard", {
    sessionId: parentSessionFile,
    sessionName: "parent session",
    cwd,
    startedAt: new Date().toISOString(),
  })

  const runHandoff = await loadRunHandoff()
  const { ctx, pi, recorded, childSessionFile } = makeHarness({
    cwd,
    parentSessionFile,
  })
  await runHandoff(pi, ctx, "Ship the checkout fix", "voluntary")

  assert.equal(recorded.sessionName, "[handoff] fix-checkout-guard#g2")

  const after = await WorkIdStore.open()
  const entry = after.get("fix-checkout-guard")
  assert.ok(entry, "work-id entry missing after handoff")
  assert.equal(entry.status, "active")
  assert.equal(entry.generation, 2)
  assert.equal(entry.current?.sessionId, childSessionFile)
  assert.equal(entry.current?.sessionName, "[handoff] fix-checkout-guard#g2")

  const parentLine = entry.lineage.find((line) => line.generation === 1)
  assert.ok(parentLine, "parent generation missing from lineage")
  assert.equal(parentLine.sessionId, parentSessionFile)
  assert.equal(parentLine.endedReason, "voluntary")
  const handoffPath = /Continue from this handoff:\n(\S+)/.exec(
    recorded.prompt!,
  )![1]!
  assert.equal(parentLine.handoffDoc, handoffPath)
  assert.match(handoffPath, /fix-checkout-guard-g2(?:-\d+)?\.md$/)

  assert.ok(
    recorded.prompt!.startsWith(
      "You own workid fix-checkout-guard#g2 — peers address you by that id.",
    ),
    `ownership line first, got: ${recorded.prompt!.split("\n")[0]}`,
  )
  assert.ok(recorded.prompt!.includes("Next session focus:\nShip the checkout fix"))
  assert.ok(
    recorded.prompt!.includes(
      "fix-checkout-guard#g2 — [handoff] fix-checkout-guard#g2",
    ),
    "successor missing from roster",
  )
  assert.ok(
    recorded.prompt!.includes(
      "run the session_query recall from its Recall block",
    ),
    "work-id seed prompt carries the E6 recall rule",
  )
  assert.ok(
    recorded.prompt!.indexOf("session_query recall") <
      recorded.prompt!.indexOf("Live roster"),
    "recall rule precedes the roster so the 2048-char cap cannot cut it",
  )
  assert.ok(recorded.prompt!.length <= MAX_SEED_PROMPT_CHARS)
})

test("buildWorkIdSeedPrompt: recall rule survives the 2048-char cap when focus and roster overflow", () => {
  const recall = "run the session_query recall from its Recall block"
  const oversized = buildWorkIdSeedPrompt({
    handoffPath: "/tmp/doc.md",
    workId: "fix-checkout-guard",
    generation: 2,
    focus: "x".repeat(5_000),
    rosterLines: Array.from({ length: 30 }, (_, i) => `w${i}#g1 — ${"n".repeat(80)}`),
  })
  assert.ok(oversized.length <= MAX_SEED_PROMPT_CHARS)
  assert.ok(oversized.includes(recall), "recall rule cut by the cap")
  assert.ok(
    oversized.indexOf(recall) < oversized.indexOf("Next session focus:"),
    "recall rule precedes focus",
  )
  assert.ok(
    oversized.indexOf(recall) < oversized.indexOf("Live roster"),
    "recall rule precedes the roster",
  )
})

test("mode on: registry claim failure falls back to derived naming, no crash", async (t) => {
  t.after(clearWorkIdEnv)
  forceInProcessBackend(t)
  // A file where the registry directory chain should be: every store save
  // fails with ENOTDIR, so the successor claim cannot persist.
  const blocker = join(tmpdir(), `pi-handoff-blocker-${Date.now()}`)
  await writeFile(blocker, "not a directory", "utf8")
  process.env["PI_WORKID_MODE"] = "1"
  process.env["PI_WORKID_HOME"] = blocker

  const runHandoff = await loadRunHandoff()
  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-cwd-"))
  const { ctx, pi, recorded } = makeHarness({
    cwd,
    parentSessionFile: join(cwd, "parent.jsonl"),
  })
  await runHandoff(pi, ctx, "Ship the checkout fix", "voluntary")

  assert.equal(recorded.sessionName, "[handoff] ship-the-checkout-fix")
  assert.equal(
    recorded.prompt!.split("\n\n")[0],
    "Continue from this handoff:",
    "prompt falls back to the legacy form",
  )
})

test("mode on: retire failure on inherited workId falls back to derived naming", async (t) => {
  t.after(clearWorkIdEnv)
  forceInProcessBackend(t)
  const home = await mkdtemp(join(tmpdir(), "pi-handoff-home-"))
  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-cwd-"))
  process.env["PI_WORKID_MODE"] = "1"
  process.env["PI_WORKID_HOME"] = home

  const parentSessionFile = join(cwd, "parent-session.jsonl")
  const seed = await WorkIdStore.open()
  await seed.claim("fix-checkout-guard", {
    sessionId: parentSessionFile,
    sessionName: "parent session",
    cwd,
    startedAt: new Date().toISOString(),
  })
  const registryDir = join(home, ".pi", "agent", "workid")
  await chmod(registryDir, 0o500)
  t.after(() => chmod(registryDir, 0o700))

  const runHandoff = await loadRunHandoff()
  const { ctx, pi, recorded } = makeHarness({
    cwd,
    parentSessionFile,
  })
  await runHandoff(pi, ctx, "Ship the checkout fix", "voluntary")

  assert.equal(recorded.sessionName, "[handoff] ship-the-checkout-fix")
  assert.equal(recorded.prompt!.split("\n\n")[0], "Continue from this handoff:")

  const after = await WorkIdStore.open()
  const entry = after.get("fix-checkout-guard")
  assert.ok(entry)
  assert.equal(entry.status, "active", "failed retire must not corrupt the entry")
  assert.equal(entry.generation, 1)
})

test("mode on: a fresh chain takes the explicit workId at #g1; an invalid one derives from the focus", async (t) => {
  t.after(clearWorkIdEnv)
  forceInProcessBackend(t)
  const home = await mkdtemp(join(tmpdir(), "pi-handoff-home-"))
  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-cwd-"))
  process.env["PI_WORKID_MODE"] = "1"
  process.env["PI_WORKID_HOME"] = home
  const errors = captureConsoleError(t)
  const { runHandoff } = await loadHandoffModule()

  // No parent entry: the explicit id is normalized and claimed at generation 1.
  const fresh = makeHarness({
    cwd,
    parentSessionFile: join(cwd, "fresh-parent.jsonl"),
  })
  await runHandoff(fresh.pi, fresh.ctx, "Ship the checkout fix", "voluntary", "Issue 68_Landing")

  assert.equal(fresh.recorded.sessionName, "[handoff] issue-68-landing#g1")
  assert.ok(
    fresh.recorded.prompt!.startsWith(
      "You own workid issue-68-landing#g1 — peers address you by that id.",
    ),
    `ownership line first, got: ${fresh.recorded.prompt!.split("\n")[0]}`,
  )
  assert.ok(fresh.recorded.prompt!.includes("Next session focus:\nShip the checkout fix"))
  const after = await WorkIdStore.open()
  const entry = after.get("issue-68-landing")
  assert.ok(entry, "explicit work-id missing from the registry")
  assert.equal(entry.status, "active")
  assert.equal(entry.generation, 1)
  assert.equal(entry.current?.sessionId, fresh.childSessionFile)
  assert.deepEqual(entry.lineage, [])

  // Invalid explicit id: logged with its raw value, treated as absent.
  const invalid = makeHarness({
    cwd,
    parentSessionFile: join(cwd, "invalid-parent.jsonl"),
  })
  await runHandoff(invalid.pi, invalid.ctx, "Fix the Checkout Guard!!", "voluntary", "#68")

  assert.equal(invalid.recorded.sessionName, "[handoff] fix-the-checkout-guard#g1")
  assert.ok(
    errors.some((line) => line.includes('"#68"')),
    "invalid work-id is logged with its raw value",
  )
  const reopened = await WorkIdStore.open()
  assert.equal(reopened.get("fix-the-checkout-guard")?.generation, 1)
  assert.equal(reopened.list().length, 2, "nothing is registered for the invalid id")
})

test("mode on: an explicit workId renames the inherited entry in place; a taken id keeps the inherited one", async (t) => {
  t.after(clearWorkIdEnv)
  forceInProcessBackend(t)
  const home = await mkdtemp(join(tmpdir(), "pi-handoff-home-"))
  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-cwd-"))
  process.env["PI_WORKID_MODE"] = "1"
  process.env["PI_WORKID_HOME"] = home
  const errors = captureConsoleError(t)

  const seed = async (workId: string, sessionId: string) => {
    const store = await WorkIdStore.open()
    await store.claim(workId, {
      sessionId,
      sessionName: `session ${workId}`,
      cwd,
      startedAt: new Date().toISOString(),
    })
  }
  const parentSessionFile = join(cwd, "parent-session.jsonl")
  await seed("continue-issue-68-wave-3-gate", parentSessionFile)

  // Explicit id differs from the inherited key: the entry moves, generation
  // and lineage ride along, and the successor is addressed by the new key.
  const { runHandoff } = await loadHandoffModule()
  const renamed = makeHarness({ cwd, parentSessionFile })
  await runHandoff(renamed.pi, renamed.ctx, "Ship the checkout fix", "voluntary", "Issue 68_Wave 3/Gate")

  assert.equal(renamed.recorded.sessionName, "[handoff] issue-68-wave-3-gate#g2")
  assert.ok(
    renamed.recorded.prompt!.startsWith(
      "You own workid issue-68-wave-3-gate#g2 — peers address you by that id.",
    ),
    `ownership line first, got: ${renamed.recorded.prompt!.split("\n")[0]}`,
  )
  const after = await WorkIdStore.open()
  assert.equal(after.get("continue-issue-68-wave-3-gate"), undefined, "old key must be gone")
  const entry = after.get("issue-68-wave-3-gate")
  assert.ok(entry, "renamed entry missing")
  assert.equal(entry.workId, "issue-68-wave-3-gate")
  assert.equal(entry.status, "active")
  assert.equal(entry.generation, 2)
  assert.equal(entry.current?.sessionId, renamed.childSessionFile)
  assert.equal(entry.lineage.length, 1)
  assert.equal(entry.lineage[0]?.sessionId, parentSessionFile)
  assert.equal(entry.lineage[0]?.endedReason, "voluntary")
  assert.match(entry.lineage[0]?.handoffDoc ?? "", /issue-68-wave-3-gate-g2(?:-\d+)?\.md$/)

  // Taken elsewhere: no rename, the inherited id is kept and logged.
  const otherSessionFile = join(cwd, "other-session.jsonl")
  await seed("taken-id", otherSessionFile)
  const secondParent = join(cwd, "second-parent.jsonl")
  await seed("second-chain", secondParent)
  const kept = makeHarness({ cwd, parentSessionFile: secondParent })
  await runHandoff(kept.pi, kept.ctx, "Ship the checkout fix", "voluntary", "taken-id")

  assert.equal(kept.recorded.sessionName, "[handoff] second-chain#g2")
  assert.ok(errors.some((line) => line.includes('"taken-id"')), "taken work-id is logged")
  const final = await WorkIdStore.open()
  assert.equal(final.get("taken-id")?.current?.sessionId, otherSessionFile, "taken entry untouched")
  assert.equal(final.get("second-chain")?.status, "active")
  assert.equal(final.get("second-chain")?.generation, 2)
  assert.equal(final.get("second-chain")?.current?.sessionId, kept.childSessionFile)

  // Plan-level view of the same rule: renamed flips only on an actual move.
  const thirdParent = join(cwd, "third-parent.jsonl")
  await seed("third-chain", thirdParent)
  const moved = await planWorkIdHandoff({
    parentSession: thirdParent,
    focus: "Ship the checkout fix",
    workId: "third-chain-renamed",
  })
  assert.equal(moved?.workId, "third-chain-renamed")
  assert.equal(moved?.generation, 2)
  assert.equal(moved?.inherited, true)
  assert.equal(moved?.renamed, true)
  const same = await planWorkIdHandoff({
    parentSession: thirdParent,
    focus: "Ship the checkout fix",
    workId: "third-chain-renamed",
  })
  assert.equal(same?.workId, "third-chain-renamed")
  assert.equal(same?.renamed, false, "explicit id equal to the inherited key is a plain inherit")
  const blocked = await planWorkIdHandoff({
    parentSession: thirdParent,
    focus: "Ship the checkout fix",
    workId: "taken-id",
  })
  assert.equal(blocked?.workId, "third-chain-renamed")
  assert.equal(blocked?.renamed, false, "a taken target keeps the inherited key")
  const byPlan = await WorkIdStore.open()
  assert.equal(byPlan.get("third-chain"), undefined)
  assert.equal(byPlan.get("third-chain-renamed")?.generation, 1)
})

test("deriveWorkIdSlug: slugifies, truncates, and falls back", () => {
  assert.equal(deriveWorkIdSlug("Fix the Checkout Guard!!"), "fix-the-checkout-guard")
  assert.equal(deriveWorkIdSlug("  --Nested--  Components--  "), "nested-components")
  assert.equal(deriveWorkIdSlug("A"), WORK_ID_FALLBACK_SLUG)
  assert.equal(deriveWorkIdSlug("!!!"), WORK_ID_FALLBACK_SLUG)
  assert.equal(deriveWorkIdSlug(""), WORK_ID_FALLBACK_SLUG)
  assert.equal(deriveWorkIdSlug("УМНЫЙ АГЕНТ"), WORK_ID_FALLBACK_SLUG)

  const long = deriveWorkIdSlug("a".repeat(45) + " tail")
  assert.equal(long.length, 40)
  assert.match(long, /^[a-z0-9][a-z0-9-]{2,39}$/)

  const trailingDash = deriveWorkIdSlug("a".repeat(39) + " " + "b".repeat(5))
  assert.equal(trailingDash, "a".repeat(39), "trailing dash after the cap is trimmed")
})

test("deriveWorkIdSlug: role openers, parentheticals, and lead verbs are dropped first", () => {
  assert.equal(
    deriveWorkIdSlug(
      "You are the successor of agent LoudOwl (research session, ADR-0009 context). THE ADR-0009 WAVE 1 RE-EVALUATION brief",
    ),
    "adr-0009-wave-1-re-evaluation-brief",
  )
  assert.equal(
    deriveWorkIdSlug("You are the successor of agent LoudOwl."),
    WORK_ID_FALLBACK_SLUG,
    "a role opener alone leaves nothing to name",
  )
  assert.equal(
    deriveWorkIdSlug(
      "You are the successor of agent SageFalcon in ~/projects/pi-setup-wiki (branch main, LOCAL repo, never push). Implement handoff work-id naming",
    ),
    "implement-handoff-work-id-naming",
    "the `in <cwd>` tail of the opener is boilerplate too (pi-handoff's own seed form)",
  )
  assert.equal(
    deriveWorkIdSlug(
      "You are the successor of session LoudOwl. Finish (urgent) the Checkout Guard",
    ),
    "checkout-guard",
    "parenthetical, role opener, lead verb, and the article after them all go",
  )
  assert.equal(
    deriveWorkIdSlug("SwiftFalcon successor in InspectEC: wrap up phase 3 sync"),
    "phase-3-sync",
  )
  assert.equal(
    deriveWorkIdSlug("wrap up continuity for jadeice phase 3 sync"),
    "continuity-for-jadeice-phase-3-sync",
  )
  assert.equal(
    deriveWorkIdSlug("Continue working on the issue 68 gate"),
    "issue-68-gate",
    "lead verb takes its working/on/the tail with it",
  )
  assert.equal(
    deriveWorkIdSlug("finishing the landing"),
    "finishing-the-landing",
    "lead verbs only strip as whole words",
  )
})

test("deriveWorkIdSlug: the first id token becomes the prefix (every token form)", () => {
  assert.equal(
    deriveWorkIdSlug("specs/20261117-154858-tasks-md roster"),
    "spec-tasks-md-roster",
  )
  assert.equal(
    deriveWorkIdSlug("spec/20261117-154858-tasks-md roster"),
    "spec-tasks-md-roster",
  )
  assert.equal(
    deriveWorkIdSlug("spec 20261117-154858-tasks-md roster"),
    "spec-tasks-md-roster",
    "the slug after the timestamp wins over the timestamp",
  )
  assert.equal(
    deriveWorkIdSlug("spec 20261117-154858 tasks-md roster"),
    "spec-tasks-md-roster",
  )
  assert.equal(
    deriveWorkIdSlug("spec 20261117-154858: polish"),
    "spec-20261117-154858-polish",
    "timestamp alone is the slug",
  )
  assert.equal(deriveWorkIdSlug("spec:tasks-md roster"), "spec-tasks-md-roster")
  assert.equal(deriveWorkIdSlug("spec tasks-md roster"), "spec-tasks-md-roster")
  assert.equal(deriveWorkIdSlug("the ADR-0009 wave 1 brief"), "adr-0009-wave-1-brief")
  assert.equal(deriveWorkIdSlug("adr 42 polish"), "adr-42-polish")
  assert.equal(
    deriveWorkIdSlug("continue issue 68 wave 3 gate t032 run 3"),
    "issue-68-wave-3-gate-t032-run-3",
  )
  assert.equal(
    deriveWorkIdSlug("issue #68 gate"),
    "issue-68-gate",
    "the #n token overlapping issue <n> collapses into the first",
  )
  assert.equal(deriveWorkIdSlug("fixes #68 gate"), "issue-68-fixes-gate")
  assert.equal(deriveWorkIdSlug("epic 3 landing"), "epic-3-landing")
  assert.equal(deriveWorkIdSlug("fix MR 95 ff bypass"), "mr-95-fix-ff-bypass")
  assert.equal(deriveWorkIdSlug("review !34 tests"), "mr-34-review-tests")
  assert.equal(deriveWorkIdSlug("bd-k4z9q2 sync"), "bd-k4z9q2-sync")
})

test("deriveWorkIdSlug: every id token leaves the body; bare numbers stay; the cap keeps the prefix", () => {
  const stripped = deriveWorkIdSlug(
    "fix MR 95 ff bypass; refs issue 68, ADR-0009, specs/20261117-154858-tasks-md, bd-ab12cd, #12, !34",
  )
  assert.equal(stripped, "mr-95-fix-ff-bypass-refs")
  assert.doesNotMatch(
    stripped.slice("mr-95".length),
    /[0-9]|issue|adr|spec|bd-/,
    "no id token survives in the body",
  )

  assert.equal(
    deriveWorkIdSlug("finish 143 landing state all implementations"),
    "143-landing-state-all-implementations",
    "a bare leading number is not promoted to an id",
  )

  const capped = deriveWorkIdSlug(
    "adr-0009 wave one two three four five six seven eight nine ten",
  )
  assert.equal(capped.length, 40)
  assert.match(capped, /^[a-z0-9][a-z0-9-]{2,39}$/)
  assert.ok(capped.startsWith("adr-0009-wave"), `prefix kept under the cap, got: ${capped}`)
})

test("parseHandoffArgs: --reason and --work-id parse in either order, only as leading flags", async () => {
  const { parseHandoffArgs } = await loadHandoffModule()
  assert.deepEqual(parseHandoffArgs("--reason=budget finish issue 68"), {
    reason: "budget",
    focus: "finish issue 68",
  })
  assert.deepEqual(parseHandoffArgs("--work-id=issue-68-landing finish issue 68"), {
    reason: "voluntary",
    workId: "issue-68-landing",
    focus: "finish issue 68",
  })
  assert.deepEqual(
    parseHandoffArgs("--work-id=issue-68-landing --reason=budget finish issue 68"),
    { reason: "budget", workId: "issue-68-landing", focus: "finish issue 68" },
  )
  assert.deepEqual(
    parseHandoffArgs("--reason=voluntary --work-id=issue-68-landing  fix the checkout guard"),
    { reason: "voluntary", workId: "issue-68-landing", focus: "fix the checkout guard" },
  )
  assert.deepEqual(parseHandoffArgs("--work-id=issue-68-landing"), {
    reason: "voluntary",
    workId: "issue-68-landing",
    focus: "continue the current work",
  })
  assert.deepEqual(parseHandoffArgs(""), {
    reason: "voluntary",
    focus: "continue the current work",
  })
  assert.deepEqual(parseHandoffArgs("fix the --reason=budget --work-id=x guard"), {
    reason: "voluntary",
    focus: "fix the --reason=budget --work-id=x guard",
  })
})

test("isWorkIdModeEnabled: only explicit off values disable the mode", () => {
  assert.equal(isWorkIdModeEnabled({}), false)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: undefined }), false)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: "" }), false)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: "0" }), false)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: "off" }), false)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: " FALSE " }), false)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: "1" }), true)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: "on" }), true)
  assert.equal(isWorkIdModeEnabled({ PI_WORKID_MODE: "true" }), true)
})

test("buildWorkIdSeedPrompt: bounded, ownership first, roster and doc path present", () => {
  const prompt = buildWorkIdSeedPrompt({
    handoffPath: "/tmp/pi-handoffs/doc.md",
    workId: "fix-checkout-guard",
    generation: 2,
    focus: "Ship the checkout fix",
    rosterLines: ["a-work#g1 — [handoff] a-work#g1", "fix-checkout-guard#g2 — [handoff] fix-checkout-guard#g2"],
  })
  assert.ok(prompt.length <= MAX_SEED_PROMPT_CHARS)
  assert.ok(
    prompt.startsWith(
      "You own workid fix-checkout-guard#g2 — peers address you by that id.",
    ),
  )
  assert.ok(prompt.includes("/tmp/pi-handoffs/doc.md"))
  assert.ok(prompt.includes("Next session focus:\nShip the checkout fix"))
  assert.ok(prompt.includes("a-work#g1 — [handoff] a-work#g1"))
  assert.ok(prompt.includes("Read the handoff, load any suggested skills, then continue the work."))

  const oversized = buildWorkIdSeedPrompt({
    handoffPath: "/tmp/doc.md",
    workId: "fix-checkout-guard",
    generation: 2,
    focus: "x".repeat(5_000),
    rosterLines: Array.from({ length: 30 }, (_, i) => `w${i}#g1 — ${"n".repeat(80)}`),
  })
  assert.ok(oversized.length <= MAX_SEED_PROMPT_CHARS)
})

test("buildWorkIdRosterLines: active entries in cwd only", () => {
  const entry = (
    workId: string,
    cwd: string | null,
    status: "active" | "retired" = "active",
    generation = 1,
  ) => ({
    workId,
    status,
    generation,
    taskRef: null,
    createdAt: "2026-11-16T00:00:00.000Z",
    updatedAt: "2026-11-16T00:00:00.000Z",
    current: cwd
      ? {
          sessionId: `${workId}-session`,
          sessionName: `[handoff] ${workId}#g${generation}`,
          cwd,
          startedAt: "2026-11-16T00:00:00.000Z",
        }
      : null,
    lineage: [],
  })
  const lines = buildWorkIdRosterLines(
    [entry("b-work", "/repo"), entry("a-work", "/repo"), entry("c-work", "/elsewhere"), entry("d-work", null, "retired")],
    "/repo",
  )
  assert.deepEqual(lines, [
    "a-work#g1 — [handoff] a-work#g1",
    "b-work#g1 — [handoff] b-work#g1",
  ])
})

test("extractNextSessionFocus: returns the section body or undefined", () => {
  const document = [
    "# Handoff: ship it",
    "",
    "## Next session focus",
    "",
    "Ship the checkout fix.",
    "",
    "## Previous session",
    "",
    "- Session file: `x`",
  ].join("\n")
  assert.equal(extractNextSessionFocus(document), "Ship the checkout fix.")
  assert.equal(extractNextSessionFocus("# No section here"), undefined)
  assert.equal(
    extractNextSessionFocus("## Next session focus\n\n   \n\n## Previous session"),
    undefined,
  )
})

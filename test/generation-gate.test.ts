import assert from "node:assert/strict"
import { mkdtemp, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import { createJiti } from "jiti"

// Generation gate (E4) and mechanical recall floor (E3): the pure functions
// are unit-tested directly; the degraded→fallback path runs runHandoff with a
// canned degraded ui.custom outcome so no model registry is needed. Loaded
// through jiti because src/index.ts uses .js specifiers for intra-package
// imports (the same loader pi uses).

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const jiti = createJiti(import.meta.url, {
  interopDefault: true,
  moduleCache: false,
})

interface GateModule {
  buildDocumentWithMetadata: (options: {
    generated: string
    focus: string
    handoffSkillPath: string
    parentSession: string | undefined
    reason: "budget" | "voluntary"
    inflightRunsSection?: string
    degraded?: boolean
  }) => string
  buildFallbackBody: (reason: string) => string
  buildRecallBlock: (parentSession: string | undefined) => string
  isDegradedGeneration: (
    text: string | null,
    stopReason: string,
    conversationChars: number,
  ) => boolean
  LARGE_CONVERSATION_CHARS: number
  DEGRADED_BODY_MIN_CHARS: number
}

async function loadGateModule(): Promise<GateModule> {
  return (await jiti.import(join(root, "src", "index.ts"))) as GateModule
}

interface Recording {
  prompt?: string
  notified: Array<[string, string]>
}

function makeHarness(options: {
  cwd: string
  parentSessionFile?: string
  outcome: unknown
}) {
  const recorded: Recording = { notified: [] }
  const childSessionManager = {
    getSessionFile: () => join(options.cwd, "child-session.jsonl"),
    appendSessionInfo: (name: string) => {
      recorded.prompt = name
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
      notify: (text: string, level: string) => {
        recorded.notified.push([text, level])
      },
      custom: async () => options.outcome,
    },
    newSession: async (opts: {
      setup?: (sessionManager: unknown) => Promise<void>
      withSession?: (ctx: unknown) => Promise<void>
    }) => {
      await opts.setup?.(childSessionManager)
      await opts.withSession?.(childCtx)
      return { cancelled: false }
    },
  }
  const pi = {
    getCommands: () => [],
    getSessionName: () => undefined,
    setSessionName: () => undefined,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }),
  }
  return { ctx, pi, recorded }
}

function clearWorkIdEnv(): void {
  delete process.env["PI_WORKID_MODE"]
  delete process.env["PI_WORKID_HOME"]
}

/** Force the in-process backend so no herdr argv is exercised. */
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

/** Text between a `## ` heading and the next `## ` heading (or the end). */
function section(document: string, heading: string): string {
  const start = document.indexOf(`${heading}\n`)
  assert.notEqual(start, -1, `${heading} section missing`)
  const rest = document.slice(start + heading.length + 1)
  const end = rest.search(/^## /m)
  return end === -1 ? rest : rest.slice(0, end)
}

function countOccurrences(text: string, needle: string): number {
  let count = 0
  for (
    let at = text.indexOf(needle);
    at !== -1;
    at = text.indexOf(needle, at + needle.length)
  ) {
    count += 1
  }
  return count
}

// Single-body invariant for degraded generations. The production defect:
// a multi-paragraph predecessor brief passed as the `-handoff` focus was
// printed in the `# Handoff:` block AND again under `## Next session focus`,
// so every failed generation handed the successor the same 1.5K-17K chars
// twice before a 14-line skeleton.
const BRIEF_MARKER = "remap fallback lands before the slot materializer"
const DEGRADED_BRIEF = [
  "Finish issue #535 — persist the old→new credential id remap so old-format results ZIPs resolve against imported projects.",
  "",
  "STATE: Option A approved by owner in-session (imported_from_id column on Credential).",
  "",
  `DONE: core 95b3cbf — importedFromId field on Credential. ${BRIEF_MARKER}.`,
  "",
  "REMAINING: previewImportCredentialNotices still rejects old-format dirs against imported projects.",
].join("\n")
const DEGRADED_SKELETON_MAX_LINES = 40

async function loadRunHandoff() {
  const mod = (await jiti.import(join(root, "src", "index.ts"))) as {
    runHandoff: (
      pi: unknown,
      ctx: unknown,
      focus: string,
      reason?: string,
    ) => Promise<void>
  }
  return mod.runHandoff
}

test("isDegradedGeneration: empty body, non-terminal stop reason, or tiny body on a large conversation", async () => {
  const { isDegradedGeneration, LARGE_CONVERSATION_CHARS, DEGRADED_BODY_MIN_CHARS } =
    await loadGateModule()

  // Empty generation (the verified primary defect: an empty body sailed
  // through to writeFile).
  assert.equal(isDegradedGeneration("", "stop", 500), true)
  assert.equal(isDegradedGeneration("   \n\t ", "stop", 500), true)
  assert.equal(isDegradedGeneration(null, "aborted", 500), true)

  // Non-terminal stop reasons.
  assert.equal(isDegradedGeneration("some text", "length", 500), true)
  assert.equal(isDegradedGeneration("some text", "error", 500), true)
  assert.equal(isDegradedGeneration("some text", "toolUse", 500), true)
  assert.equal(isDegradedGeneration("some text", "pending", 500), true)

  // Healthy generations.
  assert.equal(isDegradedGeneration("a real handoff body", "stop", 500), false)
  assert.equal(isDegradedGeneration("a real handoff body", "end_turn", 500), false)

  // Size invariant: a large conversation producing a tiny body is degraded.
  assert.equal(
    isDegradedGeneration("tiny body", "stop", LARGE_CONVERSATION_CHARS + 1),
    true,
  )
  assert.equal(
    isDegradedGeneration(
      "y".repeat(DEGRADED_BODY_MIN_CHARS),
      "stop",
      LARGE_CONVERSATION_CHARS + 1,
    ),
    false,
  )
  // Small-conversation exemption band: short sessions may yield short docs.
  assert.equal(
    isDegradedGeneration("tiny body", "stop", LARGE_CONVERSATION_CHARS - 1),
    false,
  )
})

test("buildRecallBlock: scoped session_query line, transcript path, grep fallback", async () => {
  const { buildRecallBlock } = await loadGateModule()
  const block = buildRecallBlock("/tmp/sessions/parent.jsonl")
  assert.ok(block.startsWith("## Recall"))
  assert.ok(block.includes("`/tmp/sessions/parent.jsonl`"))
  assert.ok(block.includes("run `session_query` on that file"))
  assert.ok(
    block.includes(
      "'last user instructions, open questions, decisions reached, and research findings'",
    ),
    "recall question is scoped to the tail-loss failure mode",
  )
  assert.ok(
    block.includes("serializes the full transcript"),
    "cost warning present",
  )
  assert.ok(block.includes("`grep -n`"))

  const noParent = buildRecallBlock(undefined)
  assert.ok(noParent.includes("`not available`"))
})

test("buildDocumentWithMetadata: always contains the Recall block with the predecessor path", async () => {
  const { buildDocumentWithMetadata } = await loadGateModule()
  const doc = buildDocumentWithMetadata({
    generated: "Generated handoff body.",
    focus: "Ship the checkout fix",
    handoffSkillPath: "(built in: pi-handoff default handoff policy)",
    parentSession: "/tmp/sessions/parent.jsonl",
    reason: "voluntary",
  })
  const previous = doc.indexOf("## Previous session")
  const recall = doc.indexOf("## Recall")
  const policy = doc.indexOf("## Handoff policy")
  assert.ok(previous !== -1, "Previous session section present")
  assert.ok(recall !== -1, "Recall block present")
  assert.ok(
    previous < recall && recall < policy,
    "Recall block sits between Previous session and Handoff policy",
  )
  assert.ok(doc.includes("`/tmp/sessions/parent.jsonl`"))

  const noParent = buildDocumentWithMetadata({
    generated: "Generated handoff body.",
    focus: "Ship the checkout fix",
    handoffSkillPath: "(built in: pi-handoff default handoff policy)",
    parentSession: undefined,
    reason: "budget",
  })
  assert.ok(noParent.includes("## Recall"), "Recall block present without a parent too")
})

test("buildFallbackBody: degraded banner states the stop reason; Next steps only recall then re-derive", async () => {
  const { buildFallbackBody } = await loadGateModule()
  const body = buildFallbackBody("length")
  assert.ok(body.includes("## GENERATION DEGRADED"))
  assert.ok(
    body.includes("stop reason: length"),
    "banner states why generation failed",
  )
  assert.ok(body.includes("## Verify first"))
  assert.ok(body.includes("`git status`"))
  assert.ok(body.includes("`git log"))
  const nextSteps = body.slice(
    body.indexOf("## Next steps"),
    body.indexOf("## Next steps") + 400,
  )
  assert.match(nextSteps, /recall query/)
  assert.match(nextSteps, /predecessor transcript/)
  assert.ok(
    !body.slice(body.indexOf("1. Run the recall query")).includes("3. "),
    "Next steps contains only the two mechanical moves",
  )
})

test("buildDocumentWithMetadata: degraded prints the focus brief once and points Next session focus at it", async () => {
  const { buildDocumentWithMetadata, buildFallbackBody } = await loadGateModule()
  const metadata = {
    focus: DEGRADED_BRIEF,
    handoffSkillPath: "(built in: pi-handoff default handoff policy)",
    parentSession: undefined,
    reason: "budget" as const,
  }

  const degraded = buildDocumentWithMetadata({
    ...metadata,
    generated: buildFallbackBody("error"),
    degraded: true,
  })
  assert.ok(
    degraded.startsWith(`# Handoff: ${DEGRADED_BRIEF}\n`),
    "the brief is the # Handoff: block",
  )
  assert.equal(countOccurrences(degraded, DEGRADED_BRIEF), 1, "brief exactly once")
  assert.equal(
    countOccurrences(degraded, BRIEF_MARKER),
    1,
    "no paragraph of the brief is repeated",
  )
  const focusSection = section(degraded, "## Next session focus")
  assert.ok(
    !focusSection.includes(BRIEF_MARKER),
    "Next session focus does not restate the brief",
  )
  assert.match(focusSection, /`# Handoff:` block/, "it points at the brief instead")
  assert.ok(
    !section(degraded, "## Next steps").includes(BRIEF_MARKER),
    "Next steps do not restate the brief",
  )

  // Healthy documents are untouched: the section still carries the focus.
  const healthy = buildDocumentWithMetadata({
    ...metadata,
    generated: "Generated handoff body.",
  })
  assert.equal(countOccurrences(healthy, DEGRADED_BRIEF), 2)
  assert.equal(section(healthy, "## Next session focus").trim(), DEGRADED_BRIEF)
})

test("runHandoff: degraded generation (empty body, non-stop reason) writes the fallback skeleton with the Recall block", async (t) => {
  t.after(clearWorkIdEnv)
  clearWorkIdEnv()
  forceInProcessBackend(t)
  const runHandoff = await loadRunHandoff()

  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-degraded-"))
  const parentSessionFile = join(cwd, "parent.jsonl")
  const { ctx, pi, recorded } = makeHarness({
    cwd,
    parentSessionFile,
    // Canned outcome models "both the full generation and the tail-window
    // retry came back degraded" — the harness's ui.custom never calls the
    // model, so the post-generation gate is what this exercises.
    outcome: { text: "", stopReason: "length", conversationChars: 150_000 },
  })
  await runHandoff(pi, ctx, "Ship the checkout fix", "voluntary")

  const handoffPath = /Continue from this handoff:\n\n(\S+)/.exec(
    recorded.prompt!,
  )![1]!
  const document = await readFile(handoffPath, "utf8")
  assert.ok(document.includes("## GENERATION DEGRADED"), "banner missing")
  assert.ok(document.includes("stop reason: length"), "reason missing")
  assert.ok(document.includes("## Recall"), "Recall block missing")
  assert.ok(
    document.includes(parentSessionFile),
    "Recall block must name the predecessor transcript",
  )
  assert.ok(
    document.includes("## Verify first") && document.includes("## Next steps"),
    "fallback skeleton sections missing",
  )
})

test("runHandoff: degraded generation (error stop reason) writes the brief exactly once and a skeleton of at most 40 lines", async (t) => {
  t.after(clearWorkIdEnv)
  clearWorkIdEnv()
  forceInProcessBackend(t)
  const runHandoff = await loadRunHandoff()

  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-degraded-once-"))
  const parentSessionFile = join(cwd, "parent.jsonl")
  const partialGeneration = "partial claim from the failed generation"
  const { ctx, pi, recorded } = makeHarness({
    cwd,
    parentSessionFile,
    // A provider error: whatever text the model emitted before failing comes
    // back with stop reason `error`, so the gate degrades both passes.
    outcome: {
      text: `## State\n\n${partialGeneration}`,
      stopReason: "error",
      conversationChars: 150_000,
    },
  })
  await runHandoff(pi, ctx, DEGRADED_BRIEF, "voluntary")

  const handoffPath = /Continue from this handoff:\n\n(\S+)/.exec(
    recorded.prompt!,
  )![1]!
  const document = await readFile(handoffPath, "utf8")

  // The brief is the only synthesized content, and it appears exactly once.
  assert.equal(countOccurrences(document, DEGRADED_BRIEF), 1, "brief exactly once")
  assert.equal(
    countOccurrences(document, BRIEF_MARKER),
    1,
    "no paragraph of the brief is repeated",
  )
  assert.ok(
    !document.includes(partialGeneration),
    "the failed generation's text is not re-printed",
  )
  assert.ok(
    !section(document, "## Next session focus").includes(BRIEF_MARKER),
    "Next session focus does not restate the brief",
  )

  // The skeleton follows it: once, bounded, and mechanical.
  assert.equal(countOccurrences(document, "## GENERATION DEGRADED"), 1, "banner exactly once")
  assert.ok(document.includes("stop reason: error"), "banner states why generation failed")
  const bannerAt = document.indexOf("## GENERATION DEGRADED")
  assert.ok(document.indexOf(DEGRADED_BRIEF) < bannerAt, "skeleton is appended after the brief")
  const skeleton = document.slice(bannerAt)
  assert.ok(
    skeleton.trimEnd().split("\n").length <= DEGRADED_SKELETON_MAX_LINES,
    `skeleton is at most ${DEGRADED_SKELETON_MAX_LINES} lines`,
  )
  assert.ok(
    !section(skeleton, "## Next steps").includes(BRIEF_MARKER),
    "Next steps do not restate the brief",
  )
})

test("runHandoff: healthy generation writes the body plus the Recall block, no banner", async (t) => {
  t.after(clearWorkIdEnv)
  clearWorkIdEnv()
  forceInProcessBackend(t)
  const runHandoff = await loadRunHandoff()

  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-healthy-"))
  const parentSessionFile = join(cwd, "parent.jsonl")
  const { ctx, pi, recorded } = makeHarness({
    cwd,
    parentSessionFile,
    outcome: {
      text: "## State\n\nShipped the checkout guard.",
      stopReason: "stop",
      conversationChars: 1_000,
    },
  })
  await runHandoff(pi, ctx, "Ship the checkout fix", "voluntary")

  const handoffPath = /Continue from this handoff:\n\n(\S+)/.exec(
    recorded.prompt!,
  )![1]!
  const document = await readFile(handoffPath, "utf8")
  assert.ok(document.includes("Shipped the checkout guard."))
  assert.ok(document.includes("## Recall"))
  assert.ok(!document.includes("## GENERATION DEGRADED"))
  // Healthy documents keep restating the focus under Next session focus:
  // the single-body change is scoped to degraded generations only.
  assert.ok(
    document.includes("## Next session focus\n\nShip the checkout fix"),
    "healthy document unchanged",
  )
})

test("runHandoff: size invariant — large conversation with a tiny body degrades to the fallback skeleton", async (t) => {
  t.after(clearWorkIdEnv)
  clearWorkIdEnv()
  forceInProcessBackend(t)
  const runHandoff = await loadRunHandoff()

  const cwd = await mkdtemp(join(tmpdir(), "pi-handoff-tiny-"))
  const parentSessionFile = join(cwd, "parent.jsonl")
  const { ctx, pi, recorded } = makeHarness({
    cwd,
    parentSessionFile,
    // 150K-char conversation, 12-char body: a healthy stop reason cannot
    // rescue a body that cannot hold the session's content.
    outcome: { text: "all fine.", stopReason: "stop", conversationChars: 150_000 },
  })
  await runHandoff(pi, ctx, "Ship the checkout fix", "voluntary")

  const handoffPath = /Continue from this handoff:\n\n(\S+)/.exec(
    recorded.prompt!,
  )![1]!
  const document = await readFile(handoffPath, "utf8")
  assert.ok(document.includes("## GENERATION DEGRADED"))
  assert.ok(document.includes("stop reason: stop"))
  assert.ok(document.includes("## Recall"))
})

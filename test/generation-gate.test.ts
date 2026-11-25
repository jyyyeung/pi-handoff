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

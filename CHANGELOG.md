# Changelog

All notable changes to this package. Versions before 0.1.0 in this repository
were the upstream `@tifan/pi-handoff` 2.2.2 tree; the local fork restarts its
version line at 0.1.0 because it publishes under a different name
(`@jyyyeung/pi-handoff`) and diverges from upstream.

## Unreleased

### Changed

- **Breaking (internal API):** `completeText` now returns `{ text, stopReason }` instead of `string | null`, so callers can see why a generation ended. `null` text still means aborted only.
- `runHandoff` gates the generated body: an empty/whitespace body, a stop reason other than `stop`/`end_turn`, or a >20K-char conversation producing a <400-char body is treated as degraded. One bounded retry runs on a tail window (last ~40 messages plus a missing-context note) instead of re-billing the full serialized conversation; if the retry is still degraded, the document gets a mechanical fallback skeleton (`## GENERATION DEGRADED` banner with the stop reason, `## Verify first` placeholders, and a two-step `## Next steps` that only runs the recall query and re-derives from the predecessor transcript). This repairs the verified primary defect: an empty generation used to write a metadata-skeleton doc silently.
- `buildDocumentWithMetadata` prints the focus brief once on a degraded generation. The `# Handoff:` block already carries the `-handoff` focus in full and `## Next session focus` repeated it verbatim; with the multi-paragraph predecessor briefs production passes as the focus (1.5K-17K chars), every failed generation handed the successor the same text twice before the mechanical skeleton (154 degraded docs in 2026-12-10..16, all `stop reason: error`). On the degraded path the section now points at the `# Handoff:` block instead of restating it; the skeleton stays mechanical and at most 40 lines. Healthy generations are unchanged.

### Added

- `buildDocumentWithMetadata` always appends a mechanical `## Recall` block after `## Previous session`: the predecessor transcript path, a ready scoped `session_query` question (last user instructions, open questions, decisions reached, and research findings) with a full-transcript cost note, and a `grep -n` fallback when `session_query` is unavailable. The recall floor is LLM-independent.
- All four successor seed builders (`buildNewSessionPrompt`, `buildPlainLaunchSeed`, `buildWorkIdSeedPrompt`, `buildWorkIdLaunchSeed`) tell the successor to run the handoff's Recall-block `session_query` when it mentions open user threads or context feels thin. Argv seeds stay single-line and double-quote-free; in the work-id seed prompt the recall rule precedes the roster and focus so the 2048-char cap trims those instead.
- `HANDOFF_SYSTEM_PROMPT` gains tail-preservation rules: the most recent exchanges are the most valuable, tailoring means ordering never omission, never point at "the transcript" for content the successor needs, and open user questions and late decisions must appear.
### Fixed

- Tab-backend work-id handoffs now launch the successor with a single-line seed (`You own workid <ref>. Read <handoff path> and continue from it.`); herdr rejects agent arguments containing newlines, so the previous multiline seed made every real work-id handoff fail the tab launch with `invalid_agent_argument` before the successor ever booted. The in-process path still receives the full multiline seed prompt.
- Tab-backend handoffs deliver the seed as pi's positional initial prompt in the `herdr agent start` argv, so pi auto-submits it once the successor TUI initializes. The old `herdr agent prompt` follow-up had its Enter swallowed during successor boot — the seed sat as unsubmitted editor prefill, and any later prompt concatenated onto it. Post-start verification is now a warn-only engagement check that never re-sends.

## 0.1.2

### Fixed

- Tab-backend handoffs no longer deliver the seed prompt twice. The old delivery
  waited for the successor to reach `working` after submitting and re-sent the
  identical prompt when that wait returned `agent_prompt_stalled` — but a
  stalled wait does not mean a failed delivery: a successor that takes longer
  than herdr's internal 5s transition window to boot had already received the
  input, so it started with two copies of "Continue from this handoff:". The
  prompt is now submitted without `--wait` (a zero exit means herdr accepted
  the input; a nonzero exit means it was rejected before anything was sent),
  and any re-send additionally requires the successor to be observed idle, so
  an accepted-but-slow submission can never be duplicated.

## 0.1.1

### Added

- `PI_HANDOFF_BACKEND` (`auto` | `in-process` | `tab`) selects how the successor
  session starts. `in-process` is dependency-free and uses `ctx.newSession`;
  `tab` uses the external tab manager; `auto` (the default) picks `tab` only when
  a workspace is actually detected. Asking for `tab` without one warns and falls
  back instead of failing.

### Changed

- README leads with the actual trigger (`-handoff <focus>`) and a quick
  start; prerequisites are split into required vs tab-backend-only.
- Package description no longer advertises the tab backend first.
- README no longer reads as a tab-manager-only package: the backend table comes
  first, features are split into "works everywhere" and "added by the tab
  backend", and the tab manager is listed as optional in the prerequisites.

## 0.1.0

Published as `@jyyyeung/pi-handoff`. Functional behaviour is the 2.5.1 tree
from this repository's history, plus the release-hygiene fixes below.

### Fixed

- A missing `handoff` skill is no longer fatal. The extension used to refuse to
  run unless a skill named exactly `handoff` was discoverable; it now falls back
  to an exported built-in policy (`BUILT_IN_HANDOFF_SKILL`) and warns once, so
  the package works straight after `pi install`.
- `HERDR_ENV=1` without `HERDR_WORKSPACE_ID` no longer throws `Herdr workspace
  context is unavailable`; the caller takes the in-process `ctx.newSession`
  path instead of failing the whole handoff.

### Added

- `test/naming-core.test.ts` — smoke tests over the vendored naming core
  (secret redaction, name sanitising, language parsing) so a re-vendor from
  upstream cannot silently change session names.
- `tsconfig.json` + `typecheck` script, and a CI workflow running tests and
  typecheck.
- README prerequisites table stating exactly which features need `herdr`.

### Changed

- README documents `pi install` instead of hand-editing
  `~/.pi/agent/settings.json`.

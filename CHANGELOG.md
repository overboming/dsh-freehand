# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.1] — 2026-12-03

### Added

- Multimodal image viewing via `"images": ["path/to/image.png"]` on `user` and `replaces` items: validates local PNG/JPEG/WebP/GIF files (with `maxImageBytes`, default 10 MiB), admits them through the Host `attachments` service as native `{ type: 'image', attachment }` blocks, and mirrors `imageCount` alongside `hasImages`.
- Session-scoped context file isolation (`sessionScoped: true` by default, resolving to `.freehand/<sessionId>/context.json`, with `{sessionId}` template support and workspace-relative path display on step 1).
- `suppressRepeatReminder` option (default `true`) filtering Host-level `repeat-tool-reminder` injections on Freehand agents via `tools/post-execute`.
- Defensive consumption of host-reported per-step `usage.costUsd` / `totalCostUsd` / `cost` (with explicit `config.prices` taking precedence), plus a `pricing` hint in `context.json` when no dollar pricing is active.
- Offline parity test suite (`test/parity.mjs`).

### Fixed

- Separate `cacheReadTokens` and `cacheWriteTokens` accounting and billing (`config.prices.cacheWrite` now defaults to `input` instead of `cacheRead`).
- Honest `tools` status (`unrestricted (...)`) in `context.json` when `ensureOneTool()` fails all shell candidates.
- Explicit atomic refusal when existing `seq` items are reordered (guiding the model to use `"replaces": [startSeq, endSeq]`), and fixed `pos` sorting for `ranges` in `commitPlan()`.
- Avoid incrementing `state.edits` on no-op reformats (`committed === 0`).

## [0.1.0] — 2026-12-03

First public release: the Freehand preset for DeepSeek Harness, ported from
[arXiv:2612.02442](https://arxiv.org/abs/2612.02442).

### Added

- `freehand` agent preset: a ~225-word descriptive prompt registered with `complete: true`, one shell
  row (`tool-bash`, or `tool-pwsh` where bash is absent), and no compaction, planning, filesystem,
  search, goal, subagent, skill or web rows.
- The editable context mirror at `<workspace>/.freehand/context.json`: every surface item listed with
  its durable id, rewritten after each turn, adopted before the next model call.
- Three edit operations — rewrite an item's text, replace a contiguous span with one message, drop
  items — each committed as a durable surface replacement (`surfaceOp: 'replace'` with the exact
  `sourceEventSeqs` the span covers).
- Edit validation: span ids resolved by position on the current surface, ids the model never saw
  refused, tool calls and their results kept together inside a span, assistant replies not rewritable
  in place, tool results shortened rather than dropped, pasted base64 payloads refused, and every
  refusal atomic with the file left untouched.
- The per-turn meter line: turn and step, context tokens and share of the route window, growth since
  the last edit, cumulative input (cached) and output tokens, elapsed time, edit count and the last
  edit's effect, plus an optional dollar figure from `config.prices`.
- Per-agent tool restriction to the one shell this composition mounts, registered once per session,
  with a platform-aware shell allow list.
- Workspace isolation: `.freehand/` appended once to the repository's `.git/info/exclude`, following
  `gitdir:` and `commondir` for linked worktrees, never touching `.gitignore`.
- Offline test suites (`test/offline.mjs`, `test/features.mjs`) driving the plugin against a session
  stand-in with surface semantics matching `@deepseek-ai/dsh-session`.

[Unreleased]: https://github.com/overboming/dsh-freehand/compare/v0.1.1...HEAD
[0.1.1]: https://github.com/overboming/dsh-freehand/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/overboming/dsh-freehand/releases/tag/v0.1.0

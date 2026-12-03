# Freehand preset

Adds the **Freehand** agent preset to the Agent preset roster. It is a port of Microsoft Research's
Freehand harness ([arXiv:2612.02442](https://arxiv.org/abs/2612.02442),
[code](https://github.com/microsoft/FreeHand)): a ~200-word runtime description, one shell tool
whose timeout the model sets per command, a context file the model edits itself, and one meter line
per model call. This port's prompt is ~300 words: the extra length is the file path, the edit
operations and the cache-rebuild trade-off, none of it workflow rules.

## What the preset gives the model

- **One tool:** the shell this composition mounts. Every other tool the Host registers into every
  composition is restricted away, on each agent's own scope, once per session.
- **One system prompt:** the Freehand text, registered with `complete: true`, so no harness
  identity, tool guidance, workflow section, or injected reminder joins it.
- **Its context as a file:** `<workspace>/.freehand/<sessionId>/context.json` (isolated per session
  by default; its exact path is repeated as `context file:` on every meter line, standing in for
  upstream naming `transcript.json` in the system prompt) mirrors the messages that will be sent, each
  with the durable `seq` it came from. Changing an item's `text` replaces that message; adding
  `{"replaces": [startSeq, endSeq], "text": "…"}` swaps a span for one message; dropping items folds
  each run into a short note; adding `"images": ["path/to/image.png"]` on a `user` or `replaces`
  item validates and persists the image via the Host `attachments` service as a native DSH image
  block.
- **One meter line per model call:** upstream's "turn" is one model call plus its tool runs, which
  is a DSH step; the line carries turn and step, context tokens and share of the route's window, how
  much it grew since the last edit, cumulative input (cached / cache-write) and output tokens,
  elapsed time, the edits made so far and their effect, cost (`config.prices`, which the preset sets
  to DeepSeek's published peak CNY prices and labels with `prices.currency`, or host-reported
  `usage.costUsd` in USD), and the context file path.
- **Non-intervention:** Host-level `repeat-tool-reminder` injections are filtered out on Freehand
  agents via `tools/post-execute` (`suppressRepeatReminder: true` by default).

## How edits are applied

A DSH request is frozen (`buildRequest` deep-freezes `messages`), so the file cannot replace the
request. The plugin commits each edit as the same durable surface replacement that compaction uses
(`session.append(..., { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs })`). Edits
are therefore replay-safe, visible in the conversation, and immediately priced by `ctx.tokenMeter`,
which is what the next meter line reports.

Rules the plugin enforces locally instead of leaving them to the provider:

- A span is resolved by **position on the current surface**, and `sourceEventSeqs` is exactly the
  nodes inside it, so a second edit over a node the first edit produced stays replay-correct and a
  guessed `seq` is refused rather than applied. Items appended after the model last read the file
  are never treated as deleted by it.
- A span may not separate an assistant tool call from the result answering it; the refusal names
  the call id and the item.
- An assistant reply cannot be rewritten in place (only covered by a span), and a tool result can
  be shortened but not dropped alone.
- Existing items cannot be reordered in place: moving a `seq` item past another is refused with
  guidance to rewrite the span via `"replaces": [startSeq, endSeq]`.
- A pasted `data:image/…;base64,…` payload, or a long bare base64 blob, is refused in `text`; pass
  local file paths via `"images": ["path/to/image.png"]` instead so the plugin can admit them
  through the Host `attachments` service.

## Workspace hygiene

`.freehand/` is added once to the repository's `.git/info/exclude` (labelled `# dsh-freehand-preset`)
so it never appears in `git status` or a `git add .`. The project's `.gitignore` is never modified.
A linked worktree is followed through its `gitdir:` pointer and `commondir`. Outside a repository,
or read-only, the step carries on and the file reports why it was skipped.

## Limits

- Editing this package's `index.js` needs a DSH restart: the Host reuses the module generation it
  already imported.
- Shell `maxTimeoutMs` (default 10 min) is owned by the Host's `@deepseek-ai/dsh-bash-local`
  service, not `dsh-tool-bash`; raise `maxTimeoutMs` to `86400000` in your DSH profile if you need
  24h commands.
- DSH `0.2.x` keeps no universal price table; no cost figure appears in the meter unless the
  provider reports per-step cost on `usage` or the row's `config.prices` sets per-million prices
  (`{ input, output, cacheRead, cacheWrite }`).

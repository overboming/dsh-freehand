# Freehand preset

Adds the **Freehand** agent preset to the Agent preset roster. It is a port of Microsoft Research's
Freehand harness ([arXiv:2612.02442](https://arxiv.org/abs/2612.02442),
[code](https://github.com/microsoft/FreeHand)): a ~200-word runtime description, one shell tool
whose timeout the model sets per command, a context file the model edits itself, and one meter line
per turn.

## What the preset gives the model

- **One tool:** the shell this composition mounts. Every other tool the Host registers into every
  composition is restricted away, on each agent's own scope, once per session.
- **One system prompt:** the Freehand text, registered with `complete: true`, so no harness
  identity, tool guidance, workflow section, or injected reminder joins it.
- **Its context as a file:** `<workspace>/.freehand/context.json` mirrors the messages that will be
  sent, each with the durable `seq` it came from. Changing an item's `text` replaces that message;
  adding `{"replaces": [startSeq, endSeq], "text": "…"}` swaps a span for one message; dropping items
  folds each run into a short note.
- **One meter line per turn:** turn and step, context tokens and share of the route's window, how
  much it grew since the last edit, cumulative input (cached) and output tokens, elapsed time, the
  edits made so far, and the result of the last edit.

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
- A pasted `data:image/…;base64,…` payload, or a long bare base64 blob, is refused: this file is
  text, and images in DSH are durable attachments owned by the attachment service.

## Workspace hygiene

`.freehand/` is added once to the repository's `.git/info/exclude` (labelled `# dsh-freehand-preset`)
so it never appears in `git status` or a `git add .`. The project's `.gitignore` is never modified.
A linked worktree is followed through its `gitdir:` pointer and `commondir`. Outside a repository,
or read-only, the step carries on and the file reports why it was skipped.

## Limits

- Editing this package's `index.js` needs a DSH restart: the Host reuses the module generation it
  already imported.
- One workspace holds one context file: two sessions opened on the same workspace share the path,
  and the session that writes last owns it.
- The Host's `repeat-tool-reminder` plugin still injects its own reminder after repeated identical
  tool calls; that row is profile-level, not preset-level.
- No dollar figure appears in the meter unless the row's `config.prices` sets per-million prices;
  DSH keeps no universal price table.

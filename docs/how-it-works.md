# How the port works

Freehand (arXiv:2612.02442) keeps three things and hands the model everything else. This document
records how each of those three becomes a DeepSeek Harness plugin, and where the port is knowingly
different from the paper.

## The three pillars

**A descriptive prompt.** The paper's `prompt.md` is seven lines: a shell, an editable transcript, a
status footer, and "nothing else is decided for you". Here it is registered through `dsh-persona`
with `complete: true`, which makes the rendered prefix the *entire* system prompt — no harness
identity, no tool guidance, no workflow section, no injected reminder joins it. Everything the model
needs to know about the runtime is in those words.

**One shell.** `dsh-tool-bash` already exposes a `timeoutMs` the model chooses per call, so the
preset only has to add `enableRunInBackground: false` and `promoteOnTimeout: false`: a command that
runs out of time is killed rather than promoted into a background job whose id the model could not
collect anyway (the jobs tool is not in this preset). Long work is `nohup CMD > LOG 2>&1 &` plus
reading `LOG` — the paper's own remedy.

Tools the Host injects into every composition (a working-directory tool, and whatever a profile
mounts) would otherwise leak into the preset. They are denied on each **agent's own scope** with
`ctx.tools.restrict({ allow: ['bash'] })`, registered once per session on the first `agent/status`
transition to `running` — before the step that resolves the tool set, so the very first request
already sees one tool. A restriction registered in the *preset* scope would be inherited by its own
agents and would deny the preset's shell along with everything else; that is why it is registered per
agent.

**A meter, and its own memory.** The meter is one `user/message` appended per step (the same channel
`dsh-time-context` uses), carrying the surface's priced token total, its share of the route window,
growth since the last edit, cumulative input/cached/output, elapsed time, edit count, the effect of
the last edit, the cost column, and the context file path. The memory is the context file described
below.

The word *turn* needed care. Upstream Freehand increments `turn` immediately before `call_model()` and
appends its footer after that turn's tool runs (`src/freehand/runtime/agent.py`), so its turn is one
model call plus its bash executions — a DSH **step**, while DSH reserves *turn* for one user input.
The port already behaved that way; what it must not do is inherit upstream's vocabulary, since the
prompt is read by a model whose own turn/step ids are both printed on the line. Hence "after every
model call" here, and the file path repeated on every line: upstream puts `transcript.json` in the
system prompt, which every call sees, and an affordance named once per DSH turn goes stale inside a
long one.

## Why the file cannot be the request

Freehand's transcript *is* the request: it writes `transcript.json`, and if the file changed, that
version is what gets sent. DSH cannot do that. `buildRequest()` deep-freezes `messages` and freezes
the options object, and the `llm/stream` waterfall's `next()` takes no replacement arguments — the
options array is reused by reference. A plugin therefore cannot rewrite a request in flight.

So the file mirrors the session surface, and an edit is committed as the mechanism DSH already uses
for its own compaction:

```js
session.append('user/message', message, {
  surfaceOp: { op: 'replace', startSeq, endSeq },
  sourceEventSeqs: [...every surface node the span covers],
})
```

The consequences are the interesting part:

- edits are **durable and replayable** — a replayed session reaches the same surface without the
  plugin;
- edits are **visible** — the conversation in the UI shows what the model actually kept;
- edits are **priced immediately** — `ctx.tokenMeter` re-prices the surface, so the next meter line
  reports the truth rather than an estimate of the request;
- and the port inherits two message-protocol rules the paper did not have to care about: an
  `assistant/message` cannot carry `sourceEventSeqs` (its source is the stream envelope), so an
  assistant reply can be covered by a span but not rewritten in place; and a tool result cannot be
  removed alone, because the provider rejects a request whose call has no result.

## The three invariants

Freehand hands violation handling to the provider ("reverted, with the error shown"). This port
checks locally instead, because a rejected request costs a whole turn and teaches the model nothing:

1. **Position, not arithmetic.** A `replaces` span is resolved by looking up both ids on the current
   surface and slicing between their positions; `sourceEventSeqs` is that slice. A span over a node a
   previous edit produced therefore cites the replacement node, and a run of event numbers is never
   assumed. Ids the model could not have seen — because they were appended after the mirror it read —
   are refused with "re-read the file", and those newer nodes are never treated as deleted.
2. **Pairs stay together.** A span that contains an assistant tool call must contain the results
   answering it, and the other way round. The refusal names the call id and the item, so the model
   can widen or shrink the span in one step.
3. **Atomic refusal.** Any rejected edit leaves the file exactly as written (`state.blocked` keeps
   the bytes) and reports the reason in `status`; nothing is half-applied.

## Deviations from the paper

| Freehand | This port | Why |
| --- | --- | --- |
| "turn" = one model call | "after every model call"; a DSH turn is one user input | otherwise the prompt promises one line per user input while the runtime emits one per step |
| the file is the request | the file mirrors the surface; edits become durable replacements | DSH requests are frozen |
| delete or reorder anything, let the API complain | assistant replies can only be covered by a span; tool results are shortened, not dropped; in-place reordering is refused in favour of `"replaces"` | keeps replay and pairing intact, and fails cheaper |
| dollar figure per turn | cost per model call, labelled by `prices.currency`; the preset configures DeepSeek's published peak CNY prices, and host `usage.costUsd` is the USD fallback | DSH `0.2.x` keeps no universal price table, and provider tables are not in one currency |
| a container per run | session-scoped `.freehand/<sessionId>/context.json`, path repeated on every meter line | isolates concurrent sessions in the same workspace, and keeps the path as permanently in view as upstream's in-prompt `transcript.json` |
| images pasted into the transcript | `"images": ["path/to/image.png"]` admitted via Host `attachments` service; raw base64 in `text` is refused | DSH image blocks reference durable attachments, not raw base64 text |
| no runtime reminders | `suppressRepeatReminder: true` filters Host `repeat-tool-reminder` on `tools/post-execute` | keeps A1 non-intervention without mutating the user's global profile |
| no workspace instructions | no injected instructions either (`complete: true`) | the model can `cat AGENTS.md` if it decides to — that is the point |
| no runtime context | working directory, sandbox and approval policy still reach the model | without them the model writes commands the sandbox refuses: correctness, not scaffolding |

## Verification

Three offline suites run the plugin against a session stand-in whose surface semantics match
`@deepseek-ai/dsh-session` (append, positional replace, and the requirement that a replacement cites
everything it shadows). They cover the whole edit flow, span indexing across a previous edit, both
directions of the pairing rule, the one-shot cross-platform tool restriction, git exclusion for a
plain repository and a linked worktree, the text-only guard, the meter's growth figure, separate
`cacheRead`/`cacheWrite` billing, session-scoped isolation, multimodal `"images"` admission, reorder
refusal, and `repeat-tool-reminder` suppression.

Beyond that, the port was exercised in real sessions on DSH `0.2.2-rc.5`: a model pruned its own
context from 74,637 to 49,681 priced tokens, a second run over the same workspace landed a span whose
`sourceEventSeqs` was `[16, 54]` — a non-contiguous pair of event numbers, i.e. the surface slice and
not a numeric run — and the request that followed was accepted, with every tool call still paired
with its result.

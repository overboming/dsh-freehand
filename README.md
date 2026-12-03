# dsh-freehand

<div align="center">
<b>A DeepSeek Harness agent preset that gives the model a shell, its own memory, and a meter — and decides nothing else.</b><br />
<sub>A port of Microsoft Research's <a href="https://arxiv.org/abs/2612.02442">Freehand</a> harness (arXiv:2612.02442, <a href="https://github.com/microsoft/FreeHand">microsoft/FreeHand</a>).</sub><br /><br />
<a href="https://www.npmjs.com/package/dsh-freehand"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-freehand" /></a>
<a href="https://www.npmjs.com/package/dsh-freehand"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-freehand" /></a>
<a href="https://github.com/overboming/dsh-freehand/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/overboming/dsh-freehand/actions/workflows/ci.yml/badge.svg" /></a>
<a href="https://github.com/overboming/dsh-freehand/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/overboming/dsh-freehand?style=social" /></a>
<a href="https://opensource.org/licenses/MIT"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
<img alt="DSH 0.2.2-rc.5+" src="https://img.shields.io/badge/DSH-0.2.2--rc.5%2B-4d6bfe" />
<img alt="Tests" src="https://img.shields.io/badge/tests-offline%20%C2%B7%2027%20checks-brightgreen" />
</div>

<div align="center">
  <a href="./README.zh-CN.md">简体中文</a> · <b>English</b>
</div>

<img src="./docs/social-preview.png" alt="dsh-freehand — a Freehand agent preset for DeepSeek Harness" width="100%" />

Mainstream agent harnesses decide a great deal before the model has seen the task: prompts prescribe
a workflow, tool suites and timeouts fix how to act, and threshold compaction decides what to
remember. Freehand argues those presets are a crutch for weak models and a cage for strong ones, and
keeps exactly three things:

| Pillar | In this preset |
| --- | --- |
| **A short descriptive prompt** | ~300 words (the paper's are 202) describing only how the runtime works, registered with `complete: true` — no harness identity, no workflow, no reminders |
| **One shell** | `bash` (or `pwsh` on a composition that mounts only that), with a `timeoutMs` the model picks per command; every other tool a Host injects is restricted away |
| **A meter, and its own memory** | the conversation is a file the model edits; every model call ends with one line carrying the context size, tokens, cost, elapsed time, how much it grew since the last curation, and the path of that file |

Deliberately absent: file/search/todo/plan/goal/subagent/skill/web tools, and both compaction rows
(`compaction-basic`, `tool-result-pruner`) that the paper's experiments single out.

## Install

```sh
dsh plugin --profile web add dsh-freehand
```

or, in the Web or Desktop app, open **Plugins → Add plugin**, paste `dsh-freehand`, and install.
For a local checkout, point that wizard at the repository directory instead.

Until the package is on npm, the repository installs straight from git — the same bundle, no registry:

```sh
dsh plugin --profile web add github:overboming/dsh-freehand
```

Then start a new session and choose **Freehand** in the Agent preset list — it sits right after
**Minimal**.

| Plugin | DSH |
| --- | --- |
| `0.1.x` | `0.2.x` (`0.2.2-rc.5` verified) |

The caret range of a `0.x` release does not span a minor version, so one plugin minor serves one DSH
minor line: when DSH moves to `0.3`, this plugin gets a `0.2.0` with a matching `engines.dsh`. Stable
versions publish to npm's `latest`; a prerelease publishes under `alpha`, so `latest` keeps pointing
at the last stable cut.

## The context file

`<workspace>/.freehand/<sessionId>/context.json` (isolated per session by default, with its exact path repeated as `context file:` on every meter line) mirrors the messages that will be sent, in order, each with the
durable id it came from:

```json
{
  "how_to_edit": ["…9 rules, rendered by the plugin…"],
  "tools": "bash only; every other tool this Host mounts is denied",
  "workspace": "added .freehand/ to .git/info/exclude",
  "status": "context edit applied: 1 change, 74,637 -> 9,681 context tokens.",
  "items": [
    { "seq": 12, "role": "user", "text": "Find every TODO and summarise them by file." },
    { "seq": 13, "role": "assistant", "text": "Searching.",
      "toolCalls": [{ "id": "call_1", "name": "bash", "arguments": "{\"command\":\"grep -rn TODO .\"}" }] },
    { "seq": 14, "role": "tool", "callId": "call_1", "text": "src/a.ts:12: // TODO: tidy this" }
  ]
}
```

The model edits it with any tool it likes (`jq`, `python3`, `sed`), and four operations are honoured:

| What the model writes | What the harness does |
| --- | --- |
| changes an item's `text` | replaces that message in place |
| adds `{"replaces": [startSeq, endSeq], "text": "…"}` | swaps that contiguous span for one message of its own |
| drops items | folds each run of dropped items into one short note; a dropped tool result becomes `[pruned]`, because a tool call and its result must stay paired |
| adds `"images": ["path/to/image.png"]` on a `user` or `replaces` item | validates the local image (PNG/JPEG/WebP/GIF), stores it via the Host `attachments` service, and injects a native DSH `{ type: 'image', attachment }` block for the next turn |

## How an edit becomes context

A DSH request is frozen before it is sent, so the file cannot replace the request. The plugin commits
each edit as the same **durable surface replacement** compaction uses
(`session.append(..., { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs })`). Edits
are therefore replay-safe, visible in the conversation, and immediately priced by the token meter —
which is what the next meter line reports.

Three properties keep this honest, and are enforced locally rather than left to the provider:

- **Resolved by position, not by arithmetic.** A span is looked up on the current surface, and
  `sourceEventSeqs` is exactly the nodes inside it. A second edit over a node the first edit produced
  therefore works, and a guessed id is refused instead of applied.
- **Pairs stay together.** A span that would separate an assistant tool call from the result
  answering it is refused, naming the call id and the item; the request would otherwise be rejected.
- **Its own output is safe.** Items appended after the model last read the file are never treated as
  deleted by it.

A refused edit is refused as a whole and explained in `status`; the file is left exactly as the model
wrote it, so it can fix it and the edit applies on the next turn.

## The meter line

```
[freehand] turn 4, step 7 | context 58,400 tokens (5.8% of 1,000,000), +8.7k since last edit | 74k in (46k cached) 2.9k out | 6.1 min elapsed | 1 context edit (last 75k -> 50k) | ¥1.94 | context file: .freehand/session-2f1a/context.json
```

It is an ordinary user message, so the model may keep it, shorten it, or prune it too. Only the
growing side of the figure matters for the decision it is there to support: *is this context worth
curating yet?* The cost column comes from `config.prices` (the preset ships DeepSeek's published
peak-hour prices, in CNY) and falls back to the host's own `usage.costUsd`, in dollars.

**One line per model call.** Upstream Freehand calls one model call plus its tool runs a "turn",
increments it immediately before the call, and appends the footer after that turn's tool runs — so
upstream's *turn* is a DSH *step*. Since DSH reserves "turn" for one user input, the prompt says
"after every model call" and the line prints both numbers. Carrying the path on every line is the
equivalent of upstream naming `transcript.json` in the system prompt: a DSH turn can run a hundred
steps, and an affordance mentioned once per user input goes stale inside a long one.
The paper reports activation rising with the *turn* count on its own behaviour — 0.2% of short
AutomationBench tasks edited, 59–64% on 63–110-turn Terminal-Bench Science — with no rules on when
to prune, and this port keeps that: nothing here tells the model when to curate.

## Workspace hygiene

On the first write, `.freehand/` is appended once to the repository's own `.git/info/exclude`
(labelled `# dsh-freehand-preset`), so it never appears in `git status` or a `git add .`. The
project's `.gitignore` is never touched. A linked worktree is followed through its `gitdir:` pointer
and `commondir`; outside a repository, or read-only, the write is skipped and the file says why.

## Configuration

The preset mounts the plugin with defaults; override them on the `freehand-context` row if needed.

| Key | Default | Meaning |
| --- | --- | --- |
| `file` | `.freehand/context.json` | context file path/template, relative to the session working directory (supports `{sessionId}`) |
| `sessionScoped` | `true` | isolate each session under `.freehand/<sessionId>/context.json` so concurrent sessions never collide |
| `meter` | `true` | append the meter line after every model call (a DSH step) |
| `maxItemChars` | `0` | truncate long item text in the file only (0 keeps everything) |
| `maxBase64TextChars` | `2048` | refuse text that looks like a pasted base64 payload (0 disables) |
| `maxImageBytes` | `10485760` | max bytes per local image referenced via `"images": [...]` (0 disables) |
| `singleTool` | `true` | restrict every inherited tool away from this preset's agents |
| `keepTools` | platform default | shell names to keep, tried in order (`['bash','pwsh']`, or `['pwsh','bash']` on Windows) |
| `gitExclude` | `true` | record `.freehand/` in `.git/info/exclude` |
| `suppressRepeatReminder` | `true` | filter out Host-level `repeat-tool-reminder` injections on Freehand agents |
| `prices` | `null` (the preset sets DeepSeek peak prices) | `{ input, output, cacheRead, cacheWrite, currency }` per million tokens (`cacheRead`/`cacheWrite` default to `input`, `currency` to `$`); overrides host-reported cost when set |

## Limits

- Pasting raw `data:image/…;base64,…` into `text` is refused; pass local file paths via `"images": ["path/to/image.png"]` instead (requires the Host `attachments` service).
- Existing items cannot be reordered in place on a DSH surface; moving an item past another is refused with instructions to rewrite the span via `"replaces": [startSeq, endSeq]`.
- Shell `maxTimeoutMs` (default 10 min) is owned by the Host's `@deepseek-ai/dsh-bash-local` service rather than `dsh-tool-bash`; raise `maxTimeoutMs` to `86400000` in your DSH profile if you need 24h commands.
- Editing the plugin itself needs a DSH restart — the Host reuses the module generation it already imported.
- DSH `0.2.x` keeps no universal price table. The preset sets `config.prices` to DeepSeek's published **peak**-hour prices for `deepseek-flash` (`¥2` uncached input, `¥0.04` cache read, `¥8` output per million tokens; off-peak is exactly half). On another route, override that row with that provider's table or delete it to fall back to host-reported `usage.costUsd` in USD.

## Tests

```sh
npm test
```

Three offline suites drive the plugin against a session whose surface semantics match
`@deepseek-ai/dsh-session` (append, positional replace, source citations): `test/offline.mjs` walks
the whole edit flow, `test/features.mjs` covers span indexing and pairing, the tool restriction, git
exclusion (plain repo and linked worktree), the text-only guard and the meter's growth figure, and
`test/parity.mjs` verifies separate `cacheRead`/`cacheWrite` billing, host cost & `config.prices`
precedence, session-scoped isolation, multimodal `"images"` admission, reorder refusal, and
`repeat-tool-reminder` suppression. No model call, no network, no DSH process.

## Credits

The design is Microsoft Research's: *Freehand: The Bitter Lesson Comes to Agent Harnesses*,
[arXiv:2612.02442](https://arxiv.org/abs/2612.02442), code at
[microsoft/FreeHand](https://github.com/microsoft/FreeHand) (MIT). This repository is an independent
port to the DeepSeek Harness plugin model; the harness itself, its prompt and its experiments are
theirs.

MIT © 2026 Zhang Chen

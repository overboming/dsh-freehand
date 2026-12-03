# dsh-freehand

<div align="center">
<b>一个把「shell、自己的记忆、一块表」交给模型，其余什么都不替它决定的 DeepSeek Harness Agent 预设。</b><br />
<sub>移植自微软研究院的 <a href="https://arxiv.org/abs/2612.02442">Freehand</a> 框架（arXiv:2612.02442，<a href="https://github.com/microsoft/FreeHand">microsoft/FreeHand</a>）。</sub><br /><br />
<a href="https://www.npmjs.com/package/dsh-freehand"><img alt="npm version" src="https://img.shields.io/npm/v/dsh-freehand" /></a>
<a href="https://www.npmjs.com/package/dsh-freehand"><img alt="npm downloads" src="https://img.shields.io/npm/dm/dsh-freehand" /></a>
<a href="https://github.com/overboming/dsh-freehand/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/overboming/dsh-freehand/actions/workflows/ci.yml/badge.svg" /></a>
<a href="https://github.com/overboming/dsh-freehand/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/overboming/dsh-freehand?style=social" /></a>
<a href="https://opensource.org/licenses/MIT"><img alt="License: MIT" src="https://img.shields.io/badge/License-MIT-yellow.svg" /></a>
<img alt="DSH 0.2.2-rc.5+" src="https://img.shields.io/badge/DSH-0.2.2--rc.5%2B-4d6bfe" />
</div>

<div align="center">
  <b>简体中文</b> · <a href="./README.md">English</a>
</div>

<img src="./docs/social-preview.png" alt="dsh-freehand —— 给 DeepSeek Harness 的 Freehand 预设" width="100%" />

主流 harness 会在模型看到任务之前就替它决定许多事：prompt 规定工作流、工具集与超时规定怎么动手、阈值压缩规定记住什么。Freehand 的主张是——这些预设对弱模型是拐杖，对强模型是笼子。它只留三样东西：

| 支柱 | 本预设里的形态 |
| --- | --- |
| **一段描述性 prompt** | 约 300 词（论文那份 202 词），只讲运行时怎么工作，用 `complete: true` 注册为**整个** system prompt：没有 harness 身份、没有工作流、没有任何提醒 |
| **一个 shell** | `bash`（只挂 pwsh 的组合里就是 `pwsh`），每条命令的超时由模型自己给；Host 注入到每个组合里的其他工具一律裁掉 |
| **一块表 + 自己的记忆** | 对话是一份模型可以编辑的文件；**每次模型调用**后一行状态，包含上下文大小、token、费用、耗时、「距上次整理又涨了多少」，以及那个文件的路径 |

故意不挂：文件/搜索/todo/计划/目标/子代理/技能/联网这些工具，以及 `compaction-basic`、`tool-result-pruner` 这两行——它们正是论文实验里被点名批评的阈值自动压缩。

## 安装

```sh
dsh plugin --profile web add dsh-freehand
```

或在网页版 / 桌面版里打开 **Plugins → Add plugin**，搜索 `dsh-freehand` 安装。本地开发时，在那个向导里指向本仓库目录即可。

包还没上 npm 之前，可以直接从 git 装（同一份 bundle，不走 registry）：

```sh
dsh plugin --profile web add github:overboming/dsh-freehand
```

然后新建会话，在「Agent 预设」里选 **Freehand**（它排在「极简模式」后面）。

| 插件 | DSH |
| --- | --- |
| `0.1.x` | `0.2.x`（已验证 `0.2.2-rc.5`） |

`0.x` 的 caret 不跨 minor，所以一个插件 minor 服务一条 DSH minor 线：DSH 到 `0.3` 时本插件出 `0.2.0`，`engines.dsh` 同步跟进。正式版发到 npm 的 `latest`；预发布发到 `alpha`，`latest` 始终停在最近一个稳定版。

## 上下文文件

`<工作区>/.freehand/<sessionId>/context.json`（默认按会话隔离，精确路径在**每一行** meter 的 `context file:` 里重复给出）会镜像「即将发出去的消息」，按顺序排列，每条带着它来自的持久 id：

```json
{
  "how_to_edit": ["…插件生成的 9 条规则…"],
  "tools": "bash only; every other tool this Host mounts is denied",
  "workspace": "added .freehand/ to .git/info/exclude",
  "status": "context edit applied: 1 change, 74,637 -> 9,681 context tokens.",
  "items": [
    { "seq": 12, "role": "user", "text": "把仓库里所有 TODO 找出来，按文件汇总。" },
    { "seq": 13, "role": "assistant", "text": "先搜一遍。",
      "toolCalls": [{ "id": "call_1", "name": "bash", "arguments": "{\"command\":\"grep -rn TODO .\"}" }] },
    { "seq": 14, "role": "tool", "callId": "call_1", "text": "src/a.ts:12: // TODO: tidy this" }
  ]
}
```

模型用自己顺手的工具（`jq`、`python3`、`sed`）改它，支持四种操作：

| 模型写的 | 框架做的 |
| --- | --- |
| 改某条的 `text` | 就地把这条消息替换掉 |
| 加一条 `{"replaces": [startSeq, endSeq], "text": "…"}` | 把这段连续节点换成它自己的一段话 |
| 直接删条目 | 连续被删的一段折叠成一条短注；被删的 tool 结果变成 `[pruned]`，因为 tool call 和它的结果必须成对 |
| 在 `user` 或 `replaces` 条目上附带 `"images": ["path/to/image.png"]` | 校验本地图片（PNG/JPEG/WebP/GIF），通过宿主 `attachments` 服务持久化，并注入原生 DSH `{ type: 'image', attachment }` 块供下一轮查看 |

## 编辑是怎么生效的

DSH 的请求在发出前就被冻结了，所以文件不可能直接替换请求。插件把每次编辑落成 **durable surface replacement**——就是 DSH 自己压缩历史用的那套（`session.append(..., { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs })`）。因此编辑可回放、在对话里看得见、并且立刻被 token meter 重新计价——下一轮那行表里的数字就是它。

三条性质保证这不出错，且都是本地强制、不依赖提供方报错：

- **按位置解析，不按数字盲推。** 区间是在**当前 surface**上定位的，`sourceEventSeqs` 就是区间内的那些节点。所以「对上一次编辑产生的新节点再编辑一次」是正确的，而猜一个没见过的 id 会被拒绝而不是照做。
- **配对不能拆。** 区间若把 assistant 的 tool call 和回答它的结果分到两边，整条编辑被拒，并指出 call id 与条目号——否则请求会被提供方直接打回。
- **它自己的输出是安全的。** 渲染之后才追加进表面的节点，永远不会被当成「模型删掉的」。

被拒的编辑是**整条原子拒绝**，原因写进 `status`，磁盘上的文件原样保留，模型改好下一轮就生效。

## 那行表

```
[freehand] turn 4, step 7 | context 58,400 tokens (5.8% of 1,000,000), +8.7k since last edit | 74k in (46k cached) 2.9k out | 6.1 min elapsed | 1 context edit (last 75k -> 50k) | ¥1.94 | context file: .freehand/session-2f1a/context.json
```

它只是一条普通 user 消息，模型可以留着、缩短，甚至当垃圾删掉。真正支撑决策的是「涨」的那部分：**这些上下文现在值不值得整理一次。**费用那一列来自 `config.prices`（预设里配的是 DeepSeek 官方**高峰**时段价，人民币），没配就回落到宿主上报的 `usage.costUsd`（美元）。

**一行 = 一次模型调用。** 上游 Freehand 把「一次模型调用 + 它跑掉的命令」叫作一个 *turn*：`turn` 在调用前自增，那行状态在该轮工具跑完后追加——所以上游的 turn 等于 DSH 的 step。DSH 里 turn 是一条用户输入，因此 prompt 写的是「after every model call」，那行表同时给出 turn 和 step 两个编号。路径每行都带上，对应的是上游把 `transcript.json` 写进 system prompt：DSH 一个 turn 能跑上百步，只在每轮第一次提到的能力会在长任务里过期。论文自己的统计也说明激活率跟着 turn 数走（AutomationBench 约 14 轮 → 0.2% 的任务整理过，Terminal-Bench Science 63–110 轮 → 59–64%），而且**没有任何「何时该整理」的规则**——这个预设同样不加。

## 工作区卫生

首次写入时，把 `.freehand/` 追加一次到仓库自己的 `.git/info/exclude`（带 `# dsh-freehand-preset` 注释），于是它不会出现在 `git status`，也不会被 `git add .` 带进提交。**绝不改项目自己的 `.gitignore`**。git worktree 会顺着 `.git` 文件里的 `gitdir:` 和 `commondir` 找到公共 git 目录；不在仓库里或没有写权限时静默跳过，并把原因写进文件的 `workspace` 字段。

## 配置

预设按默认值挂载插件；需要时在 `freehand-context` 这一行覆盖。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `file` | `.freehand/context.json` | 上下文文件路径/模板（相对会话工作目录，支持 `{sessionId}` 占位符） |
| `sessionScoped` | `true` | 按会话隔离为 `.freehand/<sessionId>/context.json`，避免并发会话互相覆盖 |
| `meter` | `true` | 是否在每次模型调用（DSH 的 step）后追加那行表 |
| `maxItemChars` | `0` | 只在文件里截断超长条目（0 = 不截断） |
| `maxBase64TextChars` | `2048` | 看起来像 base64 粘贴体的文本直接拒绝（0 = 关闭） |
| `maxImageBytes` | `10485760` | `"images": [...]` 单张图片体积上限字节数（0 = 关闭） |
| `singleTool` | `true` | 把继承来的工具全部裁掉，只留预设自己的 shell |
| `keepTools` | 按平台 | 保留的 shell 名，按顺序尝试（`['bash','pwsh']`，Windows 上是 `['pwsh','bash']`） |
| `gitExclude` | `true` | 把 `.freehand/` 写进 `.git/info/exclude` |
| `suppressRepeatReminder` | `true` | 在 Freehand 预设代理上过滤宿主级 `repeat-tool-reminder` 注入 |
| `prices` | `null`（预设里已配 DeepSeek 高峰价） | `{ input, output, cacheRead, cacheWrite, currency }`（每百万 token 单价，`cacheRead`/`cacheWrite` 缺省回退到 `input`，`currency` 缺省 `$`），优先级高于宿主上报的单步费用 |

## 边界

- 禁止直接往 `text` 粘贴 `data:image/…;base64,…`；看图请通过 `"images": ["path/to/image.png"]` 传入本地文件路径（需宿主挂载 `attachments` 服务）。
- DSH 的 surface 替换是就地进行的，不支持直接移动既有条目顺序；重排既有条目会被显式拒绝并提示用 `"replaces": [startSeq, endSeq]` 按目标顺序重写。
- Shell 最大超时 `maxTimeoutMs`（默认 10 分钟）由宿主级 `@deepseek-ai/dsh-bash-local` 控制而非 `dsh-tool-bash`；如需对齐论文 24 小时上限，可在 DSH profile 中将 `dsh-bash-local` 的 `maxTimeoutMs` 调至 `86400000`。
- 改插件本身需要重启 DSH——宿主会复用它已经 import 的模块代。
- DSH `0.2.x` 不自带全局价目表。预设把 `config.prices` 配成 DeepSeek `deepseek-flash` 的官方**高峰**时段价（每百万 token：未命中输入 ¥2、命中 ¥0.04、输出 ¥8；空闲时段正好减半）。换别的 route 时在该行覆盖成对应价目，或整行删掉，回落到宿主上报的美元 `usage.costUsd`。

## 测试

```sh
npm test
```

三个离线套件，都用「表面语义与 `@deepseek-ai/dsh-session` 一致」的假 session 驱动插件（append、按位置替换、引用来源）：`test/offline.mjs` 走完整的编辑流程，`test/features.mjs` 覆盖区间索引与配对、工具裁剪、git 排除（普通仓库与 worktree）、纯文本守卫以及表里的增量，`test/parity.mjs` 覆盖 `cacheRead`/`cacheWrite` 分账、宿主费用与 `config.prices` 优先级、会话文件隔离、多模态 `"images"` 接入、重排显式拒绝以及 `repeat-tool-reminder` 拦截。不调模型、不联网、不起 DSH 进程。

## 致谢

设计属于微软研究院：*Freehand: The Bitter Lesson Comes to Agent Harnesses*，[arXiv:2612.02442](https://arxiv.org/abs/2612.02442)，代码在 [microsoft/FreeHand](https://github.com/microsoft/FreeHand)（MIT）。本仓库是把它移植到 DeepSeek Harness 插件模型上的独立实现；harness 本体、那段 prompt 和全部实验都是他们的。

MIT © 2026 Zhang Chen

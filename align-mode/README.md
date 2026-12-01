# align-mode · 交付对齐模式

> **定位**：模型与人类的**实时对齐**机制 —— 提高准确性与人类对项目的掌握度。
> **不是** plan mode 的优化，**不是**审批闸门，**与 plan mode 没有任何关系**。
> 对齐版本：DSH **0.2.3-alpha.2**（16 条契约逐条核实，见 §7）。
> 当前状态：P1（场景调优）、P2（用户主改可靠性）、**返工能力**、**第一轮可靠性修复**、**开关接口与第二轮 bug 修复**均已完成并实测。

---

## 1. 它解决什么问题

三个真实失败模式：

1. **AI 太爱不做规划直接开始**。你反复说"先计划"，它计划完就认为可以动手了。
2. **产出一次性倒出来，人类无法逐段控制**。而只让它在聊天里输出的话，永远是一大段文本，更难限缩。
3. **方向走错后只能推倒重来**，却没有安全的返工路径 —— 要么默默覆盖已确认的内容，要么从头开始。

关键判断：**AI 必须真的动手写文件（尤其是 md 文档）**。内容只有落到磁盘上，你才能在**真实内容**上直接修改，而不是用语言描述你想改什么。

所以本插件提供的不是"拦截"，而是**一个 AI 自主决定何时使用的工具**：把一块内容交出来 → 真正落盘 → 当场与你对齐 → 你可以在文件里直接改 → 它重新读取你的版本再继续。

## 2. 核心差异：给场景，不给死规则

| 不做 | 理由 |
|---|---|
| 不限制单块体积（无 chars/lines 上限） | 死规则会干扰 AI 的自主判断 |
| 不强制拦截 `write` / `edit` | 同上 |
| 不绑定 plan mode | plan mode 不让 AI 动手，反而是问题所在 |

取而代之：工具的**描述**说明"做什么"，一段**使用场景**（提示词段落）说明"什么场合适合用"，**用不用、一次交付多少由 AI 判断** —— 场景文字里明确写着"判断权在你"。

## 3. 工作流程

```
AI 产出一块内容
      │
      ▼
align_deliver({ path, content, note })    ← AI 自主决定调用
      │
      ├─ 真正写入文件（create / append / replace；已存在则追加）
      │
      ▼
弹出审阅卡片（detail 以 Markdown 渲染，可直接读全文）
      │
      │   ⚑ 此时你可以**直接编辑这个文件**（卡片不会挡住你）
      │
      ▼
你选一个：
   ● 确认，继续下一段 (Recommended)
   ● 我改过了，按我的版本继续
   ● 方向要微调
   ● 方向不对，推倒重来          ← 触发下面的返工流程
   ● 先解释这一块
      │
      ▼
工具返回**结构化结果**（含 outcome 枚举）→ AI 据此继续
```

## 4. 返工能力（本次新增）

方向走错、不得不返工时，**AI 可以主动发起返工**，而不是默默覆盖：

```
AI 或你在卡片里判定「方向不对」
      │
      ▼
AI 调用 align_deliver({ path, mode: 'rework', reason: '新方向是…' })
      │
      ├─ ① 先把原内容备份到 <file>.rework-backup-<时间戳>   ← 可随时取回
      │
      ▼
弹出「返工对齐」卡片：展示返工原因 + 完整原内容
   ● 同意，按这个新方向重写 (Recommended)
   ● 新方向我还想调整
   ● 先不返工，保留现状
      │
      ▼
只有你同意后，AI 才重写（且分块交付、逐块确认）
```

**三种结果都被实测覆盖**：同意 → 重写并保留备份；想调整 → **不写入**，要求 AI 先更新方案；保留现状 → **不写入**。

### 实测记录（rc.5，真实模型）

```
[align] wrote append ...rework-demo.md (+54 chars)
[align] choice=方向不对，推倒重来
[align] backed up -> ...rework-demo.md.rework-backup-2026-10-30T07-23-10-538Z
[align] wrote replace ...rework-demo.md (+231 chars)      ← 方向获批后才重写
[align] wrote append ...rework-demo.md (+245 chars)
[align] wrote append ...rework-demo.md (+160 chars)
```

模型自述：
> 你判定方向不对后，**我没有直接覆盖**，而是走 `mode=rework`：原内容**已备份**到 …，并**先与新方向对齐**（目标与读者优先，实现细节降为附录）。

## 5. 用户主改的可靠性保障（P2）

「我改过了」是这套设计的灵魂，所以它有**程序级**保障：

| 机制 | 作用 |
|---|---|
| 检测外部改动 | 交付前若文件与上次我们写入的不一致，判定为你直接改过，并在卡片上标注 ⚑ |
| 记录用户增量 | 在你改动的**那一刻**固定下"你相对我们上次写入新增了哪些行"（基线不能事后补算） |
| 校验未被回退 | 后续写入若让这些行消失，返回里带 `lostUserLines` 并在卡片和结果中明确告警 |
| 误点检测 | 你选了「我改过了」但文件内容其实没变，它会提示 AI 先确认，**不要假设看不见的改动** |

> 诚实说明：行级比对是**启发式**（按去空白后的行文本），不是语义判断。它用于发现"明显被吞掉"，不做内容理解。

## 6. 工具描述与参数（照官方风格写）

参考官方 `write` / `edit` / `ask_user_question` 的写法做了三处对齐：

| 官方做法 | 本插件的做法 |
|---|---|
| 工具描述**一两句话**说清做什么，细节放参数描述 | 工具描述 4 句：做什么、立即落盘、何时用/不用、何时改用 rework |
| 参数描述精确，含顺序提示与默认值 | `path` 写明 "Provide path before content"；`mode` 逐值解释；`reason` 标注仅 rework 用 |
| 推荐项**放第一个并加 `(Recommended)`** | 确认项与返工同意项都遵守此约定 |
| **结构化 output**（不是纯字符串） | 见下 |

### 结构化输出

```jsonc
{
  "path": "...",
  "operation": "create | append | replace | rework",
  "outcome": "confirmed | user_edited | redirected | rework_requested | explained | unanswered | unavailable",
  "writeState": "not_attempted | failed | committed | unknown",
  "observationState": "emitted | failed | skipped",
  "answerState": "answered | unanswered | unavailable | failed | cancelled",
  "message": "给模型的下一步指令（人类可读，也是渲染给模型的文本）",
  "userNote": "你的意见原文",
  "backupPath": "返工备份路径",
  "lostUserLines": 0
}
```

三个新字段是**阶段状态**，不是一个笼统的"成功/失败"：

| 字段 | 取值 | 含义 |
|---|---|---|
| `writeState` | `not_attempted` | 提交前就停了（读失败、策略拒绝、取消、备份失败等），磁盘未被改动 |
| | `failed` | 后端明确拒绝或拒绝式失败（版本冲突、权限、非普通文件、非文本），磁盘未被本次写入改动 |
| | `committed` | 后端确认写入已发布 |
| | `unknown` | 写入过程中出现 I/O 错误，**后端无法确定是否已提交** —— 此时不声称未改动，message 要求先用原生 read 核验 |
| `observationState` | `emitted` / `failed` / `skipped` | `skipped` 只在显式关闭 `emitObserved` 时出现；`failed` 表示**已写入但观测桥接失败**，message 给出原生 read 的恢复指引，且不会重写 |
| `answerState` | `answered` / `unanswered` / `unavailable` / `failed` / `cancelled` | 区分"没有应答方"、"有应答方但没答"、"应答方报错"、"等待被取消"四种情况，任何一种都不当作同意 |

`message` 与 `userNote` 都会出现在 `output.render` 输出的 JSON 里，所以模型看得见 —— 自由输入不会只躺在结构化字段中。

程序化调用方可以按 `outcome` 分支，而不是解析散文。同时提供 `presentationMeta`（与官方 `write` 一致）供 host 侧消费者使用 —— 内置 Web 客户端不消费它，但这是官方约定，便于将来接入。

## 7. 版本对齐与未来兼容性

### 7.1 已核实的契约（0.2.3-alpha.2，rc.5 亦成立）

只依赖**公开可校验**的契约，不 import 任何 `@deepseek-ai/*` 裸包：

| # | 契约 |
|---|---|
| C1 | `ctx.tools.register(plainObject)` 接受普通对象，要求 `output{schema,render}`，拒绝保留名 `run_code` |
| C2 | `defineTool` 只是便利层（参数规格→JSON Schema + 校验包装） |
| C3 | `parameters` 必须是受支持的 JSON Schema（object 根） |
| C4 | `ask()`：声明 `intent` 则 `approve` 必须命中该问题自己的某个 `option.label`，否则 `BAD_INTENT` |
| C5 | `ask()`：声明 `intent` 必须带 `detail`，否则 `BAD_INTENT` |
| C6 | 无 answerer 时 `ask()` 抛 `NO_PROVIDER`；`answers` 形状为 `[{id, selected, custom?}]` |
| C7 | `systemPrompt.section` 要求 `order` 为 finite number |
| C8 | 问答卡片把 `question.detail` 以 Markdown 渲染 |
| C9 | `ctx.workingDirectory.ensure(agent, signal)` 返回当前绝对目录（官方 `write` 就是这样拿 cwd 的） |
| C10 | `ctx.sandboxPolicy.resolve({session})` 返回 `{mode, workspaceRoot, sessionId?}`，正是 `writeText` 的第五参 |
| C11 | `ctx.waterfall('fs/write-intent', target, exec, fallback)` 决定 `replaceIfVersion` / `createIfAbsent` |
| C12 | 写入成功后官方用**写入返回的版本**发 `fs/observed`（`const { version, ...result } = outcome`），不重新 stat |
| C13 | `writeText` 的 `replaceIfVersion` / `createIfAbsent` 由后端判定；`createIfAbsent` 走 `link()` 的 no-replace，是真原子条件创建 |
| C14 | `ctx.fs.processPath(target)` 是展示路径接口；`targetKey` 只能由 `resolve()` 产生 |

### 7.2 升级回归：一条命令

```bash
node align-mode/_test/compat-probe.mjs
node align-mode/_test/compat-probe.mjs --asar <app.asar 的绝对路径>
```

它**直接从当前 app.asar 读取实现**并逐条断言上表契约。0.2.3-alpha.2 实测：16/16 成立（rc.5 时同样 16/16）。不传 `--asar` 时自动在 `%LOCALAPPDATA%\Programs` 下按 `deepseek*harness` 找安装目录（目录名在不同机器上是空格名或连字符名，所以不写死）。退出码非 0 时指出破裂位置。

探针先做 C0：按 ASAR 正式头部布局读索引，用 asar 自带的 SHA256 `integrity` 逐条反证「起点 + 偏移 + 尺寸」口径正确（12 条样本全命中才算可信），再把所有条目的 `dataStart + offset + size` 与文件长度交叉校验 —— 只匹配字符串不够。**这条 C0 是 2026-12-01 补的**：原实现把数据区起点写成 `16 + JSON 长度`（正确是 `8 + head[4..7]`），每次读取都前移 3 字节，升级到 0.2.3-alpha.2 后表现为 C2/C5 假失败。

**每次升级后的标准动作**：跑探针 → 跑离线回归（`fs-contract` / `fs-concurrency` / `reliability`）→ 跑一次真实装配（`dsh-integration.mjs`）→ 有凭据时再跑一次真实模型。

## 8. 配置开关（全部可选，写错也不会崩）

写在 profile 的 `cordis.patch.yml` 里该插件行的 `config:` 下，改完重启 DSH 生效：

```yaml
- id: align-mode
  config:
    offerRework: true
    backupOnRework: true
    maxTrackedFiles: 256
```

| 开关 | 默认 | 作用 | 取值 |
|---|---|---|---|
| `enabled` | `true` | 总开关。`false` = 插件行仍在装配树里，但不注册工具、不注入场景段落 | boolean |
| `toolName` | `align_deliver` | 工具名（模型可见） | 小写字母开头、`[a-z0-9_]`、2–64 字符；不能是保留名 `run_code` |
| `teachScenario` | `true` | 是否写入「什么时候用它」的场景段落 | boolean |
| `scenarioText` | `''` | 覆盖默认场景文本，便于按项目调整 | string |
| `maxPreviewChars` | `16000` | 卡片里展示的内容上限 | 整数 0–1000000 |
| `echoAfterEditChars` | `0` | 「我改过了」时附带多少字符的当前内容；**0 = 让它自己 read** | 整数 0–1000000 |
| `backupOnRework` | `true` | 返工前是否备份原内容（关闭后卡片会明说"不会保留副本"） | boolean |
| `backupDir` | `''` | 备份目录；留空 = 与目标文件同目录 | string |
| `emitObserved` | `true` | 写入后是否补发 `fs/observed`（关闭会让随后的原生 `edit` 失败，见 §12.3） | boolean |
| `logPath` | `''` | 调试日志；**留空 = 完全不写盘** | string |
| `offerRework` | `true` | 交付卡片里是否提供「方向不对，推倒重来」 | boolean |
| `offerExplain` | `true` | 交付卡片里是否提供「先解释一下」 | boolean |
| `requireResolvedCwd` | `true` | 相对路径解析不出工作目录时**拒绝写入**（而不是悄悄落到别的目录） | boolean |
| `maxTrackedFiles` | `512` | 记着"上次交付了什么"的文件数上限，超出丢最旧的 | 整数 1–100000 |

**配置写错会怎样（这是开关接口的重点）**：

- 类型不符（`backupOnRework: "false"` 这种字符串）、越界（`maxTrackedFiles: 0`）、保留名（`toolName: run_code`）、未知键（拼错的开关）**都不会让插件崩**：逐条记录下来，按默认值继续跑。
- 诊断有三个出口：① 场景段落末尾一行 `> ⚠️ align_deliver 的配置有 N 处问题…`（模型能看到）；② 设了 `logPath` 时写 `[align] config issue: …`；③ 同一份日志里的 `[align] effective config: {...}` 会打印**实际生效**的整份配置。
- `enabled: false` 的日志是 `[align] disabled by config (enabled=false); nothing registered`——用它就能判断"到底关没关掉"。


## 9. 验证方式（四层）

| 层 | 手段 | 现状 |
|---|---|---|
| L1 | `node --check ./align-mode/plugin.mjs` | ✅ 通过 |
| L2 | 离线回归合计 **393 项**：`logic` 85、`fs-contract` 102、`fs-concurrency` 53、`reliability` 153（全部用显式 fake provider） | ✅ 全部通过 |
| L3 | 真实 DSH 装配：`_test/dsh-integration.mjs`（独立 profile + `plugin add` + 真实进程 + 开关三连测） | ✅ `PASS=13 FAIL=0 SKIP=2` |
| L4 | 真实模型驱动 + 你在 GUI 里实际点 | ⏳ 未运行：独立测试 profile 无 LLM 凭据；GUI 待安装 |

L3 的 2 条 SKIP 是「真实模型驱动 `align_deliver` 调用」与「交付后原生 edit 放行（真实模型）」，原因是 `MISSING_CREDENTIAL: llm-deepseek`。脚本把 SKIP 单独计数，不混进 PASS。

L3 的 13 条 PASS 里有 3 条是**在真实 DSH 进程里验开关**（同一个 profile 只改 `config:` 再跑两次）：`enabled: false` 时不注册工具、非法配置被逐条记录、非法 `toolName` 回退后仍注册 `align_deliver`。所以「配置 → 行为」这条链不只是离线单测里成立。

L2 的 44 条新增断言集中在 `reliability.test.mjs` 的 B-9 组，覆盖：配置归一化（未知键/类型/越界/保留名）、关闭备份时卡片不谎称已备份、返工卡被关闭时不再假装"用户选择保留现状"、写入已提交后立刻取消不崩、相对路径在 cwd 解析失败时拒绝写入、空文件 append 记成 append、`maxTrackedFiles` 上限、`processPath` 抛错退回 `displayPath`。

**关于探针自身的一个缺陷（已修）**：`compat-probe.mjs` 原来用 `16 + JSON 长度` 当数据区起点，而 asar 的正确起点是 `8 + head[4..7]`，二者差一个对齐填充 → 每次读源码都**向前错 3 字节**，导致 C2/C5 假失败（DSH 升级到 0.2.3-alpha.2 后暴露）。现在 C0 会用 asar 自带的 SHA256 `integrity` 逐条反证读取口径，哈希对不上就直接判 C0 失败——探针不能再悄悄读错地方。

> **跑 L3 时注意**：`dsh --profile <同一个名字> --from-default-profile ...` 会替换同名 profile，而该 profile 若装过本地 `link:` 包，替换过程会沿着 link 删进源目录（本机实测把 `align-mode/` 清空过）。所以每次用新的随机 profile 名。`dsh-integration.mjs` 已内置闸门，检测到 `link:` 依赖就以退出码 3 拒绝重建。细节见 `_test/VALIDATION.md` §8.1。

四类证据（源码线索 / fake provider 离线 / 真实 DSH 装配 / 真实模型）在 `_test/VALIDATION.md` 分列，不用测试条数替代证明。

## 10. 局限性

### 设计边界
- **依赖 AI 主动使用**（刻意的代价：换来自主性与灵活性）。若它某次没用，你说一句即可。
- 只覆盖这个工具；AI 若改用 `write` 就绕过对齐（实测它没有）。
- **不是裁判**：保证"你看到了"，不保证"内容是对的"。
- 不做代码 debug 辅助、不做违规检测、不做体积护栏（均为你的明确决定）。

### 平台约束
- 卡片受限于问答卡：无并排 diff、无行内评论、无多块批量确认。
- 子代理内调用不弹卡（live child 不能调人类交互）。
- 无 UI 环境无法对齐（已写入但明确告知未送达，不假装成功）。
- 不能新增持久 session 事件 → 交付状态是内存派生缓存，重启即失（用户增量基线与漏检告警同样如此）。
- desktop profile 由 Electron 独占 → 安装必须走 GUI。

### 尚未对齐的拓展性差距（诚实记录）
- 官方 `write` 走 `ctx.fs`：`resolve` → `fs/write-intent` 瀑布 → `writeText(target, content, intent, signal, policy)`，因此能参与文件系统策略、沙箱与观察策略。
- **本插件现在走同一条路径**：`ctx.workingDirectory.ensure` 拿 cwd、`ctx.fs.resolve` 拿 target、`ctx.waterfall('fs/write-intent')` 拿 intent、`ctx.sandboxPolicy.resolve({session})` 拿逐调用策略、`ctx.fs.writeText(target, next, intent, signal, policy)` 提交。旧的 `node:fs` 写入路径已删除，`node:fs` 现在只用于可选的调试日志。
- 剩下的是渲染层：官方工具还有 `presentCall()` / `presentResult()`，内置 Web 客户端不消费；要拿到原生级渲染需注册 `tool.call.toolview` 客户端插件（不在本轮范围）。
- 仍未承诺的是**跨实例/跨编辑器互斥**：`withLock` 只在本 apply 实例内串行，见 §12.5。

### 版本脆弱性
- 依赖的 16 条契约是从**编译产物**读出的实现细节；上游重构可能改变措辞或结构 → 用 §7.2 的探针把关。

## 11. 文件清单

| 文件 | 作用 |
|---|---|
| `plugin.mjs` | 插件本体（工具 + 场景段落），只依赖 `node:` 内置模块 |
| `cordis.patch.yml` | 装配层 |
| `package.json` | bundle 清单（`dsh.bundle.patch`） |
| `_test/logic.test.mjs` | 离线单测 85 项（工具契约、文案、分支） |
| `_test/fs-contract.test.mjs` | A0：服务注入作用域、路径解析、逐调用策略、读语义、intent、观测、错误映射、取消、Windows 中文路径（102 项） |
| `_test/fs-concurrency.test.mjs` | B0/B：条件写入强度、并发范围、快照、等待期修改、备份、隔离（53 项） |
| `_test/reliability.test.mjs` | B：自由输入、三种失败、备份/观测失败、取消、增量基线、误点检测、**配置开关归一化（153 项）** |
| `_test/fake-provider.mjs` | 显式 fake provider / policy / answerer（离线测试用，不冒充真实后端） |
| `_test/compat-probe.mjs` | 升级回归探针（16 条契约，支持 `--asar`） |
| `_test/dsh-integration.mjs` | 真实 DSH 装配验证（独立 profile + `plugin add` + 真实进程 + 配置开关三连测） |
| `_test/VALIDATION.md` | 验收记录：环境、命令、四类证据、未测项、保护范围 |
| `ROADMAP.md` | 开发路线图 |

## 12. 与原生工具的兼容（实测 A/B 对照）

官方 `write` / `edit` 走 `ctx.fs`，并参与两层原生策略：

1. **读后写策略**（`dsh-fs-observation-policy`）：以 `(owner=agent.session, target.targetKey)` 记录“读过的版本”；
   未观测 → `FS_NOT_OBSERVED`；版本不符 → `FS_STALE_VERSION`。
2. **写入意图瀑布**：`fs/write-intent` 决定本次是 `replaceIfVersion` 还是 `createIfAbsent`。

### 12.1 我们做了什么

| 环节 | 做法 |
|---|---|
| 后端 | 通过 `ctx.inject(['fs'])` 解析真实后端（**直接 `ctx.get('fs')` 取不到**，见 §12.2）；`workingDirectory`、`sandboxPolicy` 各自独立注入 |
| 路径 | `ctx.workingDirectory.ensure(exec.agent, exec.signal)` 拿当前 cwd → `ctx.fs.resolve(path, { cwd, signal })` 拿 `{targetKey, displayPath}`；展示一律用 `ctx.fs.processPath(target)`，**不自造 targetKey** |
| 读取 | `stat` → `readText`。`stat` 返回 `undefined` 才算"不存在"；`stat`/`readText` 抛错一律上抛，**不把读失败当成文件不存在** |
| 策略 | 每次调用现算 `ctx.sandboxPolicy.resolve({ session: exec.agent.session })`，作为 `writeText` 的第五参 |
| 写入 | 先取 `fs/write-intent` 结果（异常**不吞**），再 `writeText(target, content, intent, signal, policy)` —— 与官方同一条路径 |
| **关键一步** | 写入后**补发 `fs/observed`**，版本用**写入返回的 `outcome.version`**，不再重新 stat |
| 备份 | 返工备份走同一个 provider、同一份策略、同一个 signal，并以 `{kind:'createIfAbsent'}` 创建；创建不了就报告"备份不可用"并**停下，不覆盖原文件** |
| 错误翻译 | `FS_NOT_OBSERVED` / `FS_STALE_VERSION` / `FS_NOT_FOUND` / `FS_NOT_REGULAR_FILE` / `FS_NOT_TEXT` / `FS_SANDBOX_DENIED` / `FS_ABORTED` / `FS_IO_ERROR` 各自翻成明确的下一步指令，保留原 `code` 与 `cause` |
| 降级 | **没有降级路径**。resolve 失败、权限拒绝或版本冲突后一律不回退 `node:fs` —— 旧版的 host 回落已删除 |

### 12.2 一个必须记住的坑

实测：
```
ctx.get('fs')            → undefined       ← 直接 get 拿不到
ctx.inject(['fs'], ...)  → RESOLVED        ← 必须走 inject
```

原因：`fs` 由 `dsh-fs-sandbox` 提供，且处在 agent preset 的 `isolate` realm 内。
cordis 的服务必须通过 `inject` 或注入作用域解析。我最初用 `ctx.fs` 直接取，日志一直是 `available = false`。

### 12.3 A/B 对照实验（证明桥接是必要条件，不是巧合）

两个用例完全相同：**用 `align_deliver` 写入 → 不调 `read` → 直接用原生 `edit` 改词**。只切换 `emitObserved` 开关：

| `emitObserved` | 原生 `edit` 结果 | 证据 |
|---|---|---|
| `true`（默认） | ✅ **成功** | 文件中 `BETA` 变为 `GAMMA` |
| `false` | ❌ **失败** | `Error: cannot modify ... file has not been read — read the file, then retry` |

关闭桥接时，模型自己得出了错误结论：
> align_deliver 写入**不会**计入 edit 的“已读”状态 …… `align_deliver → edit` 这条链路并不天然兼容。

开启桥接时，模型的结论正好相反：
> 本会话的 fs 观测策略通常要求“改前先读”，但 `align_deliver` 写入的文件被视为已观测 …… 直接 `edit` 通过了观测校验。

**所以：没有这一层桥接，“我们的工具 + 原生工具”混用会在第二步就断掉。**

### 12.4 仍然存在的差距（诚实）

| 项 | 状态 |
|---|---|
| 写入参与读后写策略 / 版本校验 / 写入意图瀑布 | ✅ 已接入 |
| 写入遵守沙箱策略 | ✅ 已接入：每次调用用 `ctx.sandboxPolicy.resolve({session})` 现算策略，并作为第五参交给后端；`read-only` 会在后端被拒（`FS_SANDBOX_DENIED`），插件不绕过、不改默认权限 |
| 原生卡片渲染（`tool.call.toolview`） | ❌ 未做，需写客户端插件 |
| `presentCall`/`presentResult` | ⚠️ 已提供 `presentationMeta`（与官方 write 同款），但内置 Web 客户端不消费 |

### 12.5 并发保护的真实范围（不要高估）

| 场景 | 是否受保护 | 依据 |
|---|---|---|
| 同一 apply 实例、同一 target 的"读→核验→写" | ✅ 串行 | 插件内 `withTargetLock`（按 `targetKey` 的 FIFO 链） |
| 同一 apply 实例内等待人类回答的期间 | ✅ 不持锁 | 卡片等待在临界区**之外**，回答后重新进临界区**重读核验** |
| 同进程不同 apply 实例（各自一份锁） | ⚠️ 只有后端条件写入保护 | 各自锁不共享；靠 `replaceIfVersion` / `createIfAbsent` 拦下过期版本 |
| 不同进程 / 外部编辑器 | ⚠️ 只有后端条件写入保护 | 同上；**不承诺互斥** |
| 版本检查与发布之间（`rename` 语义的窗口） | ⚠️ 存在竞争窗口 | 版本比较在发布前，发布本身是 rename；此窗口内的外部写入会被覆盖。`createIfAbsent` 例外 —— 它走 `link()` no-replace，是真原子条件创建 |

`fs-concurrency.test.mjs` 的 B0-4 专门注入"发布前一刻的外部写入"，断言**这个窗口确实存在**（写入成功且外部内容被覆盖），而不是假装它不存在。B0-5 则证明 `createIfAbsent` 在同样位置能挡住外部抢先创建。

# align-mode 验收记录（第一轮 2026-11-05 / 第二轮 2026-12-01）

记录时间：2026-11-05 起，2026-12-01 追加第二轮（见 §0.5）。第一轮快照：DSH 0.2.1-rc.5，Node v24.14.1；第二轮：DSH **0.2.3-alpha.2**，Node v24.14.1。
本文件只记录**实际执行过**的结果。未运行的项明确标为「未运行」，不用推断替代。

---

## 0. 一句话结论

代码、测试、文档都已落地并跑通；**离线与装配两层有实测证据**，**真实模型与 GUI 两层未运行**（环境缺 LLM 凭据、desktop 未安装）。并发保护的真实范围是「本实例内串行 + 后端条件写入」，**不承诺跨实例或外部编辑器互斥**，且 `replaceIfVersion` 存在版本检查到发布之间的竞争窗口 —— 这条窗口是被测试**如实断言存在**的，不是被隐藏。

---

## 0.5 第二轮：bug 修复 + 开关接口（2026-12-01）

### 0.5.1 环境变化

| 项 | 第一轮 | 第二轮 |
|---|---|---|
| DSH CLI | 0.2.1-rc.5 | **0.2.3-alpha.2** |
| app.asar | 182766714 字节，索引 16651 条 | 214062081 字节，索引 **20212** 条（其中 1666 条 `unpacked`） |
| payload 起点 | 4760412 | **5715632**（= `8 + head[4..7]`） |
| `plugin.mjs` | 50078 字节 | **60115 字节**（1135 行） |
| 离线断言 | 349 | **393** |
| 探针 | 16/16（rc.5） | 16/16（0.2.3-alpha.2） |
| 真实装配 | PASS=10 / FAIL=0 / SKIP=2 | **PASS=13 / FAIL=0 / SKIP=2** |

### 0.5.2 修了什么（每条都有断言，不是"改了就算")

| 缺陷 | 根因位置 | 修法 | 断言 |
|---|---|---|---|
| 交付已提交后立刻取消 → 抛 `TypeError` | `ask()` 入口的 cancelled 分支只返回 `{state:'cancelled'}`，后续 `res.custom.length` 取不到 | 所有分支统一带 `choice` + `custom` | `reliability` B-9d：用 Proxy 在插件首次取 `ctx.userQuestions` 时 abort，断言不抛错、`writeState=committed`、`answerState=cancelled` |
| 关闭备份仍宣称"原内容已备份" | 卡片无条件追加"原内容已备份，可随时取回" | 按 `backupPath` 三态分支（已备份 / 本不存在 / 未开启），未开启时明说"不会保留任何副本" | B-9b：detail 不含"已备份"、含"未开启"，且 `provider.writes` 里没有 `.rework-backup-` |
| 返工卡被关闭 → 谎称"用户选择保留现状" | 兜底分支复用 `chose not to rework` 且 `answerState: answered` | 独立 `OPT_RW_HOLD` 分支保留该语义；兜底改成 `No answer was given…` + `answerState: unanswered` | B-9c：空选择 → message 含 `No answer was given`、`answerState=unanswered`、文件保持原样 |
| 相对路径在 cwd 解析失败时静默落到别的目录 | `cwdFor` 失败只记日志，`resolve` 退回 provider 默认 cwd | `requireResolvedCwd`（默认 `true`）→ 拒绝写入并说明；显式 `false` 才退回旧行为 | B-9e：`ensure` 抛错 + 相对路径 → `unavailable` 且 `provider.files.size === 0`；关掉开关后能写入 |
| 开关写错不报错（`"false"` 被当 `true`） | `cfg = { ...DEFAULTS, ...(injected||{}) }` 原样覆盖 | `normalizeConfig`：未知键/类型/越界/保留名逐条记录并回退默认；诊断进场景段落 + 日志 | B-9：`backupOnRework:'false'`、`maxPreviewChars:-5`、`maxTrackedFiles:0`、`toolName:'run_code'`、`unknownSwitch` 各有一条 |
| 状态表只增不减 | `fileState` 无上限 | `maxTrackedFiles`（默认 512）超出丢最旧 | B-9f：`maxTrackedFiles:1` 连写 4 个文件仍全部 confirmed |
| 空文件追加被记成 `replace` | `compose()` 里 `existing.length === 0` 走 replace 分支 | 记 `append` | B-9f：空文件 append → `operation === 'append'` |
| `processPath` 抛错拖垮整个调用 | 未包裹 | 退回 `displayPath` 并记日志 | B-9f：仍 `confirmed`，`path` 等于 provider 的 `displayPath` |

### 0.5.3 本机实测（2026-12-01 真实输出）

- `node --check ./align-mode/plugin.mjs` → 退出码 0。
- `logic.test.mjs` → `PASS=85  FAIL=0  askCalls=19`
- `fs-contract.test.mjs` → `A0 契约断言：PASS=102  FAIL=0`
- `fs-concurrency.test.mjs` → `B0/B 断言：PASS=53  FAIL=0`
- `reliability.test.mjs` → `B 行为回归断言：PASS=153  FAIL=0`（109 → 153，新增 44 条）
- 合计 **393 项离线断言**，全部退出码 0。
- `compat-probe.mjs` → `结论: 16 条契约全部成立，align-mode 可在此版本上运行（0.2.3-alpha.2）`，退出码 0。
- `dsh-integration.mjs`（新 profile `align-check-final-3oe48e`）→ `装配断言：PASS=13  FAIL=0  SKIP=2`，退出码 0，报告 `_test-runs/align-check-final-3oe48e/integration-report.json`（`summary: {"passed":13,"failed":0,"skipped":2,"total":15}`）。
  - 新增 3 条：`enabled=false 时真实 DSH 进程里不注册工具`、`非法配置在真实进程里被逐条记录（未知键 / 钳制 / 保留名）`、`非法 toolName 回退默认值后仍注册 align_deliver`。
  - 2 条 SKIP 仍是"真实模型驱动调用"和"交付后原生 edit 放行"，原因未变：`MISSING_CREDENTIAL: llm-deepseek`。

### 0.5.4 顺带修掉的探针缺陷（重要，因为它曾经"撒谎")

`compat-probe.mjs` 原来把数据区起点算成 `16 + JSON 长度`，而 asar 的正确起点是 `8 + head[4..7]`（两者差一个对齐填充）。实测证据：用 `16 + JSON 长度` 读 12 条带 `integrity` 的条目，SHA256 命中 **0/12**；用 `8 + head[4..7]` 命中 **12/12**。也就是说探针此前**每次读源码都向前错 3 字节**（首字符被削、末尾混入别的文件内容），升级到 0.2.3-alpha.2 后表现为 C2、C5 假失败 —— 契约其实一直是好的。

现在的 C0 会拿 asar 自带的 `integrity.hash` 逐条反证（12 条样本必须全命中），哈希对不上就直接判 C0 失败并提示"先修探针再信其它结论"。这样"读错地方"不会再被当成"契约破裂"。

### 0.5.5 一个必须说清的事实：你当时跑的不是这个目录里的代码（已处理）

审查开始时，桌面 profile 里装的是：

```
"@dsh-external/align-mode": "github:778672151/my-fullstack-journey#path:/align-mode"
```

实际落地的那份 `plugin.mjs` 是 **30860 字节 / 2026-10-30 17:57** 的构建，`version 0.1.0`，里面**没有 `normalizeConfig`**，也没有 2026-11-05 那一轮的任何修复。所以此前使用中遇到的 bug，大概率来自那份 10-30 的旧构建，而不是本目录 60115 字节的版本——在这里跑测试并不会让它生效。

**这件事已经处理完毕**，走的是方案①（推送后重装）：

| 步骤 | 结果（实测） |
|---|---|
| 推送 | Git Data API 提交 **`afa854d965005b429c7c2d924a702bac3f31d504`** 到 `778672151/my-fullstack-journey` 的 `main`；未列出的远端文件由 `base_tree` 保留，事后回读 `18/18` 个 blob 与本地一致，`LICENSE` / `.gitignore` / 根 `README.md` 三个远端独有文件仍在（分支共 21 个 blob） |
| 重装 | `dsh plugin --profile desktop remove` → `add`；pnpm 从 `codeload.github.com/.../tar.gz/afa854d…` 取包，落地 `@dsh-external/align-mode 0.2.0` |
| 制品同一性 | 安装后 `plugin.mjs` **60115 字节**、`sha256 FD3DBE54DB4D75FB`，与本目录**逐字节一致**；`package.json` 1029 字节 / `FBCC0E6B78042CD1` / `version 0.2.0`，本地、暂存、已安装三份同 sha |
| 新构建可注册 | 用**这份已安装副本**作 `--pkg-dir` 跑真实装配验证（profile `align-verify-a191ca881b`）：`PASS=13 FAIL=0 SKIP=2`，日志含 `effective config` 11 个键与 `service ready: fs / sandboxPolicy / workingDirectory` |
| 生效时点 | 当前 GUI 进程在重装前启动，**重启 DSH 后新代码才加载**。desktop profile 由 Electron 独占，CLI 对它的 `--dump-config` 直接返回 `profile "desktop" is managed exclusively by the Electron application`，所以这一层只能靠制品同一性 + 同字节副本的装配证据，不能出示 desktop 自己的装配树 |
| 回退点 | 旧构建备份在 `_backups/desktop-before-reinstall-20261201-130646/`（profile `package.json` + 完整旧包目录） |

临时验证 profile（`align-check-final-3oe48e`、`align-verify-a191ca881b`）已按「先 `plugin remove`、核验 `align-mode/` 仍 14 个文件、再删目录」的顺序清理，源目录未被波及。


---

## 1. 实际环境

| 项 | 值 |
|---|---|
| 工作区 | `C:/Users/zuoye/Desktop/daima/dsh修复` |
| Node | v24.14.1（`C:\Program Files\nodejs\node.exe`） |
| DSH CLI | 0.2.1-rc.5 |
| 安装根目录 | `C:\Users\zuoye\AppData\Local\Programs\DeepSeek-Harness` |
| 目录名注意 | 第 8 个字符是**空格**（`DeepSeek Harness`）。Node 侧连字符写法 `existsSync` 为 false；PowerShell `Test-Path` 用连字符同样失败。所有脚本改为**自动探测**（正则 `^deepseek[-_ ]?harness$` + 校验 `resources/app.asar`） |
| app.asar | 182766714 字节，索引条目 16651，payload 起点 4760412 |
| shell 注意 | `ops_bash` 内联传参会吃掉/改写路径里的空格；调 dsh CLI 一律走 `execFile(ComSpec, ['/c', wrapper, ...args])` |

---

## 2. 源码备份（基线，先做）

第一次运行 `04-运行检查.ps1 -Mode Baseline` 时显式传了 `-DshInstall`，产物：

| 产物 | 位置 |
|---|---|
| 源码 zip | `_backups/align-mode-development/20261105-013436-7589888c/align-mode-before.zip`（32253 字节） |
| SHA256 清单 | 同目录 `source-sha256.csv`（1107 字节） |
| 日志 | 同目录 `checks.log`（1617 字节） |

更早一次基线：`_backups/align-mode-development/20261105-010935-8a79230b/`（同样三件套）。
本轮 Verify 的产物（按时间顺序）：

| runId | 说明 |
|---|---|
| `20261105-021315-7801107c` | 第一次 Verify 全绿（`fs-contract` 99 项） |
| `20261105-021843-07bb7342` | 文档改完后重跑（同样 99 项） |
| `20261105-022348-5ec1f21a` | 加入 Windows 中文路径断言后（102 项） |
| `20261105-022707-9deef298` | 文档计数同步到 102/349 之后（102 项） |
| `20261105-025023-7784dc98` | **最终复跑**，link-profile 事故恢复与文档补齐之后（102 项） |

备份只在 Baseline 模式生成，Verify/Integration 不覆盖旧备份；脚本不含任何递归删除。

---

## 3. 真实命令与真实输出

### 3.1 离线回归（`-Mode Verify`）

命令：

```powershell
& 'C:/Users/zuoye/Desktop/daima/dsh修复/docs/align-mode-development-2026-11-05/04-运行检查.ps1' -Mode Verify
```

> 本节是**第一轮（2026-11-05，rc.5）**的真实输出，保留作历史证据。第二轮（2026-12-01，0.2.3-alpha.2）的最新数字见 §0.5.3。

实际输出（节选，`Workspace` 与 `Install` 均为自动探测结果）：

```
Workspace: C:\Users\zuoye\Desktop\daima\dsh修复
Install: C:\Users\zuoye\AppData\Local\Programs\DeepSeek-Harness
RUN: ... node.exe --version
RUN: ... dsh.cmd --version
RUN: ... node.exe --check ...\align-mode\plugin.mjs
RUN: ... node.exe ...\align-mode\_test\logic.test.mjs
PASS=85  FAIL=0  askCalls=19
RUN: ... node.exe ...\align-mode\_test\compat-probe.mjs --asar ...\resources\app.asar
结论: 16 条契约全部成立，align-mode 可在此版本上运行（0.2.1-rc.5）
RUN: ... node.exe ...\align-mode\_test\fs-contract.test.mjs
A0 契约断言：PASS=102  FAIL=0
RUN: ... node.exe ...\align-mode\_test\fs-concurrency.test.mjs
B0/B 断言：PASS=53  FAIL=0
RUN: ... node.exe ...\align-mode\_test\reliability.test.mjs
B 行为回归断言：PASS=109  FAIL=0
Selected checks passed. This does not prove real DSH integration or external-process CAS.
Artifacts: C:\\Users\\zuoye\\Desktop\\daima\\dsh修复\\_backups\\align-mode-development\\20261105-025023-7784dc98
```

退出码 0。上面这一份是**最终复跑**的输出（link-profile 事故恢复、Windows 中文路径断言、文档计数同步到 102 之后跑的那一次）；更早三次（`20261105-021315-7801107c`、`20261105-021843-07bb7342`）的 `fs-contract` 是 `PASS=99`，`20261105-022707-9deef298` 与本次同为 `PASS=102`，其余各项数字相同。

### 3.2 真实 DSH 装配（`-Mode Integration`）

命令：

```powershell
& 'C:/Users/zuoye/Desktop/daima/dsh修复/docs/align-mode-development-2026-11-05/04-运行检查.ps1' -Mode Integration -Profile ('align-check-final-' + [guid]::NewGuid().ToString('N').Substring(0, 7))
```

（`-Profile` 每次必须是**新的随机名字**，原因见 §8.1；上面这条命令本身生成新名字，可直接复跑。）

实际输出：

```
PASS  dsh CLI 可执行（--version）
PASS  从 headless 模板创建独立 profile 并 dump-config
PASS  dsh plugin add 装载本地 align-mode 包
PASS  --dump-config 的装配树含 align-mode 行
PASS  真实 DSH 进程执行了插件的 apply()
PASS  真实 DSH 进程里 align_deliver 注册成功
PASS  真实 DSH 进程里注入到 fs
PASS  真实 DSH 进程里注入到 workingDirectory
PASS  真实 DSH 进程里注入到 sandboxPolicy
PASS  真实 DSH 进程里注册了场景段落
SKIP  真实模型驱动 align_deliver 调用  —— 独立测试 profile 没有 LLM 凭据（MISSING_CREDENTIAL: llm-deepseek）
SKIP  交付后原生 edit 放行（真实模型）  —— 同上：需要模型先调用 align_deliver 才有后续

装配断言：PASS=10  FAIL=0  SKIP=2
```

退出码 0。报告：`_test-runs/align-check-final-2h0ou2/integration-report.json`（`summary: {"passed":10,"failed":0,"skipped":2,"total":12}`）。更早几次同结果运行留下的产物目录：`_test-runs/align-check-final-2gtwb3/`、`_test-runs/align-check-final-2g5eua/`、`_test-runs/align-check-mw2fqf9m/`（只作历史证据，对应 profile 均已删除）。
装配日志（由脚本临时把测试 profile 的 `cordis.patch.yml` 指向本次日志文件后采集）：

```
[align] apply tool=align_deliver pid=...
[align] tool registered: align_deliver
[align] service ready: sandboxPolicy
[align] scenario section registered (order=12)
[align] service ready: fs
[align] service ready: workingDirectory
```

**这条日志是 A0 的核心证据**：装配发生在 LLM 调用之前，因此即使模型跑不起来，也能证明三个服务在真实进程里注入到位。旧版 §3.3 的故障（`file access denied under workspace-write mode`）根因是拿不到 policy，现在 policy 拿到了。

### 3.3 单独入口（排错用）

| 命令 | 结果 |
|---|---|
| `node --check ./align-mode/plugin.mjs` | 退出码 0 |
| `node ./align-mode/_test/logic.test.mjs` | `PASS=85  FAIL=0  askCalls=19` |
| `node ./align-mode/_test/compat-probe.mjs` | 自动探测 asar，16 条契约成立 |
| `node ./align-mode/_test/compat-probe.mjs --asar <path>` | 同上，显式路径 |
| `node ./align-mode/_test/fs-contract.test.mjs` | `PASS=102  FAIL=0` |
| `node ./align-mode/_test/fs-concurrency.test.mjs` | `PASS=53  FAIL=0` |
| `node ./align-mode/_test/reliability.test.mjs` | `PASS=109  FAIL=0` |

---

## 4. 四类证据分列

测试条数不是证明。下面把「证明了什么」与「没证明什么」分开写。

### 4.1 源码线索（只证明实现里存在这些契约）

工具：`_test/compat-probe.mjs`，直接从当前 `app.asar` 按 ASAR 正式头部布局读实现，16 条断言（C0–C14）。

- C0：索引与 payload 交叉校验（所有条目 `dataStart + offset + size <= 文件长度`），确认读到的不是错位数据。
- C9–C14 是本轮新增：`workingDirectory.ensure`、`sandboxPolicy` 作第五参、`fs/write-intent`、`mutationResult` 用写入返回版本、`replaceIfVersion`/`createIfAbsent` 与 `link()` no-replace、`processPath`。

**边界**：这层只能证明"上游实现里还有这些契约"。它**不能**证明我们的插件正确使用了它们 —— 那是 4.2 的事。

### 4.2 fake provider 离线行为（证明插件逻辑）

三个测试都用**显式 fake provider**（`_test/fake-provider.mjs`），不 import 官方包，不碰真实文件系统，也不冒充真实后端。**第一轮**三项合计 264 项；连同 `logic.test.mjs` 的 85 项，离线断言合计 349 项。**第二轮**（加了 44 条开关与边界断言）合计 393 项，见 §0.5.3。

- `fs-contract.test.mjs`（A0，102 项）：服务注入作用域、路径解析、逐调用策略、读语义、intent、观测、错误映射、取消。
- `fs-concurrency.test.mjs`（B0/B，53 项）：条件写入强度、并发范围、快照、等待期修改、备份、隔离。
- `reliability.test.mjs`（B，109 项）：自由输入、三种失败、备份/观测失败、取消、增量基线、误点检测。

fake provider **如实复刻两种条件强度**，这是这层可信的前提：

| 条件 | fake 的行为 | 对应真实实现 |
|---|---|---|
| `createIfAbsent` | 在 `hooks.beforePublish` **之后**再检查一次是否存在 | `writeFileAtomic` 用 `link(temp, target)` no-replace |
| `replaceIfVersion` | 版本检查在 `beforePublish` **之前**，发布无条件覆盖 | `rename` 语义 |

**边界**：这层证明的是"插件在契约成立时的行为"，不是"真实后端确实这样"。真实后端的对应关系靠 4.1 的源码断言 + 4.3 的装配验证。

### 4.3 真实 DSH 装配（证明插件能被平台装载并拿到服务）

`_test/dsh-integration.mjs`：建独立 profile → `plugin add` 本地包 → `--dump-config` 查装配树 → 真实进程跑 `apply()` → 读装配日志断言 6 条。

- 实测 `PASS=10 FAIL=0 SKIP=2`。
- 证明：插件被 mount、`apply()` 执行、`align_deliver` 注册、`fs`/`workingDirectory`/`sandboxPolicy` 三个服务都注入到位、场景段落注册成功。
- **未证明**：模型会不会调用它；GUI 里点得对不对。

### 4.4 真实模型（未运行）

`dsh --profile <p> ping` 实测退出码 1：

```
dsh: MISSING_CREDENTIAL: llm-deepseek: no API key for provider route "deepseek-official";
store DEEPSEEK_API_KEY through the credentials service (the web Models page writes it),
or export DEEPSEEK_API_KEY in the launching environment
```

按任务要求**不读取无关凭证、不复制 desktop profile 配置**，因此这一层保持未运行。脚本把这两项计为 SKIP 而不是 PASS —— `SKIP` 与 `PASS` 分开计数，`failed === 0` 才退出 0。

---

## 5. 联合验收清单逐条对照

| 验收项 | 覆盖方式 | 结论 |
|---|---|---|
| 同路径官方 `write` 对照 | A0 逐调用策略组：同一条 `writeText` 路径、同一份 `sandboxPolicy.resolve({session})`、同一 `fs/write-intent` 瀑布 | ✅ 离线覆盖（fake provider） |
| 交付后直接原生 `edit` | A0-6 观测组：写后 emit 的 version === provider 记录的版本；`emitObserved=false` 时只剩 `absent` 观察 | ✅ 离线覆盖；真实模型侧 SKIP |
| 观测桥接关闭对照 | A0-6 + B0-10：一开一关两个实例，`emitted` vs `skipped`，关闭侧仍发读观察 | ✅ 离线覆盖 |
| 用户编辑与返工 | B0-8（等待期编辑 → 用最新内容重写、备份的是旧内容）、B-5（增量基线、回退告警） | ✅ 离线覆盖 |
| 故障分支 | A0-7（8 个错误码映射）、B-2（三种问答失败）、B-3（备份失败/观测失败/I-O 失败）、B-4（取消前后） | ✅ 离线覆盖 |
| 文档同步 | README §7.1 扩到 16 条契约、§9 四层验证、§12.1 去掉 host 降级、§12.4 沙箱已接入、新增 §12.5 并发范围；ROADMAP 进度表与风险表；命令集 §1 自动探测、§4 实测数字、§6 Integration 模式 | ✅ 已同步 |

---

## 6. 保护范围与剩余竞争窗口（重要，别高估）

| 场景 | 受保护 | 依据 | 剩余窗口 |
|---|---|---|---|
| 同一 apply 实例、同一 target 的读→核验→写 | ✅ 串行 | 插件内 `withTargetLock`（按 `targetKey` 的 FIFO 链） | 无（本实例内） |
| 实例内等待人类回答 | ✅ 不持锁 | 卡片等待在临界区外，回答后**重读核验** | 回答到重读之间若有外部写入，会被版本条件拦下而不是被覆盖 |
| 同进程不同 apply 实例 | ⚠️ 仅后端条件写入 | 各自一份锁，不共享 | 两个实例同时写同一文件时，靠 `replaceIfVersion` 拦过期版本；**不保证只有一个成功** |
| 不同进程 / 外部编辑器 | ⚠️ 仅后端条件写入 | 同上 | **不承诺互斥** |
| `replaceIfVersion` 的版本检查 → 发布 | ⚠️ 有窗口 | 版本比较在发布前，发布是 `rename` | **此窗口内的外部写入会被覆盖**。`fs-concurrency` B0-4 用 `beforePublish` 注入外部写入，断言该窗口确实存在（写入成功、外部内容丢失），不假装没有 |
| `createIfAbsent` 的创建 | ✅ 原子 | 后端用 `link(temp, target)` 做 no-replace | 无（B0-5 在同样位置注入外部抢先创建，断言我方被拒且外部内容保留） |

`withLock` 与 `createIfAbsent` 都是**后端**能力；插件没有自己造 CAS，也没有把预检查包装成 create-exclusive。

---

## 7. 文件写入 / 观测 / 问答三阶段的失败语义

工具返回里 `writeState` / `observationState` / `answerState` 三个字段分别描述三个阶段，不合并成一个"成功/失败"。

### 7.1 写入阶段（`writeState`）

| 取值 | 含义 | 磁盘状态 | 模型的下一步 |
|---|---|---|---|
| `not_attempted` | 提交前就停了：读失败、策略拒绝、备份失败、提交前取消、空内容、`mode=create` 撞已存在 | 未被本次调用改动 | 按 message 修正后重试 |
| `failed` | 后端明确拒绝：`FS_STALE_VERSION` / `FS_NOT_OBSERVED` / `FS_NOT_REGULAR_FILE` / `FS_NOT_TEXT` / `FS_SANDBOX_DENIED` / `FS_NOT_FOUND` | 未被本次调用改动 | 先原生 read 再重试；权限问题不绕过 |
| `committed` | 后端确认已发布 | 已写入 | 继续流程 |
| `unknown` | 写入过程中出现 I/O 错误，**后端无法确定是否已提交** | 不确定 | message 要求先用原生 read 核验，**不声称未改动** |

原始 `error.code` 与 `cause` 保留在错误对象上，`explainFsError` 只做文案映射，不吞掉原始信息。

### 7.2 观测阶段（`observationState`）

| 取值 | 含义 | 后果 |
|---|---|---|
| `emitted` | `fs/observed` 已发出，版本来自**写入返回值** | 后续原生 `edit` 可放行 |
| `failed` | 写入已提交，但 emit 抛错 | 返回 `committed` + `failed`，message 给原生 read 的恢复指引；**不重写、不假装成功** |
| `skipped` | 显式关闭了 `emitObserved` | 仅用于对照实验；此时后续原生 `edit` 会被拦（A/B 已证） |

**注意**：读取后的观察（`kind: absent` / `kind: present`）**总是**发出，不受 `emitObserved` 开关影响 —— 开关只控制写入后的桥接。这是为了不让"关桥接"把读语义也一起关掉。

### 7.3 问答阶段（`answerState`）

| 取值 | 含义 | 是否算同意 |
|---|---|---|
| `answered` | 用户选了某个选项（可能带自由输入） | 看选项 |
| `unanswered` | 有应答方，但既没选项也没自由输入 | ❌ 不算 |
| `unavailable` | 没有应答方（子代理、无 UI 环境） | ❌ 不算，且明确告知未送达 |
| `failed` | 应答方抛错（保留原始 message） | ❌ 不算 |
| `cancelled` | 等待被取消（`ASK_ABORTED` 或 signal aborted） | ❌ 不算 |

自由输入（`custom`）在**所有**分支都回传到 `userNote`，并且 `output.render` 输出整个结构化结果（JSON 序列化，照官方 `ask_user_question` 范式），所以模型看得见 —— 不会只躺在结构化字段里。

### 7.4 取消的两种时机

| 时机 | 行为 |
|---|---|
| 提交**前**取消 | 不发布。返回 `writeState=not_attempted`，message 明确写 "Nothing was written and the file is unchanged." |
| 提交**后**取消 | 返回 `writeState=committed` + `answerState=cancelled`，message 说明"已写入、后续步骤未完成、不要自行回滚、不要重复写入"。**不声称未改动，不自动回滚，不自动重试** |

---

## 8. 未运行 / 未覆盖的项

| 项 | 原因 | 影响 |
|---|---|---|
| 真实模型驱动 `align_deliver` 调用 | 独立测试 profile 缺 LLM 凭据（`MISSING_CREDENTIAL: llm-deepseek`）；按任务要求不读凭证、不复制 desktop 配置 | 无法证明"模型会主动调用"与"模型看得懂返回" |
| 交付后原生 `edit` 放行（真实模型） | 依赖上一项 | 同上 |
| GUI 实际点选验收 | desktop 未安装（profile 由 Electron 独占，需按官方 GUI 流程） | 无法证明卡片渲染与交互体验 |
| 跨进程 / 外部编辑器互斥 | 平台未提供跨进程文件锁；后端只有条件写入 | 已如实写入 §6，不承诺 |
| `replaceIfVersion` 发布窗口内的外部写入 | 由 `rename` 语义决定，非本插件可控 | 已用测试断言窗口存在，不掩盖 |
| UNC / 长路径 / BOM / 特殊换行 | 本轮范围外（规划 §11） | 未测 |
| 体积护栏 / 流式拦截 / plan mode 绑定 / 语义违规检测 / 复杂 diff | 明确不做（用户决定） | 不适用 |

### 8.1 过程中发生的事故与它的产品含义

验证过程中 `align-mode/` 一度被清空（14 个文件 → 0），已从同次 Baseline 备份完整恢复（sha256 逐一核对一致，见 §2）。**这不是插件代码的问题，但它暴露了一个真实的平台风险，写在这里避免下次踩。**

**根因（受控实验确证）**：`dsh --profile <name> --from-default-profile ...` 会**替换**已存在的同名 profile。若该 profile 装过本地 `link:` 包，包管理器在替换 profile 时会沿着 link 删进源目录，把被 link 的包目录清空。

| 实验 | 步骤 | 结果 |
|---|---|---|
| `_recon/repro-link.mjs` | create → add(link) → **再次 create 同名 profile** | 源目录 14 → **0**，`RESULT: link target was emptied` |
| `_recon/repro-remove.mjs` | create → add(link) → `plugin remove` | 源目录 **14 不变**，`RESULT: link target survived remove` |
| `_recon/exp3.mjs` | create → add(link) | 源目录 **14 不变**，`RESULT: plugin add did NOT delete source files` |
| `_recon/repro-loss.mjs` | 沙箱工作区跑 Baseline / Verify / `npm pack --dry-run` | 源目录 **14 不变** |

即：**只有"重建同名 profile"这一步是破坏性的**，`plugin add` 与 `plugin remove` 本身都不动源目录。

**已采取的措施**：
1. `_test/dsh-integration.mjs` 加了闸门：重建前检查目标 profile 的 `package.json`，只要含 `link:` 依赖就以**退出码 3** 拒绝重建并打印解除方法。已实测触发（对 `align-check-final-2g5eua` 重跑 → `EXIT=3`，stderr 打印拒绝原因与解除方法）。
2. `docs/.../03-PowerShell命令集.md` §5 加了危险操作警告。
3. 清理了 7 个仍指向真实 `align-mode/` 的 link profile（先 `plugin remove` 解除、核验文件数、再删目录），`_recon/cleanup-profiles.mjs` 全程记录，`align-mode/` 始终 14 个文件。

**对用户的含义**：这个插件以 `link:` 方式开发安装时，"反复用同一个 profile 名跑集成测试"是危险动作。要么每次换新名字（脚本与命令集现在都这么做），要么先 `plugin remove`。这条风险不属于 align-mode 的运行时行为，但会毁掉工作区，所以记进验收记录。

---

## 9. 复现方式（真实命令）

```powershell
$workspacePath = 'C:/Users/zuoye/Desktop/daima/dsh修复'
$check = Join-Path $workspacePath 'docs/align-mode-development-2026-11-05/04-运行检查.ps1'

# 1. 只查路径和版本
& $check -Mode ValidateOnly

# 2. 备份源码并跑基础检查（会新建 _backups 目录）
& $check -Mode Baseline -Workspace $workspacePath

# 3. 离线全量回归（含三个新测试 + compat-probe --asar）
& $check -Mode Verify -Workspace $workspacePath

# 4. 真实 DSH 装配（需要一条已存在的独立测试 profile）
$testProfileName = 'align-check-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
& $check -Mode Integration -Workspace $workspacePath -Profile $testProfileName
```

`-DshInstall` 留空即自动探测；显式传入时按传入路径解析。

测试 profile 已全部清理：验证完成后，所有含 `link:` 依赖的测试 profile 都按「`plugin remove` 解除 → 核验 `align-mode/` 仍为 14 个文件 → 删目录 → 再核验」的顺序删除（`_recon/cleanup-profiles.mjs`、`_recon/final-cleanup.mjs`、`_recon/drop-last-profile.mjs`，日志 `_recon/cleanup-log.txt`、`_recon/final-cleanup-log.txt`）。清理结束时 `align-mode files: 14`、`profiles with link: deps: 0`，真实 profile（`desktop`、`web`、`headless`）未触碰。要再跑集成验证，用上面第 4 步生成新的随机 profile 名即可；跑完记得同样清理。
`_test-runs/` 下保留了每次运行的 `align-assembly.log` 与 `integration-report.json`。
包清单核对（`npm pack --dry-run --ignore-scripts`，在 `align-mode/` 下）：

```
npm notice 21.0kB README.md
npm notice 13.5kB ROADMAP.md
npm notice 410B cordis.patch.yml
npm notice 650B package.json
npm notice 50.1kB plugin.mjs
npm notice total files: 5
```

5 个文件、打包体积 30.3 kB（解包后 85.7 kB）。测试目录不进包，`dsh.bundle.patch` 仍在 `package.json` 里。

---

## 10. 本轮改动清单

| 文件 | 变化 |
|---|---|
| `align-mode/plugin.mjs` | 555 → 935 行。走 `ctx.fs` 全链路、逐调用策略、实例级状态与锁、三阶段状态字段、自由输入全分支回传、`render` 输出完整 JSON、取消语义、备份走 provider、`OPT_REDIRECT` 文案重写 |
| `align-mode/_test/fake-provider.mjs` | 新增。显式 fake provider / policy / workingDirectory / answerer / observation |
| `align-mode/_test/fs-contract.test.mjs` | 新增（A0，102 项） |
| `align-mode/_test/fs-concurrency.test.mjs` | 新增（B0/B，53 项） |
| `align-mode/_test/reliability.test.mjs` | 新增（B，109 项） |
| `align-mode/_test/dsh-integration.mjs` | 新增。真实 DSH 装配验证 |
| `align-mode/_test/compat-probe.mjs` | 8 → 16 条契约，新增 `--asar` 与自动探测，新增 C0 布局校验，去掉硬编码路径 |
| `align-mode/_test/logic.test.mjs` | 改为 fake provider 驱动，去掉硬编码绝对路径（60 → 85 项） |
| `align-mode/README.md` | §7.1 扩到 16 条契约；§9 四层验证与实测数字；§11 文件清单；§12.1 删 host 降级；§12.4 沙箱已接入；新增 §12.5 并发范围；章节顺序修正 |
| `align-mode/ROADMAP.md` | 进度表加"第一轮可靠性修复"与"ctx.fs 拓展性 ✅"；新增 §0.2 修复对照表；§3 机制表；§4 风险 C5/C7/C8；新增 P7；§6 决策更新 |
| `docs/.../03-PowerShell命令集.md` | §1 安装路径改自动探测并注明本机实测；§4 实测数字；§6 加 Integration 模式；§2 说明 `-Workspace` |
| `docs/.../04-运行检查.ps1` | 新增 Integration 模式与 `-Profile`/`-RunPath`；`-DshInstall`/`-Workspace` 改自动探测；纯 ASCII（PowerShell 5.1 按 ANSI 读无 BOM 文件会把中文注释当引号） |
| `align-mode/_test/VALIDATION.md` | 新增（本文件） |

未改动：`cordis.patch.yml`、`package.json`、`market-index.example.json`。包 `files` 白名单仍只含运行文件，测试不进包。

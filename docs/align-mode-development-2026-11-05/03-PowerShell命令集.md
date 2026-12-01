# PowerShell 命令集

日期：2026-11-05。路径统一使用 Windows PowerShell 支持的正斜杠。本机只有 Windows PowerShell 5.1（`powershell.exe`），没有 PowerShell 7 的 `pwsh`，因此下面一律用 `powershell.exe`。插件只装进独立的测试 profile，未装进 desktop / web / headless 等现有 profile。

## 1. 路径和 CLI（现在可执行）

```powershell
$workspacePath = 'C:/Users/zuoye/Desktop/daima/dsh修复'
$handoffPath = Join-Path $workspacePath 'docs/align-mode-development-2026-11-05'
# 安装目录名在不同机器上是空格名或连字符名，不要硬编码；
# 按 resources/app.asar 是否存在自动认领。
$dshInstallPath = (Get-ChildItem -LiteralPath (Join-Path $env:LOCALAPPDATA 'Programs') -Directory |
    Where-Object { $_.Name -match '^deepseek[-_ ]?harness$' -and
        (Test-Path -LiteralPath (Join-Path $_.FullName 'resources/app.asar')) } |
    Select-Object -First 1).FullName
if (-not $dshInstallPath) { throw 'DeepSeek Harness install not found; pass -DshInstall explicitly.' }
$dshCliPath = Join-Path $dshInstallPath 'resources/runtime/cli/bin/dsh.cmd'
$appAsarPath = Join-Path $dshInstallPath 'resources/app.asar'
Set-Location -LiteralPath $workspacePath
node --version
& $dshCliPath --version
& $dshCliPath --help
```

已核对 CLI 支持 --profile、--from-default-profile、--patch、--dump-config；安装形态为 dsh plugin --profile NAME add PACKAGE。应用参数以 profile 的 --help 为准，不臆造 tools/print-tools 子命令。

本机实测（2026-11-05）：安装目录名第 8 个字符是空格（`DeepSeek Harness`）。Node 侧用连字符写法 `existsSync` 返回 false、空格写法返回 true；PowerShell 的 `Test-Path` 用连字符同样失败。上面这段自动探测在两种写法下都成立。`04-运行检查.ps1` 现在用同一逻辑，`-DshInstall` 留空即自动探测，显式传入时按传入路径解析。

## 2. 路径验证与基线（现在可执行）

```powershell
& (Join-Path $handoffPath '04-运行检查.ps1') -Mode ValidateOnly
& (Join-Path $handoffPath '04-运行检查.ps1') -Mode Baseline
```

ValidateOnly 只查路径和版本。Baseline 在 _backups/align-mode-development/唯一目录 创建源码 zip、SHA256 清单和日志，然后执行语法、现有逻辑和源码探针检查，非零即停止。不删除旧文件、不读凭证、不改 profile、不启动真实模型。时间戳为执行机器时间，日志另记录 UTC 时间。

旧测试的绝对路径已改为 import.meta.url 定位，compat-probe 也支持 --asar，因此自定义位置可直接使用。

若系统策略阻止脚本，先阅读脚本，再仅为这次运行指定执行策略；不修改机器级设置：

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $handoffPath '04-运行检查.ps1') -Mode Baseline -Workspace $workspacePath
if ($LASTEXITCODE -ne 0) { throw 'Baseline failed; inspect the log.' }
```

`-Workspace` 在 `-File` 调用下建议显式传：`$PSScriptRoot` 为空时脚本会退回当前目录，显式传入可避免歧义。

## 3. 把开发任务交给 DSH

在以项目为工作区的 DSH 交互对话中，粘贴 01-DSH开发提示词.md 全文，让它读取 02-开发规划.md。可复制到剪贴板：

```powershell
Get-Content -LiteralPath (Join-Path $handoffPath '01-DSH开发提示词.md') -Raw | Set-Clipboard
```

需要人回答的对齐操作使用交互会话。旧 _probe e2e 文件含旧 provider、固定目录、凭证解析和日志清理，仅作参考，不直接批量运行。

## 4. 离线回归（已实现，可直接运行）

规划约定的三个新行为测试与 compat-probe 的 --asar 参数均已落地。Verify 在入口缺失时明确失败，因此不会把"还没写"当成"通过"。

```powershell
& (Join-Path $handoffPath '04-运行检查.ps1') -Mode Verify -Workspace $workspacePath
```

以下单条命令适合排错；自动运行建议使用 Verify，确保遇错停止：

```powershell
node --check ./align-mode/plugin.mjs
node ./align-mode/_test/logic.test.mjs
node ./align-mode/_test/compat-probe.mjs --asar $appAsarPath
node ./align-mode/_test/fs-contract.test.mjs
node ./align-mode/_test/fs-concurrency.test.mjs
node ./align-mode/_test/reliability.test.mjs
```

实测（2026-12-01，Node v24.14.1，DSH 0.2.3-alpha.2）：Verify 全绿，离线断言合计 **393 项** —— `logic PASS=85 FAIL=0 askCalls=19`、`compat-probe 16 条契约全部成立`、`fs-contract PASS=102 FAIL=0`、`fs-concurrency PASS=53 FAIL=0`、`reliability PASS=153 FAIL=0`。更早一轮（2026-11-05，DSH 0.2.1-rc.5）同一套检查是 349 项（`reliability` 109），产物目录 `_backups/align-mode-development/20261105-022348-5ec1f21a`。

## 5. 创建独立测试 profile（会新建配置，开发时运行）

使用官方默认 headless 模板和唯一随机名称，不操作 desktop，不复制真实 profile 凭证。--dump-config 使配置装配后退出，不启动模型任务。

```powershell
$testProfileName = 'align-check-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$testRunPath = Join-Path $workspacePath ('_test-runs/' + $testProfileName)
New-Item -ItemType Directory -Path $testRunPath -ErrorAction Stop | Out-Null
& $dshCliPath --profile $testProfileName --from-default-profile headless --dump-config | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Isolated profile creation failed.' }
& $dshCliPath --profile $testProfileName --help
if ($LASTEXITCODE -ne 0) { throw 'Profile application help failed.' }
$testProfileName | Set-Content -LiteralPath (Join-Path $testRunPath 'profile-name.txt') -Encoding UTF8
```

--from-default-profile 会替换已有同名 profile，因此仅使用上面生成的新名字。测试模型通过平台支持方式配置，不输出密钥。

> **危险操作，本机已复现**：对一个**装过本地 `link:` 包**的 profile 重跑 `--profile <同一个名字> --from-default-profile ...`，包管理器在替换 profile 时会沿着 link 删进源目录，把被 link 的包目录清空（实测 14 个文件 → 0）。所以：
> - 每次都用上面 `[guid]` 生成的**新名字**，不要复用旧名字；
> - 真要复用，先 `& $dshCliPath plugin --profile <name> remove <pkg>` 解除 link，再重建；
> - `_test/dsh-integration.mjs` 已内置闸门：检测到目标 profile 含 `link:` 依赖时直接以退出码 3 拒绝重建，不会冒险。
> 从这份备份恢复的方法见 §8。

## 6. 真实集成（入口已实现，可直接运行）

`align-mode/_test/dsh-integration.mjs` 已实现 `--dsh`、`--profile`、`--work-dir`、`--report`。它验证的是**装配**：插件在真实 DSH 进程里被 mount、`apply()` 真的执行、`align_deliver` 注册成功、`fs` / `workingDirectory` / `sandboxPolicy` 三个服务都注入到位。它不验证"模型会不会调用这个工具"，缺 LLM 凭据时那两项明确记为 SKIP 并写进报告，不假报通过。

```powershell
$integrationEntry = Join-Path $workspacePath 'align-mode/_test/dsh-integration.mjs'
node $integrationEntry --dsh $dshCliPath --profile $testProfileName --work-dir $testRunPath --report (Join-Path $testRunPath 'integration-report.json')
if ($LASTEXITCODE -ne 0) { throw 'Integration failed or is incomplete; inspect its report.' }
```

也可以交给运行检查脚本，它会自己建产物目录并保留报告：

```powershell
& (Join-Path $handoffPath '04-运行检查.ps1') -Mode Integration -Workspace $workspacePath -Profile $testProfileName
if ($LASTEXITCODE -ne 0) { throw 'Integration failed or is incomplete; inspect its report.' }
```

实测（2026-12-01，DSH 0.2.3-alpha.2）：`PASS=13 FAIL=0 SKIP=2`（profile `align-check-final-3oe48e`，报告 `_test-runs/align-check-final-3oe48e/integration-report.json`）。比上一轮多出的 3 条是配置开关验证：`enabled=false` 时真实进程里不注册工具、非法配置被逐条记录、非法 `toolName` 回退后仍注册 `align_deliver`。SKIP 的两项仍是「真实模型驱动 align_deliver 调用」与「交付后原生 edit 放行（真实模型）」，原因是独立测试 profile 缺少 LLM 凭据（`MISSING_CREDENTIAL: llm-deepseek`）。更早一轮（2026-11-05，rc.5）是 `PASS=10 FAIL=0 SKIP=2`，profile `align-check-final-2g5eua`。

脚本会临时把测试 profile 的 `cordis.patch.yml` 指向本次运行的 `align-assembly.log`，以此作为装配证据；它不删除 profile，结束时打印保留位置。

官方 write 对照、原生 edit 观测桥接开关、用户编辑、返工备份、等待期修改及取消/失败阶段的断言在三个离线测试里（`fs-contract` / `fs-concurrency` / `reliability`），用显式 fake provider 覆盖，不依赖模型。源码、fake provider、装配及真实模型四类证据在 `_test/VALIDATION.md` 分列。不读取无关凭证，不删旧日志。

## 7. 打包核对（实现后执行，不发布）

已有 npm 时，可检查包文件白名单而不执行生命周期脚本：

```powershell
Push-Location -LiteralPath (Join-Path $workspacePath 'align-mode')
try {
    npm pack --dry-run --ignore-scripts
    if ($LASTEXITCODE -ne 0) { throw 'Package file-list check failed.' }
} finally {
    Pop-Location
}
```

核对 plugin.mjs、cordis.patch.yml、README/ROADMAP 和新增运行依赖。测试可留仓库不放运行包，运行文件不能遗漏。

## 8. 回滚与正式安装

基线 zip 用于对比恢复。本轮回滚逐项恢复本轮修改并保留其他工作，不直接解压覆盖全工作区。测试 profile 留作复查，确认具体目录后再清理；本命令集无递归删除。

正式 desktop 安装和刷新走 DSH 官方界面，不手写 profile package.json/cordis.patch.yml。第一轮不含市场发布、推送、正式升级或自动回滚。

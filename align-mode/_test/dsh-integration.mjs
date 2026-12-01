/**
 * 受控真实 DSH 装配验证（规划 §7 的 `_test/dsh-integration.mjs`）。
 *
 * 它回答一个问题：**插件能不能在真实 DSH 进程里被 mount、拿到 fs / workingDirectory /
 * sandboxPolicy 三个服务、并把 align_deliver 注册进工具表？**
 *
 * 它不回答「模型会不会调用这个工具」——那需要 LLM 凭据，缺凭据时本脚本明确记为 skipped，
 * 不假装通过。
 *
 * 用法：
 *   node ./align-mode/_test/dsh-integration.mjs \
 *     --dsh "<dsh.cmd 路径>" \
 *     --profile <独立测试 profile 名> \
 *     --work-dir <本次运行的临时工作目录> \
 *     --report <报告 json 路径>
 *
 * 可选：
 *   --pkg-dir <align-mode 包目录>   默认按本文件位置推断
 *   --reuse-profile                 复用已有 profile（不重建）
 *   --keep-profile                  运行结束不提示清理
 *   --timeout-ms <n>                单条 dsh 命令超时，默认 240000
 *
 * 退出码：0 = 所有应测项通过（skipped 不算失败）；1 = 有失败项；
 *         2 = 参数错误；3 = 拒绝重建已含 link: 依赖的同名 profile（安全闸门）。
 *
 * 安全闸门：`--profile <name> --from-default-profile ...` 会替换同名 profile。
 * 若该 profile 装过本地 link 包，包管理器会沿着 link 删进源目录（本机已复现，
 * 14 个文件被清空）。所以脚本在重建前检查目标 profile 的 link 依赖，命中即退出 3。
 * 每次跑请换新的 profile 名。
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pkgDirDefault = path.resolve(here, '..')

// ── 参数 ────────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const out = { reuseProfile: false, keepProfile: false, timeoutMs: 240000 }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const take = () => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error('缺少参数值：' + a)
      i++
      return v
    }
    if (a === '--dsh') out.dsh = take()
    else if (a.startsWith('--dsh=')) out.dsh = a.slice(6)
    else if (a === '--profile') out.profile = take()
    else if (a.startsWith('--profile=')) out.profile = a.slice(10)
    else if (a === '--work-dir') out.workDir = take()
    else if (a.startsWith('--work-dir=')) out.workDir = a.slice(11)
    else if (a === '--report') out.report = take()
    else if (a.startsWith('--report=')) out.report = a.slice(9)
    else if (a === '--pkg-dir') out.pkgDir = take()
    else if (a.startsWith('--pkg-dir=')) out.pkgDir = a.slice(10)
    else if (a === '--reuse-profile') out.reuseProfile = true
    else if (a === '--keep-profile') out.keepProfile = true
    else if (a === '--timeout-ms') out.timeoutMs = Number(take())
    else if (a === '--help' || a === '-h') out.help = true
    else throw new Error('未知参数：' + a)
  }
  return out
}

const USAGE = [
  '用法: node ./align-mode/_test/dsh-integration.mjs --dsh <dsh.cmd> --profile <name> --work-dir <dir> --report <file>',
  '',
  '  --dsh <path>        dsh.cmd / dsh 可执行入口（必填）',
  '  --profile <name>    独立测试 profile 名（必填；建议 align-check-<随机后缀>）',
  '  --work-dir <dir>    本次运行的临时工作目录（必填；插件日志写在这里）',
  '  --report <file>     报告 JSON 输出路径（必填）',
  '  --pkg-dir <dir>     align-mode 包目录，默认取本文件上一级',
  '  --reuse-profile     复用已存在的 profile，不从 headless 模板重建',
  '  --keep-profile      结束时不打印清理提示',
  '  --timeout-ms <n>    单条 dsh 命令超时，默认 240000',
  '',
  '注意：--profile 每次请用新名字。重建一个装过 link 包的 profile 会清空源目录，',
  '      脚本检测到这种情况会直接退出（退出码 3），不会冒险重建。',
].join('\n')

let args
try {
  args = parseArgs(process.argv.slice(2))
} catch (e) {
  console.error(e.message)
  console.error('')
  console.error(USAGE)
  process.exit(2)
}
if (args.help) {
  console.log(USAGE)
  process.exit(0)
}
const missing = ['dsh', 'profile', 'workDir', 'report'].filter((k) => args[k] === undefined)
if (missing.length > 0) {
  console.error('缺少必填参数：' + missing.join(', '))
  console.error('')
  console.error(USAGE)
  process.exit(2)
}

const pkgDir = path.resolve(args.pkgDir || pkgDirDefault)
const workDir = path.resolve(args.workDir)
const reportPath = path.resolve(args.report)
const logPath = path.join(workDir, 'align-assembly.log')
const profilePatchPath = path.join(
  process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh'),
  'profiles',
  args.profile,
  'cordis.patch.yml',
)

// ── 结果收集 ────────────────────────────────────────────────────────────────
const checks = []
function check(name, ok, detail) {
  checks.push({ name, ok: ok === true, detail: detail === undefined ? '' : String(detail) })
  console.log((ok === true ? 'PASS  ' : 'FAIL  ') + name + (ok === true || detail === undefined ? '' : '  —— ' + detail))
}
function skip(name, why) {
  checks.push({ name, ok: 'skipped', detail: why })
  console.log('SKIP  ' + name + '  —— ' + why)
}

// ── 子进程 ──────────────────────────────────────────────────────────────────
// Windows 上 dsh.cmd 只能经 cmd.exe 启动；直接 execFile 一个 .cmd 在 Node 18+
// 会因为没有 shebang 解释器而失败。这里统一走 ComSpec，参数走数组（不经 shell 拼接），
// 因此路径里的空格不会被吃掉。
function runDsh(argv, opts = {}) {
  return new Promise((resolve) => {
    const started = Date.now()
    execFile(
      process.env.ComSpec || 'cmd.exe',
      ['/c', args.dsh, ...argv],
      { timeout: args.timeoutMs, windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...opts },
      (error, stdout, stderr) => {
        resolve({
          code: error === null ? 0 : (typeof error.code === 'number' ? error.code : 1),
          stdout: stdout || '',
          stderr: stderr || '',
          ms: Date.now() - started,
        })
      },
    )
  })
}

function readLog() {
  try {
    return fs.readFileSync(logPath, 'utf8')
  } catch {
    return ''
  }
}

// ── 主体 ────────────────────────────────────────────────────────────────────
const report = {
  kind: 'align-mode dsh integration',
  startedAt: new Date().toISOString(),
  environment: {
    node: process.version,
    platform: process.platform,
    dsh: args.dsh,
    profile: args.profile,
    workDir,
    pkgDir,
    dshHome: process.env.DSH_HOME || null,
  },
  steps: {},
  checks,
}

console.log('align-mode × 真实 DSH 装配验证')
console.log('  node    = ' + process.version)
console.log('  dsh     = ' + args.dsh)
console.log('  profile = ' + args.profile)
console.log('  workDir = ' + workDir)
console.log('  pkgDir  = ' + pkgDir)
console.log('')

fs.mkdirSync(workDir, { recursive: true })

// 1) CLI 可执行
const version = await runDsh(['--version'])
report.steps.version = { code: version.code, stdout: version.stdout.trim(), stderr: version.stderr.trim(), ms: version.ms }
check('dsh CLI 可执行（--version）', version.code === 0 && /\d+\.\d+\.\d+/.test(version.stdout), 'exit=' + version.code + ' ' + version.stderr.trim().slice(0, 200))

// 2) 独立 profile：从 headless 模板重建（除非 --reuse-profile）
//
// 安全闸门：`dsh --profile <name> --from-default-profile ...` 会【替换】已存在的同名
// profile。若该 profile 里有 `link:` 依赖指向本地包，pnpm 在替换时会沿着 link 删进
// 源目录，把被 link 的包目录清空（本机已复现：14 个文件变成 0）。所以这里先检查
// 目标 profile 是否已存在且含 link 依赖，命中就拒绝执行，而不是冒险重建。
function linkedDepsOf(profileDir) {
  const pkgPath = path.join(profileDir, 'package.json')
  let pkg
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  } catch {
    return []
  }
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }
  return Object.entries(deps)
    .filter(([, spec]) => typeof spec === 'string' && /^link:/i.test(spec))
    .map(([name, spec]) => name + ' -> ' + spec)
}

const profileDir = path.dirname(profilePatchPath)
if (args.reuseProfile) {
  const exists = fs.existsSync(profileDir)
  report.steps.profile = { reused: true, dir: profileDir, exists }
  check('复用已有 profile', exists, profileDir)
} else {
  const existingLinks = fs.existsSync(profileDir) ? linkedDepsOf(profileDir) : []
  if (existingLinks.length > 0) {
    report.steps.profile = { reused: false, dir: profileDir, refused: true, linkedDeps: existingLinks }
    console.error('拒绝重建 profile：' + profileDir)
    console.error('  该 profile 已存在，且含 link: 依赖：')
    for (const line of existingLinks) console.error('    ' + line)
    console.error('  用 --from-default-profile 重建同名 profile 会让包管理器沿着 link 删进源目录。')
    console.error('  请换一个新的 --profile 名字，或先 `dsh plugin --profile <name> remove <pkg>`。')
    process.exit(3)
  }
  const created = await runDsh(['--profile', args.profile, '--from-default-profile', 'headless', '--dump-config'])
  report.steps.profile = {
    reused: false,
    dir: path.dirname(profilePatchPath),
    code: created.code,
    bytes: created.stdout.length,
    stderr: created.stderr.trim(),
  }
  check(
    '从 headless 模板创建独立 profile 并 dump-config',
    created.code === 0 && created.stdout.length > 1000 && fs.existsSync(profilePatchPath),
    'exit=' + created.code + ' bytes=' + created.stdout.length + ' ' + created.stderr.trim().slice(0, 200),
  )
}

// 3) 装插件进 profile
const installed = await runDsh(['plugin', '--profile', args.profile, 'add', pkgDir])
report.steps.install = {
  code: installed.code,
  stdout: installed.stdout.trim().slice(0, 4000),
  stderr: installed.stderr.trim().slice(0, 2000),
}
check(
  'dsh plugin add 装载本地 align-mode 包',
  installed.code === 0 && /@dsh-external\/align-mode/.test(installed.stdout + installed.stderr),
  'exit=' + installed.code + ' ' + installed.stderr.trim().slice(0, 300),
)

// 4) 装配树里确实有这一行
const dumped = await runDsh(['--profile', args.profile, '--dump-config'])
const rowPresent = /id:\s*align-mode/.test(dumped.stdout) && /@dsh-external\/align-mode/.test(dumped.stdout)
report.steps.dumpConfig = { code: dumped.code, bytes: dumped.stdout.length, rowPresent }
check('--dump-config 的装配树含 align-mode 行', dumped.code === 0 && rowPresent, 'exit=' + dumped.code + ' bytes=' + dumped.stdout.length)

// 5) 把 apply() 的日志指到本次工作目录，然后真跑一次进程
//    这一步是 A0 的核心：光有装配树只证明「被配置了」，证明不了「被 mount、拿到服务」。
fs.mkdirSync(path.dirname(profilePatchPath), { recursive: true })
const patchBody = [
  '# 由 align-mode/_test/dsh-integration.mjs 写入：把插件日志指向本次运行的工作目录，',
  '# 用来证明 apply() 在真实 DSH 进程里执行、并拿到了平台服务。',
  '- id: align-mode',
  '  config:',
  '    logPath: ' + JSON.stringify(logPath.replace(/\\/g, '/')),
  '',
].join('\n')
fs.writeFileSync(profilePatchPath, patchBody, 'utf8')
report.steps.patch = { path: profilePatchPath, body: patchBody }

try { fs.unlinkSync(logPath) } catch {}

// 任务文本用一个不可能成功的极短请求：即使没有凭据，进程也会先完成插件装配。
// 这正是我们要观察的窗口 —— 装配发生在 LLM 调用之前。
const ran = await runDsh(['--profile', args.profile, '--json', 'ping'])
report.steps.run = {
  code: ran.code,
  ms: ran.ms,
  stdout: ran.stdout.slice(0, 4000),
  stderr: ran.stderr.slice(0, 2000),
}

const logText = readLog()
report.steps.assemblyLog = { path: logPath, bytes: logText.length, text: logText }

check('真实 DSH 进程执行了插件的 apply()', /\[align\] apply tool=align_deliver/.test(logText), logText.slice(0, 400) || '日志文件为空：插件没有被 mount')
check('真实 DSH 进程里 align_deliver 注册成功', /\[align\] tool registered: align_deliver/.test(logText), logText.slice(0, 400))
check('真实 DSH 进程里注入到 fs', /\[align\] service ready: fs/.test(logText), logText.slice(0, 600))
check('真实 DSH 进程里注入到 workingDirectory', /\[align\] service ready: workingDirectory/.test(logText), logText.slice(0, 600))
check('真实 DSH 进程里注入到 sandboxPolicy', /\[align\] service ready: sandboxPolicy/.test(logText), logText.slice(0, 600))
check('真实 DSH 进程里注册了场景段落', /\[align\] scenario section registered/.test(logText), logText.slice(0, 600))

// 5b/5c) 开关真的生效：同一个 profile 只改 config，再跑两次。
//   这一步证明「配置 → 行为」这条链在真实 DSH 进程里成立，而不只是在离线单测里成立。
async function runWithConfig(extraConfig, logTarget) {
  const body = [
    '# 由 align-mode/_test/dsh-integration.mjs 写入（开关验证轮）。',
    '- id: align-mode',
    '  config:',
    '    logPath: ' + JSON.stringify(logTarget.replace(/\\/g, '/')),
    ...extraConfig,
    '',
  ].join('\n')
  fs.writeFileSync(profilePatchPath, body, 'utf8')
  try { fs.unlinkSync(logTarget) } catch {}
  const r = await runDsh(['--profile', args.profile, '--json', 'ping'])
  const text = fs.existsSync(logTarget) ? fs.readFileSync(logTarget, 'utf8') : ''
  return { run: r, log: text }
}

const disabledLog = path.join(workDir, 'align-disabled.log')
const disabled = await runWithConfig(['    enabled: false'], disabledLog)
report.steps.disabled = { code: disabled.run.code, logBytes: disabled.log.length, log: disabled.log }
check(
  'enabled=false 时真实 DSH 进程里不注册工具',
  /\[align\] disabled by config/.test(disabled.log) && !/tool registered/.test(disabled.log),
  disabled.log.slice(0, 400) || '日志为空：apply() 没跑',
)

const badLog = path.join(workDir, 'align-badconfig.log')
const bad = await runWithConfig(
  ['    maxTrackedFiles: 0', '    toolName: run_code', '    unknownSwitch: 1'],
  badLog,
)
report.steps.badConfig = { code: bad.run.code, logBytes: bad.log.length, log: bad.log }
check(
  '非法配置在真实进程里被逐条记录（未知键 / 钳制 / 保留名）',
  /config issue: 未知配置项 unknownSwitch/.test(bad.log) &&
    /config issue: maxTrackedFiles 小于下限/.test(bad.log) &&
    /config issue: toolName 不可用/.test(bad.log),
  bad.log.slice(0, 700) || '日志为空',
)
check(
  '非法 toolName 回退默认值后仍注册 align_deliver',
  /\[align\] tool registered: align_deliver/.test(bad.log) && /\"toolName\":\"align_deliver\"/.test(bad.log),
  bad.log.slice(0, 700),
)

// 6) LLM 凭据：有则继续做真实模型层验证，无则明确跳过
const missingCred = /MISSING_CREDENTIAL/.test(ran.stderr)
report.steps.credentials = { missing: missingCred }
if (missingCred) {
  skip('真实模型驱动 align_deliver 调用', '独立测试 profile 没有 LLM 凭据（MISSING_CREDENTIAL: llm-deepseek）')
  skip('交付后原生 edit 放行（真实模型）', '同上：需要模型先调用 align_deliver 才有后续')
} else if (ran.code === 0) {
  // 有凭据且任务跑通：这一步只证明进程能完成一轮，不证明模型会调用工具。
  check('真实模型完成一轮（未验证工具调用）', true, 'exit=0，但模型是否调用 align_deliver 不在本脚本断言范围')
  skip('真实模型驱动 align_deliver 调用', '需要让模型主动调用工具，属于人工/GUI 验收，不在自动化范围')
} else {
  skip('真实模型层验证', '进程非零退出且不是缺凭据：' + ran.stderr.trim().slice(0, 200))
}

// 7) 清理提示
report.profileDir = path.dirname(profilePatchPath)
if (!args.keepProfile) {
  console.log('')
  console.log('提示：独立测试 profile 保留在 ' + path.dirname(profilePatchPath))
  console.log('      确认不再需要后可删除该目录（本脚本不自动删除，避免误删）。')
}

// ── 汇总 ────────────────────────────────────────────────────────────────────
const passed = checks.filter((c) => c.ok === true).length
const failed = checks.filter((c) => c.ok === false).length
const skipped = checks.filter((c) => c.ok === 'skipped').length
report.finishedAt = new Date().toISOString()
report.summary = { passed, failed, skipped, total: checks.length }

fs.mkdirSync(path.dirname(reportPath), { recursive: true })
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2), 'utf8')

console.log('')
console.log('装配断言：PASS=' + passed + '  FAIL=' + failed + '  SKIP=' + skipped)
console.log('报告已写入：' + reportPath)
console.log('')
console.log('注意：本脚本证明「插件在真实 DSH 里被 mount 且拿到平台服务」，')
console.log('      不证明「模型会调用 align_deliver」，也不覆盖 GUI 交互验收。')

process.exit(failed === 0 ? 0 : 1)

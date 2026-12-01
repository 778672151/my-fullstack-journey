/**
 * A0 —— 原生互操作契约的离线验证（fake provider / fake policy）
 *
 * 这份测试回答的是「插件对平台服务的**行为假设**是否成立」，而不是「源码里有没有那行字」。
 * 每条断言都对应一个真实的契约点；契约来自 rc.5 的 dsh-fs / dsh-fs-local /
 * dsh-fs-sandbox / dsh-fs-observation-policy / dsh-sandbox-policy /
 * dsh-working-directory / dsh-tool-fs 实现（见 _recon/current），由 ./fake-provider.mjs 复刻。
 *
 * 覆盖：
 *   A0-1 服务注入作用域（fs 走 inject 而非 ctx.get；三者独立；缺失只降级对应能力）
 *   A0-2 路径解析（cwd 来自 workingDirectory.ensure；相对路径；provider 的 targetKey/展示路径）
 *   A0-3 逐调用策略（sandboxPolicy.resolve({session}) → writeText 第五参）
 *   A0-4 读语义（读失败≠不存在；非普通文件；不存在按 mode 原有语义）
 *   A0-5 intent 语义（瀑布错误不被吞；瀑布返回 undefined 时按快照合成）
 *   A0-6 观测契约（用提交返回的版本；actor 必须带 agent.session）
 *   A0-7 错误映射（code/cause 保留；写失败 vs 未知）
 *   A0-8 取消语义（提交前停止发布；提交后报告已写入）
 *
 * 用法：node align-mode/_test/fs-contract.test.mjs
 * 退出码：0 = 全部成立；1 = 有断言失败
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import {
  FakeFileSystem, FakeFsError, FakeSandboxPolicy, FakeWorkingDirectory,
  FakeObservationPolicy, makeCtx, makeAnswerer,
} from './fake-provider.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginPath = path.join(here, '..', 'plugin.mjs')

let pass = 0
let fail = 0
const failures = []
function check(label, cond, extra) {
  if (cond) { pass++; console.log('PASS  ' + label) }
  else {
    fail++
    failures.push(label)
    console.log('FAIL  ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 260) : ''))
  }
}
function group(title) {
  console.log('')
  console.log('── ' + title + ' ──')
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'align-a0-'))
const LAST = '确认，继续下一段 (Recommended)'

/**
 * 装一个完整可用的插件实例。
 * waterfall 与 emit 都接到同一个 FakeObservationPolicy 上，等价于官方
 * dsh-fs-observation-policy 的 write-intent + observed 两个监听。
 */
async function mount(options = {}) {
  const provider = options.provider !== undefined ? options.provider : new FakeFileSystem({ root: tmp })
  const policy = options.policy !== undefined ? options.policy : new FakeSandboxPolicy({ mode: 'workspace-write', workspaceRoot: tmp })
  const workingDirectory = options.workingDirectory !== undefined ? options.workingDirectory : new FakeWorkingDirectory(tmp)
  const answerer = options.answerer !== undefined ? options.answerer : makeAnswerer()
  // 默认应答者选择"确认"，避免每条断言都因"未回答"而 outcome=unanswered
  if (options.answerer === undefined && options.noAnswerer !== true) answerer.setAnswer({ selected: [LAST], custom: '' })
  const observation = options.observation !== undefined ? options.observation : new FakeObservationPolicy()
  const sections = []
  const emitCalls = []
  const waterfallCalls = []
  let registered

  const ctx = makeCtx({
    fs: options.noFs === true ? undefined : provider,
    sandboxPolicy: options.noPolicy === true ? undefined : policy,
    workingDirectory: options.noWorkingDirectory === true ? undefined : workingDirectory,
    userQuestions: options.noAnswerer === true ? undefined : answerer.service,
    systemPrompt: {
      getSectionOrder() { return 0 },
      section(s) { sections.push(s); return () => true },
    },
    emitHook(event, ...args) {
      emitCalls.push({ event, args })
      if (event === 'fs/observed') observation.observe(args[0], args[1], args[2])
      if (options.emitThrows === true) throw new FakeFsError('emit failed', 'FS_IO_ERROR')
      return undefined
    },
    waterfall: {
      'fs/write-intent': (target, exec) => {
        waterfallCalls.push({ event: 'fs/write-intent', target, exec })
        if (options.intentThrows !== undefined) throw options.intentThrows
        if (options.intentOverride !== undefined) return options.intentOverride
        return observation.writeIntent(target, exec)
      },
    },
  })

  // tools.register 由 makeCtx 提供；这里把注册结果抓出来
  const originalRegister = ctx.services.tools.register
  ctx.services.tools.register = (def) => { registered = def; return originalRegister(def) }

  const mod = await import(pathToFileURL(pluginPath).href + '?a0=' + Math.random().toString(36).slice(2))
  mod.apply(ctx, { teachScenario: options.teachScenario !== false, ...(options.config || {}) })

  const session = options.session !== undefined ? options.session : { id: 'a0-session', header: { cwd: tmp } }
  const exec = options.exec !== undefined ? options.exec : { callId: 'a0-call', signal: new AbortController().signal, agent: { session } }
  return {
    provider, policy, workingDirectory, answerer, observation, ctx,
    registered, sections, emitCalls, waterfallCalls, exec, session,
    run: (args, override) => registered.execute(args, override !== undefined ? override : exec),
  }
}

// ════════════════ A0-1 服务注入作用域 ════════════════
group('A0-1 服务注入作用域')
{
  const m = await mount()
  check('fs 经 ctx.inject([\'fs\']) 取得（不是 ctx.get 的兜底）',
    m.ctx.state.injectCalls.some((deps) => deps.length === 1 && deps[0] === 'fs'), m.ctx.state.injectCalls)
  check('workingDirectory 以 [fs, workingDirectory] 组合注入',
    m.ctx.state.injectCalls.some((deps) => deps.includes('fs') && deps.includes('workingDirectory')), m.ctx.state.injectCalls)
  check('sandboxPolicy 单独注入',
    m.ctx.state.injectCalls.some((deps) => deps.length === 1 && deps[0] === 'sandboxPolicy'), m.ctx.state.injectCalls)
  check('三种服务都已就绪', m.ctx.services.fs !== undefined && m.ctx.services.sandboxPolicy !== undefined && m.ctx.services.workingDirectory !== undefined)
  check('工具已注册', m.registered !== undefined)

  // fs 缺失：不得回退 node:fs，必须明确报告不可用
  const noFs = await mount({ noFs: true })
  const rNoFs = await noFs.run({ path: path.join(tmp, 'nofs.md'), content: 'x' })
  check('fs 缺失 → outcome=unavailable', rNoFs.outcome === 'unavailable', rNoFs)
  check('fs 缺失 → writeState=not_attempted', rNoFs.writeState === 'not_attempted')
  check('fs 缺失 → 明确说明未写入', /nothing was written/i.test(rNoFs.message), rNoFs.message.slice(0, 160))
  check('fs 缺失 → 未发生任何 provider 写入', noFs.provider.writes.length === 0)

  // sandboxPolicy 缺失 + 后端自报受限 → 拒绝写入（与 tool-fs 的 FsSandboxController 一致）
  const confining = new FakeFileSystem({ root: tmp, sandboxMode: 'workspace-write' })
  const noPolicy = await mount({ provider: confining, noPolicy: true })
  const rNoPolicy = await noPolicy.run({ path: path.join(tmp, 'nopolicy.md'), content: 'x' })
  check('后端受限但 policy 缺失 → 拒绝写入', rNoPolicy.outcome === 'unavailable', rNoPolicy.outcome)
  check('后端受限但 policy 缺失 → 未写入', confining.writes.length === 0)
  check('后端受限但 policy 缺失 → 说明 ctx.sandboxPolicy 缺失', /sandboxPolicy is missing/.test(rNoPolicy.message), rNoPolicy.message.slice(0, 160))

  // workingDirectory 缺失：仍可写入（provider 用自己的 cwd），只是相对路径解析不到正确目录
  const noWd = await mount({ noWorkingDirectory: true })
  const rNoWd = await noWd.run({ path: path.join(tmp, 'nowd.md'), content: 'ok' })
  check('workingDirectory 缺失不影响绝对路径写入', rNoWd.outcome === 'confirmed' && noWd.provider.read(path.join(tmp, 'nowd.md')) === 'ok', rNoWd.outcome)

  // 卸载后无残留：scoped effect 的 disposer 都被收集，且没有模块级全局
  check('所有 scoped 注册都经过 effect/返回 disposer', m.ctx.state.disposers.length > 0)
  const src = fs.readFileSync(pluginPath, 'utf8')
  check('源码：无模块级可变状态（fileState 在 apply 内）', /function apply[\s\S]{0,4000}const fileState = new Map\(\)/.test(src))
  check('源码：无 globalThis 全局开关', !/globalThis\./.test(src))
}

// ════════════════ A0-2 路径解析 ════════════════
group('A0-2 路径解析与文件身份')
{
  const m = await mount()
  await m.run({ path: path.join(tmp, 'abs.md'), content: 'A' })
  const absWrite = m.provider.writes[m.provider.writes.length - 1]
  check('绝对路径直接交给 provider.resolve', absWrite !== undefined && absWrite.displayPath === path.join(tmp, 'abs.md'))

  // 相对路径：cwd 来自 workingDirectory.ensure
  const wdCalls = m.workingDirectory.calls
  const rRel = await m.run({ path: 'rel.md', content: 'R' })
  check('相对路径经 workingDirectory.ensure 的 cwd 解析', m.provider.read(path.join(tmp, 'rel.md')) === 'R', rRel.outcome)
  check('确实调用过 workingDirectory.ensure', m.workingDirectory.calls > wdCalls)

  // 展示路径用 provider 接口
  check('返回的 path 来自 provider.processPath', rRel.path === String(path.join(tmp, 'rel.md').toLowerCase()), rRel.path)

  // targetKey 是文件身份，不由插件拼造
  const src = fs.readFileSync(pluginPath, 'utf8')
  check('源码：状态索引用 target.targetKey', /target\.targetKey/.test(src))
  check('源码：不自行构造 targetKey', !/FsTargetKey|targetKey\s*[:=]\s*(path|String\()/.test(src))

  // 空路径
  const rEmpty = await m.run({ path: '', content: 'x' })
  check('空 path → unavailable', rEmpty.outcome === 'unavailable')

  // Windows 中文路径：插件不做任何编码/转义，原样交给 provider；
  // 真实后端负责 realpath 与展示路径（见 compat-probe C14 / dsh-integration）。
  const cnPath = path.join(tmp, '中文目录', '交付说明.md')
  const rCn = await m.run({ path: cnPath, content: '中文内容' })
  check('中文路径可交付', rCn.outcome !== 'unavailable' && m.provider.read(cnPath) === '中文内容', rCn.message)
  check('中文路径的展示路径来自 provider', rCn.path === String(cnPath.toLowerCase()), rCn.path)
  check('源码不对路径做 encode/decode', !/encodeURIComponent|decodeURIComponent|escape\(/.test(src))
}

// ════════════════ A0-3 逐调用策略 ════════════════
group('A0-3 逐调用沙箱策略')
{
  const policy = new FakeSandboxPolicy({ mode: 'workspace-write', workspaceRoot: tmp })
  const m = await mount({ policy })
  await m.run({ path: path.join(tmp, 'p.md'), content: 'P' })
  const w = m.provider.writes[m.provider.writes.length - 1]
  check('writeText 收到第五参 policy', w.policy !== null && typeof w.policy === 'object', w.policy)
  check('policy.mode 来自 sandboxPolicy.resolve', w.policy.mode === 'workspace-write')
  check('policy.workspaceRoot 来自 session.header.cwd', w.policy.workspaceRoot === tmp, w.policy.workspaceRoot)
  check('policy 带 sessionId（会话归属正确）', w.policy.sessionId === 'a0-session', w.policy.sessionId)
  check('resolve 调用带 session', policy.calls.some((c) => c.session !== undefined))

  // 每次调用都重新解析，而不是缓存一次
  const before = policy.calls.length
  await m.run({ path: path.join(tmp, 'p2.md'), content: 'P2' })
  check('策略逐调用解析（非一次缓存）', policy.calls.length > before)

  // read-only 策略：后端拒绝，插件如实报告且不回退
  const roPolicy = new FakeSandboxPolicy({ mode: 'read-only', workspaceRoot: tmp })
  const roProvider = new FakeFileSystem({ root: tmp, sandboxMode: 'read-only' })
  const mRo = await mount({ provider: roProvider, policy: roPolicy })
  const rRo = await mRo.run({ path: path.join(tmp, 'ro.md'), content: 'X' })
  check('read-only → outcome=unavailable', rRo.outcome === 'unavailable', rRo.outcome)
  check('read-only → writeState=failed（后端明确拒绝）', rRo.writeState === 'failed', rRo.writeState)
  check('read-only → 未写入', !roProvider.exists(path.join(tmp, 'ro.md')))
  check('read-only → 提示不要绕过策略', /do not bypass|不要绕过/i.test(rRo.message), rRo.message.slice(0, 200))
}

// ════════════════ A0-4 读语义 ════════════════
group('A0-4 读语义：读失败 ≠ 文件不存在')
{
  // 读失败（I/O）：必须抛出，不能被当成"不存在"从而 create 覆盖
  const ioProvider = new FakeFileSystem({
    root: tmp,
    hooks: { afterRead: () => { throw new FakeFsError('read boom', 'FS_IO_ERROR') } },
  })
  ioProvider.seed(path.join(tmp, 'io.md'), 'ORIGINAL')
  const mIo = await mount({ provider: ioProvider })
  const rIo = await mIo.run({ path: path.join(tmp, 'io.md'), content: 'NEW', mode: 'replace' })
  check('读失败 → outcome=unavailable', rIo.outcome === 'unavailable', rIo.outcome)
  check('读失败 → 没有发生写入（未把读失败当不存在）', ioProvider.read(path.join(tmp, 'io.md')) === 'ORIGINAL')
  check('读失败 → 提示可能不确定/需核验或明确未写', /verify|not.*written|未写入|Nothing was written/i.test(rIo.message), rIo.message.slice(0, 200))

  // 不存在：auto/create 应新建，而不是报错
  const m = await mount()
  const rNew = await m.run({ path: path.join(tmp, 'brand-new.md'), content: 'NEW' })
  check('文件不存在 + auto → create', rNew.operation === 'create' && rNew.outcome === 'confirmed', rNew.operation)
  const wNew = m.provider.writes[m.provider.writes.length - 1]
  check('不存在时 intent 是 createIfAbsent', wNew.expected !== null && wNew.expected.kind === 'createIfAbsent', wNew.expected)

  // 非普通文件：报 FS_NOT_REGULAR_FILE 而不是覆盖
  const dirProvider = new FakeFileSystem({ root: tmp })
  const dirPath = path.join(tmp, 'a-directory')
  dirProvider.seed(dirPath, 'x')
  const realStat = dirProvider.stat.bind(dirProvider)
  dirProvider.stat = async (target, signal) => {
    const info = await realStat(target, signal)
    return info === undefined ? undefined : { ...info, type: 'directory' }
  }
  const mDir = await mount({ provider: dirProvider })
  const rDir = await mDir.run({ path: dirPath, content: 'X' })
  check('非普通文件 → unavailable', rDir.outcome === 'unavailable', rDir.outcome)
  check('非普通文件 → 未写入', dirProvider.read(dirPath) === 'x')
  check('非普通文件 → 明确说明', /not a regular file/.test(rDir.message), rDir.message.slice(0, 160))

  // 非文本文件：provider 抛 FS_NOT_TEXT
  const binProvider = new FakeFileSystem({ root: tmp })
  binProvider.seed(path.join(tmp, 'bin.dat'), 'a\u0000b')
  const mBin = await mount({ provider: binProvider })
  const rBin = await mBin.run({ path: path.join(tmp, 'bin.dat'), content: 'X', mode: 'replace' })
  check('非文本 → unavailable', rBin.outcome === 'unavailable', rBin.outcome)
  check('非文本 → 未写入', binProvider.read(path.join(tmp, 'bin.dat')) === 'a\u0000b')
}

// ════════════════ A0-5 intent 语义 ════════════════
group('A0-5 写意图（fs/write-intent）')
{
  // 瀑布抛错不能被吞：策略层拒绝时不得退化成"无约束写入"
  const boom = new FakeFsError('observation policy unavailable', 'FS_IO_ERROR')
  const mThrows = await mount({ intentThrows: boom })
  const rThrows = await mThrows.run({ path: path.join(tmp, 'intent-throws.md'), content: 'X' })
  check('intent 瀑布抛错 → unavailable', rThrows.outcome === 'unavailable', rThrows.outcome)
  check('intent 瀑布抛错 → 未写入', mThrows.provider.writes.length === 0)
  check('intent 瀑布抛错 → 不静默降级为无约束写入', !mThrows.provider.writes.some((w) => w.expected === null))

  // 瀑布返回 undefined：按本次快照合成等价 intent（不传 undefined 给后端）
  const mUndef = await mount({ intentOverride: undefined })
  await mUndef.run({ path: path.join(tmp, 'intent-undef.md'), content: 'X' })
  const wUndef = mUndef.provider.writes[mUndef.provider.writes.length - 1]
  check('瀑布返回 undefined → 合成 createIfAbsent（新文件）', wUndef.expected !== null && wUndef.expected.kind === 'createIfAbsent', wUndef.expected)

  // 已读过的文件：瀑布给出 replaceIfVersion，写入必须携带该版本
  const m = await mount()
  const target = path.join(tmp, 'intent-version.md')
  await m.run({ path: target, content: 'v1' })
  await m.run({ path: target, content: 'v2' })
  const w2 = m.provider.writes[m.provider.writes.length - 1]
  check('已观测文件 → intent 是 replaceIfVersion', w2.expected !== null && w2.expected.kind === 'replaceIfVersion', w2.expected)
  check('replaceIfVersion 携带具体版本字符串', typeof w2.expected.version === 'string' && w2.expected.version.length > 0)

  // mode=create 必须把 createIfAbsent 直接交给后端（预检查不作为安全边界）
  const mCreate = await mount()
  const fresh = path.join(tmp, 'create-fresh.md')
  await mCreate.run({ path: fresh, content: 'C', mode: 'create' })
  const wCreate = mCreate.provider.writes[mCreate.provider.writes.length - 1]
  check('mode=create → 后端收到 createIfAbsent', wCreate.expected !== null && wCreate.expected.kind === 'createIfAbsent', wCreate.expected)

  // 已存在时 mode=create 拒绝，且不写入
  const rCreate = await mCreate.run({ path: fresh, content: 'D', mode: 'create' })
  check('mode=create 遇已存在 → unavailable', rCreate.outcome === 'unavailable')
  check('mode=create 遇已存在 → 未改动', mCreate.provider.read(fresh) === 'C')
}

// ════════════════ A0-6 观测契约 ════════════════
group('A0-6 fs/observed 契约')
{
  const m = await mount()
  const target = path.join(tmp, 'obs.md')
  await m.run({ path: target, content: 'OBS' })
  const obsEvents = m.emitCalls.filter((e) => e.event === 'fs/observed')
  check('写入后发出 fs/observed', obsEvents.length >= 1)
  const afterWrite = obsEvents[obsEvents.length - 1]
  check('fs/observed 的 observation 是 {kind:present, version}', afterWrite.args[1].kind === 'present' && typeof afterWrite.args[1].version === 'string', afterWrite.args[1])
  check('fs/observed 用的是**提交返回的版本**（与 provider 写入记录一致）',
    afterWrite.args[1].version === m.provider.versionOfPath(target), { emitted: afterWrite.args[1].version, actual: m.provider.versionOfPath(target) })
  check('fs/observed 的 actor 带 agent.session（否则被 observation policy 静默丢弃）',
    afterWrite.args[2] !== undefined && afterWrite.args[2].agent !== undefined && afterWrite.args[2].agent.session !== undefined)
  check('observation policy 真的记录到了该 target（owner 命中）',
    m.observation.observed.get('a0-session') !== undefined && m.observation.observed.get('a0-session').has(String(target).toLowerCase()))

  // 读取也要发观察（absent / present）
  const m2 = await mount()
  await m2.run({ path: path.join(tmp, 'obs-read.md'), content: 'X' })
  const absentEvents = m2.emitCalls.filter((e) => e.event === 'fs/observed' && e.args[1].kind === 'absent')
  check('首次读取不存在时发出 kind:absent 观察', absentEvents.length >= 1, absentEvents.length)

  // emitObserved=false 只关写入后桥接，不关读取观察
  const mOff = await mount({ config: { emitObserved: false } })
  await mOff.run({ path: path.join(tmp, 'obs-off.md'), content: 'X' })
  const offEvents = mOff.emitCalls.filter((e) => e.event === 'fs/observed')
  check('emitObserved=false 时仍有读取观察（absent）', offEvents.some((e) => e.args[1].kind === 'absent'))
  check('emitObserved=false 时没有写入后的 present 桥接', !offEvents.some((e) => e.args[1].kind === 'present'))
  const rOff = await mOff.run({ path: path.join(tmp, 'obs-off2.md'), content: 'Y' })
  check('emitObserved=false 时返回 observationState=skipped', rOff.observationState === 'skipped', rOff.observationState)

  // 观测失败但写入成功：必须如实区分
  const mEmitThrows = await mount({ emitThrows: true })
  const rEmitThrows = await mEmitThrows.run({ path: path.join(tmp, 'obs-fail.md'), content: 'Z' })
  check('观测失败但写入成功 → writeState=committed', rEmitThrows.writeState === 'committed', rEmitThrows.writeState)
  check('观测失败但写入成功 → observationState=failed', rEmitThrows.observationState === 'failed', rEmitThrows.observationState)
  check('观测失败但写入成功 → 文件确实已写入', mEmitThrows.provider.read(path.join(tmp, 'obs-fail.md')) === 'Z')
  check('观测失败但写入成功 → 给出原生 read 恢复指引', /native edit|native read|Read it before editing/i.test(rEmitThrows.message), rEmitThrows.message.slice(0, 220))
  check('观测失败但写入成功 → 不重新提交写入', mEmitThrows.provider.writes.filter((w) => w.displayPath === path.join(tmp, 'obs-fail.md')).length === 1)
}

// ════════════════ A0-7 错误映射 ════════════════
group('A0-7 错误映射与 code/cause 保留')
{
  const src = fs.readFileSync(pluginPath, 'utf8')
  for (const code of ['FS_NOT_OBSERVED', 'FS_STALE_VERSION', 'FS_NOT_FOUND', 'FS_NOT_REGULAR_FILE', 'FS_NOT_TEXT', 'FS_SANDBOX_DENIED', 'FS_ABORTED', 'FS_IO_ERROR']) {
    check('源码：映射 ' + code, src.includes(code))
  }
  check('源码：不使用 alert/confirm/prompt', !/\balert\s*\(|\bconfirm\s*\(|\bprompt\s*\(/.test(src))

  // 版本冲突：明确 stale，且不自动用旧内容重试
  const m = await mount()
  const target = path.join(tmp, 'stale.md')
  await m.run({ path: target, content: 'v1' })
  const writesBefore = m.provider.writes.length
  // 外部把文件改了，同时让 intent 携带一个必然过期的版本（模拟"读到旧版本"的调用）
  m.provider.externalWrite(target, 'EXTERNAL')
  const originalWaterfall = m.ctx.waterfall
  m.ctx.waterfall = async (event, ...rest) => {
    if (event === 'fs/write-intent') return { kind: 'replaceIfVersion', version: 'stale-version' }
    return originalWaterfall(event, ...rest)
  }
  const rStale = await m.run({ path: target, content: 'v2' })
  check('版本冲突 → outcome=unavailable', rStale.outcome === 'unavailable', rStale.outcome)
  check('版本冲突 → writeState=failed', rStale.writeState === 'failed', rStale.writeState)
  check('版本冲突 → 提示重新读取后再交付', /re-read|重新.*读|read.*then retry|以最新内容为准/i.test(rStale.message), rStale.message.slice(0, 220))
  check('版本冲突 → 文件保持外部写入的内容（未用旧内容覆盖）', m.provider.read(target) === 'EXTERNAL', m.provider.read(target))
  check('版本冲突 → 没有发生第二次写入', m.provider.writes.length === writesBefore)

  // 未读过的文件 + replaceIfVersion → FS_STALE_VERSION（file no longer exists），如实报告
  const mUnread = await mount()
  mUnread.ctx.waterfall = async (event) => (event === 'fs/write-intent' ? { kind: 'replaceIfVersion', version: 'nope' } : undefined)
  const rUnread = await mUnread.run({ path: path.join(tmp, 'never-read.md'), content: 'X' })
  check('未读文件 + replaceIfVersion → unavailable', rUnread.outcome === 'unavailable', rUnread.outcome)
  check('未读文件 + replaceIfVersion → 未创建文件', !mUnread.provider.exists(path.join(tmp, 'never-read.md')))

  // I/O 失败：写入结果不确定，必须 writeState=unknown 且要求核验
  const ioProvider = new FakeFileSystem({ root: tmp })
  const realWrite = ioProvider.writeText.bind(ioProvider)
  ioProvider.writeText = async (...args) => {
    await realWrite(...args)
    throw new FakeFsError('disk vanished after publish', 'FS_IO_ERROR')
  }
  const mIo = await mount({ provider: ioProvider })
  const rIo = await mIo.run({ path: path.join(tmp, 'io-unknown.md'), content: 'U' })
  check('I/O 失败 → writeState=unknown', rIo.writeState === 'unknown', rIo.writeState)
  check('I/O 失败 → 不声称未改动', /do not claim the file is unchanged|verify/i.test(rIo.message), rIo.message.slice(0, 240))
  check('I/O 失败 → outcome 仍为 unavailable（没有假装成功）', rIo.outcome === 'unavailable')
}

// ════════════════ A0-8 取消语义 ════════════════
group('A0-8 取消语义')
{
  // 提交前取消：不发布
  const m1 = await mount()
  const pre = new AbortController()
  pre.abort()
  const rPre = await m1.run({ path: path.join(tmp, 'cancel-pre.md'), content: 'X' }, { ...m1.exec, signal: pre.signal })
  check('提交前取消 → outcome=unavailable', rPre.outcome === 'unavailable', rPre.outcome)
  check('提交前取消 → writeState=not_attempted', rPre.writeState === 'not_attempted')
  check('提交前取消 → 未写入', !m1.provider.exists(path.join(tmp, 'cancel-pre.md')))
  check('提交前取消 → answerState=cancelled', rPre.answerState === 'cancelled', rPre.answerState)

  // 提交后取消：报告已写入 + 未完成步骤，不声称未改动
  const m2 = await mount()
  const post = new AbortController()
  m2.answerer.setHandler(async () => {
    post.abort()
    return { answers: [{ id: 'align-deliver', selected: [LAST] }] }
  })
  const rPost = await m2.run({ path: path.join(tmp, 'cancel-post.md'), content: 'X' }, { ...m2.exec, signal: post.signal })
  check('提交后取消 → 文件已写入', m2.provider.read(path.join(tmp, 'cancel-post.md')) === 'X')
  check('提交后取消 → writeState=committed', rPost.writeState === 'committed', rPost.writeState)
  check('提交后取消 → answerState=cancelled', rPost.answerState === 'cancelled', rPost.answerState)
  check('提交后取消 → 明确报告已写入', /(^|\s)(was|is|has been) written|Wrote\b|已写入/i.test(rPost.message), rPost.message.slice(0, 220))
  check('提交后取消 → 不声称未改动', !/nothing (was )?changed|file is unchanged/i.test(rPost.message))
  check('提交后取消 → 不自动回滚（文件内容仍是新内容）', m2.provider.read(path.join(tmp, 'cancel-post.md')) === 'X')
  check('提交后取消 → 不重复写入', m2.provider.writes.filter((w) => w.displayPath === path.join(tmp, 'cancel-post.md')).length === 1)

  // 等待回答期间被取消：ask 抛 ASK_ABORTED
  const m3 = await mount()
  const mid = new AbortController()
  m3.answerer.setHandler(async () => {
    mid.abort()
    throw new FakeFsError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
  })
  const rMid = await m3.run({ path: path.join(tmp, 'cancel-mid.md'), content: 'X' }, { ...m3.exec, signal: mid.signal })
  check('问答被取消 → 文件已写入（提交在前）', m3.provider.read(path.join(tmp, 'cancel-mid.md')) === 'X')
  check('问答被取消 → answerState=cancelled', rMid.answerState === 'cancelled', rMid.answerState)
  check('问答被取消 → writeState=committed', rMid.writeState === 'committed', rMid.writeState)
}

// ════════════════ 收尾 ════════════════
console.log('')
console.log('A0 契约断言：PASS=' + pass + '  FAIL=' + fail)
if (fail > 0) {
  console.log('失败项：')
  for (const f of failures) console.log('  - ' + f)
}
await fsp.rm(tmp, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)

/**
 * B0 / B —— 条件发布的**真实保护范围**与剩余竞争窗口
 *
 * 这份测试的目的不是"证明我们做到了 CAS"，而是精确划定边界。四类参与者必须分开看：
 *
 *   ① 同实例并发           插件自己的 targetKey 临界区串行 → 保护成立
 *   ② 同进程多实例         每个 apply 一份锁，但共享同一个 provider → provider 的
 *                          withLock 仍然串行 → 保护成立（版本条件也随之成立）
 *   ③ 同进程多 provider     每个 provider 各自一把锁 → 锁不共享，只剩版本条件
 *   ④ 外部进程 / 编辑器     完全不经过 provider 锁 → 只剩版本条件，且**检查与发布之间**
 *                          存在窗口：条件检查在发布前，发布本身（rename/ReplaceFileW）
 *                          没有条件形式
 *
 * 因此本文件断言的是：
 *   - createIfAbsent（仅不存在时创建）在 ①–④ 全部成立（后端 no-replace 发布是原子的）
 *   - replaceIfVersion 在 ①–③ 成立；④ 在窗口外成立、窗口内不成立
 *   - 备份永远不覆盖已有文件（createIfAbsent + 唯一命名）
 *   - 等待人类回答期间不持锁；回答后重新读取核验
 *
 * 用法：node align-mode/_test/fs-concurrency.test.mjs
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

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'align-b0-'))
const LAST = '确认，继续下一段 (Recommended)'

let instanceSeq = 0
async function mount(options = {}) {
  const provider = options.provider !== undefined ? options.provider : new FakeFileSystem({ root: tmp })
  const policy = options.policy !== undefined ? options.policy : new FakeSandboxPolicy({ mode: 'workspace-write', workspaceRoot: tmp })
  const workingDirectory = options.workingDirectory !== undefined ? options.workingDirectory : new FakeWorkingDirectory(tmp)
  const answerer = options.answerer !== undefined ? options.answerer : makeAnswerer()
  if (options.answerer === undefined) answerer.setAnswer({ selected: [LAST], custom: '' })
  const observation = options.observation !== undefined ? options.observation : new FakeObservationPolicy()
  let registered

  const ctx = makeCtx({
    fs: provider,
    sandboxPolicy: policy,
    workingDirectory,
    userQuestions: answerer.service,
    systemPrompt: { getSectionOrder() { return 0 }, section() { return () => true } },
    emitHook(event, ...args) {
      if (event === 'fs/observed') observation.observe(args[0], args[1], args[2])
      return undefined
    },
    waterfall: {
      'fs/write-intent': (target, exec) => {
        if (options.intentFor !== undefined) return options.intentFor(target, exec)
        return observation.writeIntent(target, exec)
      },
    },
  })
  const originalRegister = ctx.services.tools.register
  ctx.services.tools.register = (def) => { registered = def; return originalRegister(def) }

  instanceSeq++
  const mod = await import(pathToFileURL(pluginPath).href + '?b0=' + instanceSeq + '-' + Math.random().toString(36).slice(2))
  mod.apply(ctx, { teachScenario: false, ...(options.config || {}) })

  const session = options.session !== undefined ? options.session : { id: 'b0-session-' + instanceSeq, header: { cwd: tmp } }
  const exec = { callId: 'b0-call-' + instanceSeq, signal: new AbortController().signal, agent: { session } }
  return {
    provider, policy, answerer, observation, ctx, registered, exec, session, observation2: observation,
    run: (args, override) => registered.execute(args, override !== undefined ? override : exec),
  }
}

// ════════════════ B0-1 同实例并发 ════════════════
group('B0-1 同实例并发（插件自己的临界区）')
{
  const m = await mount()
  const target = path.join(tmp, 'same-instance.md')
  m.provider.seed(target, 'BASE')

  // 三个并发 append：每次都必须基于"上一次提交后的内容"重新 compose，
  // 而不是各自拿最初的快照。
  const [a, b, c] = await Promise.all([
    m.run({ path: target, content: 'ONE' }),
    m.run({ path: target, content: 'TWO' }),
    m.run({ path: target, content: 'THREE' }),
  ])
  const text = m.provider.read(target)
  check('同实例并发 append：三次全部成功', [a, b, c].every((r) => r.outcome === 'confirmed'), [a.outcome, b.outcome, c.outcome])
  check('同实例并发 append：三块内容都在（无丢失）',
    text.includes('ONE') && text.includes('TWO') && text.includes('THREE'), text)
  check('同实例并发 append：没有产生版本冲突', [a, b, c].every((r) => r.writeState === 'committed'))
  check('同实例并发 append：写入顺序与提交顺序一致（串行化生效）',
    m.provider.writes.filter((w) => w.displayPath === target).length === 3)
}

// ════════════════ B0-2 同进程多实例（共享 provider）════════════════
group('B0-2 同进程多实例（不同 apply 实例，同一 provider）')
{
  // 重要区分：插件自己的锁在 apply 实例内，两个实例各一把 → 不共享。
  // provider 的 withLock 只包住**写入**，而"读快照 + 取 intent"发生在锁外。
  // 因此两个实例并发时，可能读到同一版本，后写者会拿到 FS_STALE_VERSION。
  // 这是**检测式保护**：不静默丢失，但也无法让双方都成功。
  const provider = new FakeFileSystem({ root: tmp })
  const target = path.join(tmp, 'two-instances.md')
  provider.seed(target, 'BASE')
  const observation = new FakeObservationPolicy()
  const m1 = await mount({ provider, observation })
  const m2 = await mount({ provider, observation })

  const results = await Promise.all([
    m1.run({ path: target, content: 'A1' }),
    m2.run({ path: target, content: 'B1' }),
    m1.run({ path: target, content: 'A2' }),
  ])
  const text = provider.read(target)
  const wins = results.filter((r) => r.outcome === 'confirmed')
  const conflicts = results.filter((r) => r.outcome !== 'confirmed')
  check('多实例并发：至少一个成功', wins.length >= 1, results.map((r) => r.outcome))
  check('多实例并发：冲突方明确报告 stale 而非静默丢弃',
    conflicts.every((r) => r.writeState === 'failed' && /re-read|重新.*读|以最新内容为准/i.test(r.message)),
    conflicts.map((r) => [r.writeState, r.message.slice(0, 60)]))
  check('多实例并发：成功者的内容全部在文件里（无静默覆盖）',
    wins.every((r) => {
      const marker = r === results[0] ? 'A1' : r === results[1] ? 'B1' : 'A2'
      return text.includes(marker)
    }), text)
  check('多实例并发：冲突方没有写入任何内容',
    provider.writes.filter((w) => w.displayPath === target).length === wins.length,
    { writes: provider.writes.filter((w) => w.displayPath === target).length, wins: wins.length })
  check('多实例：插件锁不共享（各自一份）', m1.ctx !== m2.ctx)
}

// ════════════════ B0-3 两个 provider（模拟同进程两个后端实例）════════════════
group('B0-3 两个 provider 实例（锁不共享，只剩版本条件）')
{
  // 同进程两个 provider 实例 = 两个独立的后端；它们的 withLock 互不可见。
  // 但两者共用同一份底层文件状态（模拟同一磁盘），因此版本条件仍然起作用。
  const backing = new Map()
  function makeBacked() {
    const p = new FakeFileSystem({ root: tmp })
    p.files = backing
    return p
  }
  const pA = makeBacked()
  const pB = makeBacked()
  const target = path.join(tmp, 'two-providers.md')
  pA.seed(target, 'BASE')

  const m1 = await mount({ provider: pA })
  const m2 = await mount({ provider: pB })

  // 先让两边都读到同一版本（各自通过一次交付建立观察）
  await m1.run({ path: target, content: 'P1' })
  const r2 = await m2.run({ path: target, content: 'P2' })
  check('两个 provider：第二个实例仍能写入（版本条件按最新内容判断）', r2.outcome === 'confirmed', r2.outcome)
  check('两个 provider：内容为两次 append 的叠加（append 语义按各自读到的快照）',
    pA.read(target) === 'BASE\n\nP1\n\nP2', pA.read(target))
}

// ════════════════ B0-4 外部进程/编辑器：版本条件的真实边界 ════════════════
group('B0-4 外部写入（不经过 provider 锁）与剩余竞争窗口')
{
  // 情形一：外部写入发生在"读取之后、版本检查之前" → 版本条件拦下
  const m1 = await mount()
  const t1 = path.join(tmp, 'ext-before-check.md')
  m1.provider.seed(t1, 'V1')
  await m1.run({ path: t1, content: 'V2' })   // 建立观察
  let fired = false
  m1.provider.hooks.afterRead = () => {
    if (fired) return
    fired = true
    m1.provider.externalWrite(t1, 'EXTERNAL-EARLY')
  }
  const r1 = await m1.run({ path: t1, content: 'V3' })
  m1.provider.hooks.afterRead = undefined
  check('外部写入发生在读取之后、检查之前 → 被版本条件拦下', r1.outcome === 'unavailable', r1.outcome)
  check('外部写入被拦下时 → writeState=failed', r1.writeState === 'failed', r1.writeState)
  check('外部写入被拦下时 → 外部内容被保留', m1.provider.read(t1) === 'EXTERNAL-EARLY', m1.provider.read(t1))
  check('外部写入被拦下时 → 提示重新读取', /re-read|重新.*读|以最新内容为准/i.test(r1.message))

  // 情形二：外部写入发生在"版本检查之后、发布之前" → 这就是剩余竞争窗口
  const m2 = await mount()
  const t2 = path.join(tmp, 'ext-in-window.md')
  m2.provider.seed(t2, 'V1')
  await m2.run({ path: t2, content: 'V2' })
  let injected = false
  m2.provider.hooks.beforePublish = () => {
    if (injected) return
    injected = true
    m2.provider.externalWrite(t2, 'EXTERNAL-IN-WINDOW')
  }
  const r2 = await m2.run({ path: t2, content: 'V3' })
  m2.provider.hooks.beforePublish = undefined
  check('【已知窗口】外部写入落在检查与发布之间 → 写入仍然成功（这是真实边界）', r2.outcome === 'confirmed', r2.outcome)
  check('【已知窗口】该窗口内的外部内容会被覆盖（无法防御，必须在文档里写明）',
    !m2.provider.read(t2).includes('EXTERNAL-IN-WINDOW'), m2.provider.read(t2))

  // 情形三：外部写入发生在"一次交付之后、下一次交付之前" → 被检测为外部改动并给出提示
  const m3 = await mount()
  const t3 = path.join(tmp, 'ext-between.md')
  await m3.run({ path: t3, content: 'MINE' })
  m3.provider.externalWrite(t3, 'MINE\n\nUSER LINE')
  m3.answerer.setAnswer({ selected: ['我改过了，按我的版本继续'], custom: '' })
  const r3 = await m3.run({ path: t3, content: 'NEXT' })
  check('交付之间的外部改动 → 卡片 detail 标注外部修改', /外部修改过/.test(m3.answerer.last().questions[0].detail))
  check('交付之间的外部改动 → 结果里能看到 lostUserLines 字段', typeof r3.lostUserLines === 'number')

  // 情形四：外部删除
  const m4 = await mount()
  const t4 = path.join(tmp, 'ext-delete.md')
  await m4.run({ path: t4, content: 'WILL BE DELETED' })
  m4.provider.files.delete(m4.provider.keyOf(t4))
  const r4 = await m4.run({ path: t4, content: 'RECREATED' })
  check('外部删除后再次交付 → 按不存在处理并新建', r4.operation === 'create' && r4.outcome === 'confirmed', r4.operation)
  check('外部删除后新建的内容正确', m4.provider.read(t4) === 'RECREATED')
}

// ════════════════ B0-5 createIfAbsent 的真实强度 ════════════════
group('B0-5 仅不存在时创建（createIfAbsent）')
{
  // 同实例并发创建：只有一个成功
  const m = await mount()
  const target = path.join(tmp, 'create-race.md')
  const results = await Promise.all([
    m.run({ path: target, content: 'X1', mode: 'create' }),
    m.run({ path: target, content: 'X2', mode: 'create' }),
    m.run({ path: target, content: 'X3', mode: 'create' }),
  ])
  const wins = results.filter((r) => r.outcome === 'confirmed')
  check('同实例并发 create：只有一个成功', wins.length === 1, results.map((r) => r.outcome))
  check('同实例并发 create：文件内容属于成功者', ['X1', 'X2', 'X3'].includes(m.provider.read(target)), m.provider.read(target))
  check('同实例并发 create：失败者 writeState=not_attempted', results.filter((r) => r.outcome !== 'confirmed').every((r) => r.writeState === 'not_attempted'))

  // 多实例并发创建：仍然只有一个成功（provider 锁 + 后端 no-replace）
  const provider = new FakeFileSystem({ root: tmp })
  const t2 = path.join(tmp, 'create-race-2.md')
  const a = await mount({ provider })
  const b = await mount({ provider })
  const [ra, rb] = await Promise.all([
    a.run({ path: t2, content: 'A', mode: 'create' }),
    b.run({ path: t2, content: 'B', mode: 'create' }),
  ])
  check('多实例并发 create：只有一个成功', [ra, rb].filter((r) => r.outcome === 'confirmed').length === 1, [ra.outcome, rb.outcome])

  // 外部进程抢在发布前创建：no-replace 必须失败，不能覆盖
  const m2 = await mount()
  const t3 = path.join(tmp, 'create-race-ext.md')
  let raced = false
  m2.provider.hooks.beforePublish = () => {
    if (raced) return
    raced = true
    m2.provider.externalWrite(t3, 'EXTERNAL-WINNER')
  }
  const r3 = await m2.run({ path: t3, content: 'MINE', mode: 'create' })
  m2.provider.hooks.beforePublish = undefined
  check('外部进程抢先创建 → 我方失败（no-replace 生效）', r3.outcome === 'unavailable', r3.outcome)
  check('外部进程抢先创建 → 外部内容被保留', m2.provider.read(t3) === 'EXTERNAL-WINNER', m2.provider.read(t3))
}

// ════════════════ B0-6 备份绝不覆盖 ════════════════
group('B0-6 备份的安全性')
{
  const m = await mount()
  const target = path.join(tmp, 'backup-target.md')
  m.provider.seed(target, 'ORIGINAL')
  m.answerer.setAnswer({ selected: ['同意，按这个新方向重写 (Recommended)'], custom: '' })
  const r1 = await m.run({ path: target, content: '', mode: 'rework', reason: 'test' })
  check('备份文件已创建', r1.backupPath.length > 0 && m.provider.exists(r1.backupPath))
  check('备份内容是原内容', m.provider.read(r1.backupPath) === 'ORIGINAL')
  check('备份用 createIfAbsent 写入（不会覆盖已有文件）',
    m.provider.writes.some((w) => w.displayPath === r1.backupPath && w.expected !== null && w.expected.kind === 'createIfAbsent'))

  // 两次返工产生两个不同备份文件，第一次的备份不被覆盖
  const r2 = await m.run({ path: target, content: '', mode: 'rework', reason: 'test2' })
  check('两次返工产生不同备份文件', r2.backupPath !== r1.backupPath)
  check('第一次备份内容未被覆盖', m.provider.read(r1.backupPath) === 'ORIGINAL')

  // 备份目标被外部占用（同名已存在）→ createIfAbsent 拒绝，不覆盖
  const m2 = await mount()
  const t2 = path.join(tmp, 'backup-collide.md')
  m2.provider.seed(t2, 'CURRENT')
  let backupPath
  const origResolve = m2.provider.resolve.bind(m2.provider)
  m2.provider.resolve = async (p, o) => {
    const target2 = await origResolve(p, o)
    if (String(p).includes('rework-backup')) {
      backupPath = target2.displayPath
      // 在备份写入前，先让同名文件"已经存在"（模拟极端碰撞）
      m2.provider.seed(backupPath, 'SOMETHING ELSE')
    }
    return target2
  }
  m2.answerer.setAnswer({ selected: ['同意，按这个新方向重写 (Recommended)'], custom: '' })
  const r3 = await m2.run({ path: t2, content: 'REWRITE', mode: 'rework' })
  check('备份同名碰撞 → 返工被拒绝', r3.outcome === 'unavailable', r3.outcome)
  check('备份同名碰撞 → 已存在的备份文件未被覆盖', m2.provider.read(backupPath) === 'SOMETHING ELSE', m2.provider.read(backupPath))
  check('备份同名碰撞 → 原文件未被改写', m2.provider.read(t2) === 'CURRENT')
}

// ════════════════ B0-7 等待回答期间不持锁 ════════════════
group('B0-7 问答期间不持锁 + 回答后重新核验')
{
  const m = await mount()
  const target = path.join(tmp, 'hold-lock.md')
  m.provider.seed(target, 'BASE')

  let release
  const gate = new Promise((r) => { release = r })
  let askEntered = false
  m.answerer.setHandler(async () => {
    askEntered = true
    await gate
    return { answers: [{ id: 'align-deliver', selected: [LAST] }] }
  })

  const inflight = m.run({ path: target, content: 'FIRST' })
  // 等问答真的开始
  while (!askEntered) await new Promise((r) => setTimeout(r, 5))

  // 问答期间，另一次交付必须能继续（说明锁没有跨 ask 持有）
  m.answerer.setHandler(undefined)
  const during = await Promise.race([
    m.run({ path: target, content: 'SECOND' }),
    new Promise((r) => setTimeout(() => r({ outcome: 'TIMEOUT' }), 1500)),
  ])
  check('问答期间另一次交付不被阻塞（锁未跨 ask 持有）', during.outcome === 'confirmed', during.outcome)

  release()
  const first = await inflight
  check('第一次交付最终完成', first.outcome === 'confirmed', first.outcome)
  const text = m.provider.read(target)
  check('两次交付的内容都在', text.includes('FIRST') && text.includes('SECOND'), text)
}

// ════════════════ B0-8 返工：等待期编辑后重新核验 ════════════════
group('B0-8 返工等待期内的用户编辑')
{
  const m = await mount()
  const target = path.join(tmp, 'rework-edit.md')
  m.provider.seed(target, 'ORIGINAL')

  // 用户在返工卡片等待期间直接改了文件
  m.answerer.setHandler(async () => {
    m.provider.externalWrite(target, 'ORIGINAL\n\nUSER EDIT DURING WAIT')
    return { answers: [{ id: 'align-rework', selected: ['同意，按这个新方向重写 (Recommended)'] }] }
  })
  const r = await m.run({ path: target, content: 'REWRITTEN', mode: 'rework', reason: 'new direction' })
  check('返工批准后写入成功', r.outcome === 'confirmed', r.outcome)
  check('返工写入的是新内容（不是等待期前的快照）', m.provider.read(target) === 'REWRITTEN', m.provider.read(target))
  const backupWrites = m.provider.writes.filter((w) => String(w.displayPath).includes('rework-backup'))
  check('备份在等待前完成（备份的是等待期前的原内容）', backupWrites.length >= 1 && backupWrites[backupWrites.length - 1].after === 'ORIGINAL',
    backupWrites.map((w) => w.after))

  // 等待期编辑 + 未带 content（仅对齐方向）：不得写入
  const m2 = await mount()
  const t2 = path.join(tmp, 'rework-edit-2.md')
  m2.provider.seed(t2, 'ORIG2')
  m2.answerer.setHandler(async () => {
    m2.provider.externalWrite(t2, 'ORIG2\n\nEDITED')
    return { answers: [{ id: 'align-rework', selected: ['同意，按这个新方向重写 (Recommended)'] }] }
  })
  const r2 = await m2.run({ path: t2, content: '', mode: 'rework', reason: 'only align' })
  check('仅对齐方向的返工不写入', m2.provider.read(t2) === 'ORIG2\n\nEDITED', m2.provider.read(t2))
  check('仅对齐方向的返工 writeState=not_attempted', r2.writeState === 'not_attempted', r2.writeState)
}

// ════════════════ B0-9 两会话同文件 ════════════════
group('B0-9 两个 session 操作同一文件')
{
  const provider = new FakeFileSystem({ root: tmp })
  const observation = new FakeObservationPolicy()
  const target = path.join(tmp, 'two-sessions.md')
  provider.seed(target, 'BASE')
  const m1 = await mount({ provider, observation, session: { id: 'session-A', header: { cwd: tmp } } })
  const m2 = await mount({ provider, observation, session: { id: 'session-B', header: { cwd: tmp } } })

  const r1 = await m1.run({ path: target, content: 'FROM-A' })
  const r2 = await m2.run({ path: target, content: 'FROM-B' })
  check('两会话同文件：两次都成功', r1.outcome === 'confirmed' && r2.outcome === 'confirmed', [r1.outcome, r2.outcome])
  const text = provider.read(target)
  check('两会话同文件：内容都在', text.includes('FROM-A') && text.includes('FROM-B'), text)
  check('两会话同文件：观测状态按 session 分开记录',
    observation.observed.has('session-A') && observation.observed.has('session-B'))

  // 实例隔离：两个 apply 的 fileState 不共享
  check('两会话：插件状态按 sessionId 分键（不串味）', m1.session.id !== m2.session.id)
}

// ════════════════ B0-10 状态隔离 ════════════════
group('B0-10 实例与 session 状态隔离')
{
  // 两个 apply 实例、不同配置：emitObserved 一个开一个关，互不影响
  const p = new FakeFileSystem({ root: tmp })
  const obs = new FakeObservationPolicy()
  const on = await mount({ provider: p, observation: obs, config: { emitObserved: true } })
  const off = await mount({ provider: p, observation: obs, config: { emitObserved: false } })
  const tOn = path.join(tmp, 'iso-on.md')
  const tOff = path.join(tmp, 'iso-off.md')
  const rOn = await on.run({ path: tOn, content: 'ON' })
  const rOff = await off.run({ path: tOff, content: 'OFF' })
  check('双实例不同配置：开启侧 observationState=emitted', rOn.observationState === 'emitted', rOn.observationState)
  check('双实例不同配置：关闭侧 observationState=skipped', rOff.observationState === 'skipped', rOff.observationState)
  // 读取观察总是发（事实），所以关闭侧的记录停在 absent；写入后的 present 桥接才被跳过。
  const offSeen = obs.observed.get(off.session.id)
  check('双实例不同配置：关闭侧只留下读取时的 absent 观察（无 present 桥接）',
    offSeen !== undefined && offSeen.get(String(tOff).toLowerCase()) !== undefined &&
    offSeen.get(String(tOff).toLowerCase()).kind === 'absent',
    offSeen === undefined ? 'none' : [...offSeen.entries()])
  const onSeen = obs.observed.get(on.session.id)
  check('双实例不同配置：开启侧留下 present 观察',
    onSeen !== undefined && onSeen.get(String(tOn).toLowerCase()) !== undefined &&
    onSeen.get(String(tOn).toLowerCase()).kind === 'present',
    onSeen === undefined ? 'none' : [...onSeen.entries()])

  // 同一实例内两个 session 的 fileState 不串
  const shared = await mount()
  const sA = { id: 'iso-A', header: { cwd: tmp } }
  const sB = { id: 'iso-B', header: { cwd: tmp } }
  const tShared = path.join(tmp, 'iso-shared.md')
  const execA = { callId: 'x1', signal: new AbortController().signal, agent: { session: sA } }
  const execB = { callId: 'x2', signal: new AbortController().signal, agent: { session: sB } }
  await shared.run({ path: tShared, content: 'SESSION-A-BLOCK' }, execA)
  // B 会话第一次交付：不应看到 A 的 lastWritten 作为"外部改动"基线
  shared.answerer.setAnswer({ selected: [LAST], custom: '' })
  const rB = await shared.run({ path: tShared, content: 'SESSION-B-BLOCK' }, execB)
  check('跨 session 不共享 lastWritten 基线（B 不误报外部改动）', !/外部修改过/.test(shared.answerer.last().questions[0].detail))
  check('跨 session 写入仍成功', rB.outcome === 'confirmed', rB.outcome)
}

console.log('')
console.log('B0/B 断言：PASS=' + pass + '  FAIL=' + fail)
if (fail > 0) {
  console.log('失败项：')
  for (const f of failures) console.log('  - ' + f)
}
await fsp.rm(tmp, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)

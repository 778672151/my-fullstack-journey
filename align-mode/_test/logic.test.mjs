/**
 * align-mode 离线单测（v3）
 *
 * v3 变更：插件不再回退 node:fs，所有读写都经 provider，因此本文件改用显式 fake provider
 * （见 ./fake-provider.mjs）驱动，与 fs-contract / fs-concurrency 共用同一套契约复刻。
 *
 * 覆盖：官方风格注册契约、结构化 output、五种交付选项、rework 三种结果、
 *       P2 的外部改动检测 / 用户改动被回退检测 / 未改动误报检测。
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { FakeFileSystem, FakeFsError, FakeSandboxPolicy, FakeWorkingDirectory, makeCtx, makeAnswerer } from './fake-provider.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginPath = path.join(here, '..', 'plugin.mjs')
const mod = await import(pathToFileURL(pluginPath).href)

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'align3-'))
const provider = new FakeFileSystem({ root: tmp, sandboxMode: 'workspace-write' })
const policy = new FakeSandboxPolicy({ mode: 'workspace-write', workspaceRoot: tmp })
const workingDirectory = new FakeWorkingDirectory(tmp)
const answerer = makeAnswerer()

const ctx = makeCtx({
  fs: provider,
  sandboxPolicy: policy,
  workingDirectory,
  userQuestions: answerer.service,
  systemPrompt: {
    getSectionOrder() { return 0 },
    section(s) { sectionReg = s; return () => true },
  },
  waterfall: {
    'fs/write-intent': (target, exec) => {
      // 复刻 dsh-fs-observation-policy 的 intent 生成
      const owner = exec && exec.agent && exec.agent.session
      const prior = owner === undefined ? undefined : observed.get(owner.id + '\u0000' + target.targetKey)
      if (prior !== undefined && prior.kind === 'present') return { kind: 'replaceIfVersion', version: prior.version }
      return { kind: 'createIfAbsent' }
    },
  },
  emitHook(event, target, observation, actor) {
    // 复刻 dsh-fs-observation-policy 的 observe：actor 没有 .agent.session 就静默丢弃
    if (event !== 'fs/observed') return undefined
    const owner = actor && actor.agent && actor.agent.session
    if (owner === undefined) return undefined
    observed.set(owner.id + '\u0000' + target.targetKey, observation)
    return undefined
  },
})

const observed = new Map()
let sectionReg = null

mod.apply(ctx, { teachScenario: true })
const registered = ctx.state.registered
const session = { id: 's1', header: { cwd: tmp } }
const exec = { callId: 'c1', signal: new AbortController().signal, agent: { session } }
const run = (a) => registered.execute(a, exec)

let pass = 0
let fail = 0
const check = (label, cond, extra) => {
  if (cond) { pass++; console.log('PASS  ' + label) }
  else { fail++; console.log('FAIL  ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 200) : '')) }
}
const LAST = '确认，继续下一段 (Recommended)'

// ── 注册契约（官方风格：结构化 output）──
check('工具已注册', registered !== null && registered !== undefined)
check('name 非保留字', registered.name !== 'run_code')
check('parameters 为 object 型 JSON Schema', registered.parameters.type === 'object')
check('required 仅 path（content 在 rework 时可省）', JSON.stringify(registered.parameters.required) === JSON.stringify(['path']))
check('mode 是 enum 且含 rework', Array.isArray(registered.parameters.properties.mode.enum) && registered.parameters.properties.mode.enum.includes('rework'))
check('output.schema 是结构性 object', registered.output.schema.type === 'object' && registered.output.schema.additionalProperties === false)
check('output 声明 required', Array.isArray(registered.output.schema.required) && registered.output.schema.required.includes('outcome'))
check('outcome 是枚举', Array.isArray(registered.output.schema.properties.outcome.enum))
check('writeState 是 required 且是枚举', Array.isArray(registered.output.schema.required) &&
  registered.output.schema.required.includes('writeState') &&
  Array.isArray(registered.output.schema.properties.writeState.enum))
check('presentationMeta 提供 diff 卡片', (() => {
  const m = registered.output.presentationMeta({ path: 'a.md', content: 'X' }, { path: '/t/a.md' })
  return m.card === 'diff' && m.diffs[0].newText === 'X'
})())

// ── render：整个结构化结果必须对模型可见 ──
const rendered = registered.output.render({}, { path: '/t/a.md', outcome: 'confirmed', userNote: '自由输入原文', writeState: 'committed', message: 'm' })
check('render 返回 text block', Array.isArray(rendered) && rendered[0].type === 'text')
const renderedText = rendered[0].text
check('render 输出是 JSON 且含 userNote 原文', /自由输入原文/.test(renderedText) && renderedText.trim().startsWith('{'))
check('render 含 writeState', /committed/.test(renderedText))
check('render 含 outcome', /confirmed/.test(renderedText))

// ── 四种 mode ──
const f1 = path.join(tmp, 'doc.md')
answerer.setAnswer({ selected: [LAST], custom: '' })
let r1 = await run({ path: f1, content: '# A', note: '第一章' })
check('auto 新建（写入真实内容）', provider.read(f1) === '# A')
check('auto 新建 writeState=committed', r1.writeState === 'committed' && r1.operation === 'create', r1)
check('返回结构化 outcome=confirmed', r1.outcome === 'confirmed', r1)
check('返回含 path（provider 展示路径）', typeof r1.path === 'string' && r1.path.length > 0)

let r3 = await run({ path: f1, content: '## B' })
check('auto 追加', provider.read(f1).includes('## B'))
check('追加 outcome=confirmed', r3.outcome === 'confirmed' && r3.operation === 'append')

await run({ path: f1, content: 'REPLACED', mode: 'replace' })
check('replace 覆盖', provider.read(f1) === 'REPLACED')

const r5 = await run({ path: f1, content: 'x', mode: 'create' })
check('create 遇已存在拒绝', r5.outcome === 'unavailable')
check('create 拒绝时未改动', provider.read(f1) === 'REPLACED')
check('create 拒绝时 writeState=not_attempted', r5.writeState === 'not_attempted', r5.writeState)

check('缺 path 返回 unavailable', (await run({ content: 'x' })).outcome === 'unavailable')
check('空 content 返回 unavailable', (await run({ path: f1, content: '' })).outcome === 'unavailable')

// ── 每次写入都带 policy（第五参）与 intent ──
const lastWrite = provider.writes[provider.writes.length - 1]
check('writeText 收到 policy 第五参', lastWrite.policy !== null && lastWrite.policy.mode === 'workspace-write', lastWrite.policy)
check('writeText 收到 intent', lastWrite.expected !== null && typeof lastWrite.expected.kind === 'string', lastWrite.expected)
check('policy 由 sandboxPolicy.resolve({session}) 取得', policy.calls.some((c) => c.session !== undefined))

// ── 卡片契约 ──
answerer.setAnswer({ selected: [LAST], custom: '' })
await run({ path: f1, content: 'C', note: '标题X' })
const q = answerer.last().questions[0]
check('卡片 header = note', q.header === '标题X')
check('卡片 5 个选项', q.options.length === 5)
check('首个选项带 (Recommended)', /(Recommended)/.test(q.options[0].label))
check('intent.approve 命中选项', q.options.some((o) => o.label === q.intent.approve))
check('intent 带 callId', q.intent.callId === 'c1')
check('detail 有内容', typeof q.detail === 'string' && q.detail.length > 20)
check('ask 请求带 agent（保证归属正确 session）', answerer.last().agent === exec.agent)

// ── 各选项 outcome ──
answerer.setHandler(async () => {
  provider.externalWrite(f1, provider.read(f1) + '\nUSER REAL EDIT')
  return { answers: [{ id: 'align-deliver', selected: ['我改过了，按我的版本继续'] }] }
})
const rE = await run({ path: f1, content: 'E' })
answerer.setHandler(undefined)
check('改过 outcome=user_edited', rE.outcome === 'user_edited')
check('改过要求以其版本为准', /never revert or overwrite/.test(rE.message), rE.message.slice(0, 120))

answerer.setAnswer({ selected: ['方向要微调'], custom: '先讲背景' })
const rR = await run({ path: f1, content: 'R' })
check('微调 outcome=redirected', rR.outcome === 'redirected')
check('微调 custom 进入 userNote', rR.userNote === '先讲背景', rR.userNote)
check('微调 custom 进入 message', /先讲背景/.test(rR.message))
check('微调指引不含 overwrite this block', !/overwrite this block/.test(rR.message))
check('微调指引含原生 edit / replace / rework 三档', /native edit/.test(rR.message) && /mode=replace/.test(rR.message) && /mode=rework/.test(rR.message))

answerer.setAnswer({ selected: ['方向不对，推倒重来'], custom: '' })
const rW = await run({ path: f1, content: 'W' })
check('用户要求返工 outcome=rework_requested', rW.outcome === 'rework_requested')
check('返工建议含 mode=rework', /mode=rework/.test(rW.message))

answerer.setAnswer({ selected: ['先解释这一块'], custom: '' })
const rX = await run({ path: f1, content: 'X' })
check('解释 outcome=explained', rX.outcome === 'explained')

answerer.setAnswer({ selected: [], custom: '' })
const rN = await run({ path: f1, content: 'N' })
check('未选择 outcome=unanswered', rN.outcome === 'unanswered')
check('未选择 answerState=unanswered', rN.answerState === 'unanswered')

// ── 确认 + 自由输入：custom 不能丢 ──
answerer.setAnswer({ selected: [LAST], custom: '下一块讲取舍' })
const rC = await run({ path: f1, content: 'CC' })
check('确认分支保留 custom（userNote）', rC.userNote === '下一块讲取舍', rC.userNote)
check('确认分支 custom 进入 message', /下一块讲取舍/.test(rC.message))
check('确认分支 custom 经 render 对模型可见', /下一块讲取舍/.test(registered.output.render({}, rC)[0].text))

// ── rework 分支 ──
const f2 = path.join(tmp, 'plan.md')
provider.seed(f2, 'ORIGINAL CONTENT')
answerer.setAnswer({ selected: ['同意，按这个新方向重写 (Recommended)'], custom: '' })
const rw1 = await run({ path: f2, content: '', mode: 'rework', reason: '方向错了，改为先讲目标' })
check('rework 仅对齐：不改文件', provider.read(f2) === 'ORIGINAL CONTENT')
check('rework 返回 backupPath', typeof rw1.backupPath === 'string' && rw1.backupPath.length > 0)
check('rework 备份内容正确', provider.read(rw1.backupPath) === 'ORIGINAL CONTENT')
check('rework 备份以 createIfAbsent 写入', provider.writes.some((w) => w.displayPath === rw1.backupPath && w.expected && w.expected.kind === 'createIfAbsent'))
check('rework 指导重写', /Rewrite/.test(rw1.message))
check('rework 卡片是返工卡', answerer.last().questions[0].id === 'align-rework' && answerer.last().questions[0].options.length === 3)

answerer.setAnswer({ selected: ['新方向我还想调整'], custom: '先讲范围' })
const rw2 = await run({ path: f2, content: 'NEW', mode: 'rework' })
check('rework 调整：不写入', provider.read(f2) === 'ORIGINAL CONTENT')
check('rework 调整 outcome=redirected', rw2.outcome === 'redirected' && rw2.userNote === '先讲范围')

answerer.setAnswer({ selected: ['先不返工，保留现状'], custom: '' })
const rw3 = await run({ path: f2, content: 'NEW2', mode: 'rework' })
check('rework 保留：不写入', provider.read(f2) === 'ORIGINAL CONTENT')
check('rework 保留 outcome=unanswered', rw3.outcome === 'unanswered')

answerer.setAnswer({ selected: ['同意，按这个新方向重写 (Recommended)'], custom: '' })
const rw4 = await run({ path: f2, content: 'NEW3', mode: 'rework' })
check('rework 同意且带 content：写入', provider.read(f2) === 'NEW3')
check('rework 写入 outcome=confirmed', rw4.outcome === 'confirmed')
check('rework 写入 writeState=committed', rw4.writeState === 'committed')

// ── 备份失败必须阻止返工（不能没备份就覆盖）──
const f2b = path.join(tmp, 'plan2.md')
const backupDir = path.join(tmp, 'denied')
// 备份目录被策略拒绝：provider 在 resolve 阶段就抛 FS_SANDBOX_DENIED
const provider2 = new FakeFileSystem({
  root: tmp,
  sandboxMode: 'workspace-write',
  hooks: {
    onResolve: (p) => {
      if (String(p).includes('denied')) {
        throw new FakeFsError('cannot resolve "' + p + '": file access denied under workspace-write mode', 'FS_SANDBOX_DENIED')
      }
    },
  },
})
provider2.seed(f2b, 'KEEP ME')
const ctx2 = makeCtx({
  fs: provider2,
  sandboxPolicy: policy,
  workingDirectory,
  userQuestions: answerer.service,
})
const mod2 = await import(pathToFileURL(pluginPath).href + '?v=2')
mod2.apply(ctx2, { teachScenario: false, backupDir: backupDir })
const run2 = (a) => ctx2.state.registered.execute(a, { ...exec, callId: 'c2' })
answerer.setAnswer({ selected: ['同意，按这个新方向重写 (Recommended)'], custom: '' })
const rwB = await run2({ path: f2b, content: 'REWRITTEN', mode: 'rework' })
check('备份失败：返工被拒绝', rwB.outcome === 'unavailable', rwB.outcome)
check('备份失败：原文件未被覆盖', provider2.read(f2b) === 'KEEP ME')
check('备份失败：writeState=not_attempted', rwB.writeState === 'not_attempted')
check('备份失败：没有对目标文件发生任何写入', !provider2.writes.some((w) => w.displayPath === f2b))
check('备份失败：message 说明未重写', /Nothing was rewritten/.test(rwB.message), rwB.message.slice(0, 160))

// ── P2: 用户改动被回退检测 ──
const f3 = path.join(tmp, 'p2.md')
answerer.setAnswer({ selected: [LAST], custom: '' })
await run({ path: f3, content: 'base line' })
provider.externalWrite(f3, provider.read(f3) + '\nUSER ADDED IMPORTANT LINE')
answerer.setAnswer({ selected: ['我改过了，按我的版本继续'], custom: '' })
const rEd = await run({ path: f3, content: 'base line' })
check('检测到外部改动（卡片 detail 标注）', /外部修改过/.test(answerer.last().questions[0].detail))
answerer.setAnswer({ selected: [LAST], custom: '' })
const rLost = await run({ path: f3, content: 'totally new', mode: 'replace' })
check('检出用户改动被回退 lostUserLines>0', rLost.lostUserLines > 0, rLost.lostUserLines)
check('回退提示进入 message', /no longer present|restore/.test(rLost.message), rLost.message.slice(0, 140))

// ── P2: 误点「我改过了」但文件没变 ──
const f4 = path.join(tmp, 'p2b.md')
answerer.setAnswer({ selected: [LAST], custom: '' })
await run({ path: f4, content: 'same' })
answerer.setAnswer({ selected: ['我改过了，按我的版本继续'], custom: '' })
const rNo = await run({ path: f4, content: 'same' })
check('未改动时提示确认（不假设有改动）', /unchanged/.test(rNo.message), rNo.message.slice(0, 140))

// ── 场景段落 ──
check('场景段落已注册', sectionReg !== null && sectionReg.name === 'align-mode:scenario')
check('场景含工具名', sectionReg.text.includes('align_deliver'))
check('场景强调判断权在 AI', /由你判断/.test(sectionReg.text))
check('场景含返工指引', /rework/.test(sectionReg.text))
check('场景 section 的 order 是有限数字', typeof sectionReg.order === 'number' && Number.isFinite(sectionReg.order))

// ── 源码级断言：不得再出现 node:fs 写入路径 / 全局开关 / 硬编码探针日志 ──
const srcText = fs.readFileSync(pluginPath, 'utf8')
check('源码：无 fsp.writeFile 兜底写盘', !/fsp\.writeFile/.test(srcText))
check('源码：无 globalThis 全局开关', !/globalThis\.__alignGate/.test(srcText))
check('源码：无硬编码 _probe 日志', !/_probe\/align\.log/.test(srcText))
check('源码：writeText 传第五参 policy', /writeText\(target,\s*next,\s*intent,\s*signal,\s*policy\)/.test(srcText))
check('源码：write-intent 瀑布未被 try/catch 吞掉', !/try\s*\{[^}]*waterfall\('fs\/write-intent'/.test(srcText))
check('源码：用 provider 的 processPath 展示路径', /processPath\(target\)/.test(srcText))
check('源码：用写入返回的版本发 fs/observed', /writeState|outcome\.version/.test(srcText) && /kind: 'present', version: wrote\.outcome\.version/.test(srcText))

console.log()
console.log('PASS=' + pass + '  FAIL=' + fail + '  askCalls=' + answerer.count)
await fsp.rm(tmp, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)

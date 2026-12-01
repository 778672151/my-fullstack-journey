/**
 * B —— 面向使用者的行为回归（不是内部实现细节）
 *
 * 这份测试盯的是「模型与用户之间那一层」是否可靠：
 *   B-1 自由输入（custom）在**每一个分支**都传回，并且经 output.render 之后模型仍看得见
 *   B-2 没有 answerer / 有 answerer 但未回答 / 回答者报错 —— 三者必须分别准确报告，都不能当成同意
 *   B-3 备份失败时不得覆盖原文件；观测失败但写入成功要如实区分
 *   B-4 取消与提交状态：提交前 / 提交后 / 问答中，三种情形分别准确
 *   B-5 用户增量基线与回退告警（不能因为重写就丢掉既有机制）
 *   B-6 误点检测：选了"我改过了"但其实没改
 *   B-7 方向微调文案不再误导为"用 align_deliver 覆盖这一块"
 *   B-8 输出契约：schema 字段、render 的可见性、无弹窗
 *
 * 用法：node align-mode/_test/reliability.test.mjs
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
    console.log('FAIL  ' + label + (extra !== undefined ? '  -> ' + JSON.stringify(extra).slice(0, 300) : ''))
  }
}
function group(title) {
  console.log('')
  console.log('── ' + title + ' ──')
}

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'align-rel-'))
const OPT = {
  CONFIRM: '确认，继续下一段 (Recommended)',
  EDITED: '我改过了，按我的版本继续',
  REDIRECT: '方向要微调',
  REWORK: '方向不对，推倒重来',
  EXPLAIN: '先解释这一块',
  RW_OK: '同意，按这个新方向重写 (Recommended)',
  RW_ADJUST: '新方向我还想调整',
  RW_HOLD: '先不返工，保留现状',
}

let seq = 0
async function mount(options = {}) {
  const provider = options.provider !== undefined ? options.provider : new FakeFileSystem({ root: tmp })
  const policy = options.policy !== undefined ? options.policy : new FakeSandboxPolicy({ mode: 'workspace-write', workspaceRoot: tmp })
  const workingDirectory = options.workingDirectory !== undefined ? options.workingDirectory : new FakeWorkingDirectory(tmp)
  const answerer = options.answerer !== undefined ? options.answerer : makeAnswerer()
  if (options.answerer === undefined && options.autoAnswer !== false) {
    answerer.setAnswer({ selected: [options.choice !== undefined ? options.choice : OPT.CONFIRM], custom: options.custom !== undefined ? options.custom : '' })
  }
  const observation = new FakeObservationPolicy()
  let registered
  const sections = []
  const ctx = makeCtx({
    fs: provider,
    sandboxPolicy: policy,
    workingDirectory,
    userQuestions: options.noAnswerer === true ? undefined : answerer.service,
    systemPrompt: {
      getSectionOrder() { return 0 },
      section(s) { sections.push(s); return () => true },
    },
    emitHook(event, ...args) {
      if (event === 'fs/observed') observation.observe(args[0], args[1], args[2])
      if (options.emitThrows === true) throw new FakeFsError('bridge down', 'FS_IO_ERROR')
      return undefined
    },
    waterfall: { 'fs/write-intent': (target, exec) => observation.writeIntent(target, exec) },
  })
  const originalRegister = ctx.services.tools.register
  ctx.services.tools.register = (def) => { registered = def; return originalRegister(def) }

  seq++
  const mod = await import(pathToFileURL(pluginPath).href + '?rel=' + seq + '-' + Math.random().toString(36).slice(2))
  const applied = options.wrapCtx !== undefined ? options.wrapCtx(ctx) : ctx
  mod.apply(applied, { teachScenario: options.teachScenario !== false, ...(options.config || {}) })

  const session = { id: options.sessionId !== undefined ? options.sessionId : 'rel-session-' + seq, header: { cwd: tmp } }
  const exec = { callId: 'rel-call-' + seq, signal: new AbortController().signal, agent: { session } }
  return {
    provider, policy, answerer, observation, ctx, registered, exec, session, sections,
    run: (args, override) => registered.execute(args, override !== undefined ? override : exec),
  }
}

/** 把结果按官方 output.render 的方式渲染出来，验证模型真的能看见这些字段。 */
function rendered(result) {
  const def = result.definition
  const parts = def.output.render({}, result.value)
  return parts.map((p) => p.text).join('\n')
}
function asValue(result) { return result }

// ════════════════ B-1 自由输入在所有分支传回 ════════════════
group('B-1 自由输入（custom）在所有分支传回且模型可见')
{
  const NOTE = '把第二段拆成两个函数，并且保留原来的错误信息'

  // 普通确认 + 自由输入
  const m1 = await mount({ choice: OPT.CONFIRM, custom: NOTE })
  const r1 = await m1.run({ path: path.join(tmp, 'b1-confirm.md'), content: 'X' })
  check('确认分支 → userNote 携带自由输入', r1.userNote === NOTE, r1.userNote)
  check('确认分支 → message 里也有自由输入（不只藏在结构化字段）', r1.message.includes(NOTE))
  const m1r = rendered({ definition: m1.registered, value: r1 })
  check('确认分支 → output.render 后仍可见自由输入', m1r.includes(NOTE), m1r.slice(0, 200))
  check('确认分支 → render 输出的是完整结构化结果', m1r.trim().startsWith('{') && m1r.includes('"outcome"'))

  // 我改过了
  const m2 = await mount({ choice: OPT.EDITED, custom: NOTE })
  const t2 = path.join(tmp, 'b1-edited.md')
  await m2.run({ path: t2, content: 'BASE' })
  const r2 = await m2.run({ path: t2, content: 'MORE' })
  check('我改过了 → userNote 携带自由输入', r2.userNote === NOTE)
  check('我改过了 → message 里也有自由输入', r2.message.includes(NOTE))
  check('我改过了 → render 后可见', rendered({ definition: m2.registered, value: r2 }).includes(NOTE))

  // 方向微调
  const m3 = await mount({ choice: OPT.REDIRECT, custom: NOTE })
  const r3 = await m3.run({ path: path.join(tmp, 'b1-redirect.md'), content: 'X' })
  check('方向微调 → userNote 携带自由输入', r3.userNote === NOTE)
  check('方向微调 → message 里也有自由输入', r3.message.includes(NOTE))
  check('方向微调 → render 后可见', rendered({ definition: m3.registered, value: r3 }).includes(NOTE))

  // 推倒重来
  const m4 = await mount({ choice: OPT.REWORK, custom: NOTE })
  const r4 = await m4.run({ path: path.join(tmp, 'b1-rework.md'), content: 'X' })
  check('推倒重来 → userNote 携带自由输入', r4.userNote === NOTE)
  check('推倒重来 → message 里也有自由输入', r4.message.includes(NOTE))
  check('推倒重来 → render 后可见', rendered({ definition: m4.registered, value: r4 }).includes(NOTE))

  // 先解释
  const m5 = await mount({ choice: OPT.EXPLAIN, custom: NOTE })
  const r5 = await m5.run({ path: path.join(tmp, 'b1-explain.md'), content: 'X' })
  check('先解释 → userNote 携带自由输入', r5.userNote === NOTE)
  check('先解释 → message 里也有自由输入', r5.message.includes(NOTE))
  check('先解释 → render 后可见', rendered({ definition: m5.registered, value: r5 }).includes(NOTE))

  // 未选择但写了自由输入
  const m6 = await mount({ autoAnswer: false })
  m6.answerer.setAnswer({ selected: [], custom: NOTE })
  const r6 = await m6.run({ path: path.join(tmp, 'b1-freeonly.md'), content: 'X' })
  check('只写自由输入不选选项 → 仍然把自由输入传回', r6.userNote === NOTE, r6.userNote)
  check('只写自由输入不选选项 → message 里也有', r6.message.includes(NOTE))
  check('只写自由输入不选选项 → outcome 仍是 unanswered（不假装被同意）', r6.outcome === 'unanswered', r6.outcome)

  // 返工：新方向还调整（带自由输入）
  const m7 = await mount({ choice: OPT.RW_ADJUST, custom: NOTE })
  const t7 = path.join(tmp, 'b1-rw-adjust.md')
  m7.provider.seed(t7, 'ORIG')
  const r7 = await m7.run({ path: t7, content: '', mode: 'rework', reason: 'x' })
  check('返工调整方向 → userNote 携带自由输入', r7.userNote === NOTE, r7.userNote)
  check('返工调整方向 → 未写入', m7.provider.read(t7) === 'ORIG')
}

// ════════════════ B-2 无 answerer / 未回答 / 报错 ════════════════
group('B-2 问答通道的三种失败必须分别准确报告')
{
  // 无 answerer
  const m1 = await mount({ noAnswerer: true })
  const r1 = await m1.run({ path: path.join(tmp, 'b2-no-answerer.md'), content: 'X' })
  check('无 answerer → answerState=unavailable', r1.answerState === 'unavailable', r1.answerState)
  check('无 answerer → outcome=unavailable', r1.outcome === 'unavailable')
  check('无 answerer → 文件仍已写入（写入发生在问答之前）', m1.provider.read(path.join(tmp, 'b2-no-answerer.md')) === 'X')
  check('无 answerer → 明确说没有获得确认', /no confirmation was obtained|channel is unavailable/i.test(r1.message), r1.message.slice(0, 200))
  check('无 answerer → 不声称用户同意', !/user confirmed/i.test(r1.message))

  // 有 answerer 但未回答（卡片关闭/空选择）
  const m2 = await mount({ autoAnswer: false })
  m2.answerer.setAnswer({ selected: [], custom: '' })
  const r2 = await m2.run({ path: path.join(tmp, 'b2-skipped.md'), content: 'X' })
  check('有 answerer 未回答 → answerState=unanswered', r2.answerState === 'unanswered', r2.answerState)
  check('有 answerer 未回答 → outcome=unanswered', r2.outcome === 'unanswered', r2.outcome)
  check('有 answerer 未回答 → 明确说没有显式确认', /No explicit confirmation/i.test(r2.message), r2.message.slice(0, 200))

  // 回答者报错
  const m3 = await mount({ autoAnswer: false })
  m3.answerer.setHandler(async () => { throw new FakeFsError('transport exploded', 'ASK_FAILED') })
  const r3 = await m3.run({ path: path.join(tmp, 'b2-failed.md'), content: 'X' })
  check('回答者报错 → answerState=failed', r3.answerState === 'failed', r3.answerState)
  check('回答者报错 → outcome=unavailable', r3.outcome === 'unavailable')
  check('回答者报错 → 保留了底层错误信息', /transport exploded/.test(r3.message), r3.message.slice(0, 200))
  check('回答者报错 → 文件仍已写入', m3.provider.read(path.join(tmp, 'b2-failed.md')) === 'X')

  // 三种状态的 message 必须互不相同（不能混为一谈）
  const msgs = new Set([r1.message, r2.message, r3.message])
  check('三种失败状态给出三种不同说明', msgs.size === 3)
}

// ════════════════ B-3 备份失败 / 观测失败 ════════════════
group('B-3 备份失败不得覆盖原文件；观测失败但写入成功要区分')
{
  // 备份失败（policy 只允许原目录，备份目录被拒）
  const m1 = await mount({ choice: OPT.RW_OK })
  const t1 = path.join(tmp, 'b3-backup-fail.md')
  m1.provider.seed(t1, 'ORIGINAL CONTENT')
  const realWrite = m1.provider.writeText.bind(m1.provider)
  m1.provider.writeText = async (target, content, expected, signal, policy) => {
    if (String(target.displayPath).includes('rework-backup')) {
      throw new FakeFsError('cannot write "' + target.displayPath + '": file access denied under workspace-write mode', 'FS_SANDBOX_DENIED')
    }
    return realWrite(target, content, expected, signal, policy)
  }
  const r1 = await m1.run({ path: t1, content: 'REWRITTEN', mode: 'rework', reason: 'x' })
  check('备份失败 → 返工被拒绝（outcome=unavailable）', r1.outcome === 'unavailable', r1.outcome)
  check('备份失败 → 原文件未被覆盖', m1.provider.read(t1) === 'ORIGINAL CONTENT', m1.provider.read(t1))
  check('备份失败 → writeState=not_attempted（没有发生对原文件的写入）', r1.writeState === 'not_attempted', r1.writeState)
  check('备份失败 → 明确说明备份不可用', /backup/i.test(r1.message), r1.message.slice(0, 240))
  check('备份失败 → 不回退 host 写入（没有产生任何原文件写入记录）',
    m1.provider.writes.filter((w) => w.displayPath === t1).length === 0)

  // backupOnRework=false：明确跳过备份而不是假装备份了
  const m2 = await mount({ choice: OPT.RW_OK, config: { backupOnRework: false } })
  const t2 = path.join(tmp, 'b3-backup-off.md')
  m2.provider.seed(t2, 'ORIG2')
  const r2 = await m2.run({ path: t2, content: 'NEW2', mode: 'rework', reason: 'x' })
  check('关闭备份 → 返工仍可执行', r2.outcome === 'confirmed', r2.outcome)
  check('关闭备份 → backupPath 为空（不假装备份）', r2.backupPath === '', JSON.stringify(r2.backupPath))
  check('关闭备份 → 确实没有备份文件写入', m2.provider.writes.filter((w) => String(w.displayPath).includes('rework-backup')).length === 0)

  // 观测失败但写入成功
  const m3 = await mount({ emitThrows: true })
  const t3 = path.join(tmp, 'b3-obs-fail.md')
  const r3 = await m3.run({ path: t3, content: 'WRITTEN ANYWAY' })
  check('观测失败 → writeState=committed', r3.writeState === 'committed', r3.writeState)
  check('观测失败 → observationState=failed', r3.observationState === 'failed', r3.observationState)
  check('观测失败 → 文件确实写入了', m3.provider.read(t3) === 'WRITTEN ANYWAY')
  check('观测失败 → 不重新提交写入（只有一次写入）',
    m3.provider.writes.filter((w) => w.displayPath === t3).length === 1)
  check('观测失败 → 提示先用原生 read 再编辑', /read it before editing|native edit/i.test(r3.message), r3.message.slice(0, 240))
  check('观测失败 → render 后仍能看到 observationState=failed',
    rendered({ definition: m3.registered, value: r3 }).includes('"observationState": "failed"'))

  // 写入失败（不是观测失败）
  const m4 = await mount()
  const p4 = new FakeFileSystem({ root: tmp })
  m4.provider.writeText = async () => { throw new FakeFsError('disk full', 'FS_IO_ERROR') }
  const r4 = await m4.run({ path: path.join(tmp, 'b3-write-fail.md'), content: 'X' })
  check('写入失败 → writeState=unknown（I/O 无法确定）', r4.writeState === 'unknown', r4.writeState)
  check('写入失败 → outcome=unavailable', r4.outcome === 'unavailable')
  check('写入失败 → 要求核验而不是声称未改动', /verify/i.test(r4.message), r4.message.slice(0, 240))
}

// ════════════════ B-4 取消与提交状态 ════════════════
group('B-4 取消：提交前 / 提交后 / 问答中')
{
  // 提交前取消
  const m1 = await mount()
  const ac1 = new AbortController(); ac1.abort()
  const r1 = await m1.run({ path: path.join(tmp, 'b4-pre.md'), content: 'X' }, { ...m1.exec, signal: ac1.signal })
  check('提交前取消 → 没有写入', !m1.provider.exists(path.join(tmp, 'b4-pre.md')))
  check('提交前取消 → writeState=not_attempted', r1.writeState === 'not_attempted')
  check('提交前取消 → answerState=cancelled', r1.answerState === 'cancelled')
  check('提交前取消 → 说明写入没有发生', /not written|没有完成|Nothing was written/i.test(r1.message), r1.message.slice(0, 200))

  // 提交后、问答返回后取消
  const m2 = await mount({ autoAnswer: false })
  const ac2 = new AbortController()
  m2.answerer.setHandler(async () => {
    ac2.abort()
    return { answers: [{ id: 'align-deliver', selected: [OPT.CONFIRM], custom: '用户的补充说明' }] }
  })
  const t2 = path.join(tmp, 'b4-post.md')
  const r2 = await m2.run({ path: t2, content: 'X' }, { ...m2.exec, signal: ac2.signal })
  check('提交后取消 → 文件已写入', m2.provider.read(t2) === 'X')
  check('提交后取消 → writeState=committed', r2.writeState === 'committed')
  check('提交后取消 → answerState=cancelled', r2.answerState === 'cancelled')
  check('提交后取消 → 明确报告"已写入"', /Wrote |was written|已写入/i.test(r2.message), r2.message.slice(0, 220))
  check('提交后取消 → 明确说对齐步骤未完成', /did not complete|no alignment happened/i.test(r2.message), r2.message.slice(0, 260))
  check('提交后取消 → 不自动回滚', m2.provider.read(t2) === 'X')
  check('提交后取消 → 不重复写入', m2.provider.writes.filter((w) => w.displayPath === t2).length === 1)
  check('提交后取消 → 仍然带回用户在取消前写下的自由输入', r2.userNote === '用户的补充说明', r2.userNote)

  // 问答中被取消（ASK_ABORTED）
  const m3 = await mount({ autoAnswer: false })
  const ac3 = new AbortController()
  m3.answerer.setHandler(async () => {
    ac3.abort()
    throw new FakeFsError('ask_user_question was aborted before the user answered', 'ASK_ABORTED')
  })
  const t3 = path.join(tmp, 'b4-mid.md')
  const r3 = await m3.run({ path: t3, content: 'X' }, { ...m3.exec, signal: ac3.signal })
  check('问答中取消 → 文件已写入', m3.provider.read(t3) === 'X')
  check('问答中取消 → writeState=committed', r3.writeState === 'committed')
  check('问答中取消 → answerState=cancelled', r3.answerState === 'cancelled')
  check('问答中取消 → 不声称未改动', !/file is unchanged|nothing changed/i.test(r3.message))
}

// ════════════════ B-5 用户增量基线与回退告警 ════════════════
group('B-5 用户增量基线与回退告警（既有机制不得退化）')
{
  const m = await mount({ choice: OPT.CONFIRM })
  const t = path.join(tmp, 'b5-increment.md')

  // 第一次交付
  await m.run({ path: t, content: 'LINE-A\nLINE-B' })
  // 用户直接在文件里加了两行
  m.provider.externalWrite(t, 'LINE-A\nLINE-B\nUSER-LINE-1\nUSER-LINE-2')
  // 第二次交付：追加时保留用户的行 → 不应告警
  const r2 = await m.run({ path: t, content: 'LINE-C' })
  check('用户增量被保留时 → lostUserLines=0', r2.lostUserLines === 0, r2.lostUserLines)
  check('用户增量被保留时 → 文件里用户的行还在',
    m.provider.read(t).includes('USER-LINE-1') && m.provider.read(t).includes('USER-LINE-2'))

  // 第三次：replace 覆盖掉用户的行 → 必须告警
  const r3 = await m.run({ path: t, content: 'COMPLETELY NEW', mode: 'replace' })
  check('用户的行被覆盖时 → lostUserLines>0', r3.lostUserLines > 0, r3.lostUserLines)
  check('用户的行被覆盖时 → 卡片里点名丢失的行', /USER-LINE/.test(m.answerer.last().questions[0].detail),
    m.answerer.last().questions[0].detail.slice(-500))
  check('用户的行被覆盖时 → message 里也提醒', /no longer present|丢失|Warning/i.test(r3.message), r3.message.slice(0, 260))

  // 外部改动在卡片里被标注
  const m2 = await mount({ choice: OPT.CONFIRM })
  const t2 = path.join(tmp, 'b5-external.md')
  await m2.run({ path: t2, content: 'BASE' })
  m2.provider.externalWrite(t2, 'BASE\n\nUSER EDIT')
  await m2.run({ path: t2, content: 'NEXT' })
  check('检测到外部改动 → 卡片标注', /外部修改过/.test(m2.answerer.last().questions[0].detail))
}

// ════════════════ B-6 误点检测 ════════════════
group('B-6 误点检测：选了"我改过了"但文件没变')
{
  const m = await mount({ choice: OPT.EDITED })
  const t = path.join(tmp, 'b6-unchanged.md')
  await m.run({ path: t, content: 'FIRST' })
  const r = await m.run({ path: t, content: 'SECOND' })
  check('未改动却选了"我改过了" → outcome 仍是 user_edited', r.outcome === 'user_edited')
  check('未改动却选了"我改过了" → 明确提示内容未变化', /unchanged|没有变化|did not actually edit/i.test(r.message), r.message.slice(0, 260))
  check('未改动却选了"我改过了" → 不假装看到了改动', !/you edited/i.test(r.message) || /unchanged/.test(r.message))

  // 真的改了 → 正常走用户版本
  const m2 = await mount({ choice: OPT.EDITED })
  const t2 = path.join(tmp, 'b6-changed.md')
  await m2.run({ path: t2, content: 'FIRST' })
  const realWrite = m2.provider.writeText.bind(m2.provider)
  m2.provider.writeText = async (target, content, expected, signal, policy) => {
    const out = await realWrite(target, content, expected, signal, policy)
    // 写入之后、用户回答之前，用户直接编辑文件
    m2.provider.externalWrite(t2, content + '\n\nUSER POLISH')
    return out
  }
  const r2 = await m2.run({ path: t2, content: 'SECOND' })
  check('真的改了 → 提示先读用户版本再继续', /Read the file first|用户版本|their version/i.test(r2.message), r2.message.slice(0, 260))
  check('真的改了 → 明确不要回退用户的方向性修改', /never revert|不要回退|directional edits/i.test(r2.message), r2.message.slice(0, 300))

  // 重读失败 → 明确报告，不猜
  // 注入时机很关键：必须让「回答之后的那次重读」失败，而不是让写入前的快照读取失败。
  // 所以先正常回答，再在 handler 返回之前把 readText 换成会抛错的版本。
  const m3 = await mount({ autoAnswer: false })
  const t3 = path.join(tmp, 'b6-read-fail.md')
  await m3.run({ path: t3, content: 'FIRST' })
  const realRead = m3.provider.readText.bind(m3.provider)
  m3.answerer.setHandler(async () => {
    m3.provider.readText = async () => { throw new FakeFsError('read boom', 'FS_IO_ERROR') }
    return { answers: [{ id: 'align-deliver', selected: [OPT.EDITED], custom: '' }] }
  })
  const r3 = await m3.run({ path: t3, content: 'SECOND' })
  check('重读失败 → 明确说明重读失败', /re-reading it failed|could not/i.test(r3.message), r3.message.slice(0, 240))
  check('重读失败 → 要求先用原生 read 再继续', /native read/i.test(r3.message))
  check('重读失败 → 不假设任何一版内容', /do not assume/i.test(r3.message), r3.message.slice(0, 260))
  m3.provider.readText = realRead
}

// ════════════════ B-7 方向微调文案 ════════════════
group('B-7 方向微调不再误导为"覆盖这一块"')
{
  const m = await mount({ choice: OPT.REDIRECT, custom: '把 API 改成流式' })
  const r = await m.run({ path: path.join(tmp, 'b7.md'), content: 'X' })
  check('不再出现 "overwrite this block with align_deliver"', !/overwrite this block/i.test(r.message), r.message.slice(0, 300))
  check('引导先原生 read', /native read|原生 read/i.test(r.message), r.message.slice(0, 300))
  check('给出三条按范围选择的路径（edit / replace / rework）',
    /edit/i.test(r.message) && /mode=replace/.test(r.message) && /mode=rework/.test(r.message), r.message.slice(0, 400))
  check('把用户的原话完整带回', r.message.includes('把 API 改成流式'))
}

// ════════════════ B-8 输出契约与安全 ════════════════
group('B-8 输出契约与安全')
{
  const m = await mount()
  const def = m.registered
  check('工具名默认 align_deliver', def.name === 'align_deliver', def.name)
  const schema = def.output.schema
  const props = schema.properties
  for (const k of ['path', 'operation', 'outcome', 'message', 'userNote', 'backupPath', 'lostUserLines', 'writeState', 'observationState', 'answerState']) {
    check('output.schema 含 ' + k, props[k] !== undefined)
  }
  check('writeState 是必填字段', Array.isArray(schema.required) && schema.required.includes('writeState'), schema.required)
  check('outcome 枚举保留原有 7 个值',
    ['confirmed', 'user_edited', 'redirected', 'rework_requested', 'explained', 'unanswered', 'unavailable']
      .every((v) => schema.properties.outcome.enum.includes(v)), schema.properties.outcome.enum)
  check('mode 枚举含 auto/create/append/replace/rework',
    ['auto', 'create', 'append', 'replace', 'rework'].every((v) => def.parameters.properties.mode.enum.includes(v)))
  check('parameters 是 object 根', def.parameters.type === 'object')
  check('render 返回 text 类型', Array.isArray(def.output.render({}, { a: 1 })) && def.output.render({}, { a: 1 })[0].type === 'text')

  // 场景段落注册
  check('注册了场景段落', m.sections.length === 1, m.sections.length)
  check('场景段落强调由 AI 自行判断', m.sections.length === 1 && /由你判断|你自己判断|you decide|自行决定/i.test(m.sections[0].text))
  check('场景段落不与 plan mode 关联', m.sections.length === 1 && !/plan mode/i.test(m.sections[0].text))

  // 源码层面：无弹窗、无强制拦截、无体积上限
  const src = fs.readFileSync(pluginPath, 'utf8')
  check('源码：无 alert/confirm/prompt', !/\balert\s*\(|\bconfirm\s*\(|\bprompt\s*\(/.test(src))
  check('源码：不拦截 tools/pre-execute', !/tools\/pre-execute|preExecute/.test(src))
  check('源码：不挂 llm/stream', !/llm\/stream/.test(src))
  check('源码：无硬性体积上限（不按字符数拒绝）', !/maxPreviewChars\s*<\s*content\.length/.test(src))

  // teachScenario=false 时不注册
  const m2 = await mount({ teachScenario: false })
  check('teachScenario=false 时无场景段落', m2.sections.length === 0, m2.sections.length)
}

// ════════════════ B-9 配置开关与上一轮修复的回归 ════════════════
group('B-9 配置开关：有默认值、写错可发现、能真实改变行为')
{
  // 默认行为不变
  const mDef = await mount()
  await mDef.run({ path: path.join(tmp, 'b9-default.md'), content: 'X' })
  const defQ = mDef.answerer.last().questions[0]
  check('默认卡片 5 个选项', defQ.options.length === 5, defQ.options.length)
  check('默认没有配置问题提示', !/配置有/.test(mDef.sections[0].text), mDef.sections[0].text.slice(0, 120))

  // 类型写错 / 未知键 / 越界：全部回退并留下可见提示
  const mBad = await mount({
    config: { backupOnRework: 'false', unknownSwitch: 1, maxPreviewChars: -5, maxTrackedFiles: 0 },
  })
  const badText = mBad.sections[0].text
  check('字符串 false 不会被当成关闭（回退默认并报告）', /backupOnRework 期望 boolean/.test(badText), badText.slice(-300))
  check('未知配置键被忽略并报告', /未知配置项 unknownSwitch/.test(badText))
  check('负数被钳制并报告', /maxPreviewChars 小于下限 0/.test(badText))
  check('maxTrackedFiles 越界被钳制', /maxTrackedFiles 小于下限 1/.test(badText))

  // toolName：非法与保留名回退，合法名生效
  const mBadName = await mount({ config: { toolName: 'run_code' } })
  check('toolName=run_code 回退为 align_deliver', mBadName.registered.name === 'align_deliver', mBadName.registered.name)
  check('toolName 非法时报告原因', /toolName 不可用/.test(mBadName.sections[0].text))
  const mSpace = await mount({ config: { toolName: 'Align Deliver' } })
  check('toolName 含空格回退为 align_deliver', mSpace.registered.name === 'align_deliver', mSpace.registered.name)
  const mOkName = await mount({ config: { toolName: 'align_ok' } })
  check('合法 toolName 生效', mOkName.registered.name === 'align_ok', mOkName.registered.name)

  // 总开关
  const mOff = await mount({ config: { enabled: false } })
  check('enabled=false 不注册工具', mOff.registered === undefined)
  check('enabled=false 不注册场景段落', mOff.sections.length === 0, mOff.sections.length)

  // 选项开关
  const mNoRw = await mount({ config: { offerRework: false } })
  await mNoRw.run({ path: path.join(tmp, 'b9-norw.md'), content: 'X' })
  const noRwOpts = mNoRw.answerer.last().questions[0].options.map((o) => o.label)
  check('offerRework=false 时没有"推倒重来"选项', !noRwOpts.includes(OPT.REWORK), noRwOpts)
  check('offerRework=false 时仍保留"先解释"', noRwOpts.includes(OPT.EXPLAIN), noRwOpts)
  const mNoEx = await mount({ config: { offerExplain: false } })
  await mNoEx.run({ path: path.join(tmp, 'b9-noex.md'), content: 'X' })
  const noExOpts = mNoEx.answerer.last().questions[0].options.map((o) => o.label)
  check('offerExplain=false 时没有"先解释"选项', !noExOpts.includes(OPT.EXPLAIN), noExOpts)
  const mNoBoth = await mount({ config: { offerRework: false, offerExplain: false } })
  await mNoBoth.run({ path: path.join(tmp, 'b9-noboth.md'), content: 'X' })
  check('两条路径都关闭时剩 3 个选项', mNoBoth.answerer.last().questions[0].options.length === 3,
    mNoBoth.answerer.last().questions[0].options.length)
}

group('B-9b 关闭备份时不再声称"已备份"')
{
  const p = path.join(tmp, 'b9b.md')
  const m = await mount({ config: { backupOnRework: false }, choice: OPT.RW_OK })
  m.provider.seed(p, 'ORIGINAL')
  const r = await m.run({ path: p, content: 'REWRITTEN', mode: 'rework' })
  const q = m.answerer.last().questions[0]
  check('返工卡片不再出现"原内容已备份"', !/已备份/.test(q.detail), q.detail.slice(0, 400))
  check('返工卡片明确写未开启备份', /未开启/.test(q.detail), q.detail.slice(0, 400))
  check('同意项描述写明原内容不会保留', q.options[0].description.includes('不会保留'), q.options[0].description)
  check('关闭备份时确实没有写备份文件',
    m.provider.writes.every((w) => !String(w.displayPath).includes('.rework-backup-')),
    m.provider.writes.map((w) => w.displayPath))
  check('返工仍然按用户批准写入了新内容', r.outcome === 'confirmed' && m.provider.read(p) === 'REWRITTEN', r.outcome)
  check('backupPath 为空字符串（不假装有备份）', r.backupPath === '', r.backupPath)
}

group('B-9c 返工卡片被关闭 ≠ 用户决定保留现状')
{
  const pHold = path.join(tmp, 'b9c-hold.md')
  const mHold = await mount({ choice: OPT.RW_HOLD })
  mHold.provider.seed(pHold, 'ORIGINAL')
  const rHold = await mHold.run({ path: pHold, content: 'X', mode: 'rework' })
  check('选"先不返工"仍报告用户决定', /chose not to rework/.test(rHold.message), rHold.message.slice(0, 200))
  check('选"先不返工"时 answerState=answered', rHold.answerState === 'answered', rHold.answerState)

  const pClose = path.join(tmp, 'b9c-close.md')
  const mClose = await mount()
  mClose.provider.seed(pClose, 'ORIGINAL')
  mClose.answerer.setHandler(() => ({ answers: [{ id: 'align-rework', selected: [] }] }))
  const rClose = await mClose.run({ path: pClose, content: 'X', mode: 'rework' })
  check('卡片被关闭 → 不再谎称用户选择保留现状', !/chose not to rework/.test(rClose.message), rClose.message.slice(0, 240))
  check('卡片被关闭 → 明确说明没有作答', /No answer was given/.test(rClose.message), rClose.message.slice(0, 240))
  check('卡片被关闭 → answerState=unanswered', rClose.answerState === 'unanswered', rClose.answerState)
  check('卡片被关闭 → outcome=unanswered', rClose.outcome === 'unanswered', rClose.outcome)
  check('卡片被关闭 → 文件未被改写', mClose.provider.read(pClose) === 'ORIGINAL', mClose.provider.read(pClose))
  check('卡片被关闭 → 说明已产生的备份可留可弃', /A backup was already written/.test(rClose.message), rClose.message.slice(0, 300))
}

group('B-9d 写入已提交、随后立刻取消（ask 入口看到 aborted）不再崩')
{
  const controller = new AbortController()
  let armed = false
  const m = await mount({
    wrapCtx: (base) => new Proxy(base, {
      get(target, key) {
        // 插件在 ask() 里第一次取 ctx.userQuestions 时把信号置为已取消，
        // 精确复现"cancelledNow 检查之后、问答发出之前"被取消的窗口。
        if (key === 'userQuestions' && armed) { armed = false; controller.abort() }
        return Reflect.get(target, key, target)
      },
    }),
  })
  armed = true
  const p = path.join(tmp, 'b9d.md')
  let threw
  let r
  try {
    r = await m.run({ path: p, content: 'X' }, { ...m.exec, signal: controller.signal })
  } catch (e) {
    threw = e
  }
  check('这个窗口里不再抛 TypeError', threw === undefined, threw && String(threw.message))
  if (threw === undefined) {
    check('仍如实报告写入已提交', r.writeState === 'committed', r.writeState)
    check('answerState=cancelled', r.answerState === 'cancelled', r.answerState)
    check('message 说明已写入但未完成对齐', /cancelled before the user answered/.test(r.message) && /The write stands/.test(r.message), r.message.slice(0, 220))
  }
}

group('B-9e 相对路径在 cwd 解析失败时不静默换目录')
{
  const broken = { async ensure() { throw new Error('workspace gone') } }
  const mStrict = await mount({ workingDirectory: broken })
  const rStrict = await mStrict.run({ path: 'rel/b9e.md', content: 'X' })
  check('严格模式（默认）拒绝写入', rStrict.outcome === 'unavailable', rStrict.outcome)
  check('严格模式说明工作目录解析失败', /working directory could not be resolved/.test(rStrict.message), rStrict.message.slice(0, 240))
  check('严格模式没有落盘到任何地方', mStrict.provider.files.size === 0, mStrict.provider.files.size)

  const mLoose = await mount({ workingDirectory: broken, config: { requireResolvedCwd: false } })
  const rLoose = await mLoose.run({ path: 'rel/b9e.md', content: 'X' })
  check('关闭严格模式后按 provider 默认目录写入', rLoose.outcome === 'confirmed', rLoose.message.slice(0, 200))
  check('关闭严格模式确实写进了 provider 根目录', mLoose.provider.exists(path.join(tmp, 'rel', 'b9e.md')))
}

group('B-9f 其它一致性问题')
{
  // 空文件追加：语义必须是 append，不是 replace
  const pEmpty = path.join(tmp, 'b9f-empty.md')
  const mEmpty = await mount()
  mEmpty.provider.seed(pEmpty, '')
  const rEmpty = await mEmpty.run({ path: pEmpty, content: 'NEW', mode: 'append' })
  check('追加到空文件 → operation=append', rEmpty.operation === 'append', rEmpty.operation)
  check('追加到空文件 → 内容正确', mEmpty.provider.read(pEmpty) === 'NEW', mEmpty.provider.read(pEmpty))

  // 基线记录有上限：超过上限不崩，写入照常
  const mCap = await mount({ config: { maxTrackedFiles: 1 } })
  let capOk = true
  for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) {
    const rr = await mCap.run({ path: path.join(tmp, 'b9f-' + name), content: name })
    if (rr.outcome !== 'confirmed') capOk = false
  }
  check('maxTrackedFiles=1 时连续写 4 个文件都成功', capOk)

  // processPath 抛错不能让整个调用崩掉
  const throwing = new FakeFileSystem({ root: tmp })
  throwing.processPath = () => { throw new FakeFsError('processPath boom', 'FS_IO_ERROR') }
  const mThrow = await mount({ provider: throwing })
  const rThrow = await mThrow.run({ path: path.join(tmp, 'b9f-proc.md'), content: 'X' })
  check('processPath 抛错时仍返回结构化结果', rThrow.outcome === 'confirmed', rThrow.outcome)
  check('processPath 抛错时退回 displayPath 展示',
    rThrow.path === throwing.paths.get(throwing.keyOf(path.join(tmp, 'b9f-proc.md'))), rThrow.path)
}

console.log('')
console.log('B 行为回归断言：PASS=' + pass + '  FAIL=' + fail)
if (fail > 0) {
  console.log('失败项：')
  for (const f of failures) console.log('  - ' + f)
}
await fsp.rm(tmp, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)

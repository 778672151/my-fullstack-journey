/**
 * align-mode 兼容性探针
 *
 * 用途：每次 DSH 升级后跑一遍，确认本插件依赖的契约没有破裂。
 * 原理：直接从当前 app.asar 按**正式头部布局**读取实现源码，断言关键契约仍在。
 *      这不是"读文档猜"，而是"读实现验"；同时用索引尺寸与 payload 偏移做交叉校验，
 *      避免"只是匹配到一段字符串"就误判通过。
 *
 * 用法：
 *   node align-mode/_test/compat-probe.mjs                 # 自动探测本机安装位置
 *   node align-mode/_test/compat-probe.mjs --asar <path>   # 显式指定 app.asar
 *
 * 退出码：0 = 全部契约成立；1 = 有契约破裂或 ASAR 读取不可信（需按提示适配）
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

// ── 解析参数（旧的无参调用必须继续可用）──────────────────────────────────
function parseArgs(argv) {
  const out = { asar: undefined }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--asar') {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) throw new Error('--asar requires a path argument')
      out.asar = v
      i++
    } else if (a.startsWith('--asar=')) {
      out.asar = a.slice('--asar='.length)
    } else if (a === '--help' || a === '-h') {
      out.help = true
    } else {
      throw new Error('unknown argument: ' + a)
    }
  }
  return out
}

/** 自动探测安装根目录：目录名在不同版本里可能是 "DeepSeek-Harness" 或 "DeepSeek Harness"。 */
function findAsar() {
  const base = path.join(process.env.LOCALAPPDATA ?? process.env.HOME ?? '', 'Programs')
  let names = []
  try { names = fs.readdirSync(base) } catch { return undefined }
  for (const name of names) {
    if (!/^deepseek[-_ ]?harness$/i.test(name)) continue
    const candidate = path.join(base, name, 'resources', 'app.asar')
    try { if (fs.statSync(candidate).isFile()) return candidate } catch {}
  }
  return undefined
}

let opts
try {
  opts = parseArgs(process.argv.slice(2))
} catch (e) {
  console.error(String(e.message))
  console.error('usage: node compat-probe.mjs [--asar <path-to-app.asar>]')
  process.exit(2)
}
if (opts.help === true) {
  console.log('usage: node compat-probe.mjs [--asar <path-to-app.asar>]')
  console.log('  without --asar, the probe auto-detects %LOCALAPPDATA%/Programs/DeepSeek*Harness/resources/app.asar')
  process.exit(0)
}

const ASAR = opts.asar !== undefined ? path.resolve(opts.asar) : findAsar()
if (ASAR === undefined) {
  console.error('cannot locate app.asar; pass --asar <path>')
  process.exit(2)
}
if (!fs.existsSync(ASAR)) {
  console.error('app.asar not found: ' + ASAR)
  process.exit(2)
}
console.log('ASAR: ' + ASAR)
console.log('')

// ── 读取 asar 头部索引（正式布局：8 字节 size pickle + 4 字节 header size + JSON）──
const fd = fs.openSync(ASAR, 'r')
const head = Buffer.alloc(16)
fs.readSync(fd, head, 0, 16, 0)
// Chromium pickle: [0..3] payload size = 4, [4..7] = header string length, [8..11] = json length, [12..15] = json length (dup)
// Chromium pickle: [0..3] 固定 4；[4..7] 整个头 pickle 的尺寸（含对齐填充）；[8..11] JSON 长度；[12..15] 同上重复。
// ⚠️ 数据区起点是 8 + head[4..7]，**不是** 16 + JSON 长度：二者差一个对齐填充。
//    这个探针曾经写成后者，导致每次读源码都向前错 3 字节（文件首字符被削掉、末尾多 3 字节别的文件内容），
//    字符串断言于是假失败。C0 现在用 asar 自带的 integrity 哈希反证起点口径，避免再次悄悄错位。
const headerPickleSize = head.readUInt32LE(4)
const hdrSize = head.readUInt32LE(12)
if (!Number.isFinite(hdrSize) || hdrSize <= 0 || hdrSize > 64 * 1024 * 1024 ||
    !Number.isFinite(headerPickleSize) || headerPickleSize <= 0) {
  console.error('asar header size looks wrong: pickle=' + headerPickleSize + ', json=' + hdrSize + ' — layout changed, probe cannot be trusted')
  fs.closeSync(fd)
  process.exit(2)
}
const jb = Buffer.alloc(hdrSize)
fs.readSync(fd, jb, 0, hdrSize, 16)
let index
try {
  index = JSON.parse(jb.toString('utf8'))
} catch (e) {
  console.error('asar header is not JSON: ' + String(e.message))
  fs.closeSync(fd)
  process.exit(2)
}
const dataStart = 8 + headerPickleSize

const entries = new Map()
;(function walk(node, prefix) {
  for (const [k, v] of Object.entries(node || {})) {
    const p = prefix + '/' + k
    if (v.files) walk(v.files, p)
    // unpacked 条目（v.unpacked === true）没有 offset，内容在 app.asar.unpacked 里，这里跳过。
    else if (v.offset !== undefined) {
      entries.set(p, {
        size: Number(v.size),
        offset: Number(v.offset),
        hash: typeof v.integrity?.hash === 'string' ? v.integrity.hash : '',
      })
    }
  }
})(index.files, '')

function readEntryBytes(p) {
  const e = entries.get(p)
  if (e === undefined) return undefined
  const b = Buffer.alloc(e.size)
  fs.readSync(fd, b, 0, e.size, dataStart + e.offset)
  return b
}

function readEntry(p) {
  const b = readEntryBytes(p)
  return b === undefined ? undefined : b.toString('utf8')
}

// ── 交叉校验 ────────────────────────────────────────────────────────────────
// 1) 索引偏移不得越界；2) 用 asar 自带的 SHA256 逐条反证「起点 + 偏移 + 尺寸」口径正确。
//    只有哈希真的对上，才敢说"读到的是那个文件的原始字节"，否则一切字符串断言都不可信。
const asarSize = fs.statSync(ASAR).size
let maxEnd = 0
for (const e of entries.values()) maxEnd = Math.max(maxEnd, dataStart + e.offset + e.size)
const layoutOk = maxEnd <= asarSize && entries.size > 0

const integritySample = []
for (const [p, e] of entries) {
  if (integritySample.length >= 12) break
  if (e.hash.length === 0) continue
  const bytes = readEntryBytes(p)
  if (bytes === undefined) continue
  integritySample.push({ p, ok: crypto.createHash('sha256').update(bytes).digest('hex') === e.hash })
}
const integrityHits = integritySample.filter((s) => s.ok).length
const integrityOk = integritySample.length >= 8 && integrityHits === integritySample.length

const NM = '/dsh/node_modules/@deepseek-ai/'
const at = (pkg, rel) => readEntry(NM + pkg + '/' + rel)
const versionOf = (pkg) => {
  const t = at(pkg, 'package.json')
  if (t === undefined) return '?'
  try { return JSON.parse(t).version } catch { return '?' }
}

const results = []
function contract(id, desc, ok, detail) {
  results.push({ id, desc, ok, detail })
}

const version = versionOf('dsh-tools')
console.log('DSH 组件版本（以 dsh-tools 为准）: ' + version)
console.log('asar 索引条目: ' + entries.size + '，payload 起点: ' + dataStart + '，索引末尾: ' + maxEnd + ' / 文件 ' + asarSize)
console.log('')

contract('C0', 'asar 头部布局可解析，且用自带 integrity 哈希反证读取口径正确', layoutOk && integrityOk,
  'headerPickle=' + headerPickleSize + ', dataStart=' + dataStart + ', maxEnd=' + maxEnd + '/' + asarSize +
  ', integrity ' + integrityHits + '/' + integritySample.length + ' 命中' +
  (integrityOk ? '' : '（哈希对不上 = 起点或偏移口径变了，请先修探针再信其它结论）'))

// C1: register 接受普通对象，要求 output{schema,render}，禁用 run_code
const toolsIdx = at('dsh-tools', 'lib/index.js') ?? ''
contract('C1', 'ctx.tools.register 接受含 output{schema,render} 的普通对象，且拒绝保留名 run_code',
  toolsIdx.includes('must declare output { schema, render') && toolsIdx.includes('is reserved'),
  'dsh-tools/lib/index.js 中的 register 校验分支')

// C2: defineTool 只是便利层
// 0.2.3 起便利层从 lib/types/schema.js 移进了 lib/index.js（同文件里定义 defineTool 并调用参数编译器），
// 所以这里按「在该包的 JS 里找同时含 defineTool 与参数编译器的文件」断言，不钉死路径 —— 路径会随打包策略变。
function findJsWith(pkg, ...needles) {
  for (const p of entries.keys()) {
    if (!p.startsWith(NM + pkg + '/')) continue
    if (!/\.(js|mjs|cjs)$/.test(p)) continue
    const text = readEntry(p)
    if (text === undefined) continue
    if (needles.every((n) => text.includes(n))) return { path: p.slice(NM.length), text }
  }
  return undefined
}
const toolDef = findJsWith('dsh-tools', 'defineTool', 'parameterSchemaSpecToJsonSchema')
contract('C2', 'defineTool 仅为便利层（参数规格→JSON Schema + 参数校验包装）',
  toolDef !== undefined &&
    (toolDef.text.includes('compilePropertyMap') || toolDef.text.includes('assertSupportedJsonSchema')),
  toolDef === undefined
    ? '未找到同时含 defineTool 与 parameterSchemaSpecToJsonSchema 的文件'
    : toolDef.path)

// C3: 参数必须是受支持的 JSON Schema
contract('C3', 'parameters 需为合法受支持 JSON Schema（object 根）',
  toolsIdx.includes('assertSupportedJsonSchema'), 'dsh-tools/lib/index.js')

// C4/C5/C6: userQuestions.ask 的 intent 与无 answerer 语义
const uq = at('dsh-user-questions', 'lib/index.js') ?? ''
contract('C4', 'userQuestions.ask: intent.approve 必须命中该问题自己的某个 option label，否则 BAD_INTENT',
  uq.includes('BAD_INTENT') && uq.includes('names none of its options'), 'dsh-user-questions/lib/index.js')
contract('C5', 'userQuestions.ask: 声明 intent 必须带 detail，否则 BAD_INTENT',
  // 0.2.3 起这句文案改成模板拼接（"... declares intent ${kind} without the ${detail}"），
  // 整句字面量不再连续出现，所以断言改看判定分支本身：detail === void 0 且抛 BAD_INTENT。
  uq.includes('BAD_INTENT') &&
    (uq.includes('question.detail === void 0') || uq.includes('without the detail it reviews')),
  'dsh-user-questions/lib/index.js 的 intent 校验分支')
contract('C6', '无 answerer 时 ask 抛 NO_PROVIDER',
  uq.includes('no user-questions answerer accepted the request') && uq.includes('NO_PROVIDER'),
  'dsh-user-questions/lib/index.js')
contract('C6b', 'ask 返回 answers[{id, selected, custom}]，custom 是可选自由输入字符串',
  uq.includes('selected') && uq.includes('custom'), 'dsh-user-questions/lib/index.js')

// C7: systemPrompt.section 要求 order 为有限数
const sp = at('dsh-system-prompt', 'lib/index.js') ?? ''
contract('C7', 'systemPrompt.section 要求 order 为 finite number',
  sp.includes('order must be a finite number'), 'dsh-system-prompt/lib/index.js')

// C8: 卡片 detail 仍以 Markdown 渲染
const ui = at('dsh-client-ui-user-questions', 'lib/client.js') ?? ''
contract('C8', '问答卡片把 question.detail 以 Markdown 渲染（可承载 diff/正文）',
  ui.includes('question.detail') && ui.includes('MarkdownText'), 'dsh-client-ui-user-questions/lib/client.js')

// ── C9-C13：本轮新增依赖的原生互操作契约（A/A0 阶段核实项）───────────────
const toolFs = at('dsh-tool-fs', 'lib/index.js') ?? ''
contract('C9', 'workingDirectory.ensure(agent, signal) 提供当前 cwd（官方 write 的路径解析前提）',
  toolFs.includes('workingDirectory.ensure(agent, exec.signal)') || toolFs.includes('ctx.workingDirectory.ensure'),
  'dsh-tool-fs/lib/index.js sessionResolveOptions')
contract('C10', 'sandboxPolicy.resolve({session}) 的结果作为 writeText 第五参',
  toolFs.includes('sandboxPolicy') && toolFs.includes('writeText(target') && /writeText\([^)]*sandboxPolicy/.test(toolFs),
  'dsh-tool-fs/lib/index.js write 工具 execute')
contract('C11', 'fs/write-intent 瀑布存在，且策略拒绝不能被当成"无约束写入"',
  toolFs.includes('fs/write-intent') && at('dsh-fs-observation-policy', 'lib/index.js').includes('fs/write-intent'),
  'dsh-tool-fs + dsh-fs-observation-policy')
contract('C12', '写入后以**提交返回的版本**发 fs/observed（而不是重新 stat）',
  toolFs.includes('fs/observed') &&
  toolFs.includes('const { version, ...result } = outcome') &&
  /ctx\.emit\("fs\/observed", target, \{\s*kind: "present",\s*version\s*\}/.test(toolFs),
  'dsh-tool-fs/lib/index.js mutationResult')
const fsLocal = at('dsh-fs-local', 'lib/index.js') ?? ''
contract('C13', 'writeText 支持 replaceIfVersion 与 createIfAbsent 两种条件；createIfAbsent 走 no-replace 发布',
  fsLocal.includes('replaceIfVersion') && fsLocal.includes('createIfAbsent') &&
  (fsLocal.includes('link(') || fsLocal.includes('throwGuardedCreateFailure')),
  'dsh-fs-local/lib/index.js writeText / writeFileAtomic')
contract('C14', 'provider 暴露 processPath(target) 作为展示路径接口（插件不得自拼路径）',
  fsLocal.includes('processPath(target)') && at('dsh-fs', 'lib/index.js').includes('processPath'),
  'dsh-fs + dsh-fs-local')

// ── 输出 ──
let bad = 0
for (const r of results) {
  if (!r.ok) bad++
  console.log((r.ok ? '  OK      ' : '  BROKEN  ') + r.id + '  ' + r.desc)
  if (!r.ok) console.log('          证据位置: ' + r.detail + '  —— 实现可能已变更，需人工核对')
}
console.log('')
fs.closeSync(fd)

if (bad === 0) {
  console.log('结论: ' + results.length + ' 条契约全部成立，align-mode 可在此版本上运行（' + version + '）')
  console.log('注意: 本探针只证明实现里仍存在这些契约，不证明插件在真实 DSH 里装配成功；装配需 dsh-integration.mjs。')
} else {
  console.log('结论: ' + bad + ' 条契约破裂，请先适配再启用 align-mode')
}
process.exit(bad === 0 ? 0 : 1)

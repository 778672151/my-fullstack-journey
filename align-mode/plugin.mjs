/**
 * align-mode — 交付对齐模式（DSH 插件）
 *
 * 定位：模型与人类的实时对齐机制。与 plan mode 无关，也不是审批闸门。
 * 载体：一个 AI 自主决定何时使用的工具 align_deliver —— 给场景，不给死规则。
 *
 * 三项能力：
 *   1) 交付并对齐（create / append / replace）
 *   2) 用户主改闭环：检测外部改动、校验用户改动未被回退
 *   3) 返工（rework）：主动发起推倒重来，先备份、再对齐新方向，才允许重写
 *
 * 与平台的关系（0.2.1-rc.5 实测）：
 *   所有读写都经过 ctx.fs provider —— 与官方 read / write / edit 同一条路径，
 *   因此参与沙箱策略、读后写（observation policy）与版本校验。
 *   provider 不可用时如实报告不可用，**不回退 node:fs**。
 *
 * 只使用 node: 内置模块；不 import 任何 @deepseek-ai/* 裸包。
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

export const name = 'align-mode'

/** tools 用于注册工具；userQuestions 用于对齐。二者缺一不可。 */
export const inject = ['tools', 'userQuestions']

/**
 * 配置开关。全部通过 profile 的 cordis.patch.yml 里的 `config:` 传入；
 * 每一项都有默认值，类型不符或越界时**回退默认并记录一条配置问题**（不静默生效）。
 */
const DEFAULTS = {
  /** 总开关。false = 完全不注册工具与场景段落（插件在装配树里但什么都不做）。 */
  enabled: true,
  /** 工具名。必须是合法工具标识符，且不能是平台保留名。 */
  toolName: 'align_deliver',
  /** 是否向系统提示词注入使用场景说明。 */
  teachScenario: true,
  /** 自定义场景文本（非空时替换内置说明）。 */
  scenarioText: '',
  /** 卡片里预览正文的最大字符数；0 = 不截断。 */
  maxPreviewChars: 16000,
  /** 用户选"我改过了"后，回显当前正文的最大字符数；0 = 不回显（只给指引）。 */
  echoAfterEditChars: 0,
  /** 返工前是否备份原文件。false = 不备份，卡片会明确写"原内容不会保留"。 */
  backupOnRework: true,
  /**
   * 对照实验用：false 时不补发**写入后**的 fs/observed（预期导致后续原生 edit 被拒）。
   * 读取后的观察事件不受此开关影响 —— 那是"读到了什么版本"的事实，不是桥接补发。
   */
  emitObserved: true,
  /** 备份目录；留空 = 与目标文件同目录。 */
  backupDir: '',
  /** 调试日志路径；留空 = 完全不写盘。 */
  logPath: '',
  /** 卡片是否提供「方向不对，推倒重来」选项。 */
  offerRework: true,
  /** 卡片是否提供「先解释这一块」选项。 */
  offerExplain: true,
  /**
   * 相对路径严格模式：true 时若 workingDirectory 解析不出 cwd，就拒绝写入并报错，
   * 绝不退回 provider 自己的默认目录（否则文件可能落在预料之外的位置）。
   * 绝对路径不受影响。
   */
  requireResolvedCwd: true,
  /** 实例内 per-session/per-file 基线记录的条数上限，超出后按插入顺序丢弃最旧的。 */
  maxTrackedFiles: 512,
}

/** 工具名必须像标识符；保留名由平台自己占用，注册会抛错。 */
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_]{1,63}$/
const RESERVED_TOOL_NAMES = ['run_code']

const KNOWN_CONFIG_KEYS = Object.freeze(Object.keys(DEFAULTS))

const OPT_CONFIRM = '确认，继续下一段 (Recommended)'
const OPT_EDITED = '我改过了，按我的版本继续'
const OPT_REDIRECT = '方向要微调'
const OPT_REWORK = '方向不对，推倒重来'
const OPT_EXPLAIN = '先解释这一块'
const OPT_RW_OK = '同意，按这个新方向重写 (Recommended)'
const OPT_RW_ADJUST = '新方向我还想调整'
const OPT_RW_HOLD = '先不返工，保留现状'

const SCENARIO_SECTION = 'align-mode:scenario'

/**
 * 写入阶段状态 —— 模型据此判断文件到底动没动：
 *   not_attempted 没有调用后端写入（校验失败、取消、提前返回）
 *   failed        后端明确拒绝，写入没有发生
 *   committed     后端确认已提交
 *   unknown       调用了后端但没能确认结果（I/O 等），必须自行核验文件
 */
const WRITE_NOT_ATTEMPTED = 'not_attempted'
const WRITE_FAILED = 'failed'
const WRITE_COMMITTED = 'committed'
const WRITE_UNKNOWN = 'unknown'

/** 观测桥接状态：committed + failed 表示"已写入但观测未完成"。 */
const OBS_EMITTED = 'emitted'
const OBS_FAILED = 'failed'
const OBS_SKIPPED = 'skipped'

/** 工具内部用运行时构造反引号，使源码本身不含反引号，避免转义问题。 */
const BK = String.fromCharCode(96)

function bound(text, max) {
  if (max <= 0 || text.length <= max) return text
  const head = Math.floor(max * 0.6)
  const tail = Math.floor(max * 0.25)
  return text.slice(0, head) + '\n\n……（省略 ' + (text.length - head - tail) + ' 字符，完整内容见文件）……\n\n' + text.slice(text.length - tail)
}

function addedLines(before, after) {
  const seen = new Set((before === null ? '' : before).split('\n').map((s) => s.trim()).filter(Boolean))
  return after.split('\n').map((s) => s.trim()).filter((l) => l.length > 0 && !seen.has(l))
}

function missingLines(added, next) {
  const hay = new Set(next.split('\n').map((s) => s.trim()))
  return added.filter((l) => !hay.has(l))
}

function simpleDiff(before, after) {
  const a = before === null ? [] : before.split('\n')
  const b = after.split('\n')
  if (before === null) return b.map((l) => '+ ' + l).join('\n')
  let start = 0
  const min = Math.min(a.length, b.length)
  while (start < min && a[start] === b[start]) start++
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) { endA--; endB-- }
  const out = []
  const ctx = Math.max(0, start - 2)
  if (ctx > 0) out.push('   …（前 ' + ctx + ' 行未变）')
  for (let i = ctx; i < start; i++) out.push('   ' + a[i])
  for (let i = start; i <= endA; i++) out.push('-  ' + a[i])
  for (let i = start; i <= endB; i++) out.push('+  ' + b[i])
  const ts = endB + 1
  const ca = Math.min(b.length, ts + 2)
  for (let i = ts; i < ca; i++) out.push('   ' + b[i])
  if (ca < b.length) out.push('   …（后 ' + (b.length - ca) + ' 行未变）')
  return out.join('\n')
}

function compose(existing, content, mode) {
  if (mode === 'replace') return { next: content, kind: existing === null ? 'create' : 'replace' }
  if (existing === null) return { next: content, kind: 'create' }
  // 文件已存在但为空：落盘结果与新建一样，但操作语义是"追加到一个空文件"，
  // 必须如实报 append，否则模型会以为整体覆盖过（从而错误判断差异范围）。
  if (existing.length === 0) return { next: content, kind: 'append' }
  const sep = existing.endsWith('\n') ? '\n' : '\n\n'
  return { next: existing + sep + content, kind: 'append' }
}

/** provider 契约里 stat 的返回：undefined 表示不存在；其余一律当作真实结果。 */
function isAbsent(info) {
  return info === undefined || info === null
}

function errorCode(e) {
  return (e && e.code) || (e && e.cause && e.cause.code) || ''
}

/** 把 fs 错误翻成给模型的明确指令。原始 code 由调用方保留在结果里。 */
function explainFsError(e) {
  const code = errorCode(e)
  if (code === 'FS_NOT_OBSERVED') return '该文件尚未被本会话读取过，按项目的读后写策略不能直接覆盖。请先用原生 read 读取它，再重试交付。'
  if (code === 'FS_STALE_VERSION') return '该文件在你读取之后已被改动（可能是用户直接编辑的，也可能是另一个会话写入的）。请先用原生 read 以最新内容为准，再重新交付；不要用旧内容重试。'
  if (code === 'FS_NOT_FOUND') return '文件不存在。若这是首次交付，请用 mode=auto 或 create。'
  if (code === 'FS_NOT_REGULAR_FILE') return '目标不是普通文件（not a regular file），无法写入。'
  if (code === 'FS_NOT_TEXT') return '目标不是可解码的 UTF-8 文本文件（not text），本工具不处理二进制内容。'
  if (code === 'FS_SANDBOX_DENIED') return '当前会话的文件策略拒绝写入该路径。不要绕过策略：告诉用户需要调整沙箱模式或换一个路径。'
  if (code === 'FS_ABORTED') return '本次调用已被取消，写入没有完成。'
  if (code === 'FS_IO_ERROR') return '底层 I/O 失败，文件是否改动不确定。请用原生 read 核验该文件当前内容后再决定下一步。'
  return (e && e.message) || 'filesystem error'
}

/**
 * 失败分类：后端在发布前就拒绝的 code 视为"写入没有发生"；
 * 其余（I/O、未知）一律视为"可能已落盘但没能确认"，不能声称未改动。
 */
function classifyWriteFailure(e) {
  const code = errorCode(e)
  if (code === 'FS_ABORTED') return { writeState: WRITE_NOT_ATTEMPTED, cancelled: true }
  if (code === 'FS_STALE_VERSION' || code === 'FS_NOT_OBSERVED' || code === 'FS_NOT_REGULAR_FILE' ||
    code === 'FS_NOT_TEXT' || code === 'FS_SANDBOX_DENIED' || code === 'FS_NOT_FOUND') {
    return { writeState: WRITE_FAILED, cancelled: false }
  }
  return { writeState: WRITE_UNKNOWN, cancelled: false }
}

function configDiagnostic(cfg, issues) {
  if (!Array.isArray(issues) || issues.length === 0) return ''
  return '> ⚠️ ' + cfg.toolName + ' 的配置有 ' + issues.length + ' 处问题，已按默认值处理：' + issues.join('；') +
    '。要修正请改 profile 的 cordis.patch.yml 里该插件的 config。'
}

function scenarioText(cfg, issues) {
  const diagnostic = configDiagnostic(cfg, issues)
  if (typeof cfg.scenarioText === 'string' && cfg.scenarioText.length > 0) {
    return diagnostic.length > 0 ? cfg.scenarioText + '\n\n' + diagnostic : cfg.scenarioText
  }
  const L = []
  L.push('## 交付对齐')
  L.push('')
  L.push('本项目启用「交付对齐」：当你的产出会成为项目的**真实交付物**（开发文档、方案与约定、说明、明确的业务代码模块）时，用 ' + cfg.toolName + ' 逐块交付。')
  L.push('')
  L.push('每次交付会真正写入文件；用户可以立刻读到它、**直接在文件里修改它**，然后选择继续、按他改后的版本继续、微调方向、推倒重来、或先让你解释。你会从工具返回的结构化结果里拿到下一步该怎么做。')
  L.push('')
  L.push('为什么这样更高效：先落盘，用户就能在真实内容上直接改，而不是用语言描述他想改什么；你随后重新读取他的版本再润色与结构化，不必猜测、也不必反复重做同一段。')
  L.push('')
  L.push('**用不用、一次交付多少，由你判断。** 判断依据是"用户是否需要在这块内容上掌握方向与进度"：')
  L.push('- 适合：方向性强、后续内容会建立在这块之上、写错代价高。')
  L.push('- 不适合：探索与试错、临时脚本、调试、纯解释性说明、你自己就能验证对错的小改动。')
  L.push('')
  L.push('一块应当是一个**连贯单元**：大到让用户能对方向下判断，小到他能一次读完并给出意见。')
  L.push('')
  L.push('被用户改过之后：**先读取文件当前内容，以用户的版本为准**；你负责润色、补全与重新结构化，**不要回退或覆盖用户的方向性修改**。若你认为用户的改法有问题，先说清楚，不要直接改掉。')
  L.push('')
  L.push('**方向走错、不得不返工时**：不要默默覆盖已确认的内容。调用 ' + cfg.toolName + ' 时用 mode=rework —— ' +
    (cfg.backupOnRework
      ? '它会先备份原内容，再请用户确认新方向，然后你才重写；原内容可随时取回。'
      : '它会先请用户确认新方向，然后你才重写（当前未开启备份，原内容不会保留）。') +
    (cfg.offerRework ? '用户也可能在审阅卡里直接选「' + OPT_REWORK + '」。' : ''))
  if (diagnostic.length > 0) {
    L.push('')
    L.push(diagnostic)
  }
  return L.join('\n')
}

/**
 * 把 config 归一化成一组可信的开关：
 *   - 未知键 → 忽略并记录
 *   - 类型不符 → 回退默认并记录
 *   - 数值越界 → 钳制并记录
 * 记录下来的问题会写进日志，并在场景段落里以一行提示交给模型（teachScenario=true 时）。
 */
function normalizeConfig(injected) {
  const raw = injected !== null && typeof injected === 'object' && !Array.isArray(injected) ? injected : {}
  const issues = []
  const typeOf = (value) => {
    if (value === null) return 'null'
    if (Array.isArray(value)) return 'array'
    return typeof value
  }
  for (const key of Object.keys(raw)) {
    if (!KNOWN_CONFIG_KEYS.includes(key)) issues.push('未知配置项 ' + key + ' 已忽略')
  }
  const pick = (key) => {
    const expected = typeof DEFAULTS[key]
    const value = raw[key]
    if (value === undefined) return DEFAULTS[key]
    if (typeOf(value) !== expected) {
      issues.push(key + ' 期望 ' + expected + '，实际是 ' + typeOf(value) + '，已回退默认值')
      return DEFAULTS[key]
    }
    return value
  }
  const pickInt = (key, min, max) => {
    const value = pick(key)
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      issues.push(key + ' 不是有限数字，已回退默认值')
      return DEFAULTS[key]
    }
    const n = Math.trunc(value)
    if (n < min) {
      issues.push(key + ' 小于下限 ' + min + '，已钳制为 ' + min)
      return min
    }
    if (n > max) {
      issues.push(key + ' 大于上限 ' + max + '，已钳制为 ' + max)
      return max
    }
    return n
  }
  const cfg = {
    enabled: pick('enabled'),
    toolName: pick('toolName'),
    teachScenario: pick('teachScenario'),
    scenarioText: pick('scenarioText'),
    maxPreviewChars: pickInt('maxPreviewChars', 0, 1000000),
    echoAfterEditChars: pickInt('echoAfterEditChars', 0, 1000000),
    backupOnRework: pick('backupOnRework'),
    emitObserved: pick('emitObserved'),
    backupDir: pick('backupDir'),
    logPath: pick('logPath'),
    offerRework: pick('offerRework'),
    offerExplain: pick('offerExplain'),
    requireResolvedCwd: pick('requireResolvedCwd'),
    maxTrackedFiles: pickInt('maxTrackedFiles', 1, 100000),
  }
  if (!TOOL_NAME_PATTERN.test(cfg.toolName) || RESERVED_TOOL_NAMES.includes(cfg.toolName)) {
    issues.push('toolName 不可用（需匹配 ' + String(TOOL_NAME_PATTERN) + ' 且不能是保留名），已回退 ' + DEFAULTS.toolName)
    cfg.toolName = DEFAULTS.toolName
  }
  return { cfg, issues }
}

export function apply(ctx, injected) {
  const normalized = normalizeConfig(injected)
  const cfg = normalized.cfg
  const configIssues = normalized.issues
  const log = (m) => {
    if (!cfg.logPath) return
    try { fs.appendFileSync(cfg.logPath, new Date().toISOString() + ' ' + m + '\n') } catch {}
  }
  const toolName = String(cfg.toolName || DEFAULTS.toolName)

  // ── 实例作用域状态：每个 apply 一份，卸载即随实例释放 ───────────────────────
  /** key = sessionId + '\0' + targetKey → { lastWritten, userAuthoritative, userAdded } */
  const fileState = new Map()
  /** key = targetKey → 队尾 promise（同 provider 同 target 的"读→核验→发布"串行） */
  const locks = new Map()
  /** provider 侧服务，按 apply 实例缓存。 */
  const services = { fs: undefined, workingDirectory: undefined, sandboxPolicy: undefined }
  const bridgeAfterWrite = cfg.emitObserved !== false

  log('[align] apply tool=' + toolName + ' pid=' + process.pid)
  for (const issue of configIssues) log('[align] config issue: ' + issue)
  if (cfg.enabled === false) {
    // 总开关：插件仍留在装配树里，但不注册工具、不注入场景段落，等价于"装了但关掉"。
    log('[align] disabled by config (enabled=false); nothing registered')
    return
  }
  log('[align] effective config: ' + JSON.stringify({
    toolName: toolName,
    teachScenario: cfg.teachScenario,
    maxPreviewChars: cfg.maxPreviewChars,
    echoAfterEditChars: cfg.echoAfterEditChars,
    backupOnRework: cfg.backupOnRework,
    emitObserved: cfg.emitObserved,
    backupDir: cfg.backupDir,
    offerRework: cfg.offerRework,
    offerExplain: cfg.offerExplain,
    requireResolvedCwd: cfg.requireResolvedCwd,
    maxTrackedFiles: cfg.maxTrackedFiles,
  }))

  const code = (s) => BK + s + BK
  const fence = (lang, body) => BK + BK + BK + lang + '\n' + body + '\n' + BK + BK + BK

  // ── 服务装配 ────────────────────────────────────────────────────────────
  // fs 由 dsh-fs-sandbox 在 agent preset 的 isolate realm 内提供，ctx.get('fs') 取不到；
  // 必须走 ctx.inject(['fs'])。workingDirectory / sandboxPolicy 各自独立注入，
  // 任一缺失只让依赖它的能力不可用，绝不降级成 node:fs。
  function wire() {
    if (typeof ctx.inject !== 'function') {
      log('[align] ctx.inject unavailable; platform services will be reported as unavailable')
      return
    }
    const grab = (deps, key) => {
      try {
        ctx.inject(deps, (scoped) => {
          if (scoped[key] !== undefined) {
            services[key] = scoped[key]
            // 装配证据：真实 DSH 里这条日志证明 inject 真的拿到了服务（默认 logPath 为空时不写盘）。
            log('[align] service ready: ' + key)
          }
        })
      } catch (e) {
        log('[align] inject ' + key + ' failed: ' + (e && e.message))
      }
    }
    grab(['fs'], 'fs')
    grab(['fs', 'workingDirectory'], 'workingDirectory')
    grab(['sandboxPolicy'], 'sandboxPolicy')
  }
  wire()

  function usableFs() {
    const s = services.fs
    if (s !== undefined && typeof s.resolve === 'function' && typeof s.writeText === 'function' &&
      typeof s.readText === 'function' && typeof s.stat === 'function') return s
    try {
      const direct = typeof ctx.get === 'function' ? ctx.get('fs') : undefined
      if (direct !== undefined && typeof direct.resolve === 'function' && typeof direct.writeText === 'function' &&
        typeof direct.readText === 'function' && typeof direct.stat === 'function') return direct
    } catch {}
    return undefined
  }

  /** 会话策略 = writeText 的第五参。取不到时返回 error，由调用方拒绝写入。 */
  function policyFor(agent) {
    const service = services.sandboxPolicy
    if (service === undefined || typeof service.resolve !== 'function') return { policy: undefined }
    try {
      return { policy: service.resolve(agent !== undefined ? { session: agent.session } : {}) }
    } catch (e) {
      return { policy: undefined, error: e }
    }
  }

  /** 当前工作目录（agent 级）。取不到就让 provider 用它自己的 cwd。 */
  async function cwdFor(agent, signal) {
    const service = services.workingDirectory
    if (agent === undefined || service === undefined || typeof service.ensure !== 'function') return undefined
    try { return await service.ensure(agent, signal) } catch (e) {
      log('[align] workingDirectory.ensure failed: ' + (e && e.message))
      return undefined
    }
  }

  // ── 临界区串行化 ─────────────────────────────────────────────────────────
  // 只包住"读 → 核验 → 发布"这一小段，绝不跨 userQuestions.ask 持有。
  function withTargetLock(key, fn) {
    const prev = locks.get(key)
    const start = prev === undefined ? Promise.resolve() : prev
    const run = start.then(() => fn(), () => fn())
    const tail = run.then(() => {}, () => {})
    locks.set(key, tail)
    const cleanup = () => { if (locks.get(key) === tail) locks.delete(key) }
    tail.then(cleanup, cleanup)
    return run
  }

  // ── 基线记录（有上限，避免长会话无限增长）───────────────────────────────
  function rememberFileState(stateKey, value) {
    if (!fileState.has(stateKey) && fileState.size >= cfg.maxTrackedFiles) {
      // Map 保持插入顺序，删最早的一条即可；不触碰正在使用的那条（它在 has() 里）。
      const oldest = fileState.keys().next()
      if (oldest.done !== true) fileState.delete(oldest.value)
    }
    fileState.set(stateKey, value)
  }

  // ── 读快照 ───────────────────────────────────────────────────────────────
  /**
   * 读取目标当前内容与可核实版本。
   * 不存在 → { exists:false }；读失败 → 抛错（绝不把读失败当成不存在）。
   */
  async function readSnapshot(fsSvc, target, signal) {
    const info = await fsSvc.stat(target, signal)
    if (isAbsent(info)) return { exists: false, content: null, version: undefined, notRegular: false }
    if (info.type !== undefined && info.type !== 'file') {
      return { exists: true, content: null, version: info.version, notRegular: true }
    }
    const content = await fsSvc.readText(target, signal)
    return { exists: true, content, version: info.version, notRegular: false }
  }

  /**
   * 发 fs/observed。观察事件的 actor 必须是带 .agent.session 的 exec，
   * 否则 dsh-fs-observation-policy 会静默丢弃（owner 为 undefined）。
   * 读取后的观察总是发（这是"读到了哪个版本"的事实）；写入后的桥接受 emitObserved 控制。
   */
  function emitObservedFor(target, observation, exec, afterWrite) {
    if (afterWrite === true && !bridgeAfterWrite) return OBS_SKIPPED
    try {
      ctx.emit('fs/observed', target, observation, exec)
      return OBS_EMITTED
    } catch (e) {
      log('[align] fs/observed failed: ' + (e && e.message))
      return OBS_FAILED
    }
  }

  /**
   * 取写意图：优先走平台的 fs/write-intent 瀑布；平台没有该策略时按本次快照合成等价意图。
   * 瀑布抛错必须原样上抛 —— 策略层拒绝不能被吞掉后当成"无约束写入"。
   */
  async function writeIntentFor(target, snapshot, exec, forceCreate) {
    if (forceCreate) return { kind: 'createIfAbsent' }
    if (typeof ctx.waterfall === 'function') {
      const intent = await ctx.waterfall('fs/write-intent', target, exec, () => undefined)
      if (intent !== undefined) return intent
    }
    return snapshot.exists ? { kind: 'replaceIfVersion', version: snapshot.version } : { kind: 'createIfAbsent' }
  }

  /**
   * 一次完整的"读 → 核验 → 发布"临界区。返回 { snapshot, outcome } 或抛出。
   * 重新读取是刻意的：跨会话 / 外部写入即便发生在更早一次读之后，也会在这里被版本校验拦下。
   */
  function commitLocked(fsSvc, target, key, signal, exec, policy, computeNext, forceCreate) {
    return withTargetLock(key, async () => {
      const snapshot = await readSnapshot(fsSvc, target, signal)
      emitObservedFor(target, snapshot.exists ? { kind: 'present', version: snapshot.version } : { kind: 'absent' }, exec, false)
      if (snapshot.notRegular) {
        const e = new Error('cannot write "' + target.displayPath + '": not a regular file')
        e.code = 'FS_NOT_REGULAR_FILE'
        throw e
      }
      const next = computeNext(snapshot)
      const intent = await writeIntentFor(target, snapshot, exec, forceCreate)
      const outcome = await fsSvc.writeText(target, next, intent, signal, policy)
      return { snapshot, next, outcome }
    })
  }

  // ── 备份 ─────────────────────────────────────────────────────────────────
  /**
   * 用同一 provider、同一策略、同一 signal 写备份，并以 createIfAbsent 条件创建：
   * 文件名唯一 + 后端 no-replace，任何情况下都不会覆盖已有文件。
   * 返回 { ok, path, error }；失败必须让调用方停下来，绝不带着"没备份"继续重写。
   */
  async function backupFile(fsSvc, target, policy, current, signal) {
    if (current === null || current === undefined || !cfg.backupOnRework) return { ok: true, path: '' }
    const dir = typeof cfg.backupDir === 'string' && cfg.backupDir.length > 0 ? cfg.backupDir : path.dirname(target.displayPath)
    const dest = path.join(dir, path.basename(target.displayPath) + '.rework-backup-' +
      new Date().toISOString().replace(/[:.]/g, '-') + '-' + randomUUID().slice(0, 8))
    let backupTarget
    try {
      backupTarget = await fsSvc.resolve(dest, { signal })
    } catch (e) {
      log('[align] backup resolve failed: ' + (e && e.message))
      return { ok: false, path: dest, error: e }
    }
    try {
      await fsSvc.writeText(backupTarget, current, { kind: 'createIfAbsent' }, signal, policy)
      log('[align] backed up -> ' + dest)
      return { ok: true, path: dest }
    } catch (e) {
      log('[align] backup write failed: ' + (e && e.message))
      return { ok: false, path: dest, error: e }
    }
  }

  // ── 问答 ─────────────────────────────────────────────────────────────────
  function questionService() {
    if (ctx.userQuestions !== undefined) return ctx.userQuestions
    try { return typeof ctx.get === 'function' ? ctx.get('userQuestions') : undefined } catch { return undefined }
  }

  /**
   * 返回 { state, choice, custom, message }。
   * state ∈ answered | unanswered | unavailable | failed | cancelled
   * custom 是用户自由输入，任何分支都必须传回模型（见 render 与各分支 userNote）。
   */
  async function ask(exec, question) {
    const service = questionService()
    // 每个返回分支都必须带全 choice / custom：调用方会直接读 res.custom.length，
    // 少一个字段就会在"写入已提交、随后立刻取消"的窗口里抛 TypeError。
    if (service === undefined || typeof service.ask !== 'function') return { state: 'unavailable', choice: '', custom: '' }
    if (exec.signal !== undefined && exec.signal.aborted) return { state: 'cancelled', choice: '', custom: '' }
    try {
      const answer = await service.ask({
        questions: [question],
        ...(exec.agent !== undefined ? { agent: exec.agent } : {}),
        signal: exec.signal,
      })
      const first = (answer && answer.answers && answer.answers[0]) || {}
      const selected = Array.isArray(first.selected) ? first.selected : []
      const custom = typeof first.custom === 'string' ? first.custom.trim() : ''
      // 空选择 + 无自由输入 = 用户没有给出答案（关掉卡片或跳过），不能当成同意。
      if (selected.length === 0 && custom.length === 0) return { state: 'unanswered', choice: '', custom: '' }
      return { state: 'answered', choice: selected[0] || '', custom }
    } catch (e) {
      if (errorCode(e) === 'ASK_ABORTED' || (exec.signal !== undefined && exec.signal.aborted)) return { state: 'cancelled', choice: '', custom: '', error: e }
      log('[align] ask failed: ' + (e && e.message))
      return { state: 'failed', choice: '', custom: '', error: e, message: (e && e.message) || 'unknown error' }
    }
  }

  function cancelledNow(exec) {
    return exec.signal !== undefined && exec.signal.aborted === true
  }

  // ── 统一失败回复 ─────────────────────────────────────────────────────────
  function unavailableResult(displayPath, message, extra) {
    return {
      path: displayPath,
      operation: 'create',
      outcome: 'unavailable',
      writeState: WRITE_NOT_ATTEMPTED,
      observationState: OBS_SKIPPED,
      answerState: 'unanswered',
      message,
      ...(extra || {}),
    }
  }

  // ════════════════════ 工具定义 ════════════════════

  const definition = {
    name: toolName,
    description:
      'Deliver one block of a project artifact by writing it to a file, then ask the user to align on it. ' +
      'The write happens immediately, so the user can read it and edit the file directly before answering. ' +
      'Use it when the user needs to hold direction and progress on that content; skip it for exploration, scratch work, debugging, or pure explanation. ' +
      'Set mode=rework instead when the direction was wrong and a rewrite is unavoidable.',
    parameters: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description: 'Path of the file to deliver into, resolved by the filesystem backend. Provide ' + BK + 'path' + BK + ' before ' + BK + 'content' + BK + ' in the arguments.',
        },
        content: {
          type: 'string',
          description: 'The complete content of this one block. Required except for mode=rework, where omitting it means you only want to align on the new direction before rewriting.',
        },
        note: {
          type: 'string',
          description: 'One short line saying what this block is. It becomes the review card heading, so write it in the user language.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'create', 'append', 'replace', 'rework'],
          description: 'auto (default) creates the file when absent and appends when present; append always appends; create refuses when the file already exists; replace overwrites the whole file; rework backs the file up first, aligns the new direction with the user, and only then rewrites.',
        },
        reason: {
          type: 'string',
          description: 'Only for mode=rework: why the direction was wrong and what the new direction is. Shown to the user verbatim.',
        },
      },
      required: ['path'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          path: { type: 'string' },
          operation: { type: 'string', enum: ['create', 'append', 'replace', 'rework'] },
          outcome: { type: 'string', enum: ['confirmed', 'user_edited', 'redirected', 'rework_requested', 'explained', 'unanswered', 'unavailable'] },
          message: { type: 'string' },
          userNote: { type: 'string' },
          backupPath: { type: 'string' },
          lostUserLines: { type: 'integer' },
          writeState: { type: 'string', enum: [WRITE_NOT_ATTEMPTED, WRITE_FAILED, WRITE_COMMITTED, WRITE_UNKNOWN] },
          observationState: { type: 'string', enum: [OBS_EMITTED, OBS_FAILED, OBS_SKIPPED] },
          answerState: { type: 'string', enum: ['answered', 'unanswered', 'unavailable', 'failed', 'cancelled'] },
        },
        required: ['path', 'operation', 'outcome', 'message', 'writeState'],
      },
      // 官方 ask_user_question 的做法：整个结构化结果序列化后交给模型。
      // 只回 message 会让 userNote / writeState / answerState 对模型不可见。
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
      presentationMeta: (args, value) => ({
        card: 'diff',
        title: 'Deliver ' + (value.path || args.path),
        diffs: [{ path: value.path || args.path, oldText: null, newText: typeof args.content === 'string' ? args.content : '' }],
        locations: [{ path: value.path || args.path }],
      }),
    },

    async execute(args, exec) {
      const requested = typeof args.path === 'string' ? args.path : ''
      const content = typeof args.content === 'string' ? args.content : ''
      const mode = typeof args.mode === 'string' ? args.mode : 'auto'
      const note = typeof args.note === 'string' && args.note.length > 0 ? args.note : '内容交付'
      const reason = typeof args.reason === 'string' ? args.reason.trim() : ''
      const signal = exec && exec.signal
      const agent = exec && exec.agent

      if (requested.length === 0) {
        return unavailableResult('', toolName + ': missing required argument path. Nothing changed.')
      }

      const fsSvc = usableFs()
      if (fsSvc === undefined) {
        return unavailableResult(requested,
          toolName + ': the platform filesystem service is unavailable, so nothing was written. ' +
          'Do not fall back to writing the file yourself through other means; tell the user the delivery channel is not mounted.')
      }

      if (cancelledNow(exec)) {
        return unavailableResult(requested,
          toolName + ': the call was cancelled before anything was written. Nothing was written and the file is unchanged.', { answerState: 'cancelled' })
      }

      const { policy, error: policyError } = policyFor(agent)
      if (policyError !== undefined) {
        return unavailableResult(requested,
          toolName + ': could not resolve the session sandbox policy (' + (policyError && policyError.message) + '), so nothing was written.', { answerState: 'unavailable' })
      }
      // 后端自报受策略约束却没有 policy 服务：与 tool-fs 一致，拒绝写入而不是无策略写入。
      if (policy === undefined && fsSvc.sandboxMode !== undefined) {
        return unavailableResult(requested,
          toolName + ': the mounted filesystem confines writes but ctx.sandboxPolicy is missing, so nothing was written.', { answerState: 'unavailable' })
      }

      const cwd = await cwdFor(agent, signal)
      // 相对路径 + cwd 解析失败：绝不退回 provider 自己的默认目录 —— 那会让文件静默落到
      // 用户没预期的位置，而返回的 path 看起来又完全正常。
      if (!path.isAbsolute(requested) && cfg.requireResolvedCwd && agent !== undefined && cwd === undefined) {
        return unavailableResult(requested,
          toolName + ': the working directory could not be resolved, so the relative path ' + code(requested) +
          ' was not written anywhere. Use an absolute path, or set requireResolvedCwd=false to let the filesystem backend pick its own directory.',
          { answerState: 'unavailable' })
      }
      let target
      try {
        target = await fsSvc.resolve(requested, { ...(cwd !== undefined ? { cwd } : {}), signal })
      } catch (e) {
        return unavailableResult(requested,
          toolName + ': could not resolve the path — ' + explainFsError(e) + ' Nothing was written.', { answerState: 'unavailable' })
      }

      // 展示路径一律用 provider 的接口，不自行拼接；processPath 抛错时退回 displayPath，不让整个调用崩掉。
      let display
      try {
        display = typeof fsSvc.processPath === 'function' ? fsSvc.processPath(target) : target.displayPath
      } catch (e) {
        log('[align] processPath failed, falling back to displayPath: ' + (e && e.message))
        display = target.displayPath
      }
      const key = target.targetKey
      const stateKey = String(agent && agent.session ? agent.session.id : '') + '\u0000' + String(key)
      const base = path.basename(target.displayPath)

      // ── 返工：备份 → 对齐 → 重入临界区重新核验 → 写入 ──────────────────────
      if (mode === 'rework') {
        let snapshot
        try {
          snapshot = await withTargetLock(key, async () => {
            const s = await readSnapshot(fsSvc, target, signal)
            emitObservedFor(target, s.exists ? { kind: 'present', version: s.version } : { kind: 'absent' }, exec, false)
            return s
          })
        } catch (e) {
          return unavailableResult(display,
            toolName + ': could not read the current file — ' + explainFsError(e) + ' Nothing was written.', { observationState: OBS_FAILED })
        }
        if (snapshot.notRegular) {
          return unavailableResult(display, toolName + ': the target is not a regular file, so nothing was written.')
        }
        const existing = snapshot.content
        const prev = fileState.get(stateKey)
        if (prev !== undefined && prev.lastWritten !== null && existing !== null && existing !== prev.lastWritten) {
          prev.userAuthoritative = existing
          prev.userAdded = addedLines(prev.lastWritten, existing)
        }

        const backup = await backupFile(fsSvc, target, policy, existing, signal)
        if (!backup.ok) {
          return {
            path: display, operation: 'rework', outcome: 'unavailable',
            writeState: WRITE_NOT_ATTEMPTED, observationState: OBS_EMITTED, answerState: 'unanswered',
            backupPath: backup.path || '',
            message: 'Rework did not start: the backup could not be created safely (' + explainFsError(backup.error) +
              '). Nothing was rewritten — an unbacked rework is not allowed. Tell the user before rewriting anything.',
          }
        }
        const backupPath = backup.path || ''

        const backupAvailable = backupPath.length > 0
        const backupLine = backupAvailable
          ? '**已备份到**：' + code(backupPath)
          : existing === null
            ? '**备份**：不需要（文件当前不存在，返工将新建）'
            : '**备份**：未开启（backupOnRework=false）—— 同意重写后原内容将无法恢复'
        const backupTail = backupAvailable
          ? '> 若同意重写，原内容已备份，可随时取回。'
          : existing === null
            ? '> 若同意，该文件会被新建。'
            : '> 若同意重写，原内容**不会**保留任何副本。'
        const okDescription = backupAvailable
          ? '同意按上述新方向重写；原内容已备份。'
          : existing === null
            ? '同意按上述新方向新建该文件。'
            : '同意按上述新方向重写；备份已关闭，原内容不会保留。'

        const sum = []
        sum.push('**操作**：返工对齐' + (content.length > 0 ? '（将覆盖重写）' : '（仅对齐方向，暂不写入）'))
        sum.push('**原内容**：' + (existing === null ? '（文件不存在）' : existing.length + ' 字符 / ' + existing.split('\n').length + ' 行'))
        sum.push(backupLine)
        if (reason.length > 0) sum.push('**返工原因 / 新方向**：' + reason)
        const detail = [
          sum.join('  \n'), '', '---', '', '### 该文件当前内容', '',
          existing === null ? '（文件不存在）' : bound(existing, cfg.maxPreviewChars), '',
          backupTail,
        ].join('\n')

        const rw = await ask(exec, {
          id: 'align-rework',
          header: '返工对齐 · ' + base,
          question: 'AI 认为方向需要推倒重来，想对 ' + code(base) + ' 返工。是否按它提出的新方向重写？',
          detail,
          options: [
            { label: OPT_RW_OK, description: okDescription },
            { label: OPT_RW_ADJUST, description: '新方向我还想调整，会在下方写清楚。' },
            { label: OPT_RW_HOLD, description: '先不返工，保留现状。' },
          ],
          intent: { kind: 'align-rework', approve: OPT_RW_OK, callId: exec.callId },
        })

        const rwBase = { path: display, operation: 'rework', backupPath, userNote: rw.custom || '' }

        if (rw.state === 'cancelled') {
          return {
            ...rwBase, outcome: 'unavailable', writeState: WRITE_NOT_ATTEMPTED,
            observationState: OBS_EMITTED, answerState: 'cancelled',
            message: 'Rework was cancelled before the user answered. ' + display + ' is unchanged.' +
              (backupPath.length > 0 ? ' A backup was already taken at ' + backupPath + ' (harmless; you may leave it).' : ''),
          }
        }
        if (rw.state === 'unavailable') {
          return {
            ...rwBase, outcome: 'unavailable', writeState: WRITE_NOT_ATTEMPTED,
            observationState: OBS_EMITTED, answerState: 'unavailable',
            message: 'Rework did not start: the alignment channel is unavailable. ' +
              (backupPath.length > 0 ? 'The original content is backed up at ' + backupPath + '. ' : '') +
              'Tell the user before rewriting anything.',
          }
        }
        if (rw.state === 'failed') {
          return {
            ...rwBase, outcome: 'unavailable', writeState: WRITE_NOT_ATTEMPTED,
            observationState: OBS_EMITTED, answerState: 'failed',
            message: 'Rework did not start: the request could not reach the user (' + rw.message + '). ' +
              (backupPath.length > 0 ? 'Original backed up at ' + backupPath + '. ' : '') + 'Do not rewrite.',
          }
        }

        if (rw.choice === OPT_RW_OK) {
          if (content.length === 0) {
            return {
              ...rwBase, outcome: 'confirmed', writeState: WRITE_NOT_ATTEMPTED,
              observationState: OBS_EMITTED, answerState: 'answered',
              message: 'The user approved the new direction. Rewrite ' + display + ' now, block by block.' +
                (backupPath.length > 0 ? ' The original content is backed up at ' + backupPath + '.' : '') +
                (rw.custom.length > 0 ? '\n\nUser note: ' + rw.custom : ''),
            }
          }
          if (cancelledNow(exec)) {
            return {
              ...rwBase, outcome: 'unavailable', writeState: WRITE_NOT_ATTEMPTED,
              observationState: OBS_EMITTED, answerState: 'cancelled',
              message: 'The user approved the rework, but the call was cancelled before the write started, so ' + display +
                ' is unchanged. ' + (backupPath.length > 0 ? 'Backup: ' + backupPath + '. ' : '') +
                'Report this to the user and ask whether to retry.',
            }
          }
          let wrote
          try {
            wrote = await commitLocked(fsSvc, target, key, signal, exec, policy, () => content, false)
          } catch (e) {
            const cls = classifyWriteFailure(e)
            const hint = cls.writeState === WRITE_UNKNOWN
              ? ' The backend could not confirm the outcome; use the native read tool to verify the file before doing anything else, and do not claim the file is unchanged.'
              : ' The file was not rewritten.'
            return {
              ...rwBase, outcome: 'unavailable', writeState: cls.writeState,
              observationState: OBS_EMITTED, answerState: cls.cancelled ? 'cancelled' : 'answered',
              message: 'Rework 写入未完成 —— ' + explainFsError(e) + hint + (backupPath.length > 0 ? ' Backup: ' + backupPath + '.' : ''),
            }
          }
          const obs = emitObservedFor(target, { kind: 'present', version: wrote.outcome.version }, exec, true)
          rememberFileState(stateKey, { lastWritten: content, userAuthoritative: null, userAdded: [] })
          const obsNote = obs === OBS_FAILED
            ? ' The write is committed, but the observation bridge failed — a follow-up native edit may be rejected until the file is read once. Read it before editing.'
            : ''
          return {
            ...rwBase, outcome: 'confirmed', writeState: WRITE_COMMITTED, observationState: obs, answerState: 'answered',
            message: 'Rework written to ' + display + '.' + (backupPath.length > 0 ? ' Original backed up at ' + backupPath + '.' : '') +
              obsNote + (rw.custom.length > 0 ? '\n\nUser note: ' + rw.custom : '') + ' Continue with the next block.',
          }
        }
        if (rw.choice === OPT_RW_ADJUST) {
          return {
            ...rwBase, outcome: 'redirected', writeState: WRITE_NOT_ATTEMPTED,
            observationState: OBS_EMITTED, answerState: 'answered',
            message: 'The user wants to adjust the new direction before you rewrite. ' +
              (rw.custom.length > 0 ? 'Their note: ' + rw.custom : '(No note given; ask what they want changed instead of guessing.)') +
              ' Do not rewrite ' + display + ' yet.',
          }
        }
        if (rw.choice === OPT_RW_HOLD) {
          return {
            ...rwBase, outcome: 'unanswered', writeState: WRITE_NOT_ATTEMPTED,
            observationState: OBS_EMITTED, answerState: 'answered',
            message: 'The user chose not to rework for now. Leave ' + display + ' as it is.' +
              (rw.custom.length > 0 ? ' Their note: ' + rw.custom : ''),
          }
        }
        // 走到这里说明用户既没选「重写」也没选「调整」也没选「先不返工」——
        // 卡片被关掉 / 什么也没选 / 返回了我们没提供过的取值。这不能算"用户决定保留现状"。
        return {
          ...rwBase, outcome: 'unanswered', writeState: WRITE_NOT_ATTEMPTED,
          observationState: OBS_EMITTED, answerState: rw.state === 'unanswered' ? 'unanswered' : 'answered',
          message: (rw.state === 'unanswered'
            ? 'No answer was given for the rework question (the card was closed or nothing was selected), so rework did not start and '
            : 'The answer did not match any option this tool offered, so rework did not start and ') +
            display + ' is unchanged.' +
            (rw.custom.length > 0 ? ' Their note: ' + rw.custom : '') +
            (backupAvailable ? ' A backup was already written to ' + backupPath + ' (harmless; leave it).' : ''),
        }
      }

      // ── 常规交付 ─────────────────────────────────────────────────────────
      if (content.length === 0) {
        return unavailableResult(display,
          toolName + ': content is empty and mode is not rework, so nothing was written. Pass content to deliver, or mode=rework to start a rework.')
      }

      // mode=create 的"仅不存在时创建"由后端条件创建保证（createIfAbsent），
      // 这里的存在性预检查只是为了给出更好的提示，不作为安全边界。
      const composed = { kind: mode === 'replace' ? 'replace' : 'append' }
      let wrote
      try {
        wrote = await commitLocked(fsSvc, target, key, signal, exec, policy, (snapshot) => {
          const existing = snapshot.exists ? snapshot.content : null
          if (mode === 'create' && existing !== null) {
            const e = new Error('the file already exists and mode=create refuses to write')
            e.code = 'FS_ALREADY_EXISTS'
            throw e
          }
          const c = compose(existing, content, mode)
          composed.kind = c.kind
          return c.next
        }, mode === 'create')
      } catch (e) {
        const cls = classifyWriteFailure(e)
        if (errorCode(e) === 'FS_ALREADY_EXISTS') {
          return {
            path: display, operation: 'create', outcome: 'unavailable',
            writeState: WRITE_NOT_ATTEMPTED, observationState: OBS_EMITTED, answerState: 'unanswered',
            message: 'The file already exists and mode=create refuses to write: ' + display + '. Use append, replace, or rework.',
          }
        }
        const hint = cls.writeState === WRITE_UNKNOWN
          ? ' The backend could not confirm the outcome; use the native read tool to verify the file before doing anything else, and do not claim the file is unchanged.'
          : ' Nothing was written.'
        return {
          path: display, operation: composed.kind, outcome: 'unavailable',
          writeState: cls.writeState, observationState: OBS_EMITTED,
          answerState: cls.cancelled ? 'cancelled' : 'unanswered',
          message: toolName + ': 写入未完成 —— ' + explainFsError(e) + hint,
        }
      }

      const snapshot = wrote.snapshot
      const existing = snapshot.exists ? snapshot.content : null
      const nextText = wrote.next
      const obs = emitObservedFor(target, { kind: 'present', version: wrote.outcome.version }, exec, true)
      log('[align] wrote ' + composed.kind + ' ' + display + ' (+' + content.length + ' chars)')

      // 用户增量必须在覆盖 lastWritten 之前固定（否则净增量再也算不出来）。
      const prev = fileState.get(stateKey)
      let externallyChanged = false
      let userAdded = prev !== undefined && Array.isArray(prev.userAdded) ? prev.userAdded : []
      if (prev !== undefined && prev.lastWritten !== null && existing !== null && existing !== prev.lastWritten) {
        externallyChanged = true
        userAdded = addedLines(prev.lastWritten, existing)
        log('[align] external change detected: ' + display + ' userAdded=' + userAdded.length)
      }
      const lost = userAdded.length > 0 ? missingLines(userAdded, nextText) : []
      if (lost.length > 0) log('[align] WARNING: ' + lost.length + ' user-added line(s) missing')

      rememberFileState(stateKey, {
        lastWritten: nextText,
        userAuthoritative: prev !== undefined ? prev.userAuthoritative : null,
        userAdded,
      })

      const extras = []
      if (externallyChanged) extras.push('> ⚑ 该文件在本次交付前被**外部修改过**（很可能是你直接编辑的）。')
      if (lost.length > 0) {
        extras.push('> ⚠️ **注意**：你先前增补的 ' + lost.length + ' 行在当前文件里已不存在，请确认是否还需要恢复：\n> ' +
          lost.slice(0, 8).map((l) => '- ' + code(l.length > 80 ? l.slice(0, 80) + '…' : l)).join('\n> '))
      }

      const opLabel = composed.kind === 'create' ? '新建' : composed.kind === 'append' ? '追加' : '覆盖'
      const detailParts = [
        '**操作**：' + opLabel + ' ' + code(base),
        '**路径**：' + code(display),
        '**本次交付**：' + content.length + ' 字符 · 该文件现共 ' + nextText.split('\n').length + ' 行',
        '', '---', '', '### 本次交付的内容', '', bound(content, cfg.maxPreviewChars),
      ]
      if (existing !== null && composed.kind === 'replace') {
        detailParts.push('', '### 与原文的差异', '', fence('diff', bound(simpleDiff(existing, nextText), cfg.maxPreviewChars)))
      }
      for (const e of extras) detailParts.push('', e)
      detailParts.push('', '> 你可以**直接编辑这个文件**，然后选「' + OPT_EDITED + '」。')

      const baseResult = {
        path: display,
        operation: composed.kind,
        lostUserLines: lost.length,
        writeState: WRITE_COMMITTED,
        observationState: obs,
      }
      const obsNote = obs === OBS_FAILED
        ? ' The write is committed, but the observation bridge failed — a follow-up native edit may be rejected until the file is read once. Read it before editing.'
        : ''

      if (cancelledNow(exec)) {
        return {
          ...baseResult, outcome: 'unavailable', answerState: 'cancelled',
          message: 'The block was written to ' + display + ', but the call was cancelled before the user could answer, so no alignment happened.' + obsNote +
            ' Report the write to the user; do not claim the file is unchanged, and do not stack more content on top.',
        }
      }

      // 选项按开关构建：offerRework / offerExplain 关掉后，卡片里就不再出现这两条路径，
      // 模型也不会被引导到用户不想要的分支上。
      const options = [
        { label: OPT_CONFIRM, description: '这一块没问题，继续往下交付。' },
        { label: OPT_EDITED, description: '我已在文件里改过，请按我改后的版本继续。' },
        { label: OPT_REDIRECT, description: '方向需要微调，我会在下方写清楚。' },
      ]
      if (cfg.offerRework) options.push({ label: OPT_REWORK, description: '这块或整个文件推倒重来，先重新对齐方向。' })
      if (cfg.offerExplain) options.push({ label: OPT_EXPLAIN, description: '先别往下走，先解释这一块在做什么。' })

      const res = await ask(exec, {
        id: 'align-deliver',
        header: note,
        question: '这一块已写入 ' + code(base) + '。请审阅，然后告诉我如何继续。',
        detail: detailParts.join('\n'),
        options,
        intent: { kind: 'align-deliver', approve: OPT_CONFIRM, callId: exec.callId },
      })

      if (res.state === 'unavailable') {
        return {
          ...baseResult, outcome: 'unavailable', answerState: 'unavailable',
          message: 'Wrote ' + display + ' (' + composed.kind + '), but the alignment channel is unavailable, so no confirmation was obtained.' + obsNote +
            ' Tell the user the file has changed; do not stack more content on top.',
        }
      }
      if (res.state === 'failed') {
        return {
          ...baseResult, outcome: 'unavailable', answerState: 'failed',
          message: 'Wrote ' + display + ', but the alignment request could not reach the user (' + res.message + ').' + obsNote +
            ' Tell the user the file changed and wait for instruction.',
        }
      }
      if (res.state === 'cancelled' || cancelledNow(exec)) {
        return {
          ...baseResult, outcome: 'unavailable', answerState: 'cancelled',
          // 取消发生在提交之后：写入已发生，不能声称未改动；问答未完成，也不能假装对齐过。
          // 取消前用户已经写下的自由输入照样带回，不能因为取消就丢掉。
          userNote: res.custom,
          message: 'Wrote ' + display + ', then the call was cancelled before the user answered.' + obsNote +
            ' The write stands: report it as written, and report that the alignment step did not complete. Do not roll back on your own.' +
            (res.custom.length > 0 ? '\n\nUser note: ' + res.custom : ''),
        }
      }

      log('[align] choice=' + res.choice + ' custom=' + res.custom.slice(0, 60))

      const lostNote = lost.length > 0 ? '\n\nWarning: ' + lost.length + ' line(s) the user had added are no longer present; ask whether to restore them.' : ''
      const customNote = res.custom.length > 0 ? '\n\nUser note: ' + res.custom : ''

      if (res.choice === OPT_CONFIRM) {
        return {
          ...baseResult, outcome: 'confirmed', answerState: 'answered', userNote: res.custom,
          message: 'The user confirmed this block (' + base + ', ' + composed.kind + '). Continue with the next block.' + obsNote + customNote + lostNote,
        }
      }
      if (res.choice === OPT_EDITED) {
        // 回答之后重新读取核验：用户可能刚改完，也可能没改；用最新版本判断，不沿用等待期前的快照。
        let current = null
        let verifyError
        try {
          current = await withTargetLock(key, async () => {
            const s = await readSnapshot(fsSvc, target, signal)
            emitObservedFor(target, s.exists ? { kind: 'present', version: s.version } : { kind: 'absent' }, exec, false)
            return s.exists ? s.content : null
          })
        } catch (e) {
          verifyError = e
        }
        if (verifyError !== undefined) {
          return {
            ...baseResult, outcome: 'user_edited', answerState: 'answered', userNote: res.custom,
            message: 'The user says they edited ' + display + ', but re-reading it failed (' + explainFsError(verifyError) +
              '). Read the file with the native read tool before continuing; do not assume either version.' + customNote + lostNote,
          }
        }
        const unchanged = current === nextText
        const head = unchanged
          ? 'The user chose the edited option, but the file content is unchanged from what you just wrote. Confirm whether they actually edited before continuing; do not assume a change you cannot see.'
          : 'The user edited ' + display + ' directly. Read the file first and continue from their version. Your job is to polish, complete, and restructure — never revert or overwrite their directional edits.'
        const tail = cfg.echoAfterEditChars > 0 && current !== null && current.length > 0
          ? '\n\n(current content excerpt)\n' + bound(current, cfg.echoAfterEditChars)
          : ''
        return {
          ...baseResult, outcome: 'user_edited', answerState: 'answered', userNote: res.custom,
          message: head + tail + obsNote + customNote + lostNote,
        }
      }
      if (res.choice === OPT_REDIRECT) {
        return {
          ...baseResult, outcome: 'redirected', answerState: 'answered', userNote: res.custom,
          message: 'The user wants the direction adjusted. ' +
            (res.custom.length > 0 ? 'Their note: ' + res.custom : '(No note given; ask what to adjust instead of guessing.)') +
            ' Read ' + display + ' first with the native read tool, then pick the narrowest fix that fits: for a local correction use the native edit tool on that range; ' +
            'for a whole-block rewrite use ' + toolName + ' with mode=replace; if the direction fails as a whole, use mode=rework.' + obsNote + lostNote,
        }
      }
      if (res.choice === OPT_REWORK) {
        return {
          ...baseResult, outcome: 'rework_requested', answerState: 'answered', userNote: res.custom,
          message: 'The user says the direction is wrong and wants to start over. ' +
            (res.custom.length > 0 ? 'Their note: ' + res.custom : '(No note given; ask what direction they expect.)') +
            ' Call ' + toolName + ' with mode=rework to start the rework: state the new direction in reason, or pass the rewritten content. ' +
            'It backs the file up and re-aligns the direction first. Do not overwrite now.' + obsNote + lostNote,
        }
      }
      if (res.choice === OPT_EXPLAIN) {
        return {
          ...baseResult, outcome: 'explained', answerState: 'answered', userNote: res.custom,
          message: 'The user wants this block explained before you continue. Explain in plain language: what problem it solves, the key tradeoffs, and any hidden assumptions or risks. Do not write the same content again.' + obsNote + customNote + lostNote,
        }
      }
      return {
        ...baseResult, outcome: 'unanswered', answerState: 'unanswered', userNote: res.custom,
        message: 'No explicit confirmation was given (the card was closed or nothing was selected). This block is already written to ' + display +
          '. Confirm with the user how to proceed; do not stack more content on top.' + obsNote + customNote + lostNote,
      }
    },
  }

  try {
    ctx.tools.register(definition)
    log('[align] tool registered: ' + toolName)
  } catch (e) {
    log('[align] tool registration FAILED: ' + (e && e.message))
    throw e
  }

  if (cfg.teachScenario) {
    if (typeof ctx.inject === 'function') {
      ctx.inject(['systemPrompt'], (scoped) => {
        const sp = scoped.systemPrompt
        if (sp === undefined || typeof sp.section !== 'function') {
          log('[align] systemPrompt unusable; scenario not registered')
          return
        }
        const b = typeof sp.getSectionOrder === 'function' ? sp.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX') : 0
        const order = (typeof b === 'number' ? b : 0) + 12
        scoped.effect(() => sp.section({ name: SCENARIO_SECTION, order, text: scenarioText(cfg, configIssues) }), 'align-mode.scenario')
        log('[align] scenario section registered (order=' + order + ')')
      })
    } else {
      log('[align] ctx.inject unavailable; scenario not registered')
    }
  }
}

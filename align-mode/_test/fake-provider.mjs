/**
 * align-mode 测试用假 provider —— 精确复刻 DSH 0.2.1-rc.5 的 fs 契约。
 *
 * 为什么不用官方实现：`@deepseek-ai/dsh-fs-*` 的传递依赖会扩散到几乎整个 harness
 * （dsh-llm / dsh-scope …），无法在离线测试里加载。这里按源码逐条复刻**被插件用到的
 * 那部分契约**，语义与 `dsh-fs-local/lib/index.js` 一致：
 *
 *   resolve(path, { cwd, signal })  → { targetKey, displayPath }   （targetKey 是文件身份）
 *   stat(target, signal)            → undefined | { version, type, size }
 *   readText(target, signal)        → string（不存在抛 FS_NOT_FOUND，非文本抛 FS_NOT_TEXT）
 *   writeText(target, content, expected, signal, policy) → { operation, version, before, after }
 *   editText(target, edit, expected, signal, policy)     → { version, before, after }
 *   processPath(target)             → 展示路径
 *
 * 错误码、错误消息、版本字符串形状、provider 内部 targetKey 锁都按源码复刻。
 * 另外提供 hooks，用来在"读取后 / 版本检查后 / 发布前"注入外部修改，
 * 以验证条件发布的真实保护范围与剩余竞争窗口。
 */

import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export class FakeFsError extends Error {
  constructor(message, code, options) {
    super(message)
    this.name = 'FsError'
    this.code = code
    if (options && options.cause !== undefined) this.cause = options.cause
  }
}

function throwIfAborted(signal, verb) {
  if (signal !== undefined && signal.aborted) throw new FakeFsError(verb + ' aborted', 'FS_ABORTED')
}

/** 版本 = 内容指纹 + 代次。真实实现是 dev:ino:size:mtimeNs:ctimeNs，同样随内容与写入变化。 */
function versionOf(text, gen) {
  let h = 0
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) | 0
  return 'v:' + text.length + ':' + (h >>> 0).toString(16) + ':' + gen
}

export class FakeFileSystem {
  /**
   * @param {object} [opts]
   * @param {string} [opts.root]        真实落盘目录（默认临时目录）
   * @param {string} [opts.sandboxMode] 若设置，模拟"受策略约束的后端"（sandboxMode 非 undefined）
   * @param {object} [opts.hooks]       { afterRead, afterVersionCheck, beforePublish, onResolve }
   */
  constructor(opts = {}) {
    this.root = opts.root
    this.sandboxMode = opts.sandboxMode
    this.hooks = opts.hooks || {}
    /** targetKey → 真实绝对路径 */
    this.paths = new Map()
    /** targetKey → { text, gen } */
    this.files = new Map()
    /** targetKey → 队尾 promise（复刻 provider 自己的同实例 targetKey FIFO 锁） */
    this.locks = new Map()
    this.writes = []
    this.reads = []
    this.stats = []
    this.gen = 0
  }

  /** 测试用：直接铺设文件内容（绕过 provider，相当于"文件本来就在那里"）。 */
  seed(absPath, text) {
    const key = this.keyOf(absPath)
    this.gen++
    this.files.set(key, { text, gen: this.gen })
    this.paths.set(key, path.resolve(absPath))
    return path.resolve(absPath)
  }

  /** targetKey 归一化（真实实现用 realpath；这里用 resolve + 小写模拟大小写不敏感卷）。 */
  keyOf(absPath) {
    return path.resolve(absPath).toLowerCase()
  }

  /** 测试用：外部进程/编辑器写入（不走 provider 锁，直接改底层状态）。 */
  externalWrite(absPath, text) {
    return this.seed(absPath, text)
  }

  exists(absPath) {
    return this.files.has(this.keyOf(absPath))
  }

  read(absPath) {
    const rec = this.files.get(this.keyOf(absPath))
    return rec === undefined ? undefined : rec.text
  }

  versionOfPath(absPath) {
    const key = this.keyOf(absPath)
    const rec = this.files.get(key)
    return rec === undefined ? undefined : versionOf(rec.text, rec.gen)
  }

  async resolve(p, options = {}) {
    if (typeof p !== 'string' || p.trim().length === 0) {
      throw new FakeFsError('file_path must be a non-empty string', 'FS_NOT_FOUND')
    }
    throwIfAborted(options.signal, 'resolve')
    if (this.hooks.onResolve !== undefined) await this.hooks.onResolve(p, options)
    const cwd = options.cwd !== undefined ? options.cwd : this.root
    const displayPath = path.isAbsolute(p) ? path.resolve(p) : path.resolve(cwd, p)
    // targetKey 由 provider 生成（真实实现是 realpath），调用方不得自行拼造。
    const targetKey = displayPath.toLowerCase()
    this.paths.set(targetKey, displayPath)
    return { targetKey, displayPath }
  }

  processPath(target) {
    return String(target.targetKey)
  }

  processPathFromHostPath(hostPath) {
    return path.isAbsolute(hostPath) ? hostPath : undefined
  }

  fileUrl(target) {
    return 'file:///' + this.paths.get(target.targetKey).replace(/\\/g, '/')
  }

  async stat(target, signal) {
    throwIfAborted(signal, 'stat')
    this.stats.push(target.targetKey)
    const rec = this.files.get(target.targetKey)
    if (rec === undefined) return undefined
    return { version: versionOf(rec.text, rec.gen), type: 'file', size: Buffer.byteLength(rec.text) }
  }

  async readText(target, signal) {
    throwIfAborted(signal, 'read')
    this.reads.push(target.targetKey)
    const rec = this.files.get(target.targetKey)
    if (rec === undefined) {
      throw new FakeFsError('cannot read "' + this.paths.get(target.targetKey) + '": not found', 'FS_NOT_FOUND')
    }
    if (rec.text.indexOf('\u0000') >= 0) {
      throw new FakeFsError('cannot read "' + this.paths.get(target.targetKey) + '": not text', 'FS_NOT_TEXT')
    }
    if (this.hooks.afterRead !== undefined) await this.hooks.afterRead(target, rec.text)
    return rec.text
  }

  /** 复刻 LocalFileSystem#withLock：同实例同 targetKey 串行。 */
  withLock(targetKey, op) {
    const prev = this.locks.get(targetKey)
    const start = prev === undefined ? Promise.resolve() : prev
    const run = start.then(() => op(), () => op())
    const tail = run.then(() => {}, () => {})
    this.locks.set(targetKey, tail)
    const cleanup = () => { if (this.locks.get(targetKey) === tail) this.locks.delete(targetKey) }
    tail.then(cleanup, cleanup)
    return run
  }

  async writeText(target, content, expected, signal, policy) {
    const displayPath = this.paths.get(target.targetKey)
    return this.withLock(target.targetKey, async () => {
      throwIfAborted(signal, 'write')
      const rec = this.files.get(target.targetKey)
      if (expected !== undefined && expected !== null) {
        if (expected.kind === 'replaceIfVersion') {
          if (rec === undefined) throw new FakeFsError('cannot write "' + displayPath + '": file no longer exists', 'FS_STALE_VERSION')
          if (versionOf(rec.text, rec.gen) !== expected.version) {
            throw new FakeFsError('cannot write "' + displayPath + '": file changed since it was read', 'FS_STALE_VERSION')
          }
        } else if (expected.kind === 'createIfAbsent') {
          if (rec !== undefined) {
            throw new FakeFsError('cannot overwrite existing "' + displayPath + '" without reading it first', 'FS_NOT_OBSERVED')
          }
        }
      }
      if (policy !== undefined && policy !== null && policy.mode === 'read-only') {
        throw new FakeFsError('cannot write "' + displayPath + '": file access denied under read-only mode', 'FS_SANDBOX_DENIED')
      }
      if (this.hooks.beforePublish !== undefined) {
        await this.hooks.beforePublish(target, content)
      }
      throwIfAborted(signal, 'write')

      // ── 发布：两种条件保护的强度不同，这里必须如实复刻 ──────────────────
      const now = this.files.get(target.targetKey)
      if (expected !== undefined && expected !== null && expected.kind === 'createIfAbsent') {
        // 真实实现用 link(temp, target) 做 no-replace 发布：EEXIST 是原子的，
        // 所以"仅不存在时创建"在并发下仍然成立，即使竞争者绕过了 provider 锁。
        if (now !== undefined) {
          throw new FakeFsError('cannot overwrite existing "' + displayPath + '" without reading it first', 'FS_NOT_OBSERVED')
        }
      }
      // replaceIfVersion 的版本检查发生在发布之前，发布本身（rename/ReplaceFileW）没有条件形式：
      // 检查与发布之间的外部写入不会被拦下 —— 这就是真实存在的剩余竞争窗口。

      const before = now === undefined ? null : now.text
      this.gen++
      this.files.set(target.targetKey, { text: content, gen: this.gen })
      this.writes.push({
        targetKey: target.targetKey,
        displayPath,
        operation: before === null ? 'create' : 'update',
        expected: expected === undefined ? null : expected,
        policy: policy === undefined ? null : policy,
        before,
        after: content,
      })
      return {
        operation: before === null ? 'create' : 'update',
        version: versionOf(content, this.gen),
        before,
        after: content,
      }
    })
  }

  async editText(target, edit, expected, signal, policy) {
    const displayPath = this.paths.get(target.targetKey)
    return this.withLock(target.targetKey, async () => {
      throwIfAborted(signal, 'edit')
      const rec = this.files.get(target.targetKey)
      if (rec === undefined) throw new FakeFsError('cannot edit "' + displayPath + '": not found', 'FS_STALE_VERSION')
      if (expected !== undefined && expected !== null && expected.version !== undefined &&
        versionOf(rec.text, rec.gen) !== expected.version) {
        throw new FakeFsError('cannot edit "' + displayPath + '": file changed since it was read', 'FS_STALE_VERSION')
      }
      if (policy !== undefined && policy !== null && policy.mode === 'read-only') {
        throw new FakeFsError('cannot edit "' + displayPath + '": file access denied under read-only mode', 'FS_SANDBOX_DENIED')
      }
      const before = rec.text
      const after = before.split(edit.find).join(edit.replace)
      this.gen++
      this.files.set(target.targetKey, { text: after, gen: this.gen })
      return { version: versionOf(after, this.gen), before, after }
    })
  }
}

/** 复刻 SandboxPolicyService#resolve({ session }) 的返回形状。 */
export class FakeSandboxPolicy {
  constructor(opts = {}) {
    this.mode = opts.mode || 'workspace-write'
    this.workspaceRoot = opts.workspaceRoot || process.cwd()
    this.calls = []
  }

  resolve(request = {}) {
    this.calls.push(request)
    const session = request.session
    return {
      mode: request.mode !== undefined ? request.mode : this.mode,
      workspaceRoot: (session && session.header && session.header.cwd) || this.workspaceRoot,
      ...(session === undefined ? {} : { sessionId: session.id }),
    }
  }
}

/** 复刻 WorkingDirectoryService#ensure(agent, signal) → 当前绝对目录。 */
export class FakeWorkingDirectory {
  constructor(dir) {
    this.dir = dir
    this.calls = 0
  }

  async ensure() {
    this.calls++
    return this.dir
  }
}

/** 复刻 ObservedStateGate 的 intent 生成，供 ctx.waterfall('fs/write-intent') 使用。 */
export class FakeObservationPolicy {
  constructor() {
    /** sessionId → Map<targetKey, observation> */
    this.observed = new Map()
  }

  ownerOf(actor) {
    return actor && actor.agent && actor.agent.session ? actor.agent.session : undefined
  }

  key(session) {
    return session.id
  }

  observe(target, observation, actor) {
    const owner = this.ownerOf(actor)
    if (owner === undefined) return
    if (!this.observed.has(this.key(owner))) this.observed.set(this.key(owner), new Map())
    this.observed.get(this.key(owner)).set(target.targetKey, observation)
  }

  writeIntent(target, actor) {
    const owner = this.ownerOf(actor)
    const prior = owner === undefined ? undefined : (this.observed.get(this.key(owner)) || new Map()).get(target.targetKey)
    if (prior !== undefined && prior.kind === 'present') return { kind: 'replaceIfVersion', version: prior.version }
    return { kind: 'createIfAbsent' }
  }

  editIntent(target, actor) {
    const owner = this.ownerOf(actor)
    const prior = owner === undefined ? undefined : (this.observed.get(this.key(owner)) || new Map()).get(target.targetKey)
    if (owner === undefined || prior === undefined) {
      throw new FakeFsError('edit requires reading "' + target.displayPath + '" first', 'FS_NOT_OBSERVED')
    }
    if (prior.kind === 'absent') throw new FakeFsError('cannot edit "' + target.displayPath + '": not found', 'FS_NOT_FOUND')
    return { version: prior.version }
  }
}

/**
 * 造一个最小 ctx：只实现插件真正调用的那几个口子。
 * inject 按真实 cordis 的语义同步回调（依赖可用时），并给出 scoped 对象。
 */
export function makeCtx(options = {}) {
  const services = {
    tools: options.tools !== undefined ? options.tools : { register() { return () => true } },
    userQuestions: options.userQuestions,
    fs: options.fs,
    sandboxPolicy: options.sandboxPolicy,
    workingDirectory: options.workingDirectory,
    systemPrompt: options.systemPrompt,
  }

  const state = {
    registered: undefined,
    sections: [],
    emits: [],
    waterfalls: [],
    asks: [],
    effectCalls: 0,
    disposers: [],
    injectCalls: [],
  }

  const ctx = {
    state,
    services,
    // 插件直接访问的两个服务（cordis 的 Service 就是这样挂在 ctx 上的）
    get tools() { return services.tools },
    get userQuestions() { return services.userQuestions },
    get(name) {
      return services[name]
    },
    inject(deps, callback) {
      state.injectCalls.push(deps)
      const available = deps.every((d) => services[d] !== undefined)
      if (!available) return () => {}
      const scoped = {
        effect(fn) {
          state.effectCalls++
          const dispose = typeof fn === 'function' ? fn() : undefined
          state.disposers.push(dispose)
          return dispose
        },
      }
      for (const d of deps) scoped[d] = services[d]
      const dispose = callback(scoped)
      if (typeof dispose === 'function') state.disposers.push(dispose)
      return dispose
    },
    effect(fn) {
      state.effectCalls++
      const dispose = typeof fn === 'function' ? fn() : undefined
      if (typeof dispose === 'function') state.disposers.push(dispose)
      return dispose
    },
    emit(event, ...args) {
      state.emits.push({ event, args })
      if (options.emitHook !== undefined) return options.emitHook(event, ...args)
      return undefined
    },
    async waterfall(event, ...rest) {
      state.waterfalls.push({ event, rest })
      const fallback = rest[rest.length - 1]
      const handler = options.waterfall !== undefined ? options.waterfall[event] : undefined
      if (handler !== undefined) return handler(...rest.slice(0, -1))
      return typeof fallback === 'function' ? fallback() : fallback
    },
  }

  if (services.tools !== undefined) {
    services.tools.register = (def) => {
      if (state.registered !== undefined) throw new Error('tool already registered')
      state.registered = def
      return () => { state.registered = undefined }
    }
  }

  return ctx
}

/** 造一个可编程的应答者：返回 { userQuestions, setAnswer, setHandler, calls }。 */
export function makeAnswerer() {
  const box = {
    answer: { selected: [], custom: '' },
    handler: undefined,
    calls: [],
    async ask(request) {
      box.calls.push(request)
      if (box.handler !== undefined) return await box.handler(request)
      const q = request.questions[0]
      const a = box.answer
      return {
        answers: [{
          id: q.id,
          selected: a.selected,
          ...(typeof a.custom === 'string' && a.custom.length > 0 ? { custom: a.custom } : {}),
        }],
      }
    },
  }
  return {
    service: { ask: (r) => box.ask(r) },
    setAnswer(a) { box.answer = a },
    setHandler(h) { box.handler = h },
    get calls() { return box.calls },
    get count() { return box.calls.length },
    last() { return box.calls[box.calls.length - 1] },
  }
}

/** 临时目录 + 清理。 */
export async function tempRoot(prefix) {
  return await fsp.mkdtemp(path.join((await import('node:os')).tmpdir(), prefix || 'align-'))
}

export async function cleanup(dir) {
  try { await fsp.rm(dir, { recursive: true, force: true }) } catch {}
}

export { fs, fsp, path }

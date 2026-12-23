import { EventEmitter } from 'node:events'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import proc from './proc.mjs'
import { channelInput } from './codex-rpc.mjs'

const CONNECT_TIMEOUT_MS = 30_000

/** 规范化工作目录路径（去尾斜杠、正斜杠、Windows 小写），用于匹配 Antigravity project 的 gitFolder URI。 */
export function normalizeFolderPath(p, platform = process.platform) {
  const raw = String(p)
  let s = (platform !== 'win32' && raw.startsWith('/') ? raw : resolve(raw)).replaceAll('\\', '/').replace(/\/+$/, '')
  if (platform === 'win32') s = s.toLowerCase()
  return s || '/'
}

/** 把 file:///c%3A/Users/... 或 file:///root/... 解成可比较的本机规范路径。 */
export function uriToNormalizedPath(uri, platform = process.platform) {
  if (!uri || typeof uri !== 'string' || !uri.startsWith('file://')) return ''
  let p = decodeURIComponent(uri.slice('file://'.length))
  if (platform === 'win32' && /^\/[a-zA-Z]:/.test(p)) p = p.slice(1)
  p = p.replaceAll('\\', '/').replace(/\/+$/, '')
  if (platform === 'win32') p = p.toLowerCase()
  return p
}

/**
 * 发现本机正在运行的 Antigravity Language Server（{ address, csrfToken, pid, source }）。
 * 优先使用显式配置或环境变量；未设置时扫描 ~/.gemini/<surface>/daemon/hub_*.json，核对 pid 存活。
 */
export function discoverLanguageServer({
  address,
  csrfToken,
  appDataDir,
  env = process.env,
  home = homedir(),
  procImpl = proc,
} = {}) {
  const explicitAddr = address || env.ANTIGRAVITY_LS_ADDRESS
  const explicitCsrf = csrfToken || env.ANTIGRAVITY_CSRF_TOKEN
  if (explicitAddr && explicitCsrf) {
    return { address: explicitAddr, csrfToken: explicitCsrf, pid: 0, source: address ? 'config' : 'env' }
  }
  const geminiDir = env.ANTIGRAVITY_GEMINI_DIR || join(home, '.gemini')
  const roots = appDataDir
    ? [resolve(appDataDir)]
    : env.ANTIGRAVITY_APP_DATA_DIR
      ? [resolve(env.ANTIGRAVITY_APP_DATA_DIR)]
      : ['antigravity', 'antigravity-ide', 'antigravity-cli'].map(d => join(geminiDir, d))

  const candidates = []
  for (const root of roots) {
    const daemonDir = join(root, 'daemon')
    if (!existsSync(daemonDir)) continue
    let files = []
    try { files = readdirSync(daemonDir) } catch { continue }
    for (const f of files) {
      if (!/^hub_\d+\.json$/.test(f)) continue
      const full = join(daemonDir, f)
      try {
        const data = JSON.parse(readFileSync(full, 'utf8'))
        const pid = Number(data.pid)
        const port = Number(data.httpPort)
        if (!pid || !port || !data.csrfToken) continue
        if (procImpl.start(pid) === null) continue
        const mtimeMs = statSync(full).mtimeMs
        candidates.push({
          address: `127.0.0.1:${port}`,
          csrfToken: String(data.csrfToken),
          pid,
          subclientType: data.subclientType ?? '',
          mtimeMs,
          file: full,
        })
      } catch {}
    }
  }
  if (!candidates.length) {
    throw new Error('找不到运行中的 Antigravity Language Server（请先打开 Antigravity 桌面端，或设置 ANTIGRAVITY_LS_ADDRESS 与 ANTIGRAVITY_CSRF_TOKEN）')
  }
  // hub 桌面端优先，再按最新写入时间排序
  candidates.sort((a, b) => {
    const ah = a.subclientType === 'hub' ? 1 : 0
    const bh = b.subclientType === 'hub' ? 1 : 0
    if (ah !== bh) return bh - ah
    return b.mtimeMs - a.mtimeMs
  })
  const best = candidates[0]
  return { address: best.address, csrfToken: best.csrfToken, pid: best.pid, source: best.file }
}

function parseHostPort(address) {
  const clean = address.replace(/^https?:\/\//, '')
  const idx = clean.lastIndexOf(':')
  if (idx < 0) throw new Error(`无效的 Language Server 地址：${address}`)
  return { host: clean.slice(0, idx), port: Number(clean.slice(idx + 1)) }
}

/**
 * 直连 Antigravity Language Server HTTP+JSON 与 Connect 流式帧（绕过系统代理，无外部依赖）。
 */
export class AgyRpc extends EventEmitter {
  constructor({ address, csrfToken, pid = 0 } = {}) {
    super()
    const { host, port } = parseHostPort(address)
    this.address = address
    this.host = host
    this.port = port
    this.csrfToken = csrfToken
    this.pid = pid
    this.failed = null
    this.streams = new Set()
  }

  fail(error) {
    if (this.failed) return
    this.failed = error
    this.close()
    this.emit('disconnect', error)
  }

  close() {
    for (const req of this.streams) {
      try { req.destroy() } catch {}
    }
    this.streams.clear()
  }

  /** 一元 JSON RPC 调用 */
  postJson(path, body = {}, { connectProtocol = false, timeoutMs = CONNECT_TIMEOUT_MS } = {}) {
    if (this.failed) return Promise.reject(this.failed)
    const payload = Buffer.from(JSON.stringify(body), 'utf8')
    const headers = {
      'Content-Type': 'application/json',
      'Content-Length': String(payload.length),
      ...(connectProtocol
        ? { 'Connect-Protocol-Version': '1', 'x-antigravity-csrf-token': this.csrfToken }
        : { 'x-codeium-csrf-token': this.csrfToken }),
    }
    return new Promise((resolvePromise, rejectPromise) => {
      // 响应头已到不代表正文完整。request 和 response 可能先后报告同一次断线。
      let settled = false
      const finish = (err, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) rejectPromise(err)
        else resolvePromise(value)
      }
      const disconnect = reason => {
        if (settled) return
        const error = new Error(`RPC ${reason}: ${path}; delivery uncertain`)
        finish(error)
        req.destroy()
        // 交给有次数上限的恢复流程，重入 accept 时先查原会话历史。
        this.fail(error)
      }
      const req = httpRequest({ host: this.host, port: this.port, path, method: 'POST', headers }, res => {
        res.on('aborted', () => disconnect('response aborted'))
        res.on('error', err => disconnect(err.code || 'response error'))
        res.on('close', () => disconnect('response closed early'))
        const chunks = []
        res.on('data', d => chunks.push(d))
        res.on('end', () => {
          if (!res.complete) return disconnect('incomplete response')
          const raw = Buffer.concat(chunks).toString('utf8')
          if (res.statusCode >= 200 && res.statusCode < 300) {
            try { finish(null, raw ? JSON.parse(raw) : {}) }
            catch { disconnect('JSON parse error') }
            return
          }
          let msg = raw.slice(0, 400)
          try {
            const parsed = JSON.parse(raw)
            if (parsed?.message) msg = `${parsed.code ?? res.statusCode}: ${parsed.message}`
          } catch {}
          finish(new Error(`HTTP ${res.statusCode} (${path}): ${msg}`))
        })
      })
      const timer = setTimeout(() => disconnect('timeout'), timeoutMs)
      req.on('error', err => disconnect(err.code || 'request error'))
      req.on('close', () => disconnect('request closed early'))
      req.end(payload)
    })
  }

  cs(method, body, timeoutMs) {
    return this.postJson(`/product.v1.ConversationService/${method}`, body, { connectProtocol: true, timeoutMs })
  }

  ls(method, body, timeoutMs) {
    return this.postJson(`/exa.language_server_pb.LanguageServerService/${method}`, body, { connectProtocol: false, timeoutMs })
  }

  async createConversation({ projectId, title, model, tags } = {}) {
    const body = {}
    if (projectId) body.projectId = projectId
    if (title) body.title = title
    if (model) body.model = model
    if (tags?.length) body.tags = tags
    const res = await this.cs('CreateConversation', body)
    if (!res?.conversation?.id) throw new Error('CreateConversation 未返回 conversation.id')
    return res.conversation
  }

  getConversation(conversationId) {
    return this.cs('GetConversation', { conversationId })
  }

  updateConversation(conversationId, annotations) {
    return this.cs('UpdateConversation', { conversationId, annotations })
  }

  getTrajectorySteps(cascadeId, stepOffset = 0) {
    return this.ls('GetCascadeTrajectorySteps', { cascadeId, stepOffset })
  }

  sendUserMessage({ cascadeId, text, clientMessageId, busy = false }) {
    return this.ls('SendUserCascadeMessage', {
      cascadeId,
      items: [{ text }],
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(busy ? { deliveryStrategy: 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION', continueExecution: true } : {}),
    })
  }

  cancelInvocation(cascadeId, { killBackgroundTasks = true } = {}) {
    return this.ls('CancelCascadeInvocation', { cascadeId, killBackgroundTasks })
  }

  smartFocus(cascadeId) {
    return this.ls('SmartFocusConversation', { cascadeId })
  }

  /** 按工作目录查找匹配的 Antigravity projectId；找不到返回 '' */
  async resolveProjectId(cwd, platform = process.platform) {
    const target = normalizeFolderPath(cwd, platform)
    const { projectIds = [] } = await this.ls('ListProjects', {})
    if (!projectIds.length) return ''
    const { projects = [] } = await this.ls('ReadProjects', { ids: projectIds })
    let bestId = '', bestLen = -1
    for (const proj of projects) {
      for (const res of proj.projectResources?.resources ?? []) {
        const folderUri = res.folderUri || res.gitFolder?.folderUri || res.folder?.folderUri || res.workspaceFolder?.folderUri || ''
        const p = uriToNormalizedPath(folderUri, platform)
        if (!p) continue
        if (target === p || target.startsWith(p + '/')) {
          if (p.length > bestLen) {
            bestId = proj.id
            bestLen = p.length
          } else if (p.length === bestLen && bestId !== proj.id) bestId = ''
        }
      }
    }
    return bestId
  }

  /**
   * 订阅 StreamAgentStateUpdates（Connect application/connect+json 5 字节大端帧）。
   * 返回关闭该订阅的函数。流断开或收到错误帧时触发 rpc.fail(...) 进入自动重连。
   */
  subscribeConversation(conversationId, onUpdate, { subscriberId = `feishu-${process.pid}-${Date.now()}` } = {}) {
    if (this.failed) return () => {}
    const jsonBuf = Buffer.from(JSON.stringify({
      conversationId,
      subscriberId,
      initialStepsPageBounds: { startIndex: 0, endIndexExclusive: 1 },
    }), 'utf8')
    const frame = Buffer.alloc(5 + jsonBuf.length)
    frame.writeUInt8(0, 0)
    frame.writeUInt32BE(jsonBuf.length, 1)
    jsonBuf.copy(frame, 5)

    let closedByCaller = false
    const req = httpRequest({
      host: this.host,
      port: this.port,
      path: '/exa.language_server_pb.LanguageServerService/StreamAgentStateUpdates',
      method: 'POST',
      headers: {
        'Content-Type': 'application/connect+json',
        'Content-Length': String(frame.length),
        'x-codeium-csrf-token': this.csrfToken,
      },
    }, res => {
      if (res.statusCode < 200 || res.statusCode >= 300) {
        const chunks = []
        res.on('data', d => chunks.push(d))
        res.on('end', () => {
          if (!closedByCaller) this.fail(new Error(`StreamAgentStateUpdates HTTP ${res.statusCode}: ${Buffer.concat(chunks).toString('utf8').slice(0, 300)}`))
        })
        return
      }
      let buf = Buffer.alloc(0)
      res.on('data', chunk => {
        buf = Buffer.concat([buf, chunk])
        while (buf.length >= 5) {
          const flags = buf.readUInt8(0)
          const len = buf.readUInt32BE(1)
          if (buf.length < 5 + len) break
          const payload = buf.subarray(5, 5 + len).toString('utf8')
          buf = buf.subarray(5 + len)
          if (flags & 0x02) {
            // Connect end-of-stream / error trailer frame
            let errText = payload
            try {
              const parsed = JSON.parse(payload)
              if (!parsed.error) continue
              errText = `${parsed.error.code ?? 'error'}: ${parsed.error.message ?? payload}`
            } catch {}
            if (!closedByCaller) this.fail(new Error(`StreamAgentStateUpdates ended: ${errText}`))
            return
          }
          try {
            const msg = JSON.parse(payload)
            if (msg?.update) onUpdate(msg.update)
          } catch {}
        }
      })
      res.on('end', () => {
        if (!closedByCaller) this.fail(new Error('StreamAgentStateUpdates stream closed'))
      })
      res.on('error', err => {
        if (!closedByCaller) this.fail(new Error(`StreamAgentStateUpdates stream error: ${err.message}`))
      })
    })
    this.streams.add(req)
    req.on('close', () => this.streams.delete(req))
    req.on('error', err => {
      if (!closedByCaller) this.fail(new Error(`StreamAgentStateUpdates request error: ${err.message}`))
    })
    req.end(frame)
    return () => {
      closedByCaller = true
      this.streams.delete(req)
      try { req.destroy() } catch {}
    }
  }
}

export function agyMcpServerName(cfg = {}) {
  const id = String(cfg.appId || '').replace(/[^a-zA-Z0-9_]/g, '_')
  return id ? `feishu_${id}` : 'feishu'
}

export function agyChannelInput(m, key = m.pushId, mcpServerName = '') {
  const base = channelInput(m, key)[0].text
  if (!mcpServerName || mcpServerName === 'feishu') return base
  return `${base}\n[本会话飞书 MCP server: ${mcpServerName}]`
}

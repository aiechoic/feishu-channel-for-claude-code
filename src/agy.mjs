#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { configFile, HERE, paths, readConfig } from './common.mjs'
import { AgyRpc, agyMcpServerName, discoverLanguageServer } from './agy-rpc.mjs'
import { AgySession, isCascadeRunning } from './agy-session.mjs'
import { platformOf } from './platform.mjs'

const cfg = readConfig()
if (!platformOf(cfg).agy) {
  console.error(`Antigravity 接入目前只支持飞书，这份配置是 ${platformOf(cfg).label}`)
  process.exit(2)
}
const P = paths(cfg)
mkdirSync(P.dir, { recursive: true })
const restartsFile = join(P.dir, `${cfg.appId}-agy-restarts.json`)
const sessionFile = join(P.dir, `${cfg.appId}-agy.json`)
const RESTART_WINDOW_MS = 30 * 60_000, RESTART_MAX = 5
const RESTART_BASE_MS = Number(process.env.FEISHU_AGY_RESTART_BASE_MS ?? 5000)

function sendAlert(text, attempts = 10) {
  const saved = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : {}
  const chat = cfg.statusChat || saved.lastChat
  if (!chat) {
    console.error('没有可报告的会话（statusChat 未配、也没收到过消息），只记日志')
    return Promise.resolve(false)
  }
  return new Promise(done => {
    const c = connect(P.sock)
    const t = setTimeout(() => { c.destroy(); done(false) }, 10_000)
    c.on('error', e => {
      clearTimeout(t)
      // 仅在尚未建立本地连接时重试，避免守护进程冷启动吞掉告警。
      if (attempts && ['ENOENT','ECONNREFUSED'].includes(e.code)) {
        setTimeout(() => done(sendAlert(text, attempts - 1)), 200)
      } else done(false)
    })
    c.on('connect', () => c.write(`${JSON.stringify({ t: 'call', id: 1, name: 'reply', args: { chat_id: chat, text } })}\n`))
    createInterface({ input: c }).on('error', () => {}).on('line', line => { clearTimeout(t); c.destroy(); done(!JSON.parse(line).result?.isError) })
  })
}

if (process.env.FEISHU_AGY_ALERT) {
  const ok = await sendAlert(process.env.FEISHU_AGY_ALERT)
  console.error(ok ? '告警已发送到飞书' : '告警发送失败')
  process.exit(1)
}

const restartDelay = Number(process.env.FEISHU_AGY_RESTART_DELAY_MS ?? 0)
if (restartDelay > 0) await new Promise(ok => setTimeout(ok, restartDelay))

let lock, rpc, link, timer, stopped = false, session
const lockPath = P.superSock + '-agy'
async function claim() {
  lock = createServer(socket => {
    const shared = process.env.FEISHU_AGY_SHARED === '1'
    const reply = extra => socket.end(JSON.stringify({
      conversationId: session?.conversationId,
      daemonConnected: Boolean(link),
      shared,
      ...extra,
    }))
    socket.on('error', () => {})
    const fallback = setTimeout(() => {
      socket.off('data', request)
      reply()
    }, 200)
    socket.on('close', () => clearTimeout(fallback))
    async function request(chunk) {
      clearTimeout(fallback)
      const cmd = chunk.toString()
      if (cmd === 'I') return reply({ pid: process.pid })
      if (cmd === 'F') {
        if (session?.conversationId) await rpc.smartFocus(session.conversationId).catch(() => {})
        return reply({ focused: Boolean(session?.conversationId) })
      }
      if (!shared || !link || !session?.conversationId || cmd !== 'N') return reply()
      try {
        await switchConversation()
        reply({ created: true })
      } catch (error) {
        if (error.fatalMismatch) await sendAlert('[Antigravity] ' + error.message)
        reply({ error: error.message })
      }
    }
    socket.once('data', request)
  })
  await new Promise((ok, fail) => { lock.once('error', fail); lock.listen(lockPath, ok) })
}

try { await claim() } catch (e) {
  if (e.code !== 'EADDRINUSE' || P.pipe) throw e
  const alive = await new Promise(ok => {
    const c = connect(lockPath)
    c.on('connect', () => { c.destroy(); ok(true) })
    c.on('error', () => ok(false))
  })
  if (alive) throw new Error('已有 Antigravity receiver 在运行')
  rmSync(lockPath, { force: true })
  await claim()
}

const saved = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : {}
let lastChat = saved.lastChat
const fresh = process.env.FEISHU_AGY_NEW === '1'
delete process.env.FEISHU_AGY_NEW
let accepting = false
let bufferedHooks = []

function persist(conversationId = session.conversationId) {
  const tmp = sessionFile + '.tmp'
  writeFileSync(tmp, JSON.stringify({
    conversationId,
    accepted: [...session.accepted],
    acceptedIds: [...session.acceptedIds],
    ...(lastChat ? { lastChat } : {}),
  }), { mode: 0o600 })
  renameSync(tmp, sessionFile)
}

const send = m => link?.write(`${JSON.stringify(m)}\n`)

let lastSuperviseSpawn = 0
function ensureSupervise(force = false) {
  const now = Date.now()
  if (!force && now - lastSuperviseSpawn < 3000) return
  lastSuperviseSpawn = now
  spawn(process.execPath, [join(HERE, 'supervise.mjs')], {
    env: { ...process.env, FEISHU_CHANNEL_CONFIG: resolve(configFile()) },
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  }).unref()
}

function exit(code) {
  if (stopped) return
  stopped = true
  clearInterval(timer)
  session?.detach()
  link?.destroy()
  rpc?.close()
  lock?.close()
  process.exit(code)
}

async function fatal(message) {
  console.error(`[${new Date().toISOString()}] ${message}`)
  ensureSupervise(true)
  await sendAlert(`[Antigravity 接收端] ${cfg.name ?? cfg.appId}：${message}`)
  exit(2)
}

function restart(e) {
  if (stopped) return
  console.error(`[${new Date().toISOString()}] ${e.message}`)
  stopped = true
  clearInterval(timer)
  session?.detach()
  link?.destroy()
  rpc?.close()
  lock?.close()
  let recent = []
  try { recent = JSON.parse(readFileSync(restartsFile, 'utf8')) } catch {}
  recent = recent.filter(t => Date.now() - t < RESTART_WINDOW_MS)
  const env = { ...process.env }
  if (recent.length >= RESTART_MAX) {
    console.error(`${RESTART_WINDOW_MS / 60_000} 分钟内已自动重连 ${recent.length} 次，停止重连；排查后重开 team-agy`)
    env.FEISHU_AGY_ALERT = `[Antigravity 接收端] ${cfg.name ?? cfg.appId}：Antigravity 连接 ${RESTART_WINDOW_MS / 60_000} 分钟内断了 ${recent.length + 1} 次，已停止自动重连，飞书消息和定时送不进会话。需要在这台机器上重开 team-agy。最后一次原因：${e.message.split('\n')[0]}`
  } else {
    recent.push(Date.now())
    writeFileSync(restartsFile, JSON.stringify(recent))
    const delay = Math.min(RESTART_BASE_MS * 2 ** (recent.length - 1), 60_000)
    console.error(`${delay / 1000} 秒后自动重连（${RESTART_WINDOW_MS / 60_000} 分钟内第 ${recent.length} 次）`)
    env.FEISHU_AGY_RESTART_DELAY_MS = String(delay)
  }
  spawn(process.execPath, process.argv.slice(1), { detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'], env }).unref()
  process.exit(1)
}

process.on('unhandledRejection', e => { console.error(e.message); exit(1) })

let discovered
try {
  discovered = discoverLanguageServer({
    address: cfg.agy?.address,
    csrfToken: cfg.agy?.csrfToken,
    appDataDir: cfg.agy?.appDataDir,
  })
} catch (e) {
  restart(e)
}

rpc = new AgyRpc(discovered)
rpc.on('disconnect', restart)

const cwd = resolve(cfg.agy?.cwd ?? process.cwd())
const attached = cfg.agy?.conversationId
let projectId
async function verifyWorkspace() {
  const resolved = await rpc.resolveProjectId(cwd)
  const expected = projectId || cfg.agy?.projectId
  if (!resolved || (expected && resolved !== expected)) {
    throw Object.assign(new Error(`无法确认项目归属（工作目录 ${cwd}，期望 ${expected || '已登记项目'}，实际 ${resolved || '未知'}），停止投递`), { fatalMismatch: true })
  }
  projectId = resolved
}

function assertProjectMatch(existing) {
  const actual = existing?.metadata?.projectId ?? ''
  if (!projectId || !existing?.id || actual !== projectId) {
    const err = new Error(`会话 ${existing?.id} 所属项目不匹配（期望 ${projectId}，实际 ${actual || 'outside-of-project'}，工作目录 ${cwd}）。为防跨工作区串单已停止投递，请用 team-agy --new 重建或修正 agy.conversationId`)
    err.fatalMismatch = true
    throw err
  }
}

async function openConversation(conversationId) {
  await verifyWorkspace()
  if (conversationId) {
    try {
      const existing = await rpc.getConversation(conversationId)
      assertProjectMatch(existing)
      if (existing.id !== conversationId) throw Object.assign(new Error('会话标识不匹配，停止投递'), {fatalMismatch:true})
      return existing
    } catch (e) {
      if (/not_found|404/i.test(e.message)) throw Object.assign(new Error('无法确认项目归属，原会话不存在'), {fatalMismatch:true})
      throw e
    }
  }
  const title = `飞书 · ${cfg.name ?? cfg.appId}`
  const created = await rpc.createConversation({
    projectId,
    title,
    ...(cfg.agy?.model ? { model: cfg.agy.model } : {}),
  })
  assertProjectMatch(created)
  return created
}

let conv
try {
  conv = await openConversation(attached || (fresh ? undefined : saved.conversationId))
} catch (e) {
  if (e.fatalMismatch) await fatal(e.message)
  else restart(e)
}

const keepHistory = !fresh && saved.conversationId === conv.id
session = new AgySession(rpc, conv.id, keepHistory ? saved.accepted : [], keepHistory ? saved.acceptedIds : [], {
  mcpServerName: agyMcpServerName(cfg),
})
session.verifyConversation = current => {
  assertProjectMatch(current)
  if (current.id !== session.conversationId) throw Object.assign(new Error('会话标识不匹配，停止投递'), { fatalMismatch: true })
}
session.invalidated = () => existsSync(P.stopFlag)
session.running = isCascadeRunning(conv.state?.runState)
session.on('accepted', () => persist())

let switching = false, deliveries = 0
async function switchConversation() {
  if (attached) throw new Error('--new conflicts with a fixed agy.conversationId')
  if (switching || deliveries || session.running || session.waitingApproval) throw new Error('Receiver busy; retry --new after the current turn')
  const serial = session.serial
  switching = true
  try {
    const next = await openConversation()
    if (!link || serial !== session.serial || deliveries || session.running || session.waitingApproval) {
      throw new Error('Receiver busy or offline; check --status')
    }
    session.accepted.clear()
    session.acceptedIds.clear()
    persist(next.id)
    session.attach(next.id)
    session.running = isCascadeRunning(next.state?.runState)
    console.log(`Antigravity conversation ${next.id}; state ${sessionFile}`)
  } finally {
    switching = false
  }
}

function flushHooks() {
  accepting = false
  for (const hook of bufferedHooks) send(hook)
  bufferedHooks = []
}

session.on('submitting', () => { accepting = true })
session.on('failure', e => { console.error(e.message); exit(1) })
session.on('hook', h => accepting ? bufferedHooks.push(h) : send(h))
session.on('approval', waiting => console.log(waiting ? 'Antigravity 等审批：请在 Antigravity 界面里批准或拒绝' : 'Antigravity 审批已处理'))
session.attach(conv.id)
persist()
console.log(`Antigravity conversation ${conv.id}; state ${sessionFile}`)

const agyPid = discovered.pid || process.pid
function dial() {
  if (stopped) return
  const c = connect(P.sock)
  c.on('error', () => {
    if (!stopped) ensureSupervise()
  })
  c.on('connect', () => {
    link = c
    send({ t: 'hello', confirmsStop: true, claudePid: agyPid, bridgePid: process.pid })
    if (session.running) send({ t: 'hook', event: 'UserPromptSubmit' })
    if (session.waitingApproval) send({ t: 'hook', event: 'Approval', waiting: true })
  })
  createInterface({ input: c }).on('error', () => {}).on('line', async line => {
    try {
      const m = JSON.parse(line)
      if (m.t === 'replaced') {
        console.log(`飞书桥被另一会话接管（claude ${m.by}），接收端退出；要切回 Antigravity 先关那个会话，再打 team-agy`)
        exit(0)
        return
      }
      if (m.t === 'stop-request') {
        const ok = await requestStop()
        if (link === c) send({ t: 'stop-result', id: m.id, ok })
        return
      }
      if (m.t !== 'push') return
      const wasRunning = session.running
      deliveries++
      let outcome
      try { outcome = await session.accept(m) } finally { deliveries-- }
      if (m.meta?.chat_id && m.meta.chat_id !== lastChat) { lastChat = m.meta.chat_id; persist() }
      send({ t: 'ack', pushId: m.pushId })
      if (outcome?.aborted) {
        accepting = false
        bufferedHooks = []
        if (!session.running && !session.stopped) send({ t: 'hook', event: 'Stop' })
        return
      }
      const confirmation = session.deliveryHook(wasRunning, outcome)
      if (confirmation) send(confirmation)
      flushHooks()
    } catch (e) {
      if (e.fatalMismatch) return fatal(e.message)
      if (rpc.failed) return
      console.error(`Antigravity delivery failed: ${e.message}`)
      exit(1)
    }
  })
  c.on('close', () => {
    if (link === c) link = null
    if (!stopped) {
      ensureSupervise()
      setTimeout(dial, 1000)
    }
  })
}

let lastStop = '', lastHeartbeat = 0, stopping
function stopStamp() {
  try { return `${statSync(P.stopFlag).mtimeMs}:${readFileSync(P.stopFlag, 'utf8')}` } catch { return '' }
}
function requestStop() {
  const stamp = stopStamp()
  if (stamp && stamp === lastStop && stopping) return stopping
  lastStop = stamp
  stopping = session.interrupt().catch(e => { console.error('取消未确认', e.message); return false })
  return stopping
}
timer = setInterval(() => {
  const stop = stopStamp()
  if (stop && stop !== lastStop) requestStop()
  else if (!stop) lastStop = ''
  if (session.running && !session.stopped && Date.now() - lastHeartbeat > 10_000) {
    lastHeartbeat = Date.now()
    session.heartbeat()
  }
}, 500)

ensureSupervise(true)
dial()
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => exit(0))

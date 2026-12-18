#!/usr/bin/env node
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { configFile, HERE, paths, readConfig } from './common.mjs'
import { AgyRpc, discoverLanguageServer } from './agy-rpc.mjs'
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

if (process.env.FEISHU_AGY_ALERT) {
  // 自动重连停下时起的报警进程：经常驻进程的 reply 工具发到 statusChat（没配就发到最近来消息的会话），发完退出
  const saved = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : {}
  const chat = cfg.statusChat || saved.lastChat
  if (!chat) console.error('没有可报告的会话（statusChat 未配、也没收到过消息），只记日志')
  else {
    const ok = await new Promise(done => {
      const c = connect(P.sock)
      const t = setTimeout(() => { c.destroy(); done(false) }, 10_000)
      c.on('error', () => { clearTimeout(t); done(false) })
      c.on('connect', () => c.write(`${JSON.stringify({ t: 'call', id: 1, name: 'reply', args: { chat_id: chat, text: process.env.FEISHU_AGY_ALERT } })}\n`))
      createInterface({ input: c }).on('error', () => {}).on('line', line => { clearTimeout(t); c.destroy(); done(!JSON.parse(line).result?.isError) })
    })
    console.error(ok ? `已报告到 ${chat}` : `报告到 ${chat} 失败`)
  }
  process.exit(1)
}

const restartDelay = Number(process.env.FEISHU_AGY_RESTART_DELAY_MS ?? 0)
if (restartDelay > 0) await new Promise(ok => setTimeout(ok, restartDelay))

let lock, readyConversation
const lockPath = P.superSock + '-agy'
async function claim() {
  lock = createServer(socket => {
    const shared = process.env.FEISHU_AGY_SHARED === '1'
    const reply = extra => socket.end(JSON.stringify({ conversationId: readyConversation, shared, ...extra }))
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
        if (readyConversation) await rpc.smartFocus(readyConversation).catch(() => {})
        return reply({ focused: Boolean(readyConversation) })
      }
      if (!shared || !readyConversation || cmd !== 'N') return reply()
      try {
        await switchConversation()
        reply({ created: true })
      } catch (error) {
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

let rpc, link, timer, stopped = false, session
const saved = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : {}
let lastChat = saved.lastChat
const fresh = process.env.FEISHU_AGY_NEW === '1'
delete process.env.FEISHU_AGY_NEW
let accepting = false
let bufferedHooks = []

function persist(conversationId = session.conversationId) {
  const tmp = sessionFile + '.tmp'
  writeFileSync(tmp, JSON.stringify({ conversationId, accepted: [...session.accepted], ...(lastChat ? { lastChat } : {}) }), { mode: 0o600 })
  renameSync(tmp, sessionFile)
}

const send = m => link?.write(`${JSON.stringify(m)}\n`)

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
let projectId = cfg.agy?.projectId ?? ''
if (!projectId) {
  try {
    projectId = await rpc.resolveProjectId(cwd)
  } catch (e) {
    restart(e)
  }
}

async function openConversation(conversationId) {
  if (conversationId) {
    try {
      const existing = await rpc.getConversation(conversationId)
      if (existing?.id) return existing
    } catch (e) {
      if (attached) throw e
      // 非固定会话已被删除或不可读时，自动新建
      if (!/not_found|404/i.test(e.message)) throw e
    }
  }
  const title = `飞书 · ${cfg.name ?? cfg.appId}`
  return rpc.createConversation({
    ...(projectId ? { projectId } : {}),
    title,
    ...(cfg.agy?.model ? { model: cfg.agy.model } : {}),
  })
}

let conv
try {
  conv = await openConversation(attached || (fresh ? undefined : saved.conversationId))
} catch (e) {
  restart(e)
}

session = new AgySession(rpc, conv.id, fresh || saved.conversationId === conv.id ? saved.accepted : [])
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
    persist(next.id)
    session.attach(next.id)
    session.running = isCascadeRunning(next.state?.runState)
    readyConversation = next.id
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
  c.on('error', () => {})
  c.on('connect', () => {
    readyConversation = session.conversationId
    link = c
    send({ t: 'hello', claudePid: agyPid, bridgePid: process.pid })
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
      if (m.t !== 'push') return
      const wasRunning = session.running
      deliveries++
      try { await session.accept(m) } finally { deliveries-- }
      if (m.meta?.chat_id && m.meta.chat_id !== lastChat) { lastChat = m.meta.chat_id; persist() }
      send({ t: 'ack', pushId: m.pushId })
      const confirmation = session.deliveryHook(wasRunning)
      if (confirmation) send(confirmation)
      flushHooks()
    } catch (e) {
      if (rpc.failed) return
      console.error(`Antigravity delivery failed: ${e.message}`)
      exit(1)
    }
  })
  c.on('close', () => {
    if (link === c) { link = null; readyConversation = undefined }
    if (!stopped) setTimeout(dial, 1000)
  })
}

let lastStop = '', lastHeartbeat = 0
timer = setInterval(() => {
  let stop = ''
  try { stop = `${statSync(P.stopFlag).mtimeMs}:${readFileSync(P.stopFlag, 'utf8')}` } catch {}
  if (stop && stop !== lastStop) {
    lastStop = stop
    session.interrupt().catch(e => { console.error(e.message); exit(1) })
  } else if (!stop) lastStop = ''
  if (session.running && !session.stopped && Date.now() - lastHeartbeat > 10_000) {
    lastHeartbeat = Date.now()
    session.heartbeat()
  }
}, 500)

spawn(process.execPath, [join(HERE, 'supervise.mjs')], { env: { ...process.env, FEISHU_CHANNEL_CONFIG: resolve(configFile()) }, detached: true, stdio: 'ignore', windowsHide: true }).unref()
dial()
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => exit(0))

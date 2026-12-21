#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline'
import { configFile, HERE, paths, readConfig } from './common.mjs'
import { CodexRpc } from './codex-rpc.mjs'
import { CodexSession } from './codex-session.mjs'
import { CodexCommands } from './codex-proc.mjs'
import { recovery } from './codex-recovery.mjs'
import proc from './proc.mjs'
import { platformOf } from './platform.mjs'

const cfg = readConfig()
if (!platformOf(cfg).codex) {
  console.error(`Codex 接入目前只支持飞书，这份配置是 ${platformOf(cfg).label}`)
  process.exit(2)
}
const P = paths(cfg)
mkdirSync(P.dir, { recursive: true })
const restartsFile = join(P.dir, `${cfg.appId}-codex-restarts.json`)
const sessionFile = join(P.dir, `${cfg.appId}-codex.json`)
const RESTART_WINDOW_MS = 30 * 60_000, RESTART_MAX = 5
const RESTART_BASE_MS = Number(process.env.FEISHU_CODEX_RESTART_BASE_MS ?? 5000)
if (process.env.FEISHU_CODEX_ALERT) {
  // 自动重连停下时起的报警进程：经常驻进程的 reply 工具发到 statusChat（没配就发到最近来消息的会话），发完退出
  const saved = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : {}
  const chat = cfg.statusChat || saved.lastChat
  if (!chat) console.error('没有可报告的会话（statusChat 未配、也没收到过消息），只记日志')
  else {
    const ok = await new Promise(done => {
      const c = connect(P.sock)
      const t = setTimeout(() => { c.destroy(); done(false) }, 10_000)
      c.on('error', () => { clearTimeout(t); done(false) })
      c.on('connect', () => c.write(`${JSON.stringify({ t: 'call', id: 1, name: 'reply', args: { chat_id: chat, text: process.env.FEISHU_CODEX_ALERT } })}\n`))
      createInterface({ input: c }).on('error', () => {}).on('line', line => { clearTimeout(t); c.destroy(); done(!JSON.parse(line).result?.isError) })
    })
    console.error(ok ? `已报告到 ${chat}` : `报告到 ${chat} 失败`)
  }
  process.exit(1)
}
// 自动重连起的接收端：先等一会儿，让退出的那个放掉锁、代理那边缓过来
const restartDelay = Number(process.env.FEISHU_CODEX_RESTART_DELAY_MS ?? 0)
if (restartDelay > 0) {
  await new Promise(ok => setTimeout(ok, restartDelay))
  // 共享 daemon 要是也一起没了，先拉起来（已在运行时这条命令什么都不做），和 team-codex 一样
  if (process.env.FEISHU_CODEX_SHARED === '1') {
    try { execFileSync(cfg.codex?.command ?? 'codex', ['app-server', 'daemon', 'start'], { encoding: 'utf8', windowsHide: true, timeout: 60_000 }) } catch (e) { console.error(`codex app-server daemon start 失败：${e.message}`) }
  }
}
let lock, readyThread, link, timer, stopped = false, session
// 沿用 supervise 的状态命名空间，第二个接收端不能接管桥接。
const lockPath = P.superSock + '-codex'
async function claim() {
  lock = createServer(socket => {
    const shared = process.env.FEISHU_CODEX_SHARED === '1'
    const reply = extra => socket.end(JSON.stringify({ threadId: readyThread, daemonConnected: Boolean(link), feishuConnected: existsSync(P.kicked) ? false : null, shared, ...extra }))
    socket.on('error', () => {})
    // 旧启动器只连接、不写数据。新建请求用单字节 N，普通查询保持原响应格式。
    const fallback = setTimeout(() => {
      socket.off('data', request)
      reply()
    }, 200)
    socket.on('close', () => clearTimeout(fallback))
    async function request(chunk) {
      clearTimeout(fallback)
      if (chunk.toString() === 'I') return reply({ pid: process.pid })
      if (!shared || !link || !readyThread || chunk.toString() !== 'N') return reply()
      try {
        await switchThread()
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
  if (alive) throw new Error('已有 Codex receiver 在运行')
  rmSync(lockPath, { force: true })
  await claim()
}
const saved = existsSync(sessionFile) ? JSON.parse(readFileSync(sessionFile, 'utf8')) : {}
const fresh = process.env.FEISHU_CODEX_NEW === '1'
delete process.env.FEISHU_CODEX_NEW
const rpcArgs = process.env.FEISHU_CODEX_SHARED === '1' ? ['app-server', 'proxy'] : cfg.codex?.args
const rpc = new CodexRpc(cfg.codex?.command ?? 'codex', rpcArgs)
let lastChat = saved.lastChat
let accepting = false
let bufferedHooks = []
function persist(threadId = session.threadId) {
  const tmp = sessionFile + '.tmp'
  writeFileSync(tmp, JSON.stringify({ threadId, accepted: [...session.accepted], acceptedIds: [...session.acceptedIds], ...(lastChat ? { lastChat } : {}) }), { mode: 0o600 })
  renameSync(tmp, sessionFile)
}
const send = m => link?.write(`${JSON.stringify(m)}\n`)
const ensureSupervise = recovery(P, resolve(configFile()), () => !stopped && !link)
function exit(code) {
  if (stopped) return
  stopped = true
  clearInterval(timer)
  link?.destroy()
  rpc.close()
  lock.close()
  process.exit(code)
}
// 代理（或专用 app-server）断了：记下原因，换一个新进程重连；短时间内反复断就停下，在群里报一声。
function restart(e) {
  if (stopped) return
  console.error(`[${new Date().toISOString()}] ${e.message}`)
  stopped = true
  clearInterval(timer)
  link?.destroy()
  rpc.close()
  lock.close()
  let recent = []
  try { recent = JSON.parse(readFileSync(restartsFile, 'utf8')) } catch {}
  recent = recent.filter(t => Date.now() - t < RESTART_WINDOW_MS)
  const env = { ...process.env }
  if (recent.length >= RESTART_MAX) {
    console.error(`${RESTART_WINDOW_MS / 60_000} 分钟内已自动重连 ${recent.length} 次，停止重连；排查后重开 team-codex`)
    env.FEISHU_CODEX_ALERT = `[Codex 接收端] ${cfg.name ?? cfg.appId}：Codex 连接 ${RESTART_WINDOW_MS / 60_000} 分钟内断了 ${recent.length + 1} 次，已停止自动重连，飞书消息和定时送不进会话。需要在这台机器上重开 team-codex。最后一次原因：${e.message.split('\n')[0]}`
  } else {
    recent.push(Date.now())
    writeFileSync(restartsFile, JSON.stringify(recent))
    const delay = Math.min(RESTART_BASE_MS * 2 ** (recent.length - 1), 60_000)
    console.error(`${delay / 1000} 秒后自动重连（${RESTART_WINDOW_MS / 60_000} 分钟内第 ${recent.length} 次）`)
    env.FEISHU_CODEX_RESTART_DELAY_MS = String(delay)
  }
  // 新进程接着写同一份日志（继承 stdout / stderr）：重连的认领锁、resume 同一个 thread，没确认的投递由 daemon 重发；报警的发完就退。
  spawn(process.execPath, process.argv.slice(1), { detached: true, windowsHide: true, stdio: ['ignore', 'inherit', 'inherit'], env }).unref()
  process.exit(1)
}
rpc.on('disconnect', restart)
process.on('unhandledRejection', e => { console.error(e.message); exit(1) })
await rpc.initialize()
const options = {
  cwd: resolve(cfg.codex?.cwd ?? process.cwd()),
  config: { mcp_servers: { feishu: { command: process.execPath, args: [join(HERE, 'bridge.mjs')], env: { FEISHU_CHANNEL_CONFIG: resolve(configFile()), FEISHU_CODEX_TOOLS_ONLY: '1' } } } },
}
// 模型与审批权限默认沿用 Codex 的设置，仅接受操作者的显式配置（approvalPolicy、sandbox、networkAccess 见 README）。
if (cfg.codex?.model) options.model = cfg.codex.model
const permissions = {}
if (cfg.codex?.approvalPolicy) permissions.approvalPolicy = cfg.codex.approvalPolicy
if (cfg.codex?.sandbox) permissions.sandbox = cfg.codex.sandbox
// 本 channel 自己的工具（reply、send_file、定时等）的审批方式：approvalPolicy=never 时 Codex 会把要审批的 MCP 调用直接拒掉，
// 运维可以显式写 "approve" 免审；不写沿用 Codex 默认（按工具标注判定）。
if (cfg.codex?.toolsApprovalMode) options.config.mcp_servers.feishu.default_tools_approval_mode = cfg.codex.toolsApprovalMode
if (typeof cfg.codex?.networkAccess === 'boolean') {
  options.config.sandbox_workspace_write = { network_access: cfg.codex.networkAccess }
  permissions.config = { sandbox_workspace_write: options.config.sandbox_workspace_write }
}
const attached = cfg.codex?.threadId
async function openThread(threadId) {
  const { thread } = await rpc.request(threadId ? 'thread/resume' : 'thread/start', attached
    ? { threadId: attached, excludeTurns: false, ...permissions }
    : { ...permissions, ...options, ...(threadId ? { threadId } : {}) })
  // 起名使新会话在第一轮前就落盘，终端才能 resume。
  if (!attached && !thread.name) await rpc.request('thread/name/set', { threadId: thread.id, name: `飞书 · ${cfg.name ?? cfg.appId}` })
  return thread
}
const thread = await openThread(attached || (fresh ? undefined : saved.threadId))
let commandRoot = rpc.child.pid
if ((rpcArgs ?? ['app-server', 'proxy']).includes('proxy')) {
  const daemonFile = join(process.env.CODEX_HOME ?? join(homedir(), '.codex'), 'app-server-daemon', 'daemon.pid')
  commandRoot = JSON.parse(readFileSync(daemonFile, 'utf8')).pid
  const root = proc.info(commandRoot)
  if (!root || !/^codex(?:\.exe)?$/i.test(root.name) || !root.cmd.includes('app-server')) throw new Error('无法验证共享 Codex daemon 的进程归属')
}
const keepHistory = !fresh && saved.threadId === thread.id
session = new CodexSession(rpc, thread.id, keepHistory ? saved.accepted : [], new CodexCommands(proc, commandRoot, process.platform, Date.now, {
  threadId: thread.id,
  report: message => console.log(`Codex command cleanup: ${message}`),
}), keepHistory ? saved.acceptedIds : [])
session.invalidated = () => existsSync(P.stopFlag)
readyThread = thread.id
session.on('killed', ids => console.log(`Codex command cleanup: killed ${ids.join(' ')}`))
session.turnId = thread.turns?.findLast(t => t.status === 'inProgress')?.id ?? null
session.on('accepted', () => persist())
let switching = false, deliveries = 0
async function switchThread() {
  if (attached) throw new Error('--new conflicts with a fixed codex.threadId')
  if (switching || deliveries || session.turnId || session.waitingApproval) throw new Error('Receiver busy; retry --new after the current turn')
  const serial = session.serial
  switching = true
  try {
    const next = await openThread()
    // 如有新投递或终端开跑，保留原会话。写盘成功后同步切换路由和命令归属。
    if (!link || serial !== session.serial || deliveries || session.turnId || session.waitingApproval) {
      throw new Error('Receiver busy or offline; check --status')
    }
    session.accepted.clear()
    session.acceptedIds.clear()
    persist(next.id)
    session.threadId = next.id
    session.commands.threadId = next.id
    session.commands.items.clear()
    session.stopped = false
    readyThread = next.id
    console.log(`Codex thread ${next.id}; state ${sessionFile}`)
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
session.on('deferred', key => {
  flushHooks()
  console.log(`Codex 压缩中，保留投递 ${key}，等待轮次恢复`)
})
session.on('failure', e => { console.error(e.message); exit(1) })
session.on('hook', h => accepting ? bufferedHooks.push(h) : send(h))
session.on('approval', waiting => console.log(waiting ? 'Codex 等审批：请在 Codex 终端里批准或拒绝' : 'Codex 审批已处理'))
session.waitingApproval = Boolean(thread.status?.activeFlags?.includes('waitingOnApproval'))
persist()
console.log(`Codex thread ${thread.id}; state ${sessionFile}`)
function dial() {
  if (stopped) return
  const c = connect(P.sock)
  c.on('error', () => {
    if (!stopped) ensureSupervise()
  })
  c.on('connect', () => {
    readyThread = session.threadId
    link = c
    send({ t: 'hello', claudePid: rpc.child.pid, bridgePid: process.pid })
    if (session.turnId) send({ t: 'hook', event: 'UserPromptSubmit' })
    if (session.waitingApproval) send({ t: 'hook', event: 'Approval', waiting: true })
  })
  createInterface({ input: c }).on('error', () => {}).on('line', async line => {
    try {
      const m = JSON.parse(line)
      if (m.t === 'replaced') {
        // 别的会话（比如重开的 Claude Code）接管了这个机器人的桥：退出，不抢回来；team-codex --status 随即显示离线。
        console.log(`飞书桥被另一会话接管（claude ${m.by}），接收端退出；要切回 Codex 先关那个会话，再打 team-codex`)
        exit(0)
        return
      }
      if (m.t !== 'push') return
      const previousTurn = session.turnId
      deliveries++
      let outcome
      try {
        outcome = await session.accept(m)
      } catch (error) {
        if (error.code !== 'DELIVERY_STOPPED') throw error
        outcome = null
      } finally { deliveries-- }
      if (outcome === null) {
        // 用户作废的压缩重试不唤醒旧指令，也不让接收端因停止而退出。
        accepting = false
        bufferedHooks = []
        if (!session.turnId) send({ t: 'hook', event: 'Stop' })
        return
      }
      if (m.meta?.chat_id && m.meta.chat_id !== lastChat) { lastChat = m.meta.chat_id; persist() }
      // RPC 接受投递后先确认，再仅为新轮次发送唤醒 hook。
      send({ t: 'ack', pushId: m.pushId })
      const confirmation = session.deliveryHook(previousTurn)
      if (confirmation) send(confirmation)
      flushHooks()
    } catch (e) {
      // 代理断了的那次投递交给自动重连（没确认，daemon 会重发）；其余投递结果不明时不确认，恢复前由操作者核对会话。
      if (rpc.failed) return
      console.error(`Codex delivery failed: ${e.message}`)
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
let lastStop = '', lastHeartbeat = 0
timer = setInterval(() => {
  let stop = ''
  try { stop = `${statSync(P.stopFlag).mtimeMs}:${readFileSync(P.stopFlag, 'utf8')}` } catch {}
  if (stop && stop !== lastStop) {
    lastStop = stop
    session.interrupt().catch(e => { console.error(e.message); exit(1) })
  } else if (!stop) lastStop = ''
  if (session.turnId && !session.stopped && Date.now() - lastHeartbeat > 10_000) {
    lastHeartbeat = Date.now()
    session.heartbeat()
  }
}, 500)
ensureSupervise()
dial()
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => exit(0))

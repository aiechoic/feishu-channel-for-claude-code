#!/usr/bin/env node
/**
 * channel 的 MCP 桥（stdio）：只转发。MCP 名字和给模型的说明按配置的平台取（platform.mjs）。
 * 常驻进程推来的消息转成 channel 通知；工具的定义和执行都在常驻进程（tools.mjs），这里只把 tools/list、tools/call 转过去。
 * 每次连上常驻进程都重新取工具列表，和上次给客户端的不一样就发 notifications/tools/list_changed，
 * 常驻进程换版后已开的会话不用重连 MCP 就能拿到新工具。服务说明（instructions）只在 initialize 时给一次，改了要重连。
 * 常驻进程是不认识 tools 消息的旧版时，按旧消息格式转那 5 个工具。
 * 启动时确保常驻进程在跑；连接断了每秒重连。
 * ⛔ 不声明 claude/channel/permission：白名单里有机器人，不转发权限审批。
 */
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { HERE, paths, readConfig } from './common.mjs'
import { platformOf } from './platform.mjs'
import { toolsFor } from './tools.mjs'

const CFG = readConfig()
const PLATFORM = platformOf(CFG)
const P = paths(CFG)
const { sock } = P
const REPLY_TIMEOUT = 40_000
/** 等常驻进程答工具列表：旧版不认识这条消息、不会答 */
const TOOLS_TIMEOUT = Number(process.env.FEISHU_BRIDGE_TOOLS_TIMEOUT_MS) || 3000
/** 客户端来取工具列表时最多等常驻进程连上多久，过了先给旧版那 5 个，连上后列表有变再通知 */
const FIRST_LIST_WAIT = 5000
const toolsOnly = process.env.FEISHU_CODEX_TOOLS_ONLY === '1'
let replaced = false // 被别的会话接管后，重连也不再发 hello 抢回来

const mcp = new Server(
  { name: PLATFORM.name, version: '0.1.0' },
  {
    capabilities: { ...(toolsOnly ? {} : { experimental: { 'claude/channel': {} } }), tools: { listChanged: true } },
    instructions: PLATFORM.instructions(toolsOnly).join('\n'),
  },
)

let link = null
let nextId = 1
const waiting = new Map()
/** 旧版常驻进程认识的工具（旧消息格式只有这几个） */
const LEGACY_TOOLS = toolsFor(PLATFORM).filter(t => ['reply', 'read_unread', 'schedule_add', 'schedule_list', 'schedule_remove'].includes(t.name))
/** 当前连着的常驻进程给的工具；null = 旧版常驻进程，按 LEGACY_TOOLS 和旧消息格式转 */
let tools = null
/** 这次连接的工具列表取完了没有（tools/call 要等它，免得换版瞬间按错的格式发） */
let ready = null
let resolveFirst
const firstReady = new Promise(r => { resolveFirst = r })
/** 上次 tools/list 给客户端的列表（JSON），null = 客户端还没取过 */
let served = null

const listing = () => tools ?? LEGACY_TOOLS

/** 连上后取工具列表；和给过客户端的不一样就通知它重新取 */
async function refreshTools(c) {
  const r = await ask({ t: 'tools' }, TOOLS_TIMEOUT)
  if (link !== c) return // 取的时候又断了，等下一次连上
  tools = Array.isArray(r.tools) ? r.tools : null
  resolveFirst()
  if (served !== null && JSON.stringify(listing()) !== served) {
    served = null // 客户端重新取之前不再重复通知
    await mcp.sendToolListChanged().catch(() => {})
  }
}

let lastSuperviseSpawn = 0
function ensureSupervise(force = false) {
  const now = Date.now()
  if (!force && now - lastSuperviseSpawn < 3000) return
  lastSuperviseSpawn = now
  spawn(process.execPath, [join(HERE, 'supervise.mjs')], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
}

function dial() {
  const c = connect(sock)
  c.on('connect', () => {
    link = c
    if (!toolsOnly && !replaced) c.write(`${JSON.stringify({ t: 'hello', claudePid: process.ppid, bridgePid: process.pid })}\n`)
    ready = refreshTools(c)
  })
  // readline 会把 socket 的错误转抛到自己身上，常驻进程还没起来时连接必然失败
  createInterface({ input: c }).on('error', () => {}).on('line', async line => {
    const m = JSON.parse(line)
    if (m.t === 'push') {
      await mcp.notification({ method: 'notifications/claude/channel', params: { content: m.content, meta: m.meta } })
      c.write(`${JSON.stringify({ t: 'ack', pushId: m.pushId })}\n`)
    } else if (m.t === 'replaced') {
      replaced = true
      // 别的会话接管了这个机器人：不再收消息，连接留着调工具，不重新发 hello 抢回来
      process.stderr.write(`飞书 channel：已被另一会话（claude ${m.by}）接管，本会话不再收消息；工具仍可用\n`)
    } else if (m.t === 'reply-result' || m.t === 'tools-result' || m.t === 'call-result') {
      waiting.get(m.id)?.(m)
      waiting.delete(m.id)
    }
  })
  c.on('error', () => ensureSupervise())
  c.on('close', () => {
    if (link === c) link = null
    ensureSupervise()
    setTimeout(dial, 1000)
  })
}

function ask(body, timeout = REPLY_TIMEOUT) {
  return new Promise(resolve => {
    if (!link) return resolve({ ok: false, text: '常驻进程没连上，稍后再试' })
    const id = nextId++
    const timer = setTimeout(() => {
      waiting.delete(id)
      resolve({ ok: false, text: '常驻进程没有回应' })
    }, timeout)
    waiting.set(id, r => {
      clearTimeout(timer)
      resolve(r)
    })
    link.write(`${JSON.stringify({ ...body, id })}\n`)
  })
}

mcp.setRequestHandler(ListToolsRequestSchema, async () => {
  await Promise.race([firstReady, new Promise(r => setTimeout(r, FIRST_LIST_WAIT).unref())])
  const list = listing()
  served = JSON.stringify(list)
  return { tools: list }
})

const asText = r => ({ ...(r.ok ? {} : { isError: true }), content: [{ type: 'text', text: r.text }] })

mcp.setRequestHandler(CallToolRequestSchema, async req => {
  const { name, arguments: args = {} } = req.params
  await ready
  if (tools) {
    const r = await ask({ t: 'call', name, args })
    return r.result ?? asText(r)
  }
  // 旧版常驻进程：工具写死在桥里时的消息格式
  if (name.startsWith('schedule_')) return asText(await ask({ t: 'schedule', action: name.slice('schedule_'.length), args }))
  if (name === 'read_unread') {
    if (!PLATFORM.isChatId(args.chat_id)) return { isError: true, content: [{ type: 'text', text: 'chat_id 要是 oc_ 开头的会话 id' }] }
    return asText(await ask({ t: 'unread', args }))
  }
  if (name !== 'reply') throw new Error(`未知工具：${name}`)
  if (!PLATFORM.isChatId(args.chat_id) || !args.text) {
    return { isError: true, content: [{ type: 'text', text: 'chat_id 要是 oc_ 开头的会话 id，text 不能为空' }] }
  }
  return asText(await ask({ t: 'reply', chat_id: args.chat_id, text: args.text }))
})

const exit = () => process.exit(0)
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, exit)
process.stdin.on('end', exit)
process.stdin.on('close', exit)

mcp.oninitialized = () => {
  mkdirSync(P.dir, { recursive: true })
  ensureSupervise(true)
  dial()
}
await mcp.connect(new StdioServerTransport())

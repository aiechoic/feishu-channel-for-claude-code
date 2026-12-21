#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { HERE, paths, readConfig } from '../src/common.mjs'
import { recovery } from '../src/codex-recovery.mjs'
import { resolveConfig } from '../src/claude-launch.mjs'

async function receiverStatus(socket, request = '', polling = false) {
  const client = connect(socket)
  client.setTimeout(request === 'N' ? 65000 : 2000, () => client.destroy(new Error('receiver timeout; check team-codex --status')))
  if (request) client.once('connect', () => client.write(request))
  try {
    let reply = ''
    for await (const chunk of client) reply += chunk
    return reply ? JSON.parse(reply) : polling ? null : { shared: false }
  } catch (error) {
    if (polling && ['ECONNRESET', 'EPIPE'].includes(error.code)) return null
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return null
    throw error
  } finally {
    client.destroy()
  }
}

async function main() {
  const args = process.argv.slice(2)
  const usage = 'team-codex [--new] [--headless] | team-codex --status'
  if (args.length === 1 && args[0] === '--help') return console.log(usage)
  const fresh = args.includes('--new')
  const statusOnly = args.length === 1 && args[0] === '--status'
  if (!statusOnly && (new Set(args).size !== args.length || args.some(a => !['--headless', '--new'].includes(a)))) {
    throw new Error('usage: ' + usage)
  }
  if (!['linux', 'win32'].includes(process.platform)) throw new Error('This shared-socket launcher requires Linux or Windows')
  process.env.FEISHU_CHANNEL_CONFIG = resolveConfig().file
  const cfg = readConfig()
  if (fresh && cfg.codex?.threadId) throw new Error('--new conflicts with a fixed codex.threadId')
  const pathsForBot = paths(cfg)
  const lock = pathsForBot.superSock + '-codex'
  let status = await receiverStatus(lock)
  if (statusOnly) {
    console.log(JSON.stringify(status ?? { online: false }))
    if (!status?.threadId || !status.shared || status.daemonConnected === false) process.exitCode = 1
    return
  }
  if (status && !status.shared) throw new Error('An independent receiver owns this bot. Stop that receiver before switching.')
  const command = cfg.codex?.command ?? 'codex'
  const daemon = JSON.parse(execFileSync(command, ['app-server', 'daemon', 'start'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).at(-1))
  if (!daemon.socketPath) throw new Error('Missing shared daemon socket')
  let freshPid
  if (fresh && status) {
    if (!status.threadId) throw new Error('Receiver still starting; check team-codex --status')
    const reply = await receiverStatus(lock, 'N')
    if (reply?.error) throw new Error(reply.error)
    if (!reply?.created) throw new Error('Receiver does not support --new. Restart this bot’s receiver after upgrading.')
    status = reply
  }
  if (!status) {
    mkdirSync(pathsForBot.dir, { recursive: true })
    const log = join(pathsForBot.dir, cfg.appId + '-codex.log')
    const fd = openSync(log, 'a', 0o600)
    try {
      const child = spawn(process.execPath, [join(HERE, 'codex.mjs')], {
        detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
        env: { ...process.env, FEISHU_CODEX_SHARED: '1', FEISHU_CODEX_NEW: fresh ? '1' : '0' }
      })
      await once(child, 'spawn')
      if (fresh) freshPid = child.pid
      child.unref()
    } finally { closeSync(fd) }
  }
  // ???????? shared:true?????????????????????
  const ensure = recovery(pathsForBot, process.env.FEISHU_CHANNEL_CONFIG, () => status?.shared && !status.threadId && status.daemonConnected === undefined)
  const deadline = Date.now() + 30000
  while ((!status?.threadId || status.daemonConnected === false) && Date.now() < deadline) {
    if (status && !status.shared) throw new Error('Receiver replaced')
    await ensure()
    await delay(200)
    status = await receiverStatus(lock, freshPid ? 'I' : '', true)
  }
  if (!status?.shared || !status.threadId || status.daemonConnected === false) throw new Error('Receiver or Feishu daemon unavailable. Inspect the bot-specific -codex.log and .log in stateDir.')
  if (freshPid && status.pid !== freshPid) throw new Error('Another receiver started concurrently; check team-codex --status')
  console.log('Feishu receiver thread', status.threadId)
  if (args.includes('--headless')) return
  // socketPath 是 daemon 自报的路径：Linux 上 /…/app-server-control.sock，Windows 上 C:\…\app-server-control.sock，原样拼在 unix:// 后面。
  const tui = spawn(command, ['resume', '--remote', 'unix://' + daemon.socketPath, status.threadId], { stdio: 'inherit' })
  const [code] = await once(tui, 'exit')
  process.exitCode = code ?? 1
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })

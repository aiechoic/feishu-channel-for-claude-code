#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { connect } from 'node:net'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { HERE, paths, readConfig } from '../src/common.mjs'
import { resolveConfig } from '../src/claude-launch.mjs'

async function receiverStatus(socket) {
  const client = connect(socket)
  client.setTimeout(2000, () => client.destroy(new Error('receiver status timeout')))
  try {
    let reply = ''
    for await (const chunk of client) reply += chunk
    return reply ? JSON.parse(reply) : { shared: false }
  } catch (error) {
    if (['ENOENT', 'ECONNREFUSED'].includes(error.code)) return null
    throw error
  } finally {
    client.destroy()
  }
}

async function main() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length && !['--headless', '--status', '--help'].includes(args[0]))) throw new Error('usage: team-codex [--headless | --status]')
  if (args.includes('--help')) return console.log('team-codex [--headless | --status]')
  if (!['linux', 'win32'].includes(process.platform)) throw new Error('This shared-socket launcher requires Linux or Windows')
  process.env.FEISHU_CHANNEL_CONFIG = resolveConfig().file
  const cfg = readConfig()
  const pathsForBot = paths(cfg)
  const lock = pathsForBot.superSock + '-codex'
  let status = await receiverStatus(lock)
  if (args.includes('--status')) {
    console.log(JSON.stringify(status ?? { online: false }))
    if (!status?.threadId || !status.shared) process.exitCode = 1
    return
  }
  if (status && !status.shared) throw new Error('An independent receiver owns this bot. Stop that receiver before switching.')
  const command = cfg.codex?.command ?? 'codex'
  const daemon = JSON.parse(execFileSync(command, ['app-server', 'daemon', 'start'], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/).at(-1))
  if (!daemon.socketPath) throw new Error('Missing shared daemon socket')
  if (!status) {
    mkdirSync(pathsForBot.dir, { recursive: true })
    const log = join(pathsForBot.dir, cfg.appId + '-codex.log')
    const fd = openSync(log, 'a', 0o600)
    try {
      const child = spawn(process.execPath, [join(HERE, 'codex.mjs')], {
        detached: true, windowsHide: true, stdio: ['ignore', fd, fd], env: { ...process.env, FEISHU_CODEX_SHARED: '1' }
      })
      await once(child, 'spawn')
      child.unref()
    } finally { closeSync(fd) }
  }
  const deadline = Date.now() + 30000
  while (!status?.threadId && Date.now() < deadline) {
    await delay(200)
    status = await receiverStatus(lock)
  }
  if (!status?.shared || !status.threadId) throw new Error('Receiver unavailable. Inspect the bot-specific -codex.log in stateDir.')
  console.log('Feishu receiver thread', status.threadId)
  if (args.includes('--headless')) return
  // socketPath 是 daemon 自报的路径：Linux 上 /…/app-server-control.sock，Windows 上 C:\…\app-server-control.sock，原样拼在 unix:// 后面。
  const tui = spawn(command, ['resume', '--remote', 'unix://' + daemon.socketPath, status.threadId], { stdio: 'inherit' })
  const [code] = await once(tui, 'exit')
  process.exitCode = code ?? 1
}

main().catch(error => { console.error(error.message); process.exitCode = 1 })

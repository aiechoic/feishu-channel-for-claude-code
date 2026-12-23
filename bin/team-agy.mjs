#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { connect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { once } from 'node:events'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { HERE, paths, readConfig } from '../src/common.mjs'
import { findWorkdirConfig, resolveConfig } from '../src/claude-launch.mjs'
import { agyMcpServerName, discoverLanguageServer } from '../src/agy-rpc.mjs'

async function receiverStatus(socket, request = '') {
  const client = connect(socket)
  client.setTimeout(request === 'N' ? 65000 : 2000, () => client.destroy(new Error('receiver timeout; check team-agy --status')))
  if (request) client.once('connect', () => client.write(request))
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

/**
 * 若当前配置来自工作目录 .feishu-channel/config.json（或显式配置了 agy.cwd），
 * 自动在该工作区的 .agents/mcp_config.json 确保注册了 tools-only 的 feishu MCP，不碰其他已配的 MCP server。
 */
export function ensureWorkspaceMcp(cfgFile, cfg, cwd = process.cwd()) {
  const workdirCfg = findWorkdirConfig(cwd)
  const workspaceRoot = cfg.agy?.cwd
    ? resolve(cfg.agy.cwd)
    : (workdirCfg && resolve(workdirCfg) === resolve(cfgFile) ? dirname(dirname(resolve(cfgFile))) : null)
  if (!workspaceRoot) return null
  if (!statSync(workspaceRoot).isDirectory()) throw new Error('Invalid Antigravity workspace: ' + workspaceRoot)
  const agentsDir = join(workspaceRoot, '.agents')
  const mcpFile = join(agentsDir, 'mcp_config.json')
  const invalid = reason => new Error(`Workspace MCP registration failed: ${mcpFile} (${reason})`)
  const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v)
  const original = existsSync(mcpFile) ? readFileSync(mcpFile, 'utf8') : null
  let doc
  try { doc = original === null ? {} : JSON.parse(original.replace(/^\uFEFF/, '')) }
  catch { throw invalid('invalid JSON') }
  if (!isObject(doc)) throw invalid('expected a JSON object')
  if (!Object.hasOwn(doc, 'mcpServers')) doc.mcpServers = {}
  if (!isObject(doc.mcpServers)) throw invalid('mcpServers must be an object')
  const serverName = agyMcpServerName(cfg)
  const want = {
    command: process.execPath,
    args: [join(HERE, 'bridge.mjs')],
    env: {
      FEISHU_CHANNEL_CONFIG: resolve(cfgFile),
      FEISHU_CODEX_TOOLS_ONLY: '1',
    },
    tools: {
      reply: { eager: true },
    },
  }
  const legacySame = serverName !== 'feishu'
    && doc.mcpServers.feishu?.env?.FEISHU_CHANNEL_CONFIG === resolve(cfgFile)
  if (legacySame) delete doc.mcpServers.feishu
  if (legacySame || JSON.stringify(doc.mcpServers[serverName]) !== JSON.stringify(want)) {
    mkdirSync(agentsDir, { recursive: true })
    doc.mcpServers[serverName] = want
    const tmp = mcpFile + '.' + randomUUID() + '.tmp'
    const output = JSON.stringify(doc, null, 2) + '\n'
    try {
      writeFileSync(tmp, output, { flag: 'wx', mode: original === null ? 0o600 : statSync(mcpFile).mode & 0o777 })
      if (readFileSync(tmp, 'utf8') !== output) throw invalid('incomplete write')
      if ((existsSync(mcpFile) ? readFileSync(mcpFile, 'utf8') : null) !== original) throw invalid('configuration changed; retry')
      renameSync(tmp, mcpFile)
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  let registered
  try { registered = JSON.parse(readFileSync(mcpFile, 'utf8').replace(/^\uFEFF/, '')).mcpServers?.[serverName] }
  catch { throw invalid('cannot verify saved configuration') }
  if (JSON.stringify(registered) !== JSON.stringify(want)) throw invalid('missing or incorrect ' + serverName)
  return mcpFile
}

async function main() {
  const args = process.argv.slice(2)
  const usage = 'team-agy [--new] [--headless] | team-agy --status'
  if (args.length === 1 && args[0] === '--help') return console.log(usage)
  const fresh = args.includes('--new')
  const statusOnly = args.length === 1 && args[0] === '--status'
  if (!statusOnly && (new Set(args).size !== args.length || args.some(a => !['--headless', '--new'].includes(a)))) {
    throw new Error('usage: ' + usage)
  }
  const cfgFile = resolveConfig().file
  process.env.FEISHU_CHANNEL_CONFIG = cfgFile
  const cfg = readConfig()
  if (fresh && cfg.agy?.conversationId) throw new Error('--new conflicts with a fixed agy.conversationId')
  const pathsForBot = paths(cfg)
  const lock = pathsForBot.superSock + '-agy'
  let status = await receiverStatus(lock)
  if (statusOnly) {
    console.log(JSON.stringify(status ?? { online: false }))
    if (!status?.conversationId || !status.shared || status.daemonConnected === false) process.exitCode = 1
    return
  }
  if (status && !status.shared) throw new Error('An independent receiver owns this bot. Stop that receiver before switching.')

  // 启动前先确认本机 Antigravity Language Server 可发现，并确保工作区 .agents/mcp_config.json 已写入 feishu MCP
  discoverLanguageServer({
    address: cfg.agy?.address,
    csrfToken: cfg.agy?.csrfToken,
    appDataDir: cfg.agy?.appDataDir,
  })
  ensureWorkspaceMcp(cfgFile, cfg)

  let freshPid
  if (fresh && status) {
    if (!status.conversationId) throw new Error('Receiver still starting; check team-agy --status')
    const reply = await receiverStatus(lock, 'N')
    if (reply?.error) throw new Error(reply.error)
    if (!reply?.created) throw new Error('Receiver does not support --new. Restart this bot’s receiver after upgrading.')
    status = reply
  }
  if (!status) {
    mkdirSync(pathsForBot.dir, { recursive: true })
    const log = join(pathsForBot.dir, cfg.appId + '-agy.log')
    const fd = openSync(log, 'a', 0o600)
    try {
      const child = spawn(process.execPath, [join(HERE, 'agy.mjs')], {
        detached: true, windowsHide: true, stdio: ['ignore', fd, fd],
        env: { ...process.env, FEISHU_AGY_SHARED: '1', FEISHU_AGY_NEW: fresh ? '1' : '0' },
      })
      await once(child, 'spawn')
      if (fresh) freshPid = child.pid
      child.unref()
    } finally { closeSync(fd) }
  }
  const deadline = Date.now() + 30000
  while ((!status?.conversationId || status.daemonConnected === false) && Date.now() < deadline) {
    await delay(200)
    status = await receiverStatus(lock, freshPid ? 'I' : '')
  }
  if (!status?.shared || !status.conversationId || status.daemonConnected === false) {
    throw new Error('Receiver or Feishu daemon unavailable. Inspect the bot-specific -agy.log and .log in stateDir.')
  }
  if (freshPid && status.pid !== freshPid) throw new Error('Another receiver started concurrently; check team-agy --status')
  console.log('Feishu receiver conversation', status.conversationId)
  if (args.includes('--headless')) return
  await receiverStatus(lock, 'F').catch(() => {})
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1 })
}

import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { ensureWorkspaceMcp } from '../bin/team-agy.mjs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { paths } from '../src/common.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TEAM_AGY = join(ROOT, 'bin', 'team-agy.mjs')

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'team agy '))
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true })
  mkdirSync(join(root, '.feishu-channel'), { recursive: true })
  const cfg = {
    appId: 'cli_teamagy' + process.pid,
    appSecret: 'test',
    allow: ['ou_ok'],
    stateDir: state,
    agy: { address: '127.0.0.1:45678', csrfToken: 'fake-token' },
  }
  writeFileSync(join(root, '.feishu-channel', 'config.json'), JSON.stringify(cfg))
  const env = { ...process.env }
  delete env.FEISHU_CHANNEL_CONFIG
  return { root, cfg, env, lock: paths(cfg).superSock + '-agy' }
}

function run(t, args) {
  return new Promise(ok => {
    const child = spawn(process.execPath, [TEAM_AGY, ...args], { cwd: t.root, env: t.env, windowsHide: true })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('exit', status => ok({ status, stdout, stderr }))
  })
}

async function fakeReceiver(lock, reply) {
  const server = createServer(s => s.end(JSON.stringify(reply)))
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(lock, ok) })
  return server
}

test('team-agy --help 打用法；多余参数报错', async () => {
  const t = setup()
  try {
    let r = await run(t, ['--help'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /team-agy \[--new\] \[--headless\]/)
    assert.equal((await run(t, ['--new', '--status'])).status, 1)
    r = await run(t, ['--bogus'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /usage: team-agy/)
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('team-agy --status：没有接收端时报 online=false 并退出 1；daemon 未连接时退出 1；均正常时报 conversationId 且退出 0', async () => {
  const t = setup()
  let server, serverOfflineDaemon
  try {
    let r = await run(t, ['--status'])
    assert.equal(r.status, 1, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), { online: false })
    serverOfflineDaemon = await fakeReceiver(t.lock, { conversationId: 'conv-1', daemonConnected: false, shared: true })
    r = await run(t, ['--status'])
    assert.equal(r.status, 1, 'daemon 未连上时 --status 必须退出 1 暴露故障')
    await new Promise(ok => serverOfflineDaemon.close(ok))
    serverOfflineDaemon = null
    server = await fakeReceiver(t.lock, { conversationId: 'conv-1', daemonConnected: true, shared: true })
    r = await run(t, ['--status'])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), { conversationId: 'conv-1', daemonConnected: true, shared: true })
  } finally {
    serverOfflineDaemon?.close()
    server?.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('team-agy 连上已在跑的共享接收端：自动补写工作区 .agents/mcp_config.json，不带 --headless 时请求聚焦', async () => {
  const t = setup()
  const seen = []
  const server = createServer(socket => {
    const timer = setTimeout(() => socket.end(JSON.stringify({ conversationId: 'conv-2', shared: true })), 80)
    socket.once('data', data => {
      clearTimeout(timer)
      seen.push(data.toString())
      socket.end(JSON.stringify({ conversationId: 'conv-2', shared: true, focused: true }))
    })
  })
  try {
    await new Promise(ok => server.listen(t.lock, ok))
    writeFileSync(join(t.root, '.agents', 'mcp_config.json'), '', { flag: 'wx' }).catch?.(() => {})
  } catch {}
  mkdirSync(join(t.root, '.agents'), { recursive: true })
  writeFileSync(join(t.root, '.agents', 'mcp_config.json'), JSON.stringify({ mcpServers: { mz: { serverUrl: 'https://example.com/mcp' } } }))
  try {
    let r = await run(t, ['--headless'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /Feishu receiver conversation conv-2/)
    assert.deepEqual(seen, [], '--headless 不发聚焦请求')
    const mcp = JSON.parse(readFileSync(join(t.root, '.agents', 'mcp_config.json'), 'utf8'))
    assert.equal(mcp.mcpServers.mz.serverUrl, 'https://example.com/mcp', '保留工作区已有其他 MCP 配置')
    const key = `feishu_${t.cfg.appId}`
    assert.equal(mcp.mcpServers[key].env.FEISHU_CODEX_TOOLS_ONLY, '1')
    assert.equal(mcp.mcpServers.feishu, undefined, '不同机器人不使用易冲突的固定 feishu 键名')

    r = await run(t, [])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(seen, ['F'])
  } finally {
    server.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('team-agy --new 切换新会话，且拒绝固定 agy.conversationId', async () => {
  const t = setup()
  let requests = 0
  const server = createServer(socket => {
    const n = ++requests
    if (n === 1) return socket.end(JSON.stringify({ shared: true, conversationId: 'old-conv' }))
    const timer = setTimeout(() => socket.end(JSON.stringify({ shared: true, conversationId: 'fresh-conv' })), 80)
    socket.once('data', data => {
      clearTimeout(timer)
      if (data.toString() === 'N') socket.end(JSON.stringify({ shared: true, conversationId: 'fresh-conv', created: true }))
      else socket.end(JSON.stringify({ shared: true, conversationId: 'fresh-conv', focused: true }))
    })
  })
  try {
    await new Promise(ok => server.listen(t.lock, ok))
    const result = await run(t, ['--new', '--headless'])
    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /Feishu receiver conversation fresh-conv/)

    t.cfg.agy.conversationId = 'pinned-conv'
    writeFileSync(join(t.root, '.feishu-channel', 'config.json'), JSON.stringify(t.cfg))
    assert.match((await run(t, ['--new'])).stderr, /fixed agy\.conversationId/)
  } finally {
    server.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('install --agy：装出 team-agy（Windows 还有 team-agy.cmd），转发到 bin/team-agy.mjs', () => {
  const t = setup()
  try {
    const dir = join(t.root, 'install dir')
    const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'install.mjs'), '--agy', '--dir', dir], { env: t.env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const isWin = process.platform === 'win32'
    const name = isWin ? 'team-agy.cmd' : 'team-agy'
    assert.ok(readFileSync(join(dir, name), 'utf8').includes(TEAM_AGY.replaceAll('\\', '/')))
    if (isWin) assert.ok(existsSync(join(dir, 'team-agy')))
    const env = { ...t.env, PATH: `${dirname(process.execPath)}${delimiter}${t.env.PATH ?? t.env.Path}` }
    const call = args => isWin
      ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${join(dir, name)}" ${args}"`], { cwd: t.root, env, encoding: 'utf8', windowsVerbatimArguments: true })
      : spawnSync(join(dir, name), args.split(' '), { cwd: t.root, env, encoding: 'utf8' })
    let res = call('--help')
    assert.equal(res.status, 0, res.stderr)
    assert.match(res.stdout, /team-agy \[--new\] \[--headless\]/)
    res = call('--status')
    assert.equal(res.status, 1)
    assert.deepEqual(JSON.parse(res.stdout), { online: false })
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('postmerge invalid workspace MCP fails closed, status read-only, migrates only own legacy server', async () => {
  const t = setup()
  const server = await fakeReceiver(t.lock, { conversationId: 'existing', shared: true })
  const file = join(t.root, '.agents', 'mcp_config.json')
  mkdirSync(dirname(file))
  try {
    for (const bad of ['{', '[]', 'null', '{"mcpServers":[]}', '{"mcpServers":null}', '{"mcpServers":1}']) {
      writeFileSync(file, bad)
      assert.equal((await run(t, ['--status'])).status, 0)
      assert.equal(readFileSync(file, 'utf8'), bad)
      const launch = await run(t, ['--headless'])
      assert.equal(launch.status, 1, bad)
      assert.match(launch.stderr, /mcp_config.json/)
      assert.doesNotMatch(launch.stdout, /receiver conversation/)
      assert.equal(readFileSync(file, 'utf8'), bad)
    }
    const other = { command: 'other' }
    const legacy = { env: { FEISHU_CHANNEL_CONFIG: join(t.root, '.feishu-channel', 'config.json') } }
    writeFileSync(file, JSON.stringify({ extra: 1, mcpServers: { feishu: legacy, feishu_other: other } }))
    assert.equal((await run(t, ['--headless'])).status, 0)
    const doc = JSON.parse(readFileSync(file))
    assert.equal(doc.extra, 1)
    assert.deepEqual(doc.mcpServers.feishu_other, other)
    assert.equal(doc.mcpServers.feishu, undefined)
    assert.equal(doc.mcpServers['feishu_' + t.cfg.appId].env.FEISHU_CHANNEL_CONFIG, legacy.env.FEISHU_CHANNEL_CONFIG)
  } finally { server.close(); rmSync(t.root, { recursive: true, force: true }) }
})

test('postmerge MCP replacement failure or lost write keeps original and cannot report ready', () => {
  const t = setup()
  const file = join(t.root, '.agents', 'mcp_config.json')
  const config = join(t.root, '.feishu-channel', 'config.json')
  const original = '{"mcpServers":{"feishu":{"command":"another-bot"}}}'
  const rename = fs.renameSync
  try {
    mkdirSync(dirname(file))
    writeFileSync(file, original)
    for (const fail of [true, false]) {
      fs.renameSync = (src, dest) => {
        assert.equal(dest, file)
        if (fail) throw new Error('simulated rename failure')
        // 模拟写调用返回成功，但目标内容未更新。
      }
      syncBuiltinESMExports()
      assert.throws(() => ensureWorkspaceMcp(config, t.cfg, t.root), fail ? /rename failure/ : /missing or incorrect/)
      assert.equal(readFileSync(file, 'utf8'), original)
      assert.deepEqual(fs.readdirSync(dirname(file)), ['mcp_config.json'])
    }
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
    rmSync(t.root, { recursive: true, force: true })
  }
})

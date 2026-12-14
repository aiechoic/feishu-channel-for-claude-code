// team-codex（bin/team-codex.mjs）：用假的 codex 命令和假的接收端状态端点，不起真 Codex、不起真接收端。
// 假 codex：codex.command 指向 node 本身，node 把第一个参数当脚本，工作目录里的 app-server / resume 两个脚本就是假的子命令。
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { paths } from '../src/common.mjs'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TEAM_CODEX = join(ROOT, 'bin', 'team-codex.mjs')

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'team codex '))
  const state = join(root, 'state')
  mkdirSync(state, { recursive: true }) // Linux 的状态端点是 stateDir 里的 unix socket，目录要先有
  mkdirSync(join(root, '.feishu-channel'), { recursive: true })
  const cfg = { appId: 'cli_teamcodex' + process.pid, appSecret: 'test', allow: ['ou_ok'], stateDir: state, codex: { command: process.execPath } }
  writeFileSync(join(root, '.feishu-channel', 'config.json'), JSON.stringify(cfg))
  const socketPath = process.platform === 'win32' ? 'C:\\Users\\example\\.codex\\app-server-control\\app-server-control.sock' : '/home/example/.codex/app-server-control/app-server-control.sock'
  // 假 daemon start：先打一行别的，最后一行是 JSON（Windows 换行 CRLF）
  writeFileSync(join(root, 'app-server'), `process.stdout.write('starting\\r\\n' + JSON.stringify({ status: 'alreadyRunning', socketPath: ${JSON.stringify(socketPath)} }) + '\\r\\n')`)
  writeFileSync(join(root, 'resume'), `require('fs').writeFileSync('resume-args.json', JSON.stringify(process.argv.slice(2))); process.exit(7)`)
  const env = { ...process.env }
  delete env.FEISHU_CHANNEL_CONFIG
  return { root, cfg, socketPath, env, lock: paths(cfg).superSock + '-codex' }
}

function run(t, args) {
  return new Promise(ok => {
    const child = spawn(process.execPath, [TEAM_CODEX, ...args], { cwd: t.root, env: t.env, windowsHide: true })
    let stdout = '', stderr = ''
    child.stdout.on('data', d => { stdout += d })
    child.stderr.on('data', d => { stderr += d })
    child.on('exit', status => ok({ status, stdout, stderr }))
  })
}

/** 假接收端：在接收端的状态端点上回一份状态 */
async function fakeReceiver(lock, reply) {
  const server = createServer(s => s.end(JSON.stringify(reply)))
  await new Promise((ok, fail) => { server.once('error', fail); server.listen(lock, ok) })
  return server
}

test('team-codex --help 打用法；多余参数报错', async () => {
  const t = setup()
  try {
    let r = await run(t, ['--help'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /team-codex \[--new\] \[--headless\]/)
    assert.equal((await run(t, ['--new', '--status'])).status, 1)
    r = await run(t, ['--bogus'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /usage: team-codex/)
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

test('team-codex --status：没有接收端时报 online=false 并退出 1；有共享接收端时报 threadId', async () => {
  const t = setup()
  let server
  try {
    let r = await run(t, ['--status'])
    assert.equal(r.status, 1, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), { online: false })
    server = await fakeReceiver(t.lock, { threadId: 'thread-1', shared: true })
    r = await run(t, ['--status'])
    assert.equal(r.status, 0, r.stderr)
    assert.deepEqual(JSON.parse(r.stdout), { threadId: 'thread-1', shared: true })
  } finally {
    server?.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('team-codex 连上已在跑的共享接收端：--headless 只报 threadId；不带参数用 daemon 的 socketPath 打开终端', async () => {
  const t = setup()
  let server
  try {
    server = await fakeReceiver(t.lock, { threadId: 'thread-2', shared: true })
    let r = await run(t, ['--headless'])
    assert.equal(r.status, 0, r.stderr)
    assert.match(r.stdout, /Feishu receiver thread thread-2/)
    assert.throws(() => readFileSync(join(t.root, 'resume-args.json')), /ENOENT/, '--headless 不开终端')
    r = await run(t, [])
    assert.equal(r.status, 7, '终端的退出码原样带出')
    assert.deepEqual(JSON.parse(readFileSync(join(t.root, 'resume-args.json'), 'utf8')), ['--remote', 'unix://' + t.socketPath, 'thread-2'])
  } finally {
    server?.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('--new attaches the terminal only to the newly created thread', async () => {
  const t = setup()
  let requests = 0
  const server = createServer(socket => {
    if (++requests === 1) return socket.end(JSON.stringify({ shared: true, threadId: 'old' }))
    socket.once('data', data => {
      assert.equal(data.toString(), 'N')
      socket.end(JSON.stringify({ shared: true, threadId: 'fresh', created: true }))
    })
  })
  try {
    await new Promise(ok => server.listen(t.lock, ok))
    const result = await run(t, ['--new'])
    assert.equal(result.status, 7, result.stderr)
    assert.equal(JSON.parse(readFileSync(join(t.root, 'resume-args.json'))).at(-1), 'fresh')
  } finally {
    server.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('--new refuses a legacy receiver and a pinned thread', async () => {
  const t = setup()
  const server = await fakeReceiver(t.lock, { shared: true, threadId: 'old' })
  try {
    assert.match((await run(t, ['--new', '--headless'])).stderr, /does not support/)
    t.cfg.codex.threadId = 'pinned'
    writeFileSync(join(t.root, '.feishu-channel', 'config.json'), JSON.stringify(t.cfg))
    assert.match((await run(t, ['--new'])).stderr, /fixed codex.threadId/)
    assert.equal(existsSync(join(t.root, 'resume-args.json')), false)
  } finally {
    server.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('team-codex：独立接收端占着这个机器人时不接管', async () => {
  const t = setup()
  let server
  try {
    server = await fakeReceiver(t.lock, { threadId: 'thread-3', shared: false })
    const r = await run(t, ['--headless'])
    assert.equal(r.status, 1)
    assert.match(r.stderr, /independent receiver owns this bot/)
  } finally {
    server?.close()
    rmSync(t.root, { recursive: true, force: true })
  }
})

test('install --codex：装出 team-codex（Windows 还有 team-codex.cmd），转发到 bin/team-codex.mjs，参数和退出码透传', () => {
  const t = setup()
  try {
    const dir = join(t.root, 'install dir')
    const r = spawnSync(process.execPath, [join(ROOT, 'bin', 'install.mjs'), '--codex', '--dir', dir], { env: t.env, encoding: 'utf8' })
    assert.equal(r.status, 0, r.stderr)
    const isWin = process.platform === 'win32'
    const name = isWin ? 'team-codex.cmd' : 'team-codex'
    assert.ok(readFileSync(join(dir, name), 'utf8').includes(TEAM_CODEX.replaceAll('\\', '/')))
    if (isWin) assert.ok(existsSync(join(dir, 'team-codex')), 'Git Bash 用的那份')
    const env = { ...t.env, PATH: `${dirname(process.execPath)}${delimiter}${t.env.PATH ?? t.env.Path}` }
    const call = args => isWin
      ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `""${join(dir, name)}" ${args}"`], { cwd: t.root, env, encoding: 'utf8', windowsVerbatimArguments: true })
      : spawnSync(join(dir, name), args.split(' '), { cwd: t.root, env, encoding: 'utf8' })
    let run = call('--help')
    assert.equal(run.status, 0, run.stderr)
    assert.match(run.stdout, /team-codex \[--new\] \[--headless\]/)
    run = call('--status')
    assert.equal(run.status, 1, '没有接收端')
    assert.deepEqual(JSON.parse(run.stdout), { online: false })
  } finally { rmSync(t.root, { recursive: true, force: true }) }
})

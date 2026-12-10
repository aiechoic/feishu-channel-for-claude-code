import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
async function until(fn, what, attempts = 300) {
  for (let i = 0; i < attempts; i++) { if (fn()) return; await sleep(50) }
  assert.fail(`timeout: ${what}`)
}
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { if (e.code === 'ESRCH') return false; throw e } }

async function withReceiver(crashTimes, body) {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-codex-restart-'))
  const cfgFile = join(dir, 'config.json')
  const cfg = { appId: 'cli_example', appSecret: 'test', allow: ['ou_ok'], stateDir: dir, statusChat: 'oc_group', sweepSec: 0, recallPollSec: 0, cardDebounceSec: 0.05, name: 'worker-x',
    codex: { command: process.execPath, args: [join(root, 'test/fake-codex-crash.mjs')], cwd: dir } }
  writeFileSync(cfgFile, JSON.stringify(cfg))
  writeFileSync(join(dir, 'messages.json'), '[]')
  writeFileSync(join(dir, 'cli_example-seen.txt'), 'om_old')
  const env = { ...process.env, FEISHU_CHANNEL_CONFIG: cfgFile, FEISHU_ADAPTER: join(root, 'test/fake-feishu.mjs'), FAKE: dir, FEISHU_TEST_PROCESS_DIR: dir,
    FAKE_CRASH_TIMES: String(crashTimes), FEISHU_CODEX_RESTART_BASE_MS: '50',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(join(root, 'test/owned-daemon.mjs')).href}` }
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : ''
  const owned = () => read('owned-processes.jsonl').trim().split('\n').filter(Boolean).map(JSON.parse)
  let out = ''
  const daemon = spawn(process.execPath, [join(root, 'src/daemon.mjs')], { env, stdio: 'ignore' })
  try {
    await until(() => read('cli_example.log').includes('全量补漏结束'), 'daemon')
    const receiver = spawn(process.execPath, [join(root, 'src/codex.mjs'), cfgFile], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    receiver.stdout.on('data', d => { out += d })
    receiver.stderr.on('data', d => { out += d })
    await body({ read, out: () => out, calls: () => read('codex.log').trim().split('\n').filter(Boolean).map(JSON.parse) })
  } catch (e) {
    console.error(out.slice(-3000), read('cli_example.log').slice(-2000))
    throw e
  } finally {
    const pids = [...new Set(owned().filter(r => r.pid && basename(r.script) !== 'fake-codex-crash.mjs').map(r => r.pid))]
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM') } catch {} }
    await until(() => pids.every(pid => !alive(pid)), 'cleanup')
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

test('Codex connection drops: exit code and stderr are logged, a new receiver resumes the same thread', async () => {
  await withReceiver(1, async ({ read, out, calls }) => {
    await until(() => out().includes('自动重连'), 'restart scheduled')
    assert.match(out(), /proxy exited \(code 3, signal -\); stderr tail:\nfatal: crash-test 1/)
    assert.match(out(), /0\.05 秒后自动重连（30 分钟内第 1 次）/)
    await until(() => calls().some(m => m.method === 'thread/resume'), 'resume')
    assert.equal(calls().find(m => m.method === 'thread/resume').params.threadId, 'thread_example')
    await until(() => (read('cli_example.log').match(/桥已连上/g) ?? []).length >= 2, 'second bridge hello')
    assert.equal(JSON.parse(read('cli_example-codex-restarts.json')).length, 1)
    assert.doesNotMatch(read('sent.txt'), /停止自动重连/)
  })
})

test('Codex connection keeps dropping: stops after 5 restarts in 30 minutes and reports to statusChat', async () => {
  await withReceiver(99, async ({ read, out }) => {
    await until(() => read('sent.txt').includes('已停止自动重连'), 'alert sent', 600)
    assert.match(read('sent.txt'), /oc_group/)
    assert.match(read('sent.txt'), /worker-x：Codex 连接 30 分钟内断了 6 次.*重开 team-codex.*code 3/s)
    assert.match(out(), /停止重连/)
    assert.equal(JSON.parse(read('cli_example-codex-restarts.json')).length, 5)
    await sleep(500)
    assert.equal(read('crash-count').length, 6, '停下之后不再起 Codex')
  })
})

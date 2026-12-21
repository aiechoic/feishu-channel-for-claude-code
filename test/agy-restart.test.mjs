import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
async function until(fn, what, attempts = 400) {
  for (let i = 0; i < attempts; i++) { if (fn()) return; await sleep(50) }
  assert.fail(`timeout: ${what}`)
}
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { if (e.code === 'ESRCH') return false; throw e } }

test('Antigravity connection keeps failing: stops after 5 restarts in 30 minutes and reports to statusChat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-agy-restart-'))
  const cfgFile = join(dir, 'config.json')
  const cfg = {
    appId: 'cli_agy_drop',
    appSecret: 'test',
    allow: ['ou_ok'],
    stateDir: dir,
    statusChat: 'oc_group',
    sweepSec: 0,
    recallPollSec: 0,
    cardDebounceSec: 0.05,
    name: 'leader-agy',
    agy: { address: '127.0.0.1:1', csrfToken: 'tok', cwd: dir },
  }
  writeFileSync(cfgFile, JSON.stringify(cfg))
  writeFileSync(join(dir, 'messages.json'), '[]')
  writeFileSync(join(dir, 'cli_agy_drop-seen.txt'), 'om_old')
  const env = {
    ...process.env,
    FEISHU_CHANNEL_CONFIG: cfgFile,
    FEISHU_ADAPTER: join(root, 'test/fake-feishu.mjs'),
    FAKE: dir,
    FEISHU_TEST_PROCESS_DIR: dir,
    FEISHU_AGY_RESTART_BASE_MS: '40',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(join(root, 'test/owned-daemon.mjs')).href}`,
  }
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : ''
  const owned = () => read('owned-processes.jsonl').trim().split('\n').filter(Boolean).map(JSON.parse)
  let out = ''
  const daemon = spawn(process.execPath, [join(root, 'src/daemon.mjs')], { env, stdio: 'ignore' })
  try {
    await until(() => read('cli_agy_drop.log').includes('全量补漏结束'), 'daemon')
    const receiver = spawn(process.execPath, [join(root, 'src/agy.mjs'), cfgFile], { env, stdio: ['ignore', 'pipe', 'pipe'] })
    receiver.stdout.on('data', d => { out += d })
    receiver.stderr.on('data', d => { out += d })
    await until(() => read('sent.txt').includes('已停止自动重连'), 'alert sent')
    assert.match(read('sent.txt'), /oc_group/)
    assert.match(read('sent.txt'), /leader-agy：Antigravity 连接 30 分钟内断了 6 次.*重开 team-agy/s)
    assert.equal(JSON.parse(read('cli_agy_drop-agy-restarts.json')).length, 5)
  } catch (e) {
    console.error(out.slice(-3000), read('cli_agy_drop.log').slice(-2000))
    throw e
  } finally {
    const pids = [...new Set(owned().filter(r => r.pid).map(r => r.pid))]
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM') } catch {} }
    await until(() => pids.every(pid => !alive(pid)), 'cleanup')
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

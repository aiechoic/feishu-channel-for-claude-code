import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CodexRpc } from '../src/codex-rpc.mjs'

test('proxy is WebSocket framed over stdio; correlated replies and RPC errors work', async () => {
  const rpc = new CodexRpc(process.execPath, ['test/fake-codex-proxy.mjs', 'proxy'])
  try {
    await rpc.initialize()
    const results = await Promise.all([rpc.request('one', { n: 1 }), rpc.request('two', { n: 2 })])
    assert.deepEqual(results, [{ method: 'one', params: { n: 1 } }, { method: 'two', params: { n: 2 } }])
    await assert.rejects(rpc.request('error', {}), /expected failure/)
  } finally { rpc.close() }
})

test('proxy exit is reported once with exit code, signal and stderr tail', async () => {
  for (const mode of [['proxy'], []]) {
    const rpc = new CodexRpc(process.execPath, ['-e', "process.stderr.write('x'.repeat(5000) + '\\nfatal: upstream gone\\n'); setTimeout(() => process.exit(3), 50)", ...mode])
    const errors = []
    rpc.on('disconnect', e => errors.push(e))
    await new Promise(ok => rpc.once('disconnect', ok))
    await new Promise(ok => setTimeout(ok, 1200))
    assert.equal(errors.length, 1, `${mode} 只报一次`)
    assert.match(errors[0].message, /proxy exited \(code 3, signal -\); stderr tail:\n[\s\S]*fatal: upstream gone$/)
    assert.ok(errors[0].message.length < 4200, 'stderr 只留尾巴')
    await assert.rejects(rpc.request('after', {}), /proxy exited/, '断了之后的请求立即失败')
    rpc.close()
  }
})

import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { AgyRpc, discoverLanguageServer, normalizeFolderPath, uriToNormalizedPath } from '../src/agy-rpc.mjs'
import { AgySession, deliveryKey, filterBatchRemaining, stepToolName } from '../src/agy-session.mjs'
import { startFakeAgyServer } from './fake-agy-server.mjs'

const message = (content = 'one', id = 'om_example') => ({ pushId: 'p1', content, meta: { chat_id: 'oc_example', message_id: id } })

test('discoverLanguageServer: hub_*.json filters dead PIDs, prefers hub subclientType', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-discover-'))
  try {
    const daemonDir = join(dir, 'antigravity', 'daemon')
    mkdirSync(daemonDir, { recursive: true })
    writeFileSync(join(daemonDir, 'hub_11111.json'), JSON.stringify({ pid: 1001, httpPort: 11111, csrfToken: 'dead', subclientType: 'hub' }))
    writeFileSync(join(daemonDir, 'hub_22222.json'), JSON.stringify({ pid: 1002, httpPort: 22222, csrfToken: 'cli-tok', subclientType: 'cli' }))
    writeFileSync(join(daemonDir, 'hub_33333.json'), JSON.stringify({ pid: 1003, httpPort: 33333, csrfToken: 'hub-tok', subclientType: 'hub' }))
    const found = discoverLanguageServer({
      env: { ANTIGRAVITY_GEMINI_DIR: dir },
      procImpl: { start: pid => (pid === 1001 ? null : String(pid)) },
    })
    assert.equal(found.address, '127.0.0.1:33333')
    assert.equal(found.csrfToken, 'hub-tok')
    assert.equal(found.pid, 1003)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveProjectId matches encoded Windows and POSIX file:// URIs', async () => {
  const fake = await startFakeAgyServer({
    projects: [
      { id: 'proj_parent', projectResources: { resources: [{ gitFolder: { folderUri: 'file:///c%3A/Users/zp/WebProjects' } }] } },
      { id: 'proj_leader', projectResources: { resources: [{ gitFolder: { folderUri: 'file:///c%3A/Users/zp/WebProjects/quad-leader' } }] } },
      { id: 'proj_agy_leader', projectResources: { resources: [{ folderUri: 'file:///c%3A/Users/zp/WebProjects/agy-leader' }] } },
    ],
  })
  const rpc = new AgyRpc({ address: fake.address, csrfToken: fake.csrfToken })
  try {
    assert.equal(uriToNormalizedPath('file:///c%3A/Users/zp/WebProjects/quad-leader', 'win32'), 'c:/users/zp/webprojects/quad-leader')
    assert.equal(normalizeFolderPath('/root/quad-workspace/', 'linux'), '/root/quad-workspace')
    const id = await rpc.resolveProjectId('C:\\Users\\zp\\WebProjects\\quad-leader\\quad', 'win32')
    assert.equal(id, 'proj_leader')
    const plainId = await rpc.resolveProjectId('C:\\Users\\zp\\WebProjects\\agy-leader', 'win32')
    assert.equal(plainId, 'proj_agy_leader')
  } finally {
    rpc.close()
    await fake.close()
  }
})

test('AgySession: idle delivery, busy NEXT_INVOCATION steer, history deduplication, stop barrier and approval mapping', async () => {
  const m1 = message('first')
  const fake = await startFakeAgyServer({ existingDeliveryKey: deliveryKey(message('already-there', 'om_existing')) })
  const rpc = new AgyRpc({ address: fake.address, csrfToken: fake.csrfToken })
  const s = new AgySession(rpc, 'conv_existing')
  const hooks = [], approvals = []
  s.on('hook', h => hooks.push(h))
  s.on('approval', w => approvals.push(w))
  s.attach('conv_existing')
  try {
    // 已在轨迹历史中的消息直接确认，不重发 SendUserCascadeMessage
    await s.accept(message('already-there', 'om_existing'))
    assert.equal(fake.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 0)

    // 闲时发送：不带 NEXT_INVOCATION
    await s.accept(m1)
    const firstSend = fake.calls.find(c => c.method === 'SendUserCascadeMessage')
    assert.equal(firstSend.params.deliveryStrategy, undefined)
    assert.match(firstSend.params.items[0].text, new RegExp(`\\[feishu-delivery:${deliveryKey(m1)}\\]`))

    // 重复投递去重
    await s.accept({ ...m1, pushId: 'retry' })
    assert.equal(fake.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 1)

    // 忙时发送（新 message_id）：带 MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION + continueExecution
    await s.accept(message('busy follow-up', 'om_followup'))
    const secondSend = fake.calls.filter(c => c.method === 'SendUserCascadeMessage')[1]
    assert.equal(secondSend.params.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION')
    assert.equal(secondSend.params.continueExecution, true)

    // 停止屏障：CancelCascadeInvocation 后解除
    const stopPromise = s.interrupt()
    await stopPromise
    assert.ok(fake.calls.some(c => c.method === 'CancelCascadeInvocation'))
    assert.equal(s.running, false)
    assert.equal(s.stopped, false)

    // 工具与审批状态映射
    assert.equal(stepToolName('CORTEX_STEP_TYPE_RUN_COMMAND'), 'run_command')
    assert.equal(stepToolName('CORTEX_STEP_TYPE_PLANNER_RESPONSE'), '')
    s.onUpdate({
      conversationId: 'conv_existing',
      status: 'CASCADE_RUN_STATUS_RUNNING',
      mainTrajectoryUpdate: {
        stepsUpdate: {
          indices: [10],
          steps: [{ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_WAITING', requestedInteraction: { permission: {} } }],
        },
      },
    })
    s.onUpdate({
      conversationId: 'conv_existing',
      mainTrajectoryUpdate: {
        stepsUpdate: {
          indices: [10],
          steps: [{ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE' }],
        },
      },
    })
    s.onUpdate({ conversationId: 'conv_existing', status: 'CASCADE_RUN_STATUS_IDLE' })
    assert.deepEqual(approvals, [true, false])
    assert.ok(hooks.some(h => h.event === 'PreToolUse' && h.tool === 'run_command'))
    assert.ok(hooks.some(h => h.event === 'PostToolUse' && h.tool === 'run_command'))
  } finally {
    s.detach()
    rpc.close()
    await fake.close()
  }
})

test('setup --agy emits isolated agy.mcp_config.json with tools-only mode and eager reply', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy setup '))
  try {
    const cfgFile = join(dir, 'config.json')
    const r = spawnSync(process.execPath, ['bin/setup.mjs', '--agy', cfgFile], {
      cwd: new URL('..', import.meta.url),
      encoding: 'utf8',
    })
    assert.equal(r.status, 0, r.stderr)
    const mcp = JSON.parse(readFileSync(join(dir, 'agy.mcp_config.json'), 'utf8'))
    assert.equal(mcp.mcpServers.feishu.env.FEISHU_CODEX_TOOLS_ONLY, '1')
    assert.equal(mcp.mcpServers.feishu.env.FEISHU_CHANNEL_CONFIG, cfgFile)
    assert.deepEqual(mcp.mcpServers.feishu.tools, { reply: { eager: true } })
    assert.match(r.stdout, /agy\.mjs/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('并发停止竞态：投递尚在查询历史轨迹时收到 interrupt，不会提前清掉停止屏障、不发出 SendUserCascadeMessage', async () => {
  const fake = await startFakeAgyServer()
  const rpc = new AgyRpc({ address: fake.address, csrfToken: fake.csrfToken })
  const origSteps = rpc.getTrajectorySteps.bind(rpc)
  let releaseSteps
  let blockOnce = true
  const stepsBlocked = new Promise(ok => {
    rpc.getTrajectorySteps = async (...a) => {
      if (blockOnce) {
        blockOnce = false
        ok()
        await new Promise(r => { releaseSteps = r })
      }
      return origSteps(...a)
    }
  })
  const s = new AgySession(rpc, 'conv_existing')
  try {
    const accepting = s.accept(message('should be aborted'))
    await stepsBlocked
    // 此时会话尚未 running，收到远程「停」
    await s.interrupt()
    releaseSteps()
    const res = await accepting
    assert.equal(res.aborted, true, '在途投递被并发停止作废')
    assert.equal(fake.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 0, '不向会话发送已停止的任务')
    assert.equal(s.stopped, false, '在途投递收尾后自动解除停止屏障，不卡死后续新消息')

    // 下一条新指令可正常送达
    const next = await s.accept(message('fresh task', 'om_fresh'))
    assert.equal(next.aborted, false)
    assert.equal(fake.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 1)
  } finally {
    s.detach()
    rpc.close()
    await fake.close()
  }
})

test('逐条 message_id 去重：A,B,C 已落地但未 ack，断线后收到 A,B,C,D 合并批次时只投递 D', async () => {
  const fake = await startFakeAgyServer()
  const rpc = new AgyRpc({ address: fake.address, csrfToken: fake.csrfToken })
  const s1 = new AgySession(rpc, 'conv_existing')
  try {
    const batch1 = {
      pushId: 'p1',
      content: '[om_a u 10:00]\nalpha\n\n[om_b u 10:01]\nbeta\n\n[om_c u 10:02]\ngamma',
      meta: { chat_id: 'oc_g', message_id: 'om_a,om_b,om_c', merged: '3' },
    }
    await s1.accept(batch1)
    assert.equal(fake.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 1)

    // 模拟接收端重启且本地状态丢失，daemon 合并了新消息 om_d 重新推来 A,B,C,D
    const s2 = new AgySession(rpc, 'conv_existing')
    const batch2 = {
      pushId: 'p2',
      parts: ['alpha','beta','gamma','delta'].map((content,i) => ({id:'om_'+'abcd'[i],content})),
      content: '[om_a u 10:00]\nalpha\n\n[om_b u 10:01]\nbeta\n\n[om_c u 10:02]\ngamma\n\n[om_d u 10:03]\ndelta',
      meta: { chat_id: 'oc_g', message_id: 'om_a,om_b,om_c,om_d', merged: '4' },
    }
    const filtered = filterBatchRemaining(batch2, new Set(['om_a', 'om_b', 'om_c']))
    assert.equal(filtered.meta.message_id, 'om_d')
    assert.doesNotMatch(filtered.content, /alpha|beta|gamma/)
    assert.match(filtered.content, /delta/)

    await s2.accept(batch2)
    const sends = fake.calls.filter(c => c.method === 'SendUserCascadeMessage')
    assert.equal(sends.length, 2)
    assert.doesNotMatch(sends[1].params.items[0].text, /om_a|alpha|beta|gamma/, '前三条不再重复投递')
    assert.match(sends[1].params.items[0].text, /om_d[\s\S]*delta/, '只投递新增的第四条')
  } finally {
    s1.detach()
    rpc.close()
    await fake.close()
  }
})

for (const mode of ['truncated', 'stalled']) test('postmerge RPC ' + mode + ' response settles and disconnects once', async () => {
  const { createServer } = await import('node:http')
  const server = createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'Content-Length': 300 })
    res.write('{"id":')
    if (mode === 'truncated') setImmediate(() => res.destroy())
  })
  await new Promise(ok => server.listen(0, '127.0.0.1', ok))
  const rpc = new AgyRpc({ address: '127.0.0.1:' + server.address().port, csrfToken: 'test' })
  let disconnects = 0, timer
  rpc.on('disconnect', () => disconnects++)
  try {
    const result = await Promise.race([
      rpc.postJson('/partial', {}, { timeoutMs: 200 }).catch(e => e.message),
      new Promise(ok => { timer = setTimeout(() => ok('pending'), 800) }),
    ])
    assert.match(result, /delivery uncertain/)
    await new Promise(ok => setImmediate(ok))
    assert.equal(disconnects, 1)
    await assert.rejects(rpc.postJson('/failed'), /delivery uncertain/)
  } finally {
    clearTimeout(timer)
    server.closeAllConnections()
    server.close()
  }
})

test('postmerge dedup key, history, whole ID batch and busy approval', async () => {
  const m = { ...message('again'), meta: { chat_id: 'oc_example', message_id: 'om_a,om_b', merged: '2' } }
  const fake = await startFakeAgyServer({ existingDeliveryKey: deliveryKey(m) })
  const rpc = new AgyRpc(fake)
  const s = new AgySession(rpc, 'conv_existing')
  try {
    for (const input of [m, m, { ...m, content: 'changed wrapper' }]) {
      const result = await s.accept(input)
      assert.equal(s.deliveryHook(false, result)?.event, 'Stop')
      assert.equal(s.running, false)
    }
    s.running = true
    s.activeTools.set(7, 'run_command')
    s.waitingApproval = true
    assert.equal(s.deliveryHook(true, await s.accept(m)), null)
    assert.equal(s.activeTools.get(7), 'run_command')
    assert.equal(s.waitingApproval, true)
    assert.ok(!fake.calls.some(c => c.method === 'SendUserCascadeMessage'))
  } finally { rpc.close(); await fake.close() }
})

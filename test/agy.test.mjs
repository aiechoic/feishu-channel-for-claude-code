import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { AgyRpc, discoverLanguageServer, normalizeFolderPath, uriToNormalizedPath } from '../src/agy-rpc.mjs'
import { AgySession, deliveryKey, stepToolName } from '../src/agy-session.mjs'
import { startFakeAgyServer } from './fake-agy-server.mjs'

const message = (content = 'one') => ({ pushId: 'p1', content, meta: { chat_id: 'oc_example', message_id: 'om_example' } })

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
    ],
  })
  const rpc = new AgyRpc({ address: fake.address, csrfToken: fake.csrfToken })
  try {
    assert.equal(uriToNormalizedPath('file:///c%3A/Users/zp/WebProjects/quad-leader', 'win32'), 'c:/users/zp/webprojects/quad-leader')
    assert.equal(normalizeFolderPath('/root/quad-workspace/', 'linux'), '/root/quad-workspace')
    const id = await rpc.resolveProjectId('C:\\Users\\zp\\WebProjects\\quad-leader\\quad', 'win32')
    assert.equal(id, 'proj_leader')
  } finally {
    rpc.close()
    await fake.close()
  }
})

test('AgySession: idle delivery, busy NEXT_INVOCATION steer, history deduplication, stop barrier and approval mapping', async () => {
  const m1 = message('first')
  const fake = await startFakeAgyServer({ existingDeliveryKey: deliveryKey(message('already-there')) })
  const rpc = new AgyRpc({ address: fake.address, csrfToken: fake.csrfToken })
  const s = new AgySession(rpc, 'conv_existing')
  const hooks = [], approvals = []
  s.on('hook', h => hooks.push(h))
  s.on('approval', w => approvals.push(w))
  s.attach('conv_existing')
  try {
    // 已在轨迹历史中的消息直接确认，不重发 SendUserCascadeMessage
    await s.accept(message('already-there'))
    assert.equal(fake.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 0)

    // 闲时发送：不带 NEXT_INVOCATION
    await s.accept(m1)
    const firstSend = fake.calls.find(c => c.method === 'SendUserCascadeMessage')
    assert.equal(firstSend.params.deliveryStrategy, undefined)
    assert.match(firstSend.params.items[0].text, new RegExp(`\\[feishu-delivery:${deliveryKey(m1)}\\]`))

    // 重复投递去重
    await s.accept({ ...m1, pushId: 'retry' })
    assert.equal(fake.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 1)

    // 忙时发送：带 MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION + continueExecution
    await s.accept(message('busy follow-up'))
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

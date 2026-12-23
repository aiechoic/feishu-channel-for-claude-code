import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { connect } from 'node:net'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { paths } from '../src/common.mjs'
import { startFakeAgyServer } from './fake-agy-server.mjs'

const root = dirname(dirname(fileURLToPath(import.meta.url)))

async function until(fn, attempts = 250) {
  for (let i = 0; i < attempts; i++) { if (fn()) return; await sleep(50) }
  assert.fail('agy integration timeout')
}

test('Antigravity receiver + real daemon + tools-only MCP: whitelist, busy NEXT_INVOCATION, stop, recall, schedule, approval, resume, drop reconnect and takeover', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-agy-'))
  const folderUri = pathToFileURL(dir).href
  const fakeAgy = await startFakeAgyServer({
    projects: [{ id: 'proj_agy_test', projectResources: { resources: [{ gitFolder: { folderUri } }] } }],
  })
  const cfgFile = join(dir, 'config.json')
  const cfg = {
    appId: 'cli_agy_ex',
    appSecret: 'test',
    allow: ['ou_ok'],
    stateDir: dir,
    statusChat: 'oc_group',
    sweepSec: 0,
    recallPollSec: 0,
    scheduleTickSec: 0.05,
    cardDebounceSec: 0.05,
    name: 'leader-agy',
    agy: { address: fakeAgy.address, csrfToken: fakeAgy.csrfToken, cwd: dir, model: 'pro' },
  }
  writeFileSync(cfgFile, JSON.stringify(cfg))
  writeFileSync(join(dir, 'messages.json'), '[]')
  writeFileSync(join(dir, 'cli_agy_ex-seen.txt'), 'om_old')
  const env = {
    ...process.env,
    FEISHU_CHANNEL_CONFIG: cfgFile,
    FEISHU_ADAPTER: join(root, 'test/fake-feishu.mjs'),
    FAKE: dir,
    FEISHU_TEST_PROCESS_DIR: dir,
    FEISHU_AGY_RESTART_BASE_MS: '80',
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(join(root, 'test/owned-daemon.mjs')).href}`,
  }
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : ''
  const owned = () => read('owned-processes.jsonl').trim().split('\n').filter(Boolean).map(JSON.parse)
  const alive = pid => {
    try { process.kill(pid, 0); return true } catch (error) { if (error.code === 'ESRCH') return false; throw error }
  }
  async function stop(child) {
    if (!child || child.exitCode !== null || child.signalCode !== null) return
    const exit = new Promise(ok => child.once('exit', ok))
    child.kill('SIGTERM')
    const fallback = setTimeout(() => child.kill('SIGKILL'), 2000)
    try { await exit } finally { clearTimeout(fallback) }
  }

  const messages = []
  function add(id, content, sender = 'ou_ok') {
    messages.push({ chat_id: 'oc_group', message_id: id, content, msg_type: 'text', sender: { id: sender, sender_type: 'user' } })
    writeFileSync(join(dir, 'messages.json'), JSON.stringify(messages))
    writeFileSync(join(dir, 'fire'), 'oc_group')
  }

  let receiver, client, daemon
  const start = () => spawn(process.execPath, [join(root, 'src/agy.mjs'), cfgFile], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  try {
    daemon = spawn(process.execPath, [join(root, 'src/daemon.mjs')], { env, stdio: 'ignore', windowsHide: true })
    await until(() => read('cli_agy_ex.log').includes('全量补漏结束'))
    add('om_a1', 'one')
    add('om_a2', 'two')
    add('om_a3', 'three')
    await until(() => (read('cli_agy_ex.log').match(/入队/g) ?? []).length >= 3)

    receiver = start()
    await until(() => read('cli_agy_ex.log').includes('桥已连上'))

    const createCall = fakeAgy.calls.find(c => c.method === 'CreateConversation')
    assert.ok(createCall, '首次启动创建 Antigravity 会话')
    assert.equal(createCall.params.projectId, 'proj_agy_test')
    assert.equal(createCall.params.title, '飞书 · leader-agy')
    assert.equal(createCall.params.model, 'pro')

    // 1. 闲时合并送达
    await until(() => fakeAgy.calls.some(c => c.method === 'SendUserCascadeMessage'))
    const firstSend = fakeAgy.calls.find(c => c.method === 'SendUserCascadeMessage')
    assert.match(firstSend.params.items[0].text, /om_a1,om_a2,om_a3/)
    assert.equal(firstSend.params.deliveryStrategy, undefined)

    // 2. 忙时跟进（NEXT_INVOCATION）与工具生命周期上报
    add('om_b', 'busy addition')
    await until(() => fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage').length >= 2)
    const busySend = fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage')[1]
    assert.equal(busySend.params.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION')
    await until(() => read('cli_agy_ex.log').includes('hook PreToolUse run_command'))
    await until(() => read('cli_agy_ex.log').includes('标闲：Stop'))

    const transport = new StdioClientTransport({ command: process.execPath, args: [join(root, 'src/bridge.mjs')], env: { ...env, FEISHU_CODEX_TOOLS_ONLY: '1' } })
    client = new Client({ name: 'test-agy', version: '1' })
    await client.connect(transport)

    // 3. 非白名单消息过滤 & MCP reply
    add('om_bad', 'ignored', 'ou_bad')
    const countBefore = fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage').length
    await sleep(150)
    assert.equal(fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage').length, countBefore)

    const reply = await client.callTool({ name: 'reply', arguments: { chat_id: 'oc_group', text: 'agy reply test' } })
    assert.ok(!reply.isError)
    assert.match(read('sent.txt'), /agy reply test/)

    // 4. 远程「停」取消当前轮次
    const state = () => JSON.parse(read('cli_agy_ex-state.json'))
    fakeAgy.behavior.holdTurn = true
    add('om_work', 'long work')
    await until(() => fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage').length === countBefore + 1)
    add('om_stop', '停')
    await until(() => fakeAgy.calls.some(c => c.method === 'CancelCascadeInvocation'))
    await until(() => read('sent.txt').includes('已停'))

    // 5. 撤回打断处理中的轮次
    add('om_c', 'after stop')
    await until(() => fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage').length === countBefore + 2)
    await until(() => state().active.includes('om_c'))
    writeFileSync(join(dir, 'recall'), 'om_c')
    fakeAgy.behavior.holdTurn = false
    await until(() => read('cli_agy_ex.log').includes('处理中撤回 om_c'))
    await until(() => fakeAgy.calls.filter(c => c.method === 'CancelCascadeInvocation').length >= 2)
    await until(() => !state().busy && !state().queue.length)

    // 另一种交错：IDE 已落历史，响应仍被卡住，daemon 先撤回。
    let release
    const barrier = new Promise(ok => { release = ok })
    let atReply = false
    fakeAgy.behavior.holdTurn = true
    fakeAgy.behavior.beforeReply = () => { atReply = true; return barrier }
    add('om_preack', 'recall before ack')
    await until(() => atReply)
    assert.ok(!state().active.includes('om_preack'))
    writeFileSync(join(dir, 'recall'), 'om_preack')
    await until(() => read('cli_agy_ex.log').includes('送出在途中撤回 om_preack'))
    fakeAgy.behavior.holdTurn = false
    release()
    await until(() => fakeAgy.calls.filter(c => c.method === 'CancelCascadeInvocation').length === 3)
    await until(() => !state().busy && !state().queue.length)
    console.log('撤回时序 ACK后 active → 撤回 → cancel 2；ACK前 写历史 → 撤回 → 放行响应 → cancel 3')

    // 旧断言假定撤回总会增加取消次数。若轮次在查询时已自然结束，不应空取消。
    fakeAgy.behavior.holdTurn = true
    delete fakeAgy.behavior.beforeReply
    add('om_finished', 'ends while cancellation checks state')
    await until(() => state().active.includes('om_finished'))
    fakeAgy.behavior.holdTurn = false
    fakeAgy.behavior.finishOnRead = true
    writeFileSync(join(dir, 'recall'), 'om_finished')
    await until(() => read('cli_agy_ex.log').includes('处理中撤回 om_finished'))
    await until(() => !fakeAgy.behavior.finishOnRead && !state().busy && !state().queue.length)
    assert.equal(fakeAgy.calls.filter(c => c.method === 'CancelCascadeInvocation').length, 3)
    console.log('撤回时序 ACK后 active → 撤回 → GetConversation 已 IDLE → 不增加取消次数')

    // 6. 定时唤醒
    const schedule = await client.callTool({ name: 'schedule_add', arguments: { kind: 'once', at: new Date(Date.now() + 800).toISOString(), text: 'agy scheduled wake' } })
    assert.ok(!schedule.isError)
    await until(() => fakeAgy.calls.some(c => c.method === 'SendUserCascadeMessage' && JSON.stringify(c.params).includes('agy scheduled wake')))
    await until(() => !state().busy && !state().queue.length)

    // 7. 等审批映射到状态卡片
    add('om_approval', '这步要审批')
    await until(() => read('cli_agy_ex.log').includes('等审批：'))
    await until(() => read('card.txt').includes('等审批'))
    await until(() => read('cli_agy_ex.log').includes('审批已处理'))
    await until(() => !state().busy && !state().queue.length)

    // daemon 先收「停」，不论查历史是否跨过轮询周期，都不能发旧任务。
    const callsOf = method => fakeAgy.calls.filter(c=>c.method===method)
    const stops = () => (read('sent.txt').match(/已停，/g) ?? []).length
    for (const ms of [240, 750]) {
      const history = callsOf('GetCascadeTrajectorySteps').length
      const confirmations = stops()
      fakeAgy.behavior.GetCascadeTrajectorySteps = ms
      add('om_block'+ms,'blocked '+ms)
      await until(()=>callsOf('GetCascadeTrajectorySteps').length > history)
      add('om_stop'+ms,'停')
      await until(()=>stops()>confirmations)
      await sleep(ms+150)
      assert.ok(!callsOf('SendUserCascadeMessage').some(c=>JSON.stringify(c.params).includes('om_block'+ms)))
      fakeAgy.behavior.GetCascadeTrajectorySteps = 0
      add('om_fresh'+ms,'fresh '+ms)
      await until(()=>callsOf('SendUserCascadeMessage').some(c=>JSON.stringify(c.params).includes('om_fresh'+ms)))
      await until(()=>!JSON.parse(read('cli_agy_ex-state.json')).busy)
    }
    const confirmations = stops()
    const cancellations = callsOf('CancelCascadeInvocation').length
    fakeAgy.behavior.SendUserCascadeMessage = 400
    add('om_flying','in flight')
    await until(()=>callsOf('SendUserCascadeMessage').some(c=>JSON.stringify(c.params).includes('om_flying')))
    add('om_flight_stop','停')
    await sleep(140)
    assert.equal(stops(),confirmations)
    await until(()=>stops()>confirmations)
    assert.equal(callsOf('CancelCascadeInvocation').length,cancellations+1)
    fakeAgy.behavior.SendUserCascadeMessage = 0
    fakeAgy.behavior.keepRunning = true
    const beforeFailure = stops()
    add('om_nocancel','cannot cancel')
    await until(()=>callsOf('SendUserCascadeMessage').some(c=>JSON.stringify(c.params).includes('om_nocancel')))
    add('om_refused_stop','停')
    await until(()=>read('sent.txt').includes('未能确认会话停止'))
    assert.equal(stops(),beforeFailure)
    fakeAgy.behavior.keepRunning = false
    await until(()=>!JSON.parse(read('cli_agy_ex-state.json')).busy)

    // 8. 接收端重启复用同一 conversationId，流断开自动重连
    await stop(receiver)
    const createCount = fakeAgy.calls.filter(c => c.method === 'CreateConversation').length
    receiver = start()
    await until(() => (read('cli_agy_ex.log').match(/桥已连上/g) ?? []).length >= 2)
    assert.equal(fakeAgy.calls.filter(c => c.method === 'CreateConversation').length, createCount, '重连复用已保存的 conversationId，不新建会话')

    fakeAgy.dropStreams()
    await until(() => (read('cli_agy_ex.log').match(/桥已连上/g) ?? []).length >= 3)
    assert.equal(JSON.parse(read('cli_agy_ex-agy-restarts.json')).length, 1)

    // 模拟 IDE 已经写入历史、尚未 ACK 就断线，重连只能确认原批，不能重投。
    const original = JSON.parse(read('cli_agy_ex-agy.json')).conversationId
    const sends = id => callsOf('SendUserCascadeMessage').filter(c => c.params.items[0].text.includes(id))
    const submits = () => read('cli_agy_ex.log').split('hook UserPromptSubmit').length
    const before = submits()
    fakeAgy.behavior.truncateNext = true
    add('om_partial', 'saved before disconnect')
    await until(() => sends('om_partial').length === 1)
    await until(() => state().delivered.om_partial && !state().busy && !state().active.length)
    assert.equal(JSON.parse(read('cli_agy_ex-agy.json')).conversationId, original)
    assert.equal(JSON.parse(read('cli_agy_ex-agy-restarts.json')).length, 2)
    assert.equal(submits(), before)
    add('om_next', 'after recovery')
    await until(() => state().delivered.om_next && !state().busy)
    assert.equal(sends('om_partial').length, 1)
    assert.equal(sends('om_next').length, 1)
    assert.equal(sends('om_next')[0].params.deliveryStrategy, undefined)

    // 9. 被另一会话（如 Codex / Claude）接管时自动退出不互抢
    const other = connect(paths(cfg).sock)
    other.on('error', () => {})
    await new Promise(ok => other.once('connect', ok))
    other.write(`${JSON.stringify({ t: 'hello', claudePid: 515151, bridgePid: 515152 })}\n`)
    await until(() => read('cli_agy_ex.log').includes('桥已连上：claude 515151'))
    other.destroy()
  } catch (error) {
    console.error(read('cli_agy_ex.log').slice(-4000))
    throw error
  } finally {
    try { await client?.close() } finally {
      await stop(receiver)
      await stop(daemon)
      await fakeAgy.close()
      const pids = [...new Set(owned().filter(r => r.pid).map(r => r.pid))]
      for (const pid of pids) { try { process.kill(pid, 'SIGTERM') } catch {} }
      await until(() => pids.every(pid => !alive(pid)))
      assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep) && basename(dir).startsWith('feishu-agy-'))
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
    }
  }
})

test('跨工作区保护与守护进程自愈：恢复会话所属 projectId 不匹配时拒绝投递并报警退出；daemon 断连后自动重拉 supervise', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'feishu-agy-guard-'))
  const folderUri = pathToFileURL(dir).href
  const projects = [{ id: 'proj_expected', projectResources: { resources: [{ gitFolder: { folderUri } }] } }]
  const fakeAgy = await startFakeAgyServer({ projects })
  // 预置一个属于 wrong_workspace 的历史会话，并写进 saved session 文件
  fakeAgy.conversations.set('conv_wrong', {
    id: 'conv_wrong',
    projectId: 'wrong_workspace',
    title: 'Wrong Workspace Conv',
    model: 'pro',
    runState: 'RUN_STATE_IDLE',
    steps: [],
    timers: [],
  })
  const cfgFile = join(dir, 'config.json')
  const cfg = {
    appId: 'cli_agy_guard',
    appSecret: 'test',
    allow: ['ou_ok'],
    stateDir: dir,
    statusChat: 'oc_group',
    sweepSec: 0,
    recallPollSec: 0,
    cardDebounceSec: 0.05,
    name: 'leader-guard',
    agy: { address: fakeAgy.address, csrfToken: fakeAgy.csrfToken, cwd: dir },
  }
  writeFileSync(cfgFile, JSON.stringify(cfg))
  writeFileSync(join(dir, 'messages.json'), JSON.stringify([
    { chat_id: 'oc_group', message_id: 'om_leak', content: 'do not leak to wrong project', msg_type: 'text', sender: { id: 'ou_ok', sender_type: 'user' } },
  ]))
  writeFileSync(join(dir, 'cli_agy_guard-seen.txt'), 'om_old')
  writeFileSync(join(dir, 'cli_agy_guard-agy.json'), JSON.stringify({ conversationId: 'conv_wrong', accepted: [] }))

  const env = {
    ...process.env,
    FEISHU_CHANNEL_CONFIG: cfgFile,
    FEISHU_ADAPTER: join(root, 'test/fake-feishu.mjs'),
    FAKE: dir,
    FEISHU_TEST_PROCESS_DIR: dir,
    NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import=${pathToFileURL(join(root, 'test/owned-daemon.mjs')).href}`,
  }
  const read = name => existsSync(join(dir, name)) ? readFileSync(join(dir, name), 'utf8') : ''
  const owned = () => read('owned-processes.jsonl').trim().split('\n').filter(Boolean).map(JSON.parse)
  const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { if (e.code === 'ESRCH') return false; throw e } }

  let daemon, receiver
  try {
    daemon = spawn(process.execPath, [join(root, 'src/daemon.mjs')], { env, stdio: 'ignore', windowsHide: true })
    await until(() => read('cli_agy_guard.log').includes('入队 om_leak'))

    // 1. 启动指向错误 projectId 历史会话的 receiver：必须退出码 2、发告警、且绝不投递消息
    const badReceiver = spawn(process.execPath, [join(root, 'src/agy.mjs'), cfgFile], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    const badCode = await new Promise(ok => badReceiver.once('exit', ok))
    assert.equal(badCode, 2, '项目归属不匹配时立即以退出码 2 终止，不进入重连循环也不投递')
    assert.equal(fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 0, '0 条消息投递到错误工作区')
    assert.match(read('sent.txt'), /所属项目不匹配.*proj_expected.*wrong_workspace/)

    const project = projects.pop()
    receiver = spawn(process.execPath, [join(root,'src/agy.mjs'),cfgFile], {env,stdio:'ignore',windowsHide:true})
    await until(() => receiver.exitCode !== null || fakeAgy.calls.some(c => c.method === 'SendUserCascadeMessage'))
    assert.equal(fakeAgy.calls.filter(c => c.method === 'SendUserCascadeMessage').length,0,'empty project list must not leak')
    assert.equal(receiver.exitCode,2)
    assert.match(read('sent.txt'),/无法确认项目/)
    projects.push(project)

    // 2. 清掉错误历史后启动正常 receiver，随后杀掉 daemon，验证 receiver 在断连重拨时再次拉起 supervise（次数 > 1）且 daemonConnected 反映真实断连
    rmSync(join(dir, 'cli_agy_guard-agy.json'), { force: true })
    fakeAgy.behavior.wrongProject = true
    receiver = spawn(process.execPath,[join(root,'src/agy.mjs'),cfgFile],{env,stdio:'ignore',windowsHide:true})
    await until(()=>receiver.exitCode!==null)
    assert.equal(receiver.exitCode,2)
    assert.equal(fakeAgy.calls.filter(c=>c.method==='SendUserCascadeMessage').length,0)
    assert.match(read('sent.txt'),/unexpected/)
    fakeAgy.behavior.wrongProject = false
    receiver = spawn(process.execPath, [join(root, 'src/agy.mjs'), cfgFile], { env: { ...env, FEISHU_AGY_SHARED: '1' }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
    await until(() => fakeAgy.calls.some(c => c.method === 'SendUserCascadeMessage'))
    const preventsBefore = owned().filter(r => r.prevented === 'supervise' && r.parent === receiver.pid).length
    assert.equal(preventsBefore, 1)
    await until(()=>!JSON.parse(read('cli_agy_guard-state.json')).busy)
    const previous = JSON.parse(read('cli_agy_guard-agy.json')).conversationId
    fakeAgy.behavior.wrongProject = true
    const refused = await new Promise((ok,fail) => {
      const c = connect(paths(cfg).superSock + '-agy')
      let raw = ''
      c.on('connect',()=>c.write('N'))
      c.on('error',fail)
      c.on('data',d=>{raw+=d})
      c.on('end',()=>ok(JSON.parse(raw)))
    })
    assert.match(refused.error,/所属项目不匹配/)
    assert.equal(JSON.parse(read('cli_agy_guard-agy.json')).conversationId,previous)
    assert.equal(fakeAgy.calls.filter(c=>c.method==='SendUserCascadeMessage').length,1)

    daemon.kill('SIGKILL')
    await new Promise(ok => daemon.once('exit', ok))
    // 等 3s 节流窗口过后，receiver 重拨 P.sock 失败会再次触发 ensureSupervise()
    await until(() => owned().filter(r => r.prevented === 'supervise' && r.parent === receiver.pid).length >= 2, 120)

    const status = await new Promise(ok => {
      const c = connect(paths(cfg).superSock + '-agy')
      let raw = ''
      c.on('data', d => { raw += d })
      c.on('end', () => ok(JSON.parse(raw)))
    })
    assert.equal(status.daemonConnected, false, 'daemon 消失期间状态接口如实报告 daemonConnected=false')
  } finally {
    if (receiver && receiver.exitCode === null) receiver.kill('SIGTERM')
    if (daemon && daemon.exitCode === null) daemon.kill('SIGKILL')
    await fakeAgy.close()
    const pids = [...new Set(owned().filter(r => r.pid).map(r => r.pid))]
    for (const pid of pids) { try { process.kill(pid, 'SIGTERM') } catch {} }
    await until(() => pids.every(pid => !alive(pid)))
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
})

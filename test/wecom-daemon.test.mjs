// 企业微信 channel 整条链路：真常驻进程 + 真适配器 + 真 SDK，连本地假服务；假桥接在本机端点上收推送、调工具
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { paths } from '../src/common.mjs'
import { startFake, textMsg } from './fake-wecom-server.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')

async function until(cond, what) {
  for (let i = 0; i < 200; i++) {
    if (cond()) return
    await sleep(50)
  }
  assert.fail(`超时：${what}`)
}

class Rig {
  constructor(fake, extra = {}, dir = mkdtempSync(join(tmpdir(), 'wecom-channel-'))) {
    this.fake = fake
    this.dir = dir
    writeFileSync(join(dir, 'bot-secret'), 'secret_example')
    this.conf = { platform: 'wecom', botId: 'bot_example', botSecretFile: join(dir, 'bot-secret'), allow: ['alice'], stateDir: dir, wsUrl: fake.url, reconnectBaseMs: 20, ...extra }
    this.cfg = join(dir, 'wecom-config.json')
    writeFileSync(this.cfg, JSON.stringify(this.conf))
    const env = { ...process.env, FEISHU_CHANNEL_CONFIG: this.cfg }
    delete env.FEISHU_ADAPTER
    delete env.CHANNEL_ADAPTER
    this.env = env
    this.P = paths(this.conf)
    this.pushes = []
    this.results = new Map()
    this.nextId = 1
  }

  log() { return existsSync(this.P.log) ? readFileSync(this.P.log, 'utf8') : '' }

  async start() {
    this.daemon = spawn(process.execPath, [join(ROOT, 'src', 'daemon.mjs')], { env: this.env, stdio: 'ignore' })
    await until(() => this.log().includes('常驻进程启动'), '常驻进程启动')
  }

  async bridge(claudePid = 999999) {
    const c = connect(this.P.sock)
    createInterface({ input: c }).on('line', l => {
      const m = JSON.parse(l)
      if (m.t === 'push') {
        this.pushes.push(m)
        c.write(`${JSON.stringify({ t: 'ack', pushId: m.pushId })}\n`)
      } else if (m.id) this.results.set(m.id, m)
    })
    c.write(`${JSON.stringify({ t: 'hello', claudePid, bridgePid: 1 })}\n`)
    this.link = c
    await until(() => this.log().includes('桥已连上'), '桥连上')
  }

  /** 像桥那样调工具，返回 call-result / tools-result */
  async ask(body) {
    const id = this.nextId++
    this.link.write(`${JSON.stringify({ ...body, id })}\n`)
    await until(() => this.results.has(id), `回应 ${body.t}`)
    return this.results.get(id)
  }

  call(name, args) { return this.ask({ t: 'call', name, args }).then(r => r.result) }

  /** 会话处理完这一轮（Stop hook），下一批才会闲时送出 */
  idle() {
    spawnSync(process.execPath, [join(ROOT, 'src', 'hook.mjs'), this.cfg], { env: this.env, input: JSON.stringify({ hook_event_name: 'Stop' }), encoding: 'utf8' })
  }

  async stop() {
    this.link?.destroy()
    if (this.daemon && this.daemon.exitCode === null) {
      const gone = new Promise(r => this.daemon.once('exit', r))
      this.daemon.kill('SIGKILL')
      await gone
    }
  }

  async close() {
    await this.stop()
    rmSync(this.dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 })
  }
}

async function withRig(extra, fn) {
  const fake = await startFake()
  const r = new Rig(fake, extra)
  try {
    await r.start()
    await r.bridge()
    await until(() => fake.authed === 1, '长连接认证')
    await fn(r, fake)
  } finally {
    await r.close()
    fake.close()
  }
}

test('企业微信 channel：白名单里的 userid 发的单聊送进会话，reply 走主动推送；工具里没有 read_unread', () => withRig({}, async (r, fake) => {
  fake.push(textMsg('m1', 'alice', '这周的反馈'))
  await until(() => r.pushes.length === 1, '送达')
  const { meta, content } = r.pushes[0]
  assert.equal(content, '这周的反馈')
  assert.equal(meta.chat_id, 'alice')
  assert.equal(meta.chat_type, 'p2p')
  assert.equal(meta.sender_id, 'alice')
  assert.equal(meta.message_id, 'm1')
  assert.equal(meta.trust, undefined, '白名单内不标 external')
  const ok = await r.call('reply', { chat_id: 'alice', text: '收到' })
  assert.ok(!ok.isError, ok.content[0].text)
  assert.deepEqual(fake.sent.at(-1), { chatid: 'alice', msgtype: 'markdown', markdown: { content: '收到' } })
  const bad = await r.call('reply', { chat_id: 'a b', text: 'x' })
  assert.ok(bad.isError)
  assert.match(bad.content[0].text, /userid/)
  const { tools } = await r.ask({ t: 'tools' })
  assert.deepEqual(tools.map(t => t.name), ['reply', 'send_file', 'schedule_add', 'schedule_list', 'schedule_remove'])
  assert.match(tools[0].description, /企业微信/)
  // 同一条消息重推（SDK 的回调可能重复）不再送
  fake.push(textMsg('m1', 'alice', '这周的反馈'))
  await sleep(300)
  assert.equal(r.pushes.length, 1)
  const log = r.log()
  assert.ok(log.includes('[wecom]'), '日志按平台标')
  assert.ok(!/表情|状态卡片|补漏|撤回轮询/.test(log), `没有的功能整段跳过：\n${log}`)
  assert.ok(!log.includes('secret_example'), 'Secret 不进日志')
}))

test('企业微信 channel：restrict 时白名单外的人丢掉；开了 observe 的单聊送进会话、标 trust="external"，「停」不当真', async () => {
  await withRig({ restrict: true }, async (r, fake) => {
    fake.push(textMsg('x1', 'bob', '外人'))
    await until(() => r.log().includes('丢弃 x1'), '丢弃')
    await sleep(200)
    assert.equal(r.pushes.length, 0)
  })
  await withRig({ restrict: true, observe: { dms: true } }, async (r, fake) => {
    fake.push(textMsg('x2', 'bob', '代理商反馈：小程序打不开'))
    await until(() => r.pushes.length === 1, '外部送达')
    assert.equal(r.pushes[0].meta.trust, 'external')
    assert.equal(r.pushes[0].meta.sender_id, 'bob')
    r.idle()
    fake.push(textMsg('x3', 'bob', '停'))
    await until(() => r.pushes.length === 2, '外部的「停」照常送达')
    assert.equal(r.pushes[1].content, '停')
    assert.ok(!r.log().includes('收到「停」'))
  })
})

test('企业微信 channel：restrict 时群里 @ 机器人的消息按发送人放行；allowChats 里的群谁发都放行；reply 回到群', async () => {
  const group = (id, user, text, chatid = 'chat_a') => ({ ...textMsg(id, user, `@机器人 ${text}`), chattype: 'group', chatid })
  await withRig({ restrict: true }, async (r, fake) => {
    fake.push(group('g1', 'alice', '群里问一句'))
    await until(() => r.pushes.length === 1, '白名单的人在群里 @ 送达')
    const { meta, content } = r.pushes[0]
    assert.equal(content, '群里问一句')
    assert.equal(meta.chat_id, 'chat_a')
    assert.equal(meta.chat_type, 'group')
    assert.equal(meta.sender_id, 'alice')
    const ok = await r.call('reply', { chat_id: 'chat_a', text: '收到' })
    assert.ok(!ok.isError, ok.content[0].text)
    assert.equal(fake.sent.at(-1).chatid, 'chat_a')
    const quoted = await r.call('reply', { chat_id: 'chat_a', text: '引用回', reply_to: 'g1' })
    assert.ok(!quoted.isError, quoted.content[0].text)
    assert.equal(fake.responded.at(-1).req_id, 'cb_g1')
    const { tools } = await r.ask({ t: 'tools' })
    assert.ok(tools[0].inputSchema.properties.reply_to, 'reply 工具有 reply_to')
    fake.push(group('g2', 'bob', '外人'))
    await until(() => r.log().includes('丢弃 g2'), '白名单外的人在群里丢弃')
  })
  await withRig({ restrict: true, allowChats: ['chat_a'] }, async (r, fake) => {
    fake.push(group('g3', 'bob', '整群放行'))
    await until(() => r.pushes.length === 1, '放行群里谁发都送达')
    assert.equal(r.pushes[0].meta.trust, undefined)
    fake.push(group('g4', 'bob', '别的群', 'chat_b'))
    await until(() => r.log().includes('丢弃 g4'), '别的群照旧按人')
    fake.push(textMsg('g5', 'bob', '单聊'))
    await until(() => r.log().includes('丢弃 g5'), 'allowChats 不管单聊')
  })
})

test('企业微信 channel：默认全部放行，不配 allow 也行；谁发的都当白名单，「停」也当真', async () => {
  const fake = await startFake()
  const r = new Rig(fake, { allow: undefined })
  try {
    await r.start()
    await r.bridge()
    await until(() => fake.authed === 1, '长连接认证')
    assert.ok(r.log().includes('全部放行'))
    fake.push(textMsg('a1', 'bob', '单聊'))
    fake.push({ ...textMsg('a2', 'carol', '@机器人 群里'), chattype: 'group', chatid: 'chat_x' })
    await until(() => r.pushes.length === 1, '送达')
    assert.equal(r.pushes[0].meta.trust, undefined)
    r.idle()
    await until(() => r.pushes.length === 2, '群消息也送达')
    assert.equal(r.pushes[1].meta.chat_id, 'chat_x')
    r.idle()
    fake.push(textMsg('a3', 'dave', '停'))
    await until(() => r.log().includes('收到「停」'), '谁发的「停」都当真')
  } finally {
    await r.close()
    fake.close()
  }
})

test('企业微信 channel：schedule_add 带企业微信的 chat_id 才加，到点送进会话、记在那个会话名下；飞书的会话 id 拦下', () => withRig({ scheduleTickSec: 0.05 }, async (r, fake) => {
  const { tools } = await r.ask({ t: 'tools' })
  assert.match(tools.find(t => t.name === 'schedule_add').inputSchema.properties.chat_id.description, /企业微信会话.*userid/)
  const at = () => new Date(Date.now() + 300).toISOString()
  const none = await r.call('schedule_add', { kind: 'once', at: at(), text: 'x' })
  assert.ok(none.isError)
  assert.match(none.content[0].text, /没配 statusChat/)
  const feishu = await r.call('schedule_add', { kind: 'once', at: at(), text: 'x', chat_id: 'oc_example' })
  assert.ok(feishu.isError)
  assert.match(feishu.content[0].text, /企业微信的会话 id/)
  const ok = await r.call('schedule_add', { kind: 'once', at: at(), text: '看反馈', chat_id: 'alice' })
  assert.ok(!ok.isError, ok.content[0].text)
  await until(() => r.pushes.length === 1, '到点送达')
  assert.match(r.pushes[0].content, /\[定时 s1\].*看反馈/)
  assert.equal(r.pushes[0].meta.chat_id, 'alice')
  assert.equal(fake.sent.length, 0, '到点只是送进会话的通知，不往企业微信发')
}))

test('企业微信 channel：send_file 把本机图片按图片、其他按文件发出去；不存在的文件报错', () => withRig({}, async (r, fake) => {
  const png = join(r.dir, '图.png')
  writeFileSync(png, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47]), Buffer.alloc(700 * 1024, 1)]))
  const txt = join(r.dir, 'report.txt')
  writeFileSync(txt, '周报')
  const a = await r.call('send_file', { chat_id: 'alice', path: png })
  assert.ok(!a.isError, a.content[0].text)
  const b = await r.call('send_file', { chat_id: 'chat_a', path: txt })
  assert.ok(!b.isError, b.content[0].text)
  assert.deepEqual(fake.uploads.map(u => [u.type, u.filename, u.data.length]), [['image', '图.png', 700 * 1024 + 4], ['file', 'report.txt', 6]])
  assert.deepEqual(fake.sent.map(s => [s.chatid, s.msgtype, s[s.msgtype].media_id]), [['alice', 'image', 'media_1'], ['chat_a', 'file', 'media_2']])
  const bad = await r.call('send_file', { chat_id: 'alice', path: join(r.dir, 'nope.txt') })
  assert.ok(bad.isError)
  assert.match(bad.content[0].text, /发送失败/)
}))

test('企业微信 channel：同一会话发太快时排队，要等太久直接报错', () => withRig({ rateLimit: { perMinute: 2, perHour: 100, maxWaitSec: 1 } }, async (r, fake) => {
  for (const t of ['1', '2']) assert.ok(!(await r.call('reply', { chat_id: 'alice', text: t })).isError)
  const res = await r.call('reply', { chat_id: 'alice', text: '3' })
  assert.ok(res.isError)
  assert.match(res.content[0].text, /秒后才能再发/)
  assert.ok(!(await r.call('reply', { chat_id: 'bob', text: '别的会话不受影响' })).isError)
  assert.deepEqual(fake.sent.map(s => s.markdown.content), ['1', '2', '别的会话不受影响'])
  // 回执超时：工具报「结果不确定」，提示先确认别重发
  fake.sendNoAck = true
  const lost = await r.call('reply', { chat_id: 'carol', text: '回执丢了' })
  assert.ok(lost.isError)
  assert.match(lost.content[0].text, /结果不确定.*别直接重发/)
}))

test('企业微信 channel：白名单发「停」照常停，回执走主动推送', () => withRig({}, async (r, fake) => {
  fake.push(textMsg('s1', 'alice', '停'))
  await until(() => fake.sent.some(b => b.markdown.content.startsWith('已停')), '停的回执')
  assert.equal(fake.sent.at(-1).chatid, 'alice')
  assert.equal(r.pushes.length, 0)
}))

test('企业微信 channel：网络断了自动重连，断线后的消息照常送', () => withRig({}, async (r, fake) => {
  fake.drop()
  await until(() => fake.authed === 2, '重连')
  fake.push(textMsg('after', 'alice', '重连之后'))
  await until(() => r.pushes.some(p => p.meta.message_id === 'after'), '重连后送达')
  assert.ok(!existsSync(r.P.kicked))
}))

test('企业微信 channel：被另一处的新连接踢掉后不重连、reply 停用、告诉会话；重启也不抢，restart.mjs 删掉标记才再连', () => withRig({}, async (r, fake) => {
  fake.kick()
  await until(() => existsSync(r.P.kicked), '留下被踢标记')
  await until(() => r.pushes.some(p => p.content.includes('接管')), '告诉会话')
  const n = fake.subscribes
  await sleep(500)
  assert.equal(fake.subscribes, n, '被踢后没有再认证')
  const res = await r.call('reply', { chat_id: 'alice', text: 'x' })
  assert.ok(res.isError)
  assert.match(res.content[0].text, /接管/)
  // 常驻进程重启（外层循环拉起来）：看到标记就不连
  await r.stop()
  await r.start()
  await until(() => r.log().includes('这次不连'), '重启后不连')
  await sleep(300)
  assert.equal(fake.subscribes, n)
  // bin/restart.mjs：先删标记（常驻进程不归外层循环管时它杀完等不到新的，退出码 2，标记照样删掉）
  const out = spawnSync(process.execPath, [join(ROOT, 'bin', 'restart.mjs'), r.cfg], { env: { ...r.env, FEISHU_RESTART_WAIT_MS: '300' }, encoding: 'utf8' })
  assert.match(out.stdout, /已删除/)
  assert.ok(!existsSync(r.P.kicked))
  await r.stop()
  await r.start()
  await until(() => fake.authed === 2, '删了标记后重新连上')
}))

test('飞书和企业微信两个 channel 同一台机器、同一个状态目录同时跑：状态文件、端点不撞，各收各的', async () => {
  const fake = await startFake()
  const w = new Rig(fake)
  const dir = w.dir
  // 飞书：假适配器，配置和状态放在同一个目录
  writeFileSync(join(dir, 'messages.json'), '[]')
  const fcfg = join(dir, 'feishu-config.json')
  writeFileSync(fcfg, JSON.stringify({ appId: 'cli_me', appSecret: 'x', allow: ['ou_ok'], stateDir: dir, sweepSec: 0, recallPollSec: 0 }))
  const fP = paths({ appId: 'cli_me', stateDir: dir })
  const feishu = spawn(process.execPath, [join(ROOT, 'src', 'daemon.mjs')], { env: { ...process.env, FEISHU_CHANNEL_CONFIG: fcfg, FEISHU_ADAPTER: join(HERE, 'fake-feishu.mjs'), FAKE: dir }, stdio: 'ignore' })
  try {
    await w.start()
    await w.bridge()
    await until(() => existsSync(fP.log) && readFileSync(fP.log, 'utf8').includes('常驻进程启动'), '飞书常驻进程启动')
    assert.notEqual(fP.sock, w.P.sock)
    assert.notEqual(fP.state, w.P.state)
    assert.notEqual(fP.log, w.P.log)
    assert.equal(feishu.exitCode, null, '飞书常驻进程没因端点被占退出')
    await until(() => fake.authed === 1, '企业微信认证')
    fake.push(textMsg('w1', 'alice', '企业微信这边'))
    await until(() => w.pushes.length === 1, '企业微信送达')
    assert.ok(!readFileSync(fP.log, 'utf8').includes('w1'), '飞书那边没收到')
    assert.ok(readFileSync(w.P.log, 'utf8').includes('[wecom]'))
    assert.ok(readFileSync(fP.log, 'utf8').includes('[feishu]'))
  } finally {
    feishu.kill('SIGKILL')
    await w.close()
    fake.close()
  }
})

test('一个会话接两个 channel：channels-settings.json 里的 hook 两个常驻进程都收到；任一边「停」都拦下工具', async () => {
  const fake = await startFake()
  const w = new Rig(fake)
  const dir = w.dir
  writeFileSync(join(dir, 'messages.json'), '[]')
  const fcfg = join(dir, 'config.json')
  writeFileSync(fcfg, JSON.stringify({ appId: 'cli_me', appSecret: 'x', allow: ['ou_ok'], stateDir: dir, sweepSec: 0, recallPollSec: 0, withConfigs: ['wecom-config.json'] }))
  const fP = paths({ appId: 'cli_me', stateDir: dir })
  const feishu = spawn(process.execPath, [join(ROOT, 'src', 'daemon.mjs')], { env: { ...process.env, FEISHU_CHANNEL_CONFIG: fcfg, FEISHU_ADAPTER: join(HERE, 'fake-feishu.mjs'), FAKE: dir }, stdio: 'ignore' })
  const flog = () => (existsSync(fP.log) ? readFileSync(fP.log, 'utf8') : '')
  const decoy = { appId: 'cli_decoy', appSecret: 'test', allow: ['ou_test'], stateDir: dir }
  const decoyFile = join(dir,'decoy.json')
  writeFileSync(decoyFile, JSON.stringify(decoy))
  const events = []
  const trap = createServer(c => createInterface({ input:c }).on('line', line => events.push(JSON.parse(line))))
  const previous = process.env.FEISHU_CHANNEL_CONFIG
  try {
    await new Promise((ok,fail) => trap.once('error',fail).listen(paths(decoy).sock,ok))
    process.env.FEISHU_CHANNEL_CONFIG = decoyFile
    await w.start()
    await until(() => flog().includes('常驻进程启动'), '飞书常驻进程启动')
    w.idle()
    await until(() => w.log().includes('hook Stop'), '单通道只发企微')
    assert.doesNotMatch(flog(), /hook Stop/)
    const { launchFiles, writeClaudeFiles } = await import('../src/claude-launch.mjs')
    writeClaudeFiles(fcfg)
    const settings = JSON.parse(readFileSync(launchFiles(fcfg).settingsFile, 'utf8'))
    // 照 Claude Code 的做法：一个事件把挂着的 hook 命令全跑一遍
    const fire = (event, extra = {}) => settings.hooks[event].flatMap(h => h.hooks).map(h => {
      const [, hook, cfg] = h.command.match(/^node "(.+?)" "(.+?)"$/)
      return spawnSync(process.execPath, [hook, cfg], { env: { ...process.env, FEISHU_CHANNEL_CONFIG: cfg }, input: JSON.stringify({ hook_event_name: event, ...extra }), encoding: 'utf8' })
    })
    fire('UserPromptSubmit')
    await until(() => flog().includes('hook UserPromptSubmit') && w.log().includes('hook UserPromptSubmit'), '两边都收到 UserPromptSubmit')
    fire('PreToolUse', { tool_name: 'Bash', tool_use_id: 't1', tool_input: {} })
    await until(() => flog().includes('hook PreToolUse Bash') && w.log().includes('hook PreToolUse Bash'), '两边都收到 PreToolUse')
    // 企业微信那边停了：它的 hook 拦下，飞书那边的不拦
    writeFileSync(w.P.stopFlag, 'test')
    const outs = fire('PreToolUse', { tool_name: 'Bash', tool_use_id: 't2', tool_input: {} }).map(r => r.stdout)
    assert.equal(outs[0], '', '飞书的 hook 没拦')
    assert.match(outs[1], /企业微信收到「停」/)
    assert.match(outs[1], /"permissionDecision":"deny"/)
    await until(() => [flog(),w.log()].every(log => (log.match(/hook PreToolUse Bash/g) ?? []).length === 2),'各两次工具事件')
    for (const log of [flog(),w.log()]) assert.equal(log.match(/hook UserPromptSubmit/g)?.length,1)
    await sleep(100)
    assert.deepEqual(events, [], '父进程指定的第三端点不应收到 hook')
  } finally {
    if (previous === undefined) delete process.env.FEISHU_CHANNEL_CONFIG
    else process.env.FEISHU_CHANNEL_CONFIG = previous
    trap.close()
    feishu.kill('SIGKILL')
    await w.close()
    fake.close()
  }
})

test('platform 写了不认识的值：常驻进程启动就报错退出，不回退成飞书', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wecom-channel-'))
  try {
    const cfg = join(dir, 'config.json')
    writeFileSync(cfg, JSON.stringify({ platform: 'slack', appId: 'cli_me', allow: ['a'], stateDir: dir }))
    const r = spawnSync(process.execPath, [join(ROOT, 'src', 'daemon.mjs')], { env: { ...process.env, FEISHU_CHANNEL_CONFIG: cfg }, encoding: 'utf8', timeout: 20_000 })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /不认识的 platform/)
    assert.ok(!existsSync(join(dir, 'cli_me.log')), '没有按飞书跑起来')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

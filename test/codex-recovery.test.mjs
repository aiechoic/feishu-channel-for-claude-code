import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'

const root = fileURLToPath(new URL('../', import.meta.url))
const url = name => pathToFileURL(join(root, name)).href
for (const legacy of [true, false]) test(legacy ? 'legacy bridge repaired by launcher' : 'bridge self recovery', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'w3-'))
  const write = (f, s) => writeFileSync(join(cwd,f), s)
  const read = f => existsSync(join(cwd,f)) ? readFileSync(join(cwd,f),'utf8') : ''
  const id = 'cli_recovery' + process.pid
  const cfg = { appId:id, appSecret:'test', stateDir:cwd, allow:['ou_ok'], sweepSec:0, recallPollSec:0, codex:{command:process.execPath,cwd} }
  mkdirSync(join(cwd,'.feishu-channel'))
  mkdirSync(join(cwd,'app-server-daemon'))
  write('app-server-daemon/daemon.pid', JSON.stringify({pid:process.pid}))
  write('.feishu-channel/config.json',JSON.stringify(cfg))
  write(id+'-seen.txt','om_old')
  write('messages.json','[]')
  write('app-server', `if(process.argv[2]==='proxy') import('${url('test/recovery-proxy.mjs')}'); else console.log('{"socketPath":"/fake"}')`)
  write('resume', `require('node:fs').appendFileSync('foreground',process.argv.at(-1)+'\\n')`)
  write('owned.mjs', `import proc from '${url('src/proc.mjs')}'
    import { appendFileSync } from 'node:fs'
    import { basename } from 'node:path'
    const original = proc.info
    proc.info = pid => pid === ${process.pid} ? {name:'codex.exe',cmd:'app-server'} : original.call(proc,pid)
    appendFileSync('owned', JSON.stringify([process.pid,basename(process.argv[1])])+'\\n')`)
  const env = {...process.env, CODEX_HOME:cwd, FAKE:cwd, FEISHU_CODEX_SHARED:'1', FEISHU_CODEX_RESTART_BASE_MS:'1800',
    FEISHU_CHANNEL_CONFIG:join(cwd,'.feishu-channel/config.json'), FEISHU_ADAPTER:join(root,'test/fake-feishu.mjs'),
    NODE_OPTIONS:'--import='+pathToFileURL(join(cwd,'owned.mjs')).href}
  const launcher = (...args) => promisify(execFile)(process.execPath,[join(root,'bin/team-codex.mjs'),...args],{cwd,env,timeout:10000})
  const owned = () => read('owned').trim().split('\n').filter(Boolean).map(JSON.parse)
  const pids = name => owned().filter(([,n])=>n===name).map(([pid])=>pid)
  const kill = pid => { try { process.kill(pid,'SIGKILL') } catch {} }
  const until = async (fn,label) => {
    for(let i=0;i<180;i++){ if(fn())return; await sleep(50) }
    assert.fail(label+' '+read('methods')+read(id+'.log').slice(-600))
  }
  const messages = []
  function add(key) {
    messages.push({chat_id:'oc_group',message_id:'om_'+key,content:key,msg_type:'text',sender:{id:'ou_ok',sender_type:'user'}})
    write('messages.json',JSON.stringify(messages))
  }
  try {
    if (legacy) {
      const source = execFileSync('git',['show','61d8ec6:src/codex.mjs'],{cwd:root,encoding:'utf8'})
      write('legacy.mjs',source.replaceAll("from './","from '"+url('src/')))
      spawn(process.execPath,['legacy.mjs'],{env,cwd,stdio:['ignore','ignore','inherit']}).unref()
    } else await launcher('--headless')
    await until(()=>read(id+'.log').includes('桥已连上'),'first connect')
    kill(pids('supervise.mjs')[0])
    await sleep(100)
    kill(pids('daemon.mjs')[0])
    add('backlog')
    const recovery = legacy ? (async () => {
      await assert.rejects(launcher('--status'), e=>e.code===1 && e.stdout.trim()==='{"shared":true}')
      await launcher('--headless')
    })() : null
    await until(()=>read('accepted').includes('om_backlog'),'proxy accepted before disconnect')
    add('new')
    write('fire','oc_group')
    await until(()=>read(id+'-state.json').includes('om_new'),'queued during outage')
    assert.doesNotMatch(read('methods'),/thread\/resume/)
    await recovery
    await until(()=>read('methods').includes('thread/resume') && read(id+'-codex.json').includes('"accepted":["'),'resume after lost response')
    await launcher()
    await launcher()
    assert.equal(read('foreground'),'original\noriginal\n')
    await until(()=>read('accepted').includes('om_new'),'new delivery')
    await sleep(500)
    const ids = read('accepted').trim().split('\n').map(line => JSON.parse(JSON.parse(line)[0].text.split('\n')[2]).message_id)
    assert.deepEqual(ids,['om_backlog','om_new'])
    assert.equal(pids('daemon.mjs').length,2)
    assert.equal(read('methods').match(/thread\/start/g)?.length,1)
    assert.equal(JSON.parse((await launcher('--status')).stdout).threadId,'original')
  } finally {
    // A proxy crash can schedule a detached replacement while the launcher is polling.
    for (let pass = 0; pass < 4; pass++) {
      for (const name of ['legacy.mjs','codex.mjs','supervise.mjs','daemon.mjs','app-server']) pids(name).forEach(kill)
      await sleep(200)
    }
    rmSync(cwd,{recursive:true,force:true,maxRetries:10})
  }
})

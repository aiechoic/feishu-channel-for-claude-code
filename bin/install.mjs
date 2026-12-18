#!/usr/bin/env node
/**
 * 装 team-claude 命令：node bin/install.mjs [--dir <目录>] [--force]；带 --codex 装 team-codex（转发到 bin/team-codex.mjs），位置和写法相同。
 *
 * Linux / macOS：写 /usr/local/bin/team-claude；那里不可写时退到 ~/.local/bin。
 * Windows：写 team-claude.cmd（cmd、PowerShell 用）和 team-claude（Git Bash 用）到 npm 全局 bin 目录（见 src/npm-prefix.mjs）。
 * --dir 指定装到哪个目录。装的是一行转发到本仓库 bin/start.mjs 的小脚本，重复跑就是覆盖成指向当前这份仓库。
 * 目标位置已有一个不是本命令装的 team-claude 时不覆盖，除非带 --force。
 *
 * 启动器是全机器（全系统用户）共用的，不写死配置：同一个用户下有好几个会话，各自在工作目录放 .feishu-channel/config.json，
 * 运行时按 start.mjs 的顺序找。带 --config 时报错不装；装的那一刻环境里的 FEISHU_CHANNEL_CONFIG 也不写进去。
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { HERE } from '../src/common.mjs'
import { defaultConfigFile } from '../src/claude-launch.mjs'
import { npmGlobalPrefix } from '../src/npm-prefix.mjs'

if (process.argv.includes('--codex') && process.argv.includes('--agy')) {
  console.error('--codex 和 --agy 不能同时传')
  process.exit(1)
}
const name = process.argv.includes('--codex') ? 'team-codex' : process.argv.includes('--agy') ? 'team-agy' : 'team-claude'
const MARK = name + ': feishu-channel-for-claude-code'
const entryFile = name === 'team-codex' ? 'team-codex.mjs' : name === 'team-agy' ? 'team-agy.mjs' : 'start.mjs'
const START = resolve(HERE, '..', 'bin', entryFile).replaceAll('\\', '/')
const isWin = process.platform === 'win32'

const argv = process.argv.slice(2)
const force = argv.includes('--force')
function option(name) {
  const i = argv.indexOf(name)
  if (i < 0) return null
  const v = argv[i + 1]
  if (!v || v.startsWith('--')) {
    console.error(`${name} 后面要跟路径`)
    process.exit(1)
  }
  return v
}
const dirArg = option('--dir')
if (argv.includes('--config')) {
  console.error('team-claude 是这台机器上所有会话共用的，不写死配置，没有装。每个工作目录放自己的 .feishu-channel/config.json；要临时指定，启动时设环境变量 FEISHU_CHANNEL_CONFIG。')
  process.exit(1)
}

// sh：单引号里原样，单引号本身写成 '\''；cmd：% 写成 %%，路径里不会有双引号（Windows 文件名不许）
const shq = p => `'${p.replaceAll("'", "'\\''")}'`
const cmdq = p => p.replaceAll('%', '%%')
const sh = `#!/bin/sh\n# ${MARK}\nexec node ${shq(START)} "$@"\n`
const cmd = `@echo off\r\nrem ${MARK}\r\nsetlocal\r\nnode "${cmdq(START)}" %*\r\n`
const files = isWin ? [[name + '.cmd', cmd], [name, sh]] : [[name, sh]]

/** 往 dir 里写；目录不可写返回 false，其他错误照抛 */
function tryInstall(dir) {
  for (const [name] of files) {
    const p = join(dir, name)
    if (existsSync(p) && !force && !readFileSync(p, 'utf8').includes(MARK)) {
      console.error(`${p} 已存在，而且不是本命令装的，没有覆盖。确认可以替换就加 --force。`)
      process.exit(1)
    }
  }
  try {
    mkdirSync(dir, { recursive: true })
    for (const [name, body] of files) {
      writeFileSync(join(dir, name), body)
      if (!isWin) chmodSync(join(dir, name), 0o755)
    }
    return true
  } catch (e) {
    if (['EACCES', 'EPERM', 'EROFS'].includes(e.code)) return false
    throw e
  }
}

function npmGlobalBin() {
  const dir = npmGlobalPrefix()
  if (!dir) {
    console.error('拿不到 npm 全局目录（npm_config_prefix、npm config get prefix 都没有结果）。用 --dir 指定一个在 PATH 上的目录。')
    process.exit(1)
  }
  return dir // Windows 上全局 bin 就是 prefix 本身
}

const candidates = dirArg ? [resolve(dirArg)] : isWin ? [npmGlobalBin()] : ['/usr/local/bin', join(homedir(), '.local', 'bin')]
const dir = candidates.find(tryInstall)
if (!dir) {
  console.error(`这些目录都不可写：${candidates.join('、')}。用 --dir 指定一个。`)
  process.exit(1)
}
for (const [name] of files) console.log(`已装 ${join(dir, name)} → ${START}`)
console.log(`配置：不写进启动器，运行时按环境变量 FEISHU_CHANNEL_CONFIG → 工作目录往上的 .feishu-channel/config.json → ${defaultConfigFile()} 找`)
if (process.env.FEISHU_CHANNEL_CONFIG) console.log(`现在环境里的 FEISHU_CHANNEL_CONFIG（${process.env.FEISHU_CHANNEL_CONFIG}）只管设了它的终端，没有写进启动器。`)
if (dir !== candidates[0]) console.log(`${candidates[0]} 不可写，装到了 ${dir}。`)

const norm = p => resolve(p).replace(/[\\/]+$/, '').toLowerCase()
const onPath = (process.env.PATH ?? process.env.Path ?? '').split(delimiter).filter(Boolean).some(p => norm(p) === norm(dir))
if (!onPath) {
  console.log(isWin
    ? `${dir} 不在 PATH 上：在「系统属性 → 环境变量」里把它加进用户的 Path，重开终端。`
    : `${dir} 不在 PATH 上：在 ~/.bashrc（或你用的 shell 的配置）里加一行 export PATH="${dir}:$PATH"，重开终端。`)
}
if (name === 'team-claude') console.log('以后在工作目录打 team-claude 就带着飞书 channel 启动（team-claude --new 开新会话）。')

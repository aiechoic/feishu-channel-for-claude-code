// Claude Code 接这个桥要的两份文件（mcp.json、settings.json）和启动参数：setup.mjs、start.mjs 共用
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { HERE } from './common.mjs'
import { platformOf } from './platform.mjs'

/** 默认配置文件位置（Windows 上 homedir() 就是 %USERPROFILE%） */
export const defaultConfigFile = () => join(homedir(), '.config', 'feishu-channel', 'config.json')

/**
 * 全局启动器里写死配置用的变量。team-claude 不认它：一台机器、一个系统用户下有好几个会话，
 * 写死一份会让别的工作目录落到它上面、抢走别人的机器人。start.mjs 见到它只提示重装，然后去掉。
 */
export const PINNED_CONFIG_ENV = 'TEAM_CLAUDE_INSTALLED_CONFIG'

/** 从 cwd 往上找 .feishu-channel/config.json，找不到返回 null */
export function findWorkdirConfig(cwd) {
  for (let d = resolve(cwd); ; d = dirname(d)) {
    const f = join(d, '.feishu-channel', 'config.json')
    if (existsSync(f)) return f
    if (dirname(d) === d) return null
  }
}

/**
 * team-claude 用哪份配置：环境变量 FEISHU_CHANNEL_CONFIG → 工作目录往上的 .feishu-channel/config.json
 * → ~/.config/feishu-channel/config.json。
 * 同一个系统用户下几个机器人（各自一个工作目录）共用一个 team-claude 时，靠第二步分开。
 * 返回 { file, source }，source 是 'env' | 'workdir' | 'default'；不保证文件存在（除了 workdir）。
 */
export function resolveConfig(cwd = process.cwd(), env = process.env) {
  if (env.FEISHU_CHANNEL_CONFIG) return { file: resolve(cwd, env.FEISHU_CHANNEL_CONFIG), source: 'env' }
  const w = findWorkdirConfig(cwd)
  if (w) return { file: w, source: 'workdir' }
  return { file: defaultConfigFile(), source: 'default' }
}

export const SOURCE_LABEL = { env: '环境变量 FEISHU_CHANNEL_CONFIG', workdir: '工作目录', default: '默认位置' }

/** 配置里是哪个机器人，启动时打出来：「飞书机器人 名字 appId=cli_…」；没写 name 时只有 id。文件读不出来返回 '' */
export function botLabel(cfgFile) {
  let cfg
  try {
    cfg = JSON.parse(readFileSync(cfgFile, 'utf8'))
  } catch {
    return ''
  }
  const p = platformOf(cfg)
  return `${p.label}机器人 ${cfg.name ? `${cfg.name} ` : ''}${p.idField}=${cfg[p.idField] ?? '（没写）'}`
}

// 路径一律用正斜杠加双引号：sh、cmd、PowerShell 都认，Node 在 Windows 上也认正斜杠。
const q = p => JSON.stringify(p.replaceAll('\\', '/'))

/** 配置文件写的平台；文件读不出来时按飞书（setup 先于配置存在时也能打印命令），写了不认识的平台照样报错 */
function platformOfFile(cfgFile) {
  let cfg = {}
  try {
    cfg = JSON.parse(readFileSync(cfgFile, 'utf8'))
  } catch {}
  return platformOf(cfg)
}

/**
 * 配置目录里该有的 mcp.json、settings.json 内容（指向本仓库的 bridge.mjs、hook.mjs）。
 * MCP server 按平台起名（feishu / wecom）；飞书以外的平台文件名带平台前缀，两份配置放在同一个目录也不互相覆盖。
 */
export function claudeFiles(cfgFile) {
  const dir = dirname(cfgFile)
  const p = platformOfFile(cfgFile)
  const pre = p.name === 'feishu' ? '' : `${p.name}-`
  // hook 命令：配置文件当参数传，不写 `VAR=… node` 这种只有 sh 认的前缀 —— Windows 上 hook 不一定由 sh 执行。
  const hook = { type: 'command', command: `node ${q(join(HERE, 'hook.mjs'))} ${q(cfgFile)}`, timeout: 5 }
  const plain = [{ hooks: [hook] }]
  const tools = [{ matcher: '*', hooks: [hook] }]
  return {
    server: p.name,
    mcpFile: join(dir, `${pre}mcp.json`),
    settingsFile: join(dir, `${pre}settings.json`),
    mcp: { mcpServers: { [p.name]: { command: 'node', args: [join(HERE, 'bridge.mjs')], env: { FEISHU_CHANNEL_CONFIG: cfgFile } } } },
    settings: { hooks: { UserPromptSubmit: plain, Stop: plain, PreToolUse: tools, PostToolUse: tools, PostToolUseFailure: tools } },
  }
}

const sameJson = (file, want) => {
  try {
    return JSON.stringify(JSON.parse(readFileSync(file, 'utf8'))) === JSON.stringify(want)
  } catch {
    return false
  }
}

/**
 * 一个会话同时接几个 IM：主配置里写 withConfigs（相对主配置所在目录的路径，或绝对路径），列出要一起接的其他配置，
 * 比如飞书的 config.json 里写 "withConfigs": ["wecom.json"]。不写就只接主配置自己，和以前一样。
 * 平台相同的只接第一个；列出的文件不存在时报错（免得以为接上了）。
 */
export function channelConfigs(cfgFile) {
  let main = {}
  try {
    main = JSON.parse(readFileSync(cfgFile, 'utf8'))
  } catch {}
  const out = [cfgFile]
  const seen = new Set([platformOf(main).name])
  for (const rel of main.withConfigs ?? []) {
    const f = resolve(dirname(cfgFile), rel)
    if (!existsSync(f)) throw new Error(`${cfgFile} 的 withConfigs 里列的 ${f} 不存在`)
    const p = platformOfFile(f).name
    if (seen.has(p)) continue
    seen.add(p)
    out.push(f)
  }
  return out
}

/**
 * 几个 channel 一起接时的文件：每个平台各自的 mcp 文件照常（server 名 feishu / wecom 不撞），
 * hook 合进同一份 channels-settings.json（每个事件把各平台的 hook 都挂上，几个常驻进程都收到忙闲）。
 * 只接一个时就是 claudeFiles 的那两份，和以前一样。
 */
export function launchFiles(cfgFile) {
  const cfgs = channelConfigs(cfgFile)
  const each = cfgs.map(claudeFiles)
  if (each.length === 1) {
    const [f] = each
    return { configs: cfgs, servers: [f.server], mcpFiles: [f.mcpFile], settingsFile: f.settingsFile, files: [[f.mcpFile, f.mcp], [f.settingsFile, f.settings]] }
  }
  const hooks = {}
  for (const f of each) {
    for (const [event, list] of Object.entries(f.settings.hooks)) hooks[event] = [...(hooks[event] ?? []), ...list]
  }
  const settingsFile = join(dirname(cfgFile), 'channels-settings.json')
  return {
    configs: cfgs,
    servers: each.map(f => f.server),
    mcpFiles: each.map(f => f.mcpFile),
    settingsFile,
    files: [...each.map(f => [f.mcpFile, f.mcp]), [settingsFile, { hooks }]],
  }
}

/**
 * 写 mcp.json、settings.json（几个 channel 一起接时是各自的 mcp 文件加合并的 channels-settings.json）。
 * onlyIfStale 时只重写缺了或内容不一致的（比如指向的是另一份仓库）。返回重写了的文件路径。
 */
export function writeClaudeFiles(cfgFile, { onlyIfStale = false } = {}) {
  const written = []
  for (const [file, want] of launchFiles(cfgFile).files) {
    if (onlyIfStale && sameJson(file, want)) continue
    writeFileSync(file, JSON.stringify(want, null, 2))
    written.push(file)
  }
  return written
}

/** 接上 channel 的 claude 参数（不含会话相关的）。--mcp-config 和 --dangerously-load-development-channels 都能接多个值 */
export function channelArgs(cfgFile) {
  const f = launchFiles(cfgFile)
  return ['--mcp-config', ...f.mcpFiles, '--settings', f.settingsFile, '--dangerously-load-development-channels', ...f.servers.map(s => `server:${s}`)]
}

/** 给人看的启动命令（setup.mjs 打印） */
export function channelCommand(cfgFile) {
  const f = launchFiles(cfgFile)
  return `claude --mcp-config ${f.mcpFiles.map(q).join(' ')} --settings ${q(f.settingsFile)} --dangerously-load-development-channels ${f.servers.map(s => `server:${s}`).join(' ')}`
}

/**
 * Claude Code 把会话记在 <配置目录>/projects/<工作目录>/*.jsonl，工作目录名里非字母数字的字符都换成 `-`
 * （/work → -work，C:\Users\a → C--Users-a）。很长的路径会被截断再加后缀，所以按截断后的前缀也认。
 */
export function projectDirName(cwd) {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-')
}

const MAX_DIR_NAME = 200

/** 当前目录有没有可以 --continue 的上次会话 */
export function hasPreviousSession(cwd, claudeDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')) {
  const root = join(claudeDir, 'projects')
  if (!existsSync(root)) return false
  const name = projectDirName(cwd)
  const candidates = name.length <= MAX_DIR_NAME
    ? [name]
    : readdirSync(root).filter(d => d.startsWith(name.slice(0, MAX_DIR_NAME)))
  return candidates.some(d => {
    const dir = join(root, d)
    try {
      return statSync(dir).isDirectory() && readdirSync(dir).some(f => f.endsWith('.jsonl'))
    } catch {
      return false
    }
  })
}

/** 用户自己带了会话参数时不再加 --continue */
const SESSION_FLAGS = new Set(['-c', '--continue', '-r', '--resume', '--session-id', '--fork-session'])

/**
 * team-claude 的参数 → claude 的参数。--new 是 team-claude 自己的（强制开新会话），其余原样透传。
 * 返回 { args, mode }，mode 是 'continue' | 'new' | 'user'（用户自己带了会话参数）。
 */
export function buildArgs(cfgFile, userArgs, { cwd = process.cwd(), claudeDir } = {}) {
  const forceNew = userArgs.includes('--new')
  const rest = userArgs.filter(a => a !== '--new')
  const userSession = rest.some(a => SESSION_FLAGS.has(a.split('=')[0]))
  let mode = 'new'
  if (userSession) mode = 'user'
  else if (!forceNew && hasPreviousSession(cwd, claudeDir)) mode = 'continue'
  return { args: [...channelArgs(cfgFile), ...(mode === 'continue' ? ['--continue'] : []), ...rest], mode }
}

/**
 * 在 PATH 上找 claude。Windows 上原生安装是 claude.exe，npm 安装是 claude.cmd，先找 .exe。
 * 找不到返回 null。
 */
export function findClaude(env = process.env, platform = process.platform) {
  const names = platform === 'win32' ? ['claude.exe', 'claude.cmd'] : ['claude']
  const dirs = (env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : delimiter).filter(Boolean)
  for (const name of names) {
    for (const d of dirs) {
      const p = join(d, name)
      try {
        if (statSync(p).isFile()) return p
      } catch {}
    }
  }
  return null
}

/**
 * cmd.exe 的一行命令：每个参数加双引号，里面的 `"` 写成 `""`。.cmd 文件只能经 cmd.exe 起，
 * Node 不许直接 spawn 它（CVE-2024-27980 之后），所以自己拼、配 windowsVerbatimArguments。
 */
export function cmdLine(file, args) {
  const quote = s => `"${String(s).replaceAll('"', '""')}"`
  return `"${[file, ...args].map(quote).join(' ')}"`
}

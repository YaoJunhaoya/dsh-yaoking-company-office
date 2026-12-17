/**
 * dsh-yaoking-company-office / tools — team_hire（建岗）/ team_dispatch（派活）/ team_status（看进度）/ team_report（归档汇报）。
 *
 * 两条不可违反的运行时约束：
 *  1. 不静态 import 任何宿主内置包：`link:` 装的包不在 profile 的 node_modules 树内，
 *     静态 import 失败会让预设行 fiber 变 undefined，整个「开发团队」从模式下拉里静默消失。
 *     工具定义因此是手写的 ToolDefinition 字面量（注册表只校验 output.render / output.schema）。
 *  2. 宿主服务（workspaceRegistry / sessionController / workingDirectory）在调用点软取，
 *     取不到返回 typed error，绝不抛——抛出去会吃掉整个 turn。
 *  3. 工具返回值必须是 **lossless JSON**：宿主的 isJsonValue() / snapshotJsonValue()
 *     （dsh-util-values/lib/index.js 的 walkJsonValue）只要遇到一个 undefined 值就判 false，
 *     整次调用直接报 `value is not lossless JSON`，工具当场不可用。
 *     所以「没有值」只能是键不写（`...(x ? { x } : {})`）或给 null，绝不许 `x: maybeUndefined`、
 *     也不许数组里塞 undefined；tool() 的 execute 出口统一再走一遍 jsonSafe() 兜底。
 */
import { randomUUID } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { grantFullAccess } from './permissions.js'
import { employeeAgentsMd, projectAgentsMd, runMarkdown, stamp, stateMd, taskBook } from './templates.js'

export const name = 'company-office-tools'
/** inject 只写确定存在的服务；其余软取。 */
export const inject = ['tools']

/**
 * 员工会话的预设 id。三处必须一致，改的时候一起改：
 *  - cordis.patch.yml 里 preset-company-office-staff 的 config.id
 *  - lib/client.js 的 PRESET_STAFF
 *  - 这里（team_dispatch 建员工会话时传的 agentPreset）
 * 员工预设自带 timed 版 ask_user_question（90s），所以员工不会无限期等人回答。
 */
const STAFF_PRESET = 'staff'

const ROLE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
const RESERVED = new Set(['team', 'runs', 'node_modules'])
const DEFAULT_LIMIT = 200
const MAX_LIMIT = 2_000
const PROMPT_MS = 30_000
/**
 * 「员工会话跑完了」的自动通知。PM 没有事件通道，只能从宿主状态里看：
 * 派活时把 staffSessionId → PM 会话记进 watches，之后每 15 秒读一次 sessionController.list()，
 * 看到「先跑过、现在不在跑」就把一条通知排进该 PM 的队列 —— PM 因此不必反复 team_status。
 * 只在本进程内有效（重启后已派出的会话不再补通知）；通知绝不影响派活本身。
 *
 * 为什么以前一次都没送达（两条都是宿主源码核实过的硬事实）：
 *  1) 会话 id 取错了位置。工具 exec.agent 是 Agent 对象，真会话 id 在 `exec.agent.session.header.id`：
 *     dsh-shell-env/lib/index.js:113 就是这么取 DSH_SESSION_ID 的；`Session.id` 只是
 *     `this.header.id` 的 getter（dsh-session/lib/index.js:1344）；0.2.1 的 agent 注册处还会断言
 *     `agent.id === agent.session.id`（dsh-agent/lib/index.js:514），0.3.0 直接
 *     `const id = session.id`（dsh-agent-loop/lib/index.js:1306）—— 所以 `agent.id` 今天恰好等于会话 id，
 *     但那是实现细节；按 session.header.id 取才是宿主自己在用的稳定路径。
 *  2) `sessionController.prompt(request, signal)` 的第二个参数**必填**：0.2.1
 *     dsh-api-session-controller/lib/index.js:3218（0.3.0 同文件:3814）第一行就是 `signal.throwIfAborted()`。
 *     旧代码三条通知（watcher / 巡检提醒 / 收口通知）都没传 signal，直接 TypeError 落进空 catch ——
 *     所以「一次都没送达」；而派活那条 prompt 传了 deadline(exec, …)（本文件 team_dispatch），所以派活一直正常。
 *
 * 现在所有通知走同一条投递队列（notices）：每个 PM 会话一条 FIFO、一条一条投、不合并；
 * 投递用 `mode:'queue'` 交给宿主排队；投递前先判目标会话（见 deliveryTargetState）：
 * 不存在 / 已归档 → 记 dropped（reason: not-found / archived），不调 prompt、不重试、不转投别人。
 * 0.3.0 的归档门只拦模型步：归档会话的 prompt 会被接受、turn 却不跑，所以必须自己先判，
 * 否则迟到通知会假记成 delivered。其余失败不静默 —— pending 重试（同 requestId，宿主按 requestId
 * 去重，重试不会重复投递），超过次数记 failed。
 * pending 与最近失败原因可在 notificationState() / team_status().notify 里查。
 */
const WATCH_TICK_MS = Number(process.env.DSH_TEAM_WATCH_MS) > 0 ? Number(process.env.DSH_TEAM_WATCH_MS) : 15_000
const WATCH_MAX = 300
const WATCH_GRACE_MS = 90_000
const watches = new Map()
let watchCtx
let watchTimer
const runsDir = (root) => join(root, 'team', 'runs')
const isDir = (path) => { try { return statSync(path).isDirectory() } catch { return false } }
const reasonOf = (error) => (error instanceof Error ? error.message : String(error))
const oneLine = (value) => String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
const placeholder = (value) => !value || /^<.*>$/.test(value) || value.includes('…')

/** limit：正整数生效（超过 2000 截到 2000）；非数字/0/负数回落 200。 */
function limitOf(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return DEFAULT_LIMIT
  return Math.min(value, MAX_LIMIT)
}

/** 取宿主服务：先试属性（inject 过的），再 ctx.get。 */
function service(ctx, key) {
  try { const direct = ctx[key]; if (direct) return direct } catch { /* 未注入直接访问会抛 */ }
  try { return ctx.get(key) ?? undefined } catch { return undefined }
}

/** exec.signal 与自身超时合并。 */
function deadline(exec, ms) {
  const own = AbortSignal.timeout(ms)
  const caller = exec?.signal
  return caller && typeof AbortSignal.any === 'function' ? AbortSignal.any([caller, own]) : own
}

/** 给不吃 AbortSignal 的 await（fs 等）加硬超时。 */
function withTimeout(promise, ms, label) {
  let timer
  const guard = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms) })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

const noCwd = (detail) => ({
  error: 'no-cwd',
  message: `取不到调用方会话的工作目录（${detail}）；不用 process.cwd() 猜`,
  hint: '在项目工作区的会话里调用 team_*；若宿主没有 workingDirectory 服务，这是部署问题，不是参数问题',
})

/** 调用方 agent 的 cwd；取不到就失败——拿 process.cwd() 兜底会在错误位置建 team/ 与 <role>/。 */
async function callerCwd(ctx, exec) {
  const workingDirectory = service(ctx, 'workingDirectory')
  if (!workingDirectory?.ensure) return { failed: noCwd('宿主没有 workingDirectory.ensure') }
  if (!exec?.agent) return { failed: noCwd('调用方没有 agent 身份') }
  try {
    const cwd = await withTimeout(workingDirectory.ensure(exec.agent, deadline(exec, 10_000)), 12_000, 'workingDirectory.ensure')
    if (typeof cwd !== 'string' || !cwd.trim()) return { failed: noCwd('workingDirectory.ensure 返回空路径') }
    return { cwd }
  } catch (error) {
    return { failed: noCwd(reasonOf(error)) }
  }
}

/**
 * 从 from 向上找项目根：含 team/ 或 .git 的第一层，40 层封顶。
 * 都没标记时退回会话 cwd —— 空文件夹里开会话说「招个前端」就能直接开工，
 * 不必先手建 team/ 或 git init。cwd 本身是 / 或家目录时才放弃。
 */
function projectRootOf(from) {
  const start = resolve(from)
  for (let dir = start, depth = 0; depth < 40; depth += 1, dir = dirname(dir)) {
    if (existsSync(join(dir, 'team')) || existsSync(join(dir, '.git'))) return dir
    if (dirname(dir) === dir) break
  }
  if (start === '/' || start === homedir()) return undefined
  return start
}

/** 补齐 ledger：team/runs/ + 项目级 AGENTS.md / STATE.md 骨架（只在缺失时写）。 */
async function ensureProject(root) {
  await mkdir(runsDir(root), { recursive: true })
  const project = basename(root) || root
  const targets = [[join(root, 'AGENTS.md'), projectAgentsMd({ project })], [join(root, 'team', 'STATE.md'), stateMd({ project })]]
  for (const [file, text] of targets) {
    if (existsSync(file)) continue
    try { await withTimeout(writeFile(file, text, 'utf8'), 5_000, `write ${file}`) } catch { /* 便利性文件 */ }
  }
}

/** 写一条 runs 记录；同分钟撞名加 -2 -3，不覆盖。 */
async function writeRun(root, record, body) {
  const dir = runsDir(root)
  await mkdir(dir, { recursive: true })
  const base = `${stamp(record.at)}-${record.role}-${record.kind}`
  let file = join(dir, `${base}.md`)
  for (let n = 2; existsSync(file) && n < 60; n += 1) file = join(dir, `${base}-${n}.md`)
  await withTimeout(writeFile(file, runMarkdown({ ...record, body }), 'utf8'), 10_000, `write ${file}`)
  return file
}

/**
 * 只改 front-matter 的 status 行（不重写正文、不动别的字段）。
 * 派活投递失败时用它把 task 标成 undelivered，避免留下永远没人汇报的「幽灵任务」。
 */
async function updateRunStatus(file, status) {
  const text = await withTimeout(readFile(file, 'utf8'), 5_000, `read ${file}`)
  const end = text.startsWith('---') ? text.indexOf('\n---', 3) : -1
  if (end < 0) throw new Error(`${basename(file)} 没有 front-matter`)
  const head = text.slice(0, end)
  const line = `status: ${oneLine(status)}`
  const next = /^status:[ \t]*.*$/m.test(head)
    ? head.replace(/^status:[ \t]*.*$/m, () => line)
    : `${head}\n${line}`
  const updated = `${next}${text.slice(end)}`
  if (updated === text) return
  await withTimeout(writeFile(file, updated, 'utf8'), 5_000, `write ${file}`)
}

/**
 * 读 team/runs/ 的 .md 窗口：文件名排序后取最后 limit 个。
 * scanned = 实际尝试读的文件数；truncated = 是否被窗口截断（runs 比 limit 多）。
 */
async function readRuns(root, limit) {
  const dir = runsDir(root)
  let names = []
  try { names = (await withTimeout(readdir(dir), 5_000, 'readdir')).filter((file) => file.endsWith('.md')).sort() } catch { names = [] }
  const total = names.length
  const window = total > limit ? names.slice(-limit) : names
  const records = []
  for (const file of window) {
    try { records.push({ file, ...frontMatter(await withTimeout(readFile(join(dir, file), 'utf8'), 5_000, `read ${file}`)) }) } catch { /* 单条坏就丢这一条 */ }
  }
  return { dir, records, scanned: window.length, truncated: total > window.length }
}

/** 只解析首部 ---…--- 的扁平 YAML（我们自己写的字段），够 team_status 配对。未加引号的值去掉行尾 # 注释。 */
function frontMatter(text) {
  const end = text.startsWith('---') ? text.indexOf('\n---', 3) : -1
  if (end < 0) return {}
  const fields = {}
  for (const line of text.slice(3, end).split('\n')) {
    const match = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line)
    if (!match) continue
    let raw = match[2].trim()
    if (raw && raw[0] !== '"' && raw[0] !== "'") raw = raw.replace(/\s+#.*$/, '').trim()
    const list = raw.startsWith('[') && raw.endsWith(']')
    const quoted = raw.length > 1 && (raw[0] === '"' || raw[0] === "'") && raw.at(-1) === raw[0]
    fields[match[1]] = list ? raw.slice(1, -1).split(',').map((s) => s.trim()).filter(Boolean) : quoted ? raw.slice(1, -1) : raw
  }
  return fields
}

/** REPORT.md 的正文：front-matter 之后的部分；没有 front-matter 就整篇。 */
function bodyOf(text) {
  const end = text.startsWith('---') ? text.indexOf('\n---', 3) : -1
  return (end < 0 ? text : text.slice(end + 4)).trim()
}

const byTime = (left, right) => String(left.at ?? '').localeCompare(String(right.at ?? ''))
const atLeast = (at, since) => !since || (Date.parse(at) || 0) >= (Date.parse(since) || 0)

/**
 * 深拷贝一遍，把「值为 undefined」的键与数组元素去掉——工具返回值/状态快照的 lossless JSON 兜底。
 * 只处理普通对象与数组；其它类型（Date、NaN 之类）原样留着：它们同样过不了 isJsonValue，
 * 但那是真 bug，不该在这里悄悄改写。
 */
function jsonSafe(value) {
  if (Array.isArray(value)) return value.filter((item) => item !== undefined).map(jsonSafe)
  if (!value || typeof value !== 'object') return value
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) if (item !== undefined) out[key] = jsonSafe(item)
  return out
}

/** 最近还没汇报的 task（unknown-task 时给 PM 核对用）。 */
function openTasksOf(records, max = 5) {
  const reported = new Set(records.filter((record) => record.kind === 'report' && record.taskId).map((record) => record.taskId))
  return records
    .filter((record) => record.kind === 'task' && record.taskId && !reported.has(record.taskId))
    .sort((left, right) => byTime(right, left) || String(left.file).localeCompare(String(right.file)))
    .slice(0, max)
    .map((record) => ({ taskId: record.taskId, role: record.role, file: record.file, at: record.at, ...(record.title ? { title: record.title } : {}) }))
}

const noProject = (cwd) => ({ error: 'no-project', cwd, message: `会话 cwd 是根目录或家目录（${cwd}），不能当项目根`, hint: '在项目目录里开会话后再调用：项目根决定 <role>/ 与 team/runs/ 的位置' })
const unavailable = (key) => ({ error: 'service-unavailable', service: key, message: `宿主的 ${key} 服务当前不可用；「开发团队」其余功能不受影响`, hint: '确认 dsh 版本与 profile 组合包含该服务；这是部署问题，不是参数问题' })
const params = (properties, required) => ({ type: 'object', properties, additionalProperties: false, ...(required ? { required } : {}) })

/**
 * 工具 exec 里的真会话 id：`exec.agent.session.header.id`。
 * `agent.session.id` 只是 header.id 的 getter（dsh-session/lib/index.js:1344），保留作退路；
 * 不再用 `agent.id` —— 它是 Agent 的运行时身份，只是今天恰好等于会话 id。
 */
function sessionIdOf(exec) {
  const session = exec?.agent?.session
  const id = session?.header?.id ?? session?.id
  return typeof id === 'string' ? id.trim() : ''
}

const NOTICE_HISTORY_MAX = 100
const NOTICE_ATTEMPTS = 3
const NOTICE_RETRY_MS = Number(process.env.DSH_TEAM_NOTICE_RETRY_MS) > 0 ? Number(process.env.DSH_TEAM_NOTICE_RETRY_MS) : 15_000
/** pmSessionId → 通知数组（FIFO）。一条一条投，绝不合并。 */
const notices = new Map()
/** 最近投递结果（含 pending 失败原因 / failed / dropped），team_status 与排障可查。 */
const noticeHistory = []
let noticeTimer
let noticeDrain
/** 每次排入新通知就 +1：投递轮次用它判断「等待期间又来了新活」，来了就续投，不等重试节拍。 */
let noticeVersion = 0

/** 记一条可查痕迹（内存 store），失败/丢弃同时写宿主日志；reason 说明丢弃/失败的结构化原因。 */
function rememberNotice(notice, status, error, reason) {
  noticeHistory.push({
    kind: notice.kind, status, pmSessionId: notice.pmSessionId, role: notice.role, taskId: notice.taskId,
    attempt: notice.attempts, ...(error ? { error } : {}), ...(reason ? { reason } : {}), at: new Date(notice.at).toISOString(),
  })
  if (noticeHistory.length > NOTICE_HISTORY_MAX) noticeHistory.splice(0, noticeHistory.length - NOTICE_HISTORY_MAX)
  if (status !== 'delivered') {
    try { watchCtx?.logger?.warn?.(`company-office notify ${status}: pm=${notice.pmSessionId} role=${notice.role} task=${notice.taskId} attempts=${notice.attempts}${reason ? ` reason=${reason}` : ''} error=${oneLine(error)}`) } catch { /* 没有 logger 也要能跑 */ }
  }
}

function pendingNoticeItems() {
  const items = []
  for (const [pmSessionId, queue] of notices) {
    for (const notice of queue) items.push({ pmSessionId, kind: notice.kind, role: notice.role, taskId: notice.taskId, attempt: notice.attempts, ...(notice.error ? { error: notice.error } : {}), at: new Date(notice.at).toISOString() })
  }
  return items
}

/** 对外可查的通知状态：pending（含最近失败原因）+ 最近结果。 */
export function notificationState() {
  const pending = pendingNoticeItems()
  return jsonSafe({
    pending: pending.length,
    pendingItems: pending,
    recent: noticeHistory.slice(-20),
    counts: {
      delivered: noticeHistory.filter((item) => item.status === 'delivered').length,
      failed: noticeHistory.filter((item) => item.status === 'failed').length,
      dropped: noticeHistory.filter((item) => item.status === 'dropped').length,
    },
  })
}

/** team_status 里的精简版（控制 token：pending 全给，最近只给 5 条）。 */
function notificationSummary() {
  const state = notificationState()
  return { pending: state.pending, pendingItems: state.pendingItems, recent: state.recent.slice(-5), counts: state.counts }
}

/** 排一条通知到该 PM 的队列；没有 PM 会话 id 就不排（不猜、不转投）。 */
function queueNotice({ pmSessionId, kind, role, taskId, title, text }) {
  if (!pmSessionId) return undefined
  const notice = {
    // 这几个字段会原样进 pendingNoticeItems() / noticeHistory（工具返回与状态快照），
    // 缺省写空串而不是留 undefined：undefined 会让整个 team_status 报 lossless JSON。
    id: randomUUID(), pmSessionId, kind, role: String(role ?? ''), taskId: String(taskId ?? ''), title: String(title ?? ''), text: String(text ?? ''),
    attempts: 0, error: '', at: Date.now(),
  }
  const queue = notices.get(pmSessionId) ?? []
  queue.push(notice)
  notices.set(pmSessionId, queue)
  noticeVersion += 1
  void drainNotices()
  return notice
}

/** 只记「丢了一条给某个 PM 的通知」这个事实，不投给任何人。 */
function reportDropped({ pmSessionId, kind, role, taskId, error }) {
  rememberNotice({ kind, pmSessionId, role, taskId, attempts: 0, at: Date.now() }, 'dropped', error)
}

/**
 * 投递前判目标 PM 会话：'archived' / 'not-found' / null（判不了就不拦，交给 prompt）。
 * 用 null 不用 undefined：这个返回值只做控制流判定，但 undefined 一旦被顺手塞进返回对象
 * 就会让工具报 lossless JSON；null 是合法 JSON，语义也一样清楚。
 *
 * 0.3.0 的归档门只拦「模型步」：archived-session-gate 在 `agent/pre-step` 返回 reject
 * （dsh-api-session-controller/src/archived-session-gate.ts:30-33；编译产物 lib/index.js:3220-3222），
 * 判定读的是 `ctx.workspaceRegistry.archivedSessionIds`（同文件 src:47 / lib/index.js:3235）。
 * 所以对归档会话调 prompt 会「成功」但 turn 不跑 —— 通知记 delivered 却永远没人看。
 * 这里在投递前自己判；归档集取不到（老版本/服务缺失）就不拦，保持旧行为。
 *
 * 会话存在性用 sessions.list()：它的 items 只有 sessionId/running 等字段、没有 archived
 * （src/types.ts:99-112），归档信息只能从 workspaceRegistry 取。客户端 `sessions.binding(id)`
 * 只回答「有没有活着的 binding」、不表达归档（src/client/sessions/service.ts:106），宿主侧不用它。
 */
async function deliveryTargetState(pmSessionId) {
  const id = String(pmSessionId)
  const registry = service(watchCtx, 'workspaceRegistry')
  try {
    const archived = registry?.archivedSessionIds
    if (Array.isArray(archived) && archived.some((item) => String(item) === id)) return 'archived'
  } catch { /* 取不到归档集：不拦 */ }
  const sessions = service(watchCtx, 'sessionController')
  if (!sessions?.list) return null
  try {
    const listed = await withTimeout(sessions.list({}, AbortSignal.timeout(8_000)), 10_000, 'notify target list')
    const items = listed?.items
    if (Array.isArray(items) && !items.some((item) => String(item?.sessionId) === id)) return 'not-found'
  } catch { /* list 失败：不拦，prompt 自己会报 session/not-found */ }
  return null
}

/** 投一条；投递前先判目标（不存在/已归档 → dropped，不调 prompt）；其余失败：不存在 → 丢弃，其他 → 可重试。 */
async function deliverNotice(notice) {
  const target = await deliveryTargetState(notice.pmSessionId)
  if (target === 'archived') {
    return { ok: false, dropped: true, reason: 'archived', error: `archived: PM 会话 ${notice.pmSessionId} 已归档（archived-session-gate 会拒绝它的 turn），通知不投` }
  }
  if (target === 'not-found') {
    return { ok: false, dropped: true, reason: 'not-found', error: `not-found: PM 会话 ${notice.pmSessionId} 不在 sessions.list() 里，通知不投` }
  }
  const sessions = service(watchCtx, 'sessionController')
  if (!sessions?.prompt) return { ok: false, error: 'sessionController.prompt 不可用' }
  try {
    await withTimeout(sessions.prompt({
      requestId: notice.id, sessionId: notice.pmSessionId, mode: 'queue', content: [{ type: 'text', text: notice.text }],
    }, AbortSignal.timeout(PROMPT_MS)), PROMPT_MS + 5_000, 'notify prompt')
    return { ok: true }
  } catch (error) {
    const message = reasonOf(error)
    return { ok: false, error: message, gone: /session\/not-found|not found|unknown session|no such session/i.test(message) }
  }
}

/** 还有 pending 才排下一次重试；空队列自动停表（不空转）。 */
function scheduleNoticeRetry() {
  const hasPending = [...notices.values()].some((queue) => queue.length > 0)
  if (!hasPending) {
    if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = undefined }
    return
  }
  if (noticeTimer) return
  noticeTimer = setTimeout(() => { noticeTimer = undefined; void drainNotices() }, NOTICE_RETRY_MS)
  noticeTimer.unref?.()
}

/**
 * 一条一条投（每个 PM FIFO，互不合并、不互相插队）。同一时刻只有一轮在跑；
 * 投递过程中新排进来的通知（别的 PM、或同一 PM 的下一名员工）会在本轮结束后立刻续投，
 * 因此多个员工陆续完成 = 多条独立消息按完成顺序送达；PM 侧由宿主 `mode:'queue'` 排队逐条处理。
 * 可重试的失败留在队头并记 nextAttemptAt，等重试节拍再投（force 供测试/排障立即重试）。
 */
async function drainNotices(force = false) {
  if (noticeDrain) return noticeDrain
  noticeDrain = (async () => {
    while (notices.size) {
      const version = noticeVersion
      let progressed = false
      for (const [pmSessionId, queue] of [...notices]) {
        while (queue.length) {
          const notice = queue[0]
          if (!force && notice.nextAttemptAt && notice.nextAttemptAt > Date.now()) break // 等重试节拍
          const result = await deliverNotice(notice)
          if (result.ok) {
            queue.shift()
            rememberNotice(notice, 'delivered', '')
            progressed = true
            continue
          }
          // 投递前就判定目标不可用（不存在 / 已归档）：不调 prompt、不重试、不转投别人。
          if (result.dropped) {
            queue.shift()
            rememberNotice(notice, 'dropped', result.error, result.reason)
            progressed = true
            continue
          }
          notice.attempts += 1
          notice.error = result.error
          if (result.gone) {
            // PM 会话已结束/不存在：静默丢弃，不转投别人。
            queue.shift()
            rememberNotice(notice, 'dropped', result.error, 'not-found')
            progressed = true
          } else if (notice.attempts >= NOTICE_ATTEMPTS) {
            queue.shift()
            rememberNotice(notice, 'failed', result.error)
            progressed = true
          } else {
            notice.nextAttemptAt = Date.now() + NOTICE_RETRY_MS
            rememberNotice(notice, 'pending', result.error)
            break // 留在队头，下次重试仍按原顺序
          }
        }
        if (!queue.length) notices.delete(pmSessionId)
      }
      if (!progressed && noticeVersion === version) break
    }
  })().finally(() => { noticeDrain = undefined; scheduleNoticeRetry() })
  return noticeDrain
}

/** 员工会话结束 → 给派它的那个 PM 排一条极短通知（PM 因此不必轮询 team_status）。 */
function notifyPm(watch) {
  return queueNotice({
    pmSessionId: watch.pmSessionId,
    kind: 'staff-done',
    role: watch.role,
    taskId: watch.taskId,
    title: watch.title,
    text: `【自动通知】${watch.role} 的会话已结束（taskId ${watch.taskId.slice(0, 8)}${watch.title ? `，${watch.title}` : ''}）。`
      + `用 team_status 看它有没有写 ${watch.role}/REPORT.md：有就 team_report 归档并打开产出验收；没写就直接问它或重派。`,
  })
}

/** 一轮扫描：只认「见过 running、现在不在跑」的会话；刚派出去还没开跑的不算。 */
async function pollWatches() {
  if (!watches.size || !watchCtx) return
  const sessions = service(watchCtx, 'sessionController')
  if (!sessions?.list) return
  let running
  try {
    const listed = await withTimeout(sessions.list({}, AbortSignal.timeout(8_000)), 10_000, 'watcher list')
    running = new Map((listed?.items ?? []).map((item) => [String(item.sessionId), Boolean(item.running)]))
  } catch { return }
  for (const [sessionId, watch] of [...watches]) {
    const state = running.get(sessionId)
    if (state === true) { watch.sawRunning = true; continue }
    if (state !== false) continue
    if (!watch.sawRunning && Date.now() - watch.at < WATCH_GRACE_MS) continue
    watches.delete(sessionId)
    void notifyPm(watch)
  }
  if (!watches.size && watchTimer) { clearInterval(watchTimer); watchTimer = undefined }
}

/** 有活才开定时器；watches 空了自动关（不空转）。 */
function startWatching() {
  if (watchTimer) return
  watchTimer = setInterval(() => { void pollWatches() }, WATCH_TICK_MS)
  watchTimer.unref?.()
}

/* ------------------------------------------------------------------------- *
 * 派活兜底巡检（与上面 15 秒会话 watcher 是两条独立路径，刻意不合并）
 *
 * watcher 管「会话跑完 → 尽快通知」；巡检管「派出去的活过了一阵还没收口」：
 *  - team_dispatch 投递成功后把 task 登记进 sweeps；
 *  - 每 DSH_TEAM_SWEEP_MS（默认 20 分钟）扫一次 team/runs/，看登记过的 task 有没有 report；
 *  - 没 report 且员工会话明确已停 → 给 PM 会话投一条提醒，同一个 task 只提醒一次；
 *  - 某个 PM 名下的派活全部收口 → 停表并投一条「本会话派活已全部收口，巡检关闭」；
 *  - PM 会话自己不在 running → 静默清掉它名下的登记，不投任何消息；
 *  - 只登记本进程派出的活（重启后不补提醒），避免把历史 task 当成这轮的未完成派活。
 * 全部状态在内存里；任何失败都不影响派活本身。
 * ------------------------------------------------------------------------- */
const SWEEP_DEFAULT_MS = 1_200_000
const SWEEP_MAX = 300
const sweeps = new Map()
const sweepClosedNotified = new Set()
let sweepCtx
let sweepTimer
let sweepDelay = 0

/** 每次调度时现读 env：测试可以中途把 DSH_TEAM_SWEEP_MS 调小，不必重启。 */
function sweepIntervalMs() {
  const raw = Number(process.env.DSH_TEAM_SWEEP_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : SWEEP_DEFAULT_MS
}

/** 投递成功后登记：以 taskId 为键，同一 task 不会登记两次。 */
function registerSweep({ root, role, taskId, title, sessionId, pmSessionId }) {
  if (!root || !taskId || !sessionId || !pmSessionId) return
  sweeps.set(taskId, { root, role, taskId, title, sessionId, pmSessionId, reminded: false, at: Date.now() })
  sweepClosedNotified.delete(String(pmSessionId))
  if (sweeps.size > SWEEP_MAX) {
    // 超上限丢最早的一条（Map 保序）；和 watcher 的 WATCH_MAX 一样只是防内存无界。
    const oldest = sweeps.keys().next().value
    if (oldest !== taskId) sweeps.delete(oldest)
  }
  scheduleSweep()
}

function stopSweep() {
  if (!sweepTimer) return
  clearTimeout(sweepTimer)
  sweepTimer = undefined
  sweepDelay = 0
}

/**
 * 有登记才排下一轮；单条 setTimeout 链，避免 setInterval 在慢扫描上堆积。
 * env 调小（测试常用）时立刻按新间隔重排，否则要等旧的长定时器到期才生效。
 */
function scheduleSweep() {
  if (!sweepCtx || !sweeps.size) return
  const delay = sweepIntervalMs()
  if (sweepTimer) {
    if (delay >= sweepDelay) return
    clearTimeout(sweepTimer)
    sweepTimer = undefined
  }
  sweepDelay = delay
  sweepTimer = setTimeout(() => { sweepTimer = undefined; void runSweep() }, delay)
  sweepTimer.unref?.()
}

/** 一条提醒：role、taskId、任务名、会话状态都在正文里，PM 不必再查；走同一投递队列。 */
function queueReminder(sweep, state) {
  const title = sweep.title ? `「${sweep.title}」` : '（未命名任务）'
  return queueNotice({
    pmSessionId: sweep.pmSessionId,
    kind: 'sweep-remind',
    role: sweep.role,
    taskId: sweep.taskId,
    title: sweep.title,
    text: `【派活巡检】role：${sweep.role}；taskId：${sweep.taskId}；任务名：${title}；`
      + `会话状态：已停止（running=${state}，session ${sweep.sessionId}）。team/runs/ 里还没有这条 task 的 report。`
      + `去 ${sweep.role}/REPORT.md 看一眼：写了就 team_report 归档并验收；没写就催它或重派（同一条只提醒一次）。`,
  })
}

function queueSweepClosed(pmSessionId) {
  return queueNotice({
    pmSessionId,
    kind: 'sweep-close',
    role: '',
    taskId: '',
    text: '【派活巡检】本会话派活已全部收口，巡检关闭。',
  })
}

/**
 * 一轮巡检：
 *  1) PM 会话不在 list 里（已删除/不存在）→ 丢弃它名下的登记（静默，不转投别人）；
 *     PM 只是空闲（running=false）**不算**结束 —— 派完活 PM 本来就在等，旧代码在这里把登记全删了；
 *  2) 按项目根读 team/runs/，已经有同 taskId report 的登记算收口；
 *  3) 还没 report 且员工会话明确 running=false → 排一条提醒（同一个 task 只排一次，走通知队列）；
 *  4) 某个 PM 的登记清空 → 排一条关闭通知；全部清空 → 停表。
 */
async function runSweep() {
  if (!sweepCtx || !sweeps.size) return
  const ctx = sweepCtx
  const sessions = service(ctx, 'sessionController')
  if (!sessions?.list || !sessions?.prompt) { scheduleSweep(); return }
  let running
  try {
    const listed = await withTimeout(sessions.list({}, AbortSignal.timeout(8_000)), 10_000, 'sweep list')
    running = new Map((listed?.items ?? []).map((item) => [String(item.sessionId), Boolean(item.running)]))
  } catch {
    scheduleSweep()
    return
  }
  // 1) PM 会话已不存在才丢弃；空闲（running=false）照常提醒。
  for (const [taskId, sweep] of [...sweeps]) {
    if (running.has(String(sweep.pmSessionId))) continue
    sweeps.delete(taskId)
    reportDropped({ pmSessionId: sweep.pmSessionId, kind: 'sweep-remind', role: sweep.role, taskId, error: 'pm-session-missing' })
  }
  // 2) 按根读 team/runs/；只认 report 的 taskId，和 team_status 的配对口径一致。
  const reportedByRoot = new Map()
  for (const sweep of sweeps.values()) if (!reportedByRoot.has(sweep.root)) reportedByRoot.set(sweep.root, new Set())
  for (const [root, reported] of reportedByRoot) {
    try {
      const runs = await readRuns(root, MAX_LIMIT)
      for (const record of runs.records) if (record.kind === 'report' && record.taskId) reported.add(record.taskId)
    } catch { /* 读不到 runs 就这轮不判收口，下一轮再试 */ }
  }
  const closed = new Set()
  for (const [taskId, sweep] of [...sweeps]) {
    if (!reportedByRoot.get(sweep.root)?.has(taskId)) continue
    sweeps.delete(taskId)
    closed.add(String(sweep.pmSessionId))
  }
  // 3) 员工会话明确停了、还没 report：每个 task 只排一次提醒（排队失败会留在 pending 里可查）。
  for (const sweep of [...sweeps.values()]) {
    if (sweep.reminded) continue
    const state = running.get(String(sweep.sessionId))
    if (state !== false) continue
    queueReminder(sweep, state)
    sweep.reminded = true
  }
  // 4) 收口：只对「原本有登记、现在清空、且 PM 会话还在」的会话排一次关闭通知。
  const hasPending = new Set([...sweeps.values()].map((sweep) => String(sweep.pmSessionId)))
  for (const pmSessionId of closed) {
    if (hasPending.has(pmSessionId) || sweepClosedNotified.has(pmSessionId)) continue
    if (!running.has(pmSessionId)) continue
    sweepClosedNotified.add(pmSessionId)
    queueSweepClosed(pmSessionId)
  }
  if (sweeps.size) scheduleSweep()
  else stopSweep()
}

/** 自测/排障用：当前巡检状态（不改变任何东西）。 */
export function dispatchSweepState() {
  return { pending: sweeps.size, active: Boolean(sweepTimer), tasks: [...sweeps.keys()] }
}

/**
 * 仅供单元测试/排障：直接驱动通知与巡检的内部节拍，不新增工具、不改生产行为。
 * 生产代码不会读这个对象；工具注册表也看不到它。
 */
export const __test = {
  sessionIdOf,
  queueNotice,
  pollWatches,
  runSweep,
  drainNotices,
  notificationState,
  pendingNoticeItems,
  noticeHistory,
  notices,
  watches,
  sweeps,
  /** 等当前一轮投递结束（测试用；没有在投就立即 resolve）。 */
  drainIdle: () => noticeDrain ?? Promise.resolve(),
  /** 清空内存状态与定时器（测试用）。 */
  reset() {
    watches.clear()
    sweeps.clear()
    notices.clear()
    noticeHistory.length = 0
    sweepClosedNotified.clear()
    if (watchTimer) { clearInterval(watchTimer); watchTimer = undefined }
    if (sweepTimer) { clearTimeout(sweepTimer); sweepTimer = undefined }
    if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = undefined }
    sweepDelay = 0
  },
}

/** 四个工具共用的前置：校验 role、取调用方 cwd、定位项目根。 */
async function locate(ctx, exec, role) {
  if (!ROLE_RE.test(role)) return { failed: { error: 'bad-role', role, message: 'role 必须是单段 kebab：小写字母/数字/连字符，≤40 字符，不含 / . .. 与空格' } }
  if (RESERVED.has(role)) return { failed: { error: 'bad-role', role, message: `role 不能用保留名 ${role}` } }
  const got = await callerCwd(ctx, exec)
  if (got.failed) return { failed: got.failed }
  const root = projectRootOf(got.cwd)
  if (!root) return { failed: noProject(got.cwd) }
  const marked = existsSync(join(root, 'team')) || existsSync(join(root, '.git'))
  return { cwd: got.cwd, root, marked }
}

/**
 * 手写 ToolDefinition：不经 defineTool，也不 import 任何宿主内置包。
 * 出口统一走 jsonSafe()：四个工具的返回值一律是 lossless JSON（见文件头第 3 条），
 * 任何一处漏写 `x: undefined` 只会让那个键消失，不会让整个工具报 lossless JSON。
 */
function tool({ name, description, parameters, execute }) {
  return {
    name,
    description,
    parameters,
    output: { schema: {}, render: (_args, value) => [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] },
    execute: async (...args) => jsonSafe(await execute(...args)),
  }
}

const ROLE_PARAM = { type: 'string', description: '单段 kebab 岗位名（fe / qa / back-end）；不能是 team' }

const hire = (ctx) => tool({
  name: 'team_hire',
  description:
    '招一个员工：在项目根下建 <role>/ 目录、写该岗位的 AGENTS.md、并把它注册成 DSH 工作区（员工就是子工作区）。'
    + '项目根 = 从你的 cwd 向上第一个含 team/ 或 .git 的目录；没有就用 cwd 本身（空文件夹里也能直接开工）。'
    + 'AGENTS.md 已存在时不覆盖，返回 agentsMd:"kept"。同一个 role 可重复调用（幂等）。',
  parameters: params({
    role: ROLE_PARAM,
    title: { type: 'string', description: '中文岗位名（如 前端），用于 AGENTS.md 标题与工作区标题' },
    duty: { type: 'string', description: '职责与边界：干什么、不干什么、产出放哪。会原样写进 AGENTS.md，越具体越好' },
    readFirst: { type: 'array', items: { type: 'string' }, description: '动手前先读哪些文件（相对项目根），依次写进「先读」段' },
  }, ['role', 'duty']),
  async execute(args, exec) {
    const role = String(args.role ?? '').trim()
    const spot = await locate(ctx, exec, role)
    if (spot.failed) return spot.failed
    const duty = String(args.duty ?? '').trim()
    if (!duty) return { error: 'bad-request', message: 'duty 不能为空：写清这个岗位干什么、不干什么、产出放哪' }
    const registry = service(ctx, 'workspaceRegistry')
    if (!registry?.resolveByPath || !registry?.create) return unavailable('workspaceRegistry')
    const title = typeof args.title === 'string' && args.title.trim() ? args.title.trim() : role
    const roleDir = join(spot.root, role)
    if (existsSync(roleDir) && !isDir(roleDir)) return { error: 'path-conflict', path: roleDir, message: '同名文件已存在，无法建员工目录' }
    try {
      await mkdir(roleDir, { recursive: true })
      await ensureProject(spot.root)
    } catch (error) {
      return { error: 'ensure-failed', path: roleDir, message: reasonOf(error), hint: '目录或 team/ 骨架没建起来；先查项目根权限与磁盘' }
    }
    const agentsPath = join(roleDir, 'AGENTS.md')
    let agentsMd = 'kept'
    if (!existsSync(agentsPath)) {
      try {
        await withTimeout(writeFile(agentsPath, employeeAgentsMd({ role, title, duty, readFirst: args.readFirst }), 'utf8'), 5_000, 'write AGENTS.md')
        agentsMd = 'created'
      } catch (error) {
        return { error: 'write-failed', path: agentsPath, message: reasonOf(error) }
      }
    }
    let workspaceId = null
    let degraded
    try {
      const existing = await withTimeout(registry.resolveByPath(roleDir), 10_000, 'resolveByPath')
      const workspace = existing ?? (await withTimeout(registry.create(roleDir, title), 10_000, 'workspaceRegistry.create'))
      workspaceId = workspace?.id ?? null
    } catch (error) {
      degraded = `workspace-register-failed: ${reasonOf(error)}`
    }
    return {
      role, path: roleDir, projectRoot: spot.root, workspaceId, agentsMd, created: agentsMd === 'created',
      ...(degraded ? { degraded } : {}),
      ...(spot.marked ? {} : { marked: false, warning: '没找到 team/ 或 .git 标记，项目根取自会话 cwd；如果这不是项目目录，先确认会话工作区再招人' }),
      hint: '侧栏 View options → Group by → Workspace Tree 才看得到项目下的子工作区；默认 WorkSpace 是平铺',
    }
  },
})

const dispatch = (ctx) => tool({
  name: 'team_dispatch',
  description:
    '给员工派活：在 <role>/ 工作区用员工预设 staff 新建一个会话，把任务书当第一条消息投进去，并在 team/runs/ 写一条 task。'
    + '建好后会顺便把该会话设成「完全权限」（preset danger-full-access，即不再弹人工审批）；设不上只在返回值里记 degraded，不影响派活。'
    + '投递失败会把已写的 task 改成 status: undelivered 并返回 delivered:false（不重试、不删文件）。'
    + '返回 accepted:true 只表示「已投递」，不代表做完——绝不等待员工完成。'
    + '员工会话一结束，PM 会话会自动收到一条【自动通知】（不用轮询 team_status）。'
    + '任务书写短：做什么、产出放哪、怎么算完，三五句话就够；不要写背景长文。',
  parameters: params({
    role: ROLE_PARAM,
    task: { type: 'string', description: '任务书正文（会连同岗位与收工约定一起投给员工）' },
    title: { type: 'string', description: '一句话任务名，写进 task 记录的 front-matter' },
  }, ['role', 'task']),
  async execute(args, exec) {
    const role = String(args.role ?? '').trim()
    const spot = await locate(ctx, exec, role)
    if (spot.failed) return spot.failed
    const task = String(args.task ?? '').trim()
    if (!task) return { error: 'bad-request', message: 'task 不能为空：写清做什么、参考什么、产出放哪、怎么算完' }
    const roleDir = join(spot.root, role)
    if (!isDir(roleDir)) return { error: 'unknown-role', role, message: `没有 ${role}/ 目录，先招人`, hint: `先 team_hire("${role}", duty:"…")` }
    const registry = service(ctx, 'workspaceRegistry')
    const sessions = service(ctx, 'sessionController')
    if (!registry?.resolveByPath || !registry?.create) return unavailable('workspaceRegistry')
    if (!sessions?.create || !sessions?.prompt) return unavailable('sessionController')
    let workspace
    try {
      workspace = await withTimeout(registry.resolveByPath(roleDir), 10_000, 'resolveByPath')
      if (!workspace) workspace = await withTimeout(registry.create(roleDir, role), 10_000, 'workspaceRegistry.create')
    } catch (error) {
      return { error: 'unknown-role', role, message: reasonOf(error), hint: `先 team_hire("${role}", duty:"…")` }
    }
    if (!workspace?.id) return { error: 'unknown-role', role, message: `${role}/ 还没有对应工作区` }
    const taskId = randomUUID()
    const at = new Date()
    const title = typeof args.title === 'string' ? args.title.trim() : ''
    let sessionId
    try {
      const created = await withTimeout(sessions.create({ workspaceId: workspace.id, agentPreset: STAFF_PRESET }), 20_000, 'sessionController.create')
      sessionId = created?.sessionId
      if (!sessionId) throw new Error('create 没有返回 sessionId')
    } catch (error) {
      const presetIssue = /preset/i.test(reasonOf(error))
      return { error: presetIssue ? 'preset-unavailable' : 'create-failed', taskId, message: reasonOf(error), hint: presetIssue ? `${STAFF_PRESET} 预设未注册或已 broken；不降级、不重试——先修好预设再派活` : '会话没建起来，没有派活；先试 team_status 确认角色与工作区仍在' }
    }
    // 会话已经在 store 里、初始权限也已 pin（dsh-agent-loop/lib/index.js:1790-1794 先 enter+announce 才 resolve），
    // 所以这里立刻覆盖成完全权限；设不上只降级，绝不让派活失败。
    let permission
    try {
      permission = await withTimeout(grantFullAccess(ctx, sessionId), 10_000, 'permissionPresets.set')
    } catch (error) {
      permission = { reason: reasonOf(error) }
    }
    const degraded = permission?.reason ? `full-access-not-set: ${permission.reason}` : undefined
    // 会话结束的自动通知：记下「哪个员工会话、归哪个 PM 会话」。
    // pmSessionId 必须是真会话 id：exec.agent.session.header.id（见文件头与 sessionIdOf 的源码注释）。
    // 取不到就不记 watch/sweep（返回里 notify.watching=false 说明原因），派活本身照常成功。
    const pmSessionId = sessionIdOf(exec)
    if (pmSessionId) {
      watches.set(sessionId, { pmSessionId, role, taskId, title, sawRunning: false, at: Date.now() })
      if (watches.size > WATCH_MAX) watches.delete(watches.keys().next().value)
      startWatching()
    }
    let runFile
    try {
      runFile = await writeRun(spot.root, { kind: 'task', taskId, role, status: 'assigned', at, session: sessionId, title, files: [] }, `## 任务书\n\n${task}\n\n本次会话：${sessionId}（${STAFF_PRESET} 预设，工作区 ${workspace.id}${permission?.preset ? `，权限 ${permission.preset}` : ''}）`)
    } catch (error) {
      watches.delete(sessionId)
      return { error: 'run-write-failed', taskId, sessionId, message: reasonOf(error), hint: '会话已建但流水账写不进去，先查 team/runs/ 权限' }
    }
    let delivered = true
    try {
      await withTimeout(sessions.prompt({ requestId: randomUUID(), sessionId, mode: 'queue', content: [{ type: 'text', text: taskBook({ taskId, role, root: spot.root, task }) }] }, deadline(exec, PROMPT_MS)), PROMPT_MS + 5_000, 'sessionController.prompt')
    } catch (error) {
      delivered = false
      watches.delete(sessionId)
      // 事务化：task 已经落盘，投递失败就把它标成 undelivered，避免留下永远没人汇报的「幽灵任务」。
      let marked = true
      try { await updateRunStatus(runFile, 'undelivered') } catch { marked = false }
      return {
        error: 'prompt-rejected', taskId, sessionId, runFile, delivered: false, ...(marked ? {} : { statusUpdated: false }),
        message: reasonOf(error),
        hint: marked
          ? '未重试（避免重复投递）；task 已标 undelivered，会话已存在，可直接打开它确认，或用 team_status 观察'
          : '未重试（避免重复投递）；task 已写但 status 没改成 undelivered（statusUpdated:false），请人工核对这条 task',
      }
    }
    // 兜底巡检：投递成功才登记（失败的任务已标 undelivered，不该再催）。
    if (pmSessionId) registerSweep({ root: spot.root, role, taskId, title, sessionId, pmSessionId })
    return {
      taskId, sessionId, runFile, accepted: true, delivered,
      ...(permission?.preset ? { permission: permission.preset } : {}),
      ...(degraded ? { degraded } : {}),
      notify: pmSessionId
        ? { watching: true, pmSessionId, pending: notificationState().pending }
        : { watching: false, reason: '取不到调用方会话 id（exec.agent.session.header.id）；本次不监控、不通知' },
      hint: 'accepted 只表示已投递。员工会话一结束你会自动收到一条【自动通知】，在那之前不要反复 team_status；验收自己读文件',
    }
  },
})

const status = (ctx) => tool({
  name: 'team_status',
  description:
    '读 team/runs/，按 front-matter 的 taskId 配对 task 与 report，回每个岗位的摘要：openTasks（有 task 无 report）与'
    + 'lastReport 的 front-matter（file/at/status/taskId）。只回摘要，报告正文要自己读文件。'
    + 'limit 控制扫描窗口（默认 200，最大 2000），返回 scanned（实际扫了几个文件）与 truncated（是否被截断）。'
    + 'since 同时过滤 task 与 report，避免「任务被滤掉、lastReport 却更早」的自相矛盾。'
    + 'running 取该岗位最新 task 的 session（没有 task 才退到 report 的）；拿不到服务→degraded:"session-state-unavailable"，会话查不到→"session-state-unknown"。',
  parameters: params({
    role: ROLE_PARAM,
    since: { type: 'string', description: 'ISO 时间；只统计 at 不早于它的 task/report' },
    limit: { type: 'integer', description: '最多扫多少个 runs 文件（默认 200，最大 2000；超过 2000 截到 2000，非整数/≤0 回落 200）' },
  }),
  async execute(args, exec) {
    const got = await callerCwd(ctx, exec)
    if (got.failed) return got.failed
    const root = projectRootOf(got.cwd)
    if (!root || !existsSync(join(root, 'team'))) return { error: 'no-team', cwd: got.cwd, message: '没找到 team/ 目录', hint: '先 team_hire 招一个岗位（会顺带建 team/runs/）' }
    const limit = limitOf(args.limit)
    const { dir, records, scanned, truncated } = await readRuns(root, limit)
    const since = typeof args.since === 'string' ? args.since.trim() : ''
    const wanted = typeof args.role === 'string' ? args.role.trim() : ''
    // since 同时过滤 task 与 report：配对只在这个窗口内成立，避免「任务被滤掉、lastReport 却更早」的自相矛盾。
    const inWindow = (record) => atLeast(record.at, since)
    const tasks = records.filter((record) => record.kind === 'task' && record.taskId && inWindow(record))
    const taskById = new Map()
    for (const record of records) {
      if (record.kind !== 'task' || !record.taskId) continue
      const seen = taskById.get(record.taskId)
      if (!seen || byTime(seen, record) <= 0) taskById.set(record.taskId, record)
    }
    const reports = records.filter((record) => record.kind === 'report' && record.taskId && inWindow(record))
    const reportsByTask = new Map()
    for (const record of reports) {
      const seen = reportsByTask.get(record.taskId)
      if (!seen || byTime(seen, record) <= 0) reportsByTask.set(record.taskId, record)
    }
    // report 的归属：task 还在扫描窗口里就用 task 的 role（taskId 是唯一键）；task 被挤出窗口才退到 report 自己的 role。
    const ownerRole = (record) => String(taskById.get(record.taskId)?.role ?? record.role ?? '')
    const sessions = service(ctx, 'sessionController')
    let running
    if (sessions?.list) {
      try {
        const listed = await withTimeout(sessions.list({}, deadline(exec, 8_000)), 10_000, 'sessionController.list')
        running = new Map((listed?.items ?? []).map((item) => [String(item.sessionId), Boolean(item.running)]))
      } catch { running = undefined }
    }
    const roles = new Set()
    for (const record of tasks) if (record.role) roles.add(String(record.role))
    for (const record of reports) { const role = ownerRole(record); if (role) roles.add(role) }
    const members = [...roles].filter((role) => !wanted || role === wanted).map((role) => {
      const ownTasks = tasks.filter((record) => String(record.role) === role).sort(byTime)
      const ownReports = reports.filter((record) => ownerRole(record) === role).sort(byTime)
      const openTasks = ownTasks
        .filter((record) => !reportsByTask.has(record.taskId))
        .map((record) => ({ taskId: record.taskId, file: record.file, at: record.at, ...(record.status ? { status: record.status } : {}), ...(record.title ? { title: record.title } : {}) }))
      const report = ownReports.at(-1)
      // 先取最新 task 的 session；没有 task 才退到 report 的 session（之前是反的）。
      const sessionId = String(ownTasks.at(-1)?.session ?? report?.session ?? '')
      return { role, running: running && sessionId ? running.get(sessionId) ?? null : null, openTasks, ...(report ? { lastReport: { file: report.file, at: report.at, status: report.status, taskId: report.taskId } } : {}) }
    })
    const degraded = !running ? 'session-state-unavailable' : members.some((member) => member.running === null) ? 'session-state-unknown' : undefined
    return { projectRoot: root, runs: dir, limit, scanned, truncated, members, ...(degraded ? { degraded } : {}), notify: notificationSummary() }
  },
})

const report = (ctx) => tool({
  name: 'team_report',
  description:
    '把员工 <role>/REPORT.md 归档成 team/runs/<时间>-<role>-report.md：读 REPORT.md 的 front-matter，'
    + 'taskId 优先取参数、其次取 front-matter，必须是 team/runs/ 里一条还没汇报的 task。'
    + '匹配不到、REPORT.md 不存在或缺 taskId 都返回 typed error 且不写文件（unknown-task 会附最近 openTasks）。'
    + 'status 取参数 > front-matter > done，正文取 front-matter 之后的部分；同一 task 只归档一次。',
  parameters: params({
    role: ROLE_PARAM,
    taskId: { type: 'string', description: 'taskId；不传则用 REPORT.md front-matter 里的' },
    status: { type: 'string', description: '汇报状态（done / blocked）；不传则用 front-matter，再缺省 done' },
    files: { type: 'array', items: { type: 'string' }, description: '本次产出文件（相对项目根）；不传则用 front-matter 的 files' },
  }, ['role']),
  async execute(args, exec) {
    const role = String(args.role ?? '').trim()
    const spot = await locate(ctx, exec, role)
    if (spot.failed) return spot.failed
    const sourceFile = join(spot.root, role, 'REPORT.md')
    if (!existsSync(sourceFile)) {
      return { error: 'missing-report', role, sourceFile, message: `没有 ${role}/REPORT.md`, hint: '员工收工时写本目录 REPORT.md；没写汇报就不要归档' }
    }
    let text
    try { text = await withTimeout(readFile(sourceFile, 'utf8'), 5_000, 'read REPORT.md') } catch (error) {
      return { error: 'read-failed', sourceFile, message: reasonOf(error) }
    }
    const meta = frontMatter(text)
    const taskId = oneLine(args.taskId) || oneLine(meta.taskId)
    if (!taskId) {
      return { error: 'bad-request', sourceFile, message: '缺少 taskId：参数和 REPORT.md 的 front-matter 里都没有', hint: 'taskId 在 team_dispatch 的返回里；照抄进 REPORT.md 的 front-matter' }
    }
    const runs = await readRuns(spot.root, MAX_LIMIT)
    const task = runs.records.filter((record) => record.kind === 'task' && record.taskId === taskId).sort(byTime).at(-1)
    if (!task) {
      return {
        error: 'unknown-task', taskId, sourceFile, scanned: runs.scanned, truncated: runs.truncated,
        openTasks: openTasksOf(runs.records),
        message: `team/runs/ 里找不到 taskId ${taskId} 对应的 task`,
        hint: '核对 taskId 是否抄错；openTasks 是最近还没汇报的任务',
      }
    }
    const existing = runs.records.filter((record) => record.kind === 'report' && record.taskId === taskId).sort(byTime).at(-1)
    if (existing) {
      return { error: 'already-reported', taskId, sourceFile, existingReport: existing.file, message: '这条 task 已经归档过汇报，不重复写', hint: '要重写先人工处理已有的 report 记录；本工具不覆盖' }
    }
    if (task.role && String(task.role) !== role) {
      return { error: 'role-mismatch', taskId, role, taskRole: task.role, sourceFile, message: `task 属于 ${task.role}，但这次按 ${role} 归档`, hint: '检查 REPORT.md 是否放错岗位目录，或 taskId 抄错' }
    }
    const body = bodyOf(text)
    if (!body) {
      return { error: 'bad-request', taskId, sourceFile, message: 'REPORT.md 只有 front-matter，没有正文', hint: '正文写三段：做了什么 / 文件在哪 / 卡在哪' }
    }
    const metaStatus = oneLine(meta.status)
    const status = oneLine(args.status) || (placeholder(metaStatus) ? '' : metaStatus) || 'done'
    const files = Array.isArray(args.files)
      ? args.files.map((file) => oneLine(file)).filter(Boolean)
      : Array.isArray(meta.files) ? meta.files.map((file) => oneLine(file)).filter((file) => !placeholder(file)) : []
    const session = placeholder(oneLine(meta.session)) ? oneLine(task.session) : oneLine(meta.session)
    let reportFile
    try {
      reportFile = await writeRun(spot.root, { kind: 'report', taskId, role, status, at: new Date(), session, files }, body)
    } catch (error) {
      return { error: 'run-write-failed', taskId, sourceFile, message: reasonOf(error), hint: 'REPORT.md 没问题，但 team/runs/ 写不进去；先查目录权限' }
    }
    return { reportFile, taskId, status, paired: true }
  },
})

/** 注册四个工具；`ctx.tools` 由 inject 保证存在。 */
export function apply(ctx) {
  watchCtx = ctx
  sweepCtx = ctx
  for (const build of [hire, dispatch, status, report]) ctx.tools.register(build(ctx))
}

/**
 * v0.6.9 扩展接缝的单测（issue #4 评估后做的那两条）：
 *   ① 实例出口 `qqBridge`：受控发送（复用出站限流等护栏）+ 只读快照 + 密钥抹除；
 *   ② 只读事件 `qqbridge:inbound` / `qqbridge:outbound`：只能观察，抛错的监听器不影响主流程。
 *
 * 用 MockServer 驱动真实 QQBridge —— 不碰网络、不建模型会话。
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { QQBridge } from '../lib/bridge.js'
import { EXTENSION_EVENTS, EXTENSION_SERVICE, attachExtensionService, getExtensionApi, redactConfig } from '../lib/extension.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}
const brief = (value) => {
  const text = JSON.stringify(value)
  return text === undefined ? '' : text.slice(0, 160)
}

class MockServer extends EventEmitter {
  constructor() {
    super()
    this.sent = []
    this.socket = { readyState: 1, OPEN: 1, send() {}, close() {} }
  }

  sendSegments(_bot, messageType, targetId, segments) {
    this.sent.push({ messageType, targetId, segments })
    return Promise.resolve({ message_id: this.sent.length })
  }

  currentSocket() { return this.socket }
  uploadFile() { return Promise.resolve({}) }
  sendForwardMsg() { return Promise.resolve({ message_id: 9999 }) }
  getMsg() { return Promise.resolve({ message: [] }) }
  setInputStatus() { return Promise.resolve({}) }
  friendPoke() { return Promise.resolve({}) }
  groupPoke() { return Promise.resolve({}) }
}

const dir = mkdtempSync(join(tmpdir(), 'qq-extension-test-'))
const wordsFile = join(dir, 'qq-badwords.txt')
writeFileSync(wordsFile, '广告\n', 'utf8')

const config = {
  cwd: dir,
  host: '127.0.0.1',
  port: 0,
  allowUsers: [1001],
  allowGroups: [2002],
  botQq: 999,
  botName: '小鲸鱼',
  replyOnlyWhenMentioned: true,
  acceptPrivate: true,
  sessionMode: 'chat',
  maxMessageLength: 1700,
  dedupEnabled: true,
  dedupWindowSeconds: 300,
  memoryEnabled: false,
  reminderEnabled: false,
  adminEnabled: true,
  adminUsers: [1001],
  voteEnabled: false,
  todoEnabled: false,
  summaryEnabled: false,
  exportEnabled: false,
  checkinEnabled: false,
  quietHoursEnabled: false,
  imageGenEnabled: false,
  ttsEnabled: false,
  sttEnabled: false,
  sessionResumeEnabled: false,
  agentMediaToolsEnabled: false,
  actionAuditEnabled: false,
  keywordEnabled: false,
  fortuneEnabled: false,
  diceEnabled: false,
  pointsEnabled: false,
  gameEnabled: false,
  pokeEnabled: false,
  welcomeEnabled: false,
  antiRecallEnabled: false,
  filterEnabled: false,
  floodEnabled: false,
  fileSendDirs: [],
  fileSendMaxBytes: 52428800,
  imageSendMaxBytes: 4194304,
  recallWindowSeconds: 110,
  forwardLongReplies: false,
  actionRatePerMinute: 60,
  actionRatePerDay: 1000,
  rateLimitEnabled: false,
  rateLimitMaxReplies: 10,
  rateLimitWindowSeconds: 60,
  // 密钥类字段：出口的 config() 必须抹掉它们
  accessToken: 'super-secret-token-should-never-leak',
  ttsApiKey: 'sk-should-never-leak',
}

const emitted = []
let agentCalls = 0
const ctx = {
  on: () => () => {},
  get: () => undefined,
  emit: (name, payload) => { emitted.push({ name, payload }) },
  agents: { create: async () => { agentCalls++; throw new Error('agent 不应在扩展测试里被创建') } },
  agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
  logger: () => ({ info() {}, warn() {}, error() {} }),
}

const server = new MockServer()
const bridge = new QQBridge(ctx, config, server, { info() {}, warn() {}, error() {} })
bridge.start()

const api = bridge.createExtensionApi()

// ---- 出口的形状 ----
check('★出口对象形状稳定：版本/事件名/四个发送器/三个只读快照/on',
  api.version === 1
  && api.events.inbound === 'qqbridge:inbound' && api.events.outbound === 'qqbridge:outbound'
  && ['sendText', 'sendImage', 'sendFile', 'sendVoice'].every((name) => typeof api[name] === 'function')
  && ['sessions', 'agents', 'config', 'on'].every((name) => typeof api[name] === 'function'),
  brief({ keys: Object.keys(api) }))
check('★同一个桥只建一次出口（身份稳定，宿主才能反复取）', bridge.createExtensionApi() === api)

// ---- 只读事件：入站 ----
const inbound = []
const offInbound = api.on('inbound', (payload) => inbound.push(payload))
let seq = 0
function privateMessage(text, extra = {}) {
  return {
    bot: server.socket,
    userId: 1001,
    messageType: 'private',
    groupId: 0,
    text,
    atMe: false,
    ats: [],
    reply: null,
    records: [],
    images: [],
    files: [],
    messageId: `e${++seq}`,
    senderName: '测试',
    raw: { message: [] },
    ...extra,
  }
}
async function send(message) {
  server.emit('message', message)
  await new Promise((resolve) => setTimeout(resolve, 40))
}

await send(privateMessage('/help'))
check('★入站事件带 chatKey / 归一化后的文本 / 来源标记',
  inbound.length === 1
  && inbound[0].chatKey === 'u:1001' && inbound[0].text === '/help'
  && inbound[0].injected === false && inbound[0].replayed === false
  && typeof inbound[0].at === 'number',
  brief(inbound[0]))
check('★入站事件同时派发到宿主事件总线（ctx.emit）',
  emitted.some((item) => item.name === EXTENSION_EVENTS.inbound && item.payload.chatKey === 'u:1001'),
  brief(emitted.map((item) => item.name)))

// 白名单外的用户：连门禁都过不去 ⇒ 不该看到事件（第三方不可能靠监听绕过白名单）
const beforeOutsider = inbound.length
await send(privateMessage('/help', { userId: 5555, messageId: 'e-outsider' }))
check('★白名单外的消息不派发入站事件（监听≠绕过门禁）', inbound.length === beforeOutsider, brief({ before: beforeOutsider, now: inbound.length }))

offInbound()
const beforeOff = inbound.length
await send(privateMessage('/help', { messageId: 'e-off' }))
check('取消订阅后不再收到事件', inbound.length === beforeOff)

// ---- 只读事件：出站 + 受控发送 ----
const outbound = []
api.on('outbound', (payload) => outbound.push(payload))
const sentBefore = server.sent.length
const okSend = await api.sendText('u:1001', '扩展口发的话')
const lastSent = server.sent[server.sent.length - 1]
check('★sendText 真的把消息发出去，并回 { ok: true }',
  okSend.ok === true && server.sent.length === sentBefore + 1
  && lastSent.segments.map((segment) => segment.data?.text ?? '').join('') === '扩展口发的话',
  brief(okSend))
check('★出站事件带 kind/text/chatKey',
  outbound.length === 1 && outbound[0].kind === 'text'
  && outbound[0].text === '扩展口发的话' && outbound[0].chatKey === 'u:1001',
  brief(outbound[0]))
check('★出站事件也派发到宿主事件总线',
  emitted.some((item) => item.name === EXTENSION_EVENTS.outbound && item.payload.kind === 'text'))

// 非法 chatKey / 没连上：回 { ok: false, reason }，不抛
const badKey = await api.sendText('hello', 'x')
check('★非法 chatKey 回 ok:false 并说清格式（不抛异常）',
  badKey.ok === false && /chatKey/.test(badKey.reason), brief(badKey))

/**
 * ★ v0.6.9 目标白名单闸（补的第二个洞）：
 *   `#replyTo` 只管"发得出去"（限流/注入抑制），**不检查目标** —— 那是入站门禁的职责。
 *   所以出口必须自己按入站口径再查一遍，否则第三方能往名单外的群/人主动发话。
 */
const outsiderPrivate = await api.sendText('u:7777', '名单外的人')
check('★出口拒绝给名单外的私聊对象发消息（并说清是白名单）',
  outsiderPrivate.ok === false && /allowUsers/.test(outsiderPrivate.reason), brief(outsiderPrivate))
const outsiderGroup = await api.sendText('g:8888', '名单外的群')
check('★出口拒绝往 allowGroups 之外的群发话',
  outsiderGroup.ok === false && /allowGroups/.test(outsiderGroup.reason), brief(outsiderGroup))
config.allowAllChats = true
const openGroup = await api.sendText('g:8888', '开了「回应所有人」就允许')
config.allowAllChats = false
check('★「回应所有人」打开时出口不再按名单拦目标', openGroup.ok === true, brief(openGroup))

// ---- 发送复用原有护栏：出站限流 ----
config.rateLimitEnabled = true
config.rateLimitMaxReplies = 1
config.rateLimitWindowSeconds = 60
await api.sendText('u:1001', '第一条')
const limited = await api.sendText('u:1001', '第二条')
check('★扩展口的发送走原有出站限流（超限回 ok:false，不是另开一条旁路）',
  limited.ok === false && /拦下/.test(limited.reason), brief(limited))
config.rateLimitEnabled = false

// ---- 抛错的监听器不能拖垮主流程 ----
api.on('outbound', () => { throw new Error('第三方炸了') })
api.on('outbound', () => Promise.reject(new Error('第三方异步炸了')))
const afterThrow = await api.sendText('u:1001', '监听器抛错也要发出去')
check('★监听器同步抛错/异步 reject：消息照发，主流程不受影响',
  afterThrow.ok === true && server.sent[server.sent.length - 1].segments.map((s) => s.data?.text ?? '').join('') === '监听器抛错也要发出去',
  brief(afterThrow))

// ---- 只读快照 ----
const snapshot = api.config()
check('★config() 抹掉密钥类键（accessToken / ttsApiKey 不出口）',
  snapshot.accessToken === undefined && snapshot.ttsApiKey === undefined
  && snapshot.allowUsers instanceof Array && snapshot.port === 0,
  brief({ hasToken: 'accessToken' in snapshot, hasKey: 'ttsApiKey' in snapshot }))
snapshot.allowUsers.push(6666)
check('★config() 返回的数组是副本（改了也影响不到桥）', api.config().allowUsers.length === 1, brief(api.config().allowUsers))
const sessionsSnapshot = api.sessions()
sessionsSnapshot.push({ chatKey: 'fake' })
check('★sessions()/agents() 返回副本', api.sessions().every((item) => item.chatKey !== 'fake') && Array.isArray(api.agents()))

// ---- 服务挂载（三种机制 + 兜底注册表）----
const setCalls = []
const ctxSet = { set: (name, value) => setCalls.push({ name, value }) }
check('★宿主有 ctx.set 时挂成服务', attachExtensionService(ctxSet, api).ok === true
  && setCalls[0]?.name === EXTENSION_SERVICE && setCalls[0]?.value === api)
const ctxProvide = { provide: (name) => { ctxProvide.provided = name } }
const provided = attachExtensionService(ctxProvide, api)
check('★宿主只有 ctx.provide 时：声明 + 赋值', provided.ok === true && ctxProvide.provided === EXTENSION_SERVICE
  && ctxProvide[EXTENSION_SERVICE] === api, brief(provided))
const bare = attachExtensionService({}, api)
check('★宿主两者都没有：不致命，模块级注册表兜底（其它插件仍能 getExtensionApi）',
  bare.ok === false && typeof bare.reason === 'string' && getExtensionApi() === api, brief(bare))

// ---- redactConfig 单独测 ----
const redacted = redactConfig({ a: 1, accessToken: 'x', ttsApiKey: 'y', webhookSecret: 'z', list: [1, 2] })
check('★redactConfig 按名字抹密钥（token / apikey / secret 三类）',
  redacted.a === 1 && redacted.accessToken === undefined && redacted.ttsApiKey === undefined
  && redacted.webhookSecret === undefined && JSON.stringify(redacted.list) === '[1,2]',
  brief(redacted))

bridge.stop()
rmSync(dir, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

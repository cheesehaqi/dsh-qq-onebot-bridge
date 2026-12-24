/**
 * Stage B bridge tests: per-group behavior, quiet/name handling, runtime snapshot,
 * quote tickets (T17a-c/T18) and recovery from missing/stale ticket state.
 * Uses the real QQBridge with mock DSH + OneBot servers; no network/model calls.
 */
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config } from '../lib/index.js'
import { QQBridge } from '../lib/bridge.js'
import { createGroupOverrideStore } from '../lib/group-overrides.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
async function waitFor(fn, ms = 1200) {
  const started = Date.now()
  while (Date.now() - started < ms) {
    const value = fn()
    if (value) return value
    await sleep(15)
  }
  return fn()
}

class MockServer extends EventEmitter {
  constructor() {
    super()
    this.sent = []
    this.forwardSent = []
    this.socket = { readyState: 1, OPEN: 1, send() {}, close() {} }
    this.failOnQuote = false
    this.sendAttempts = 0
    this.failAtAttempt = 0
  }
  sendSegments(_bot, messageType, targetId, segments) {
    this.sendAttempts += 1
    if (this.failAtAttempt > 0 && this.sendAttempts === this.failAtAttempt) {
      this.failAtAttempt = 0
      return Promise.reject(new Error('mock send failure at later batch'))
    }
    const hasQuote = segments.some((segment) => segment.type === 'reply')
    if (hasQuote && this.failOnQuote === true) {
      this.failOnQuote = false
      return Promise.reject(new Error('retcode 1200: 引用消息已过期'))
    }
    this.sent.push({ messageType, targetId, segments })
    return Promise.resolve({ message_id: this.sent.length })
  }
  currentSocket() { return this.socket }
  uploadFile() { return Promise.resolve({}) }
  sendForwardMsg(_bot, messageType, targetId, segments) {
    this.forwardSent.push({ messageType, targetId, segments })
    return Promise.resolve({ message_id: 9999 })
  }
  getMsg() { return Promise.resolve({ message: [] }) }
  getLoginInfo() { return Promise.resolve({ nickname: '小鲸鱼' }) }
  getGroupMemberInfo(_socket, groupId) {
    return Promise.resolve({ card: groupId === 100000001 ? '群A名片' : '群B名片' })
  }
}

function makeCtx() {
  const handlers = new Map()
  const sessions = new Map()
  let seq = 0
  const build = async (options) => {
    const sid = String(options.sessionId ?? options.resumeSessionId ?? `qq-test-${++seq}`)
    const record = { sessionId: sid, followups: [], sections: [], tools: [] }
    const agentCtx = {
      systemPrompt: { section: (section) => record.sections.push(section) },
      tools: { register: (tool) => record.tools.push(tool) },
    }
    if (options.setup) await options.setup(agentCtx)
    const agent = {
      id: sid,
      status: 'idle',
      followup: (message) => {
        const text = (message.content ?? []).map((block) => block.text ?? '').join('')
        record.followups.push({ text, message })
        return Promise.resolve()
      },
      cancel: () => {},
    }
    const handle = { agent, dispose: async () => {} }
    sessions.set(sid, { ...record, agent, handle })
    return handle
  }
  const ctx = {
    on: (event, handler) => {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    get: () => undefined,
    emit: () => {},
    agents: {
      create: async (options) => build(options),
      resume: async (options) => build(options),
    },
    agentDefaultModel: { currentSelection: () => ({ provider: 'test', model: 'test' }) },
    logger: () => ({ info() {}, warn() {}, error() {} }),
  }
  const emitSession = (sessionId, event) => {
    for (const handler of handlers.get('session/event') ?? []) handler({ id: sessionId }, event)
  }
  return { ctx, sessions, emitSession }
}

function makeHarness(overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'qq-stage-b-'))
  const config = Config({
    cwd: dir,
    allowUsers: [200000001],
    allowGroups: [100000001, 100000002],
    botQq: 3000000001,
    botName: '小鲸鱼',
    replyOnlyWhenMentioned: true,
    acceptPrivate: true,
    quoteReplyEnabled: false,
    quietHoursEnabled: false,
    quietHours: [],
    quietWeekendExempt: true,
    traceEnabled: true,
    traceLevel: 'debug',
    recordInbound: false,
    sessionResumeEnabled: false,
    actionAuditEnabled: false,
    memoryEnabled: false,
    autoCollectStickers: false,
    adminEnabled: true,
    adminUsers: [200000001],
    maxMessageLength: 1700,
    ...overrides,
  })
  const mock = makeCtx()
  const server = overrides.server ?? new MockServer()
  const bridge = new QQBridge(mock.ctx, config, server, { info() {}, warn() {}, error() {} })
  bridge.start()
  let messageSeq = 0
  const sendGroup = async ({ text, groupId = 100000001, atMe = false, userId = 200000001, messageId = '', ...extra }) => {
    const id = messageId || `m-${++messageSeq}-${Date.now()}`
    server.emit('message', {
      bot: server.socket,
      userId,
      messageType: 'group',
      groupId,
      text,
      atMe,
      ats: [],
      reply: null,
      records: [],
      images: [],
      videos: [],
      files: [],
      forwards: [],
      messageId: id,
      senderName: '测试',
      raw: { message: [] },
      ...extra,
    })
    await sleep(35)
    return id
  }
  const sessionOf = (needle) => [...mock.sessions.values()].find((record) => record.followups.some((item) => item.text.includes(needle)))
  const sentText = (item) => item.segments.filter((segment) => segment.type === 'text').map((segment) => segment.data.text).join('')
  const dispose = () => {
    try { bridge.stop() } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
  return { dir, config, server, bridge, mock, sendGroup, sessionOf, sentText, dispose }
}
const overrideStore = (h) => createGroupOverrideStore(h.dir)
const turnStart = (h, sid, turn) => h.mock.emitSession(sid, { type: 'turn/start', data: { turn } })
const turnEnd = (h, sid, turn, reason = { kind: 'completed' }) => h.mock.emitSession(sid, { type: 'turn/end', data: { turn, reason } })
const assistant = (h, sid, text) => h.mock.emitSession(sid, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text }] } } })

// ---------------------------------------------------------------- effective behavior, quiet, trace, snapshot
console.log('\n# effective group behavior / quiet / snapshot')
{
  const h = makeHarness()
  const os = overrideStore(h)
  const a1 = os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false } })
  await h.sendGroup({ text: 'A-普通消息', groupId: 100000001 })
  check('A 群显式关闭必须 @ → 未 @ 也进入 agent', Boolean(h.sessionOf('A-普通消息')))
  await h.sendGroup({ text: 'B-未@消息', groupId: 100000002 })
  check('B 群继承全局必须 @ → 未 @ 被拦截', !h.sessionOf('B-未@消息'))
  const mentionEvents = h.bridge.trace.recent({ stage: 'mention', limit: 20 })
  check('B 群未 @ trace 标出全局来源', mentionEvents.some((e) => String(e.reason).includes('replyOnlyWhenMentioned=全局')), JSON.stringify(mentionEvents.map((e) => e.reason)))

  const cleared = os.saveChange({ groupId: '100000001', generation: a1.generation, revision: a1.revision, clearGroup: true })
  await h.sendGroup({ text: 'A-清除后继承', groupId: 100000001 })
  check('清除 A 群覆盖后水落石出继承全局必须 @', cleared.ok === true && !h.sessionOf('A-清除后继承'))

  const q = os.saveChange({
    groupId: '100000001', generation: a1.generation, revision: cleared.revision,
    set: { quietHoursEnabled: true, quietHours: ['00:00-23:59', '23:59-00:00'], quietWeekendExempt: false },
  })
  await h.sendGroup({ text: 'A-静默消息', groupId: 100000001 })
  check('本群静默覆盖生效 → 不进入 agent', q.ok === true && !h.sessionOf('A-静默消息'))
  const quietEvents = h.bridge.trace.recent({ stage: 'quiet', limit: 20 })
  check('静默 trace 标出本群覆盖来源', quietEvents.some((e) => String(e.reason).includes('quietHoursEnabled=本群覆盖') && String(e.reason).includes('quietHours=本群覆盖')), JSON.stringify(quietEvents.map((e) => e.reason)))

  // Runtime snapshots are throttled to one write per 2s; wait and generate a final observation.
  await sleep(2100)
  await h.sendGroup({ text: 'snapshot-refresh', groupId: 100000002 })
  const snap = JSON.parse(readFileSync(join(h.dir, 'qq-runtime.json'), 'utf8'))
  check('runtime 快照含 groupConfig', Boolean(snap.groupConfig) && snap.groupConfig.loadSource === 'file' && snap.groupConfig.loadedRevision === q.revision, JSON.stringify(snap.groupConfig && { source: snap.groupConfig.loadSource, rev: snap.groupConfig.loadedRevision }))
  check('runtime groupConfig 含 effective 与来源', snap.groupConfig?.effective?.['100000001']?.sources?.quietHours === 'group' && snap.groupConfig?.effective?.['100000001']?.values?.quietHours?.length === 2)
  check('runtime replay hints 补齐决策字段', snap.replay?.allowAllChats === false && snap.replay?.allowUsersPrivateOnly === false && snap.replay?.quietWeekendExempt === true && Array.isArray(snap.replay?.mentionAliases) && snap.replay?.dedupEnabled === true && snap.replay?.quoteReplyEnabled === false)
  check('runtime groupConfig 含完整全局行为、哈希与规范版本', /^sha256:[0-9a-f]{64}$/.test(snap.groupConfig?.globalBehaviorHash ?? '') && snap.groupConfig?.globalBehaviorHashVersion === 1 && snap.groupConfig?.globalBehaviorHashAlgorithm === 'sha256' && Array.isArray(snap.groupConfig?.globalBehavior?.allowGroups) && snap.replay?.globalBehaviorHash === snap.groupConfig?.globalBehaviorHash)
  h.dispose()
}

// ---------------------------------------------------------------- names scoping + longest match
console.log('\n# text mention names')
{
  const h = makeHarness({ mentionAliases: ['小鲸', '小鲸鱼'] })
  const blocked = await h.sendGroup({ text: '@群A名片 /status', groupId: 100000002 })
  check('B 群不能用 A 群名片触发文本 @', !h.server.sent.some((item) => h.sentText(item).includes('状态')) && !h.sessionOf('@群A名片 /status'))
  const nativeCard = await h.sendGroup({ text: '@群A名片 /status', groupId: 100000001 })
  check('A 群名片在本群可触发并剥离命令', h.server.sent.some((item) => h.sentText(item).includes('状态')) && !h.sessionOf('@群A名片 /status'))
  const before = h.server.sent.length
  await h.sendGroup({ text: '@小鲸鱼 /status', groupId: 100000002 })
  check('全局手动别名最长命中后命令可解析', h.server.sent.slice(before).some((item) => h.sentText(item).includes('状态')))
  void blocked; void nativeCard
  h.dispose()
}

// ---------------------------------------------------------------- helper for quote ticket tests
async function quoteScenario({ traceEnabled = true, failFirstQuote = false } = {}) {
  const h = makeHarness({ traceEnabled, maxMessageLength: 120 })
  const os = overrideStore(h)
  const saved = os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  const idA = await h.sendGroup({ text: '提问-A-长文本', groupId: 100000001 })
  const recA = h.sessionOf('提问-A-长文本')
  check('A 提问进入 agent', Boolean(recA))
  const sid = recA.sessionId
  const off = os.saveChange({ groupId: '100000001', generation: saved.generation, revision: saved.revision, set: { quoteReplyEnabled: false } })
  const idB = await h.sendGroup({ text: '提问-B', groupId: 100000001 })
  const rec = h.sessionOf('提问-B')
  check('B 提问进入同一会话且引用设置已切换', Boolean(rec) && rec.followups.length === 2 && off.ok === true, JSON.stringify(rec?.followups.map((x) => x.text)))
  const before = h.server.sent.length
  turnStart(h, sid, 1)
  assistant(h, sid, traceEnabled ? 'A-回答' : 'A-回答-无trace')
  await sleep(60)
  const sentA = h.server.sent.slice(before)
  const firstReply = sentA[0]?.segments ?? []
  check('T17a：A 的延迟回答只引用 A，且按 A 的引用设置', firstReply[0]?.type === 'reply' && firstReply[0]?.data?.id === idA && h.sentText(sentA[0] ?? { segments: [] }).includes('A-回答'), JSON.stringify(firstReply.map((x) => `${x.type}:${x.data?.id ?? ''}`)))
  turnEnd(h, sid, 1)
  const beforeB = h.server.sent.length
  turnStart(h, sid, 2)
  assistant(h, sid, 'B-回答')
  await sleep(60)
  const sentB = h.server.sent.slice(beforeB)
  check('T17a：B 的回答平铺、不错误引用 A', sentB.length === 1 && sentB[0].segments.every((x) => x.type !== 'reply') && h.sentText(sentB[0]).includes('B-回答'), JSON.stringify(sentB[0]?.segments?.map((x) => x.type)))
  turnEnd(h, sid, 2)
  return { h, os, saved, sid, rec }
}

{
  console.log('\n# T17a quote tickets (trace enabled)')
  const q = await quoteScenario({ traceEnabled: true })
  // missing ticket: identity uncertain with protection on must suppress; no wrong quote
  const entry = q.h.bridge.agents.get(q.sid)
  entry.pendingTurns = []
  const before = q.h.server.sent.length
  turnStart(q.h, q.sid, 3)
  assistant(q.h, q.sid, '没有票据的回答不该发出')
  await sleep(60)
  check('T17b：票据缺失 + 保护开启 → 不真实发送', q.h.server.sent.length === before && q.h.bridge.trace.recent({ limit: 500 }).some((e) => String(e.reason).includes('身份不确定') && String(e.reason).includes('身份不确定')))
  turnEnd(q.h, q.sid, 3)
  // after resync, a new question gets a fresh ticket and works/quote
  const idC = await q.h.sendGroup({ text: '恢复后提问-C', groupId: 100000001 })
  turnStart(q.h, q.sid, 4)
  assistant(q.h, q.sid, '恢复后回答')
  await sleep(60)
  const sentC = q.h.server.sent.at(-1)
  // quote was turned off for this group above; should send plain text after resync
  check('T17c：重同步后的新提问正常发送且不继承旧票据', sentC && h_text(sentC).includes('恢复后回答') && sentC.segments.every((x) => x.type !== 'reply'), JSON.stringify(sentC?.segments?.map((x) => x.type)))
  turnEnd(q.h, q.sid, 4)
  q.h.dispose()
  function h_text(item) { return item.segments.filter((x) => x.type === 'text').map((x) => x.data.text).join('') }
  void idC
}

{
  console.log('\n# T17a quote tickets (trace disabled)')
  const q = await quoteScenario({ traceEnabled: false })
  const entry = q.h.bridge.agents.get(q.sid)
  check('关闭 trace 时票据仍可直接携带 messageId', Boolean(entry) && entry.pendingTurns.length === 0 && entry.currentTurnTicket === null)
  q.h.dispose()
}

{
  console.log('\n# T17c cancellation / failed followup resync')
  const h = makeHarness()
  const os = overrideStore(h)
  const s = os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  const id1 = await h.sendGroup({ text: '将被取消的问题', groupId: 100000001 })
  const sid = h.sessionOf('将被取消的问题').sessionId
  turnStart(h, sid, 1)
  await h.sendGroup({ text: '取消前排队的问题', groupId: 100000001 }) // second ticket while turn active
  turnEnd(h, sid, 1, { kind: 'aborted', reason: { kind: 'user' } })
  const entry = h.bridge.agents.get(sid)
  check('取消 turn/end 后清空被取消/排队的残留票据', entry.pendingTurns.length === 0 && entry.currentTurnTicket === null)
  const id3 = await h.sendGroup({ text: '取消后新问题', groupId: 100000001 })
  turnStart(h, sid, 2)
  assistant(h, sid, '取消后回答')
  await sleep(60)
  const sent = h.server.sent.at(-1)
  check('取消后新问题重新建立票据并可正常引用', sent?.segments?.[0]?.type === 'reply' && sent?.segments?.[0]?.data?.id === id3, JSON.stringify(sent?.segments?.map((x) => `${x.type}:${x.data?.id ?? ''}`)))
  turnEnd(h, sid, 2)
  void id1; void s
  h.dispose()
}

{
  console.log('\n# T17b explicit resync-required binding')
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '需要重同步的问题', groupId: 100000001 })
  const sid = h.sessionOf('需要重同步的问题').sessionId
  const entry = h.bridge.agents.get(sid)
  entry.turnSyncState = 'resync-required'
  const before = h.server.sent.length
  turnStart(h, sid, 1)
  assistant(h, sid, '重同步前的回答应被拦截')
  await sleep(60)
  check('T17b：重同步状态下不引用且保护开启不真实发送', h.server.sent.length === before && entry.turnBinding === 'ambiguous' && entry.pendingTurns.length === 1)
  turnEnd(h, sid, 1)
  check('T17b：重同步回合结束清空残留票据', entry.pendingTurns.length === 0 && entry.turnSyncState === 'synced')
  const idNew = await h.sendGroup({ text: '重同步后的新问题', groupId: 100000001 })
  turnStart(h, sid, 2)
  assistant(h, sid, '重同步后的正常回答')
  await sleep(60)
  const sent = h.server.sent.at(-1)
  check('T17c：重同步后新票据正常工作', sent?.segments?.[0]?.type === 'reply' && sent?.segments?.[0]?.data?.id === idNew)
  turnEnd(h, sid, 2)
  h.dispose()
}

// ---------------------------------------------------------------- T18 command direct, long reply, quote fallback
console.log('\n# T18 quote paths')
{
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { quoteReplyEnabled: true } })
  const commandId = await h.sendGroup({ text: '/help', groupId: 100000001, atMe: true })
  const commandSend = h.server.sent.at(-1)
  check('T18：命令直回使用本群 quote 设置', commandSend?.segments?.[0]?.type === 'reply' && commandSend?.segments?.[0]?.data?.id === commandId)
  const before = h.server.sent.length
  await h.sendGroup({ text: '/help', groupId: 100000002, atMe: true })
  check('T18：私聊/未覆盖群命令平铺', h.server.sent.length > before && h.server.sent.at(-1).segments.every((x) => x.type !== 'reply'))
  h.dispose()
}
{
  const h = makeHarness({ maxMessageLength: 100 })
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  const idLong = await h.sendGroup({ text: '请长答', groupId: 100000001 })
  const sid = h.sessionOf('请长答').sessionId
  turnStart(h, sid, 1)
  const longText = '这是第一批很长的回答，需要切分成多批发送。'.repeat(10)
  assistant(h, sid, longText)
  await waitFor(() => h.server.sent.filter((x) => x.segments.some((y) => y.type === 'text')).length >= 2, 1000)
  const batches = h.server.sent.slice(-10)
  check('T18：模型长答首批带引用、后续批次不带', batches.length >= 2 && batches[0].segments[0]?.type === 'reply' && batches[0].segments[0]?.data?.id === idLong && batches.slice(1).every((x) => x.segments.every((y) => y.type !== 'reply')), JSON.stringify(batches.map((x) => x.segments.map((y) => y.type))))
  turnEnd(h, sid, 1)
  h.dispose()
  void idLong
}
{
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '引用失败', groupId: 100000001 })
  const sid = h.sessionOf('引用失败').sessionId
  h.server.failOnQuote = true
  turnStart(h, sid, 1)
  assistant(h, sid, '引用失败后仍要发出的回答')
  await sleep(80)
  check('T18：首批引用失败自动去掉引用重发一次', h.server.sent.some((x) => x.segments.every((y) => y.type !== 'reply') && h.sentText(x).includes('引用失败后仍要发出的回答')))
  turnEnd(h, sid, 1)
  h.dispose()
}
{
  const h = makeHarness({ maxMessageLength: 100 })
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '第二批次失败', groupId: 100000001 })
  const sid = h.sessionOf('第二批次失败').sessionId
  const attemptBase = h.server.sendAttempts
  h.server.failAtAttempt = attemptBase + 2
  turnStart(h, sid, 1)
  assistant(h, sid, '这是第一批很长的回答，需要切分成多批发送。'.repeat(10))
  await sleep(150)
  check('T18：后续批次失败不重发已成功批次', h.server.sendAttempts - attemptBase === 2 && h.server.sent.length === 1 &&
    h.server.sent[0].segments[0]?.type === 'reply' && h.server.sent[0].segments.some((x) => x.type === 'text'), JSON.stringify({ sent: h.server.sent.length, attempts: h.server.sendAttempts - attemptBase }))
  turnEnd(h, sid, 1)
  h.dispose()
}

// ---------------------------------------------------------------- B-1/B-2 review regressions
console.log('\n# B-1/B-2 expired, missing, late turn identity')
{
  // B-1: expired injected head + fresh real B; a later start must not consume B.
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '注入-过期A', groupId: 100000001, atMe: false, __injected: true })
  const sid = h.sessionOf('注入-过期A')?.sessionId
  const entry = h.bridge.agents.get(sid)
  entry.pendingTurns[0].at -= 16 * 60_000
  const idB = await h.sendGroup({ text: '真人-B', groupId: 100000001, atMe: false })
  check('B-1 准备：过期注入票据后仍有真人 B 票据', entry.pendingTurns.length === 2)
  const before = h.server.sent.length
  turnStart(h, sid, 1)
  check('B-1 过期队首不顺延认领 B', entry.turnBinding === 'stale' && entry.currentTurnTicket === null && entry.identityUncertain === true && entry.pendingTurns.length === 1)
  assistant(h, sid, 'B-1 应被拦截的回复')
  await sleep(60)
  check('B-1 过期回合保护开启时零发送、不错误引用 B', h.server.sent.length === before)
  check('B-1 trace 记录过期与身份不确定', h.bridge.trace.recent({ limit: 500 }).some((e) => String(e.reason).includes('过期') && String(e.reason).includes('身份不确定')))
  turnEnd(h, sid, 1)
  check('B-1 回合结束按边界清空残留队列', entry.pendingTurns.length === 0)
  const idC = await h.sendGroup({ text: 'B-1 恢复后的新问题', groupId: 100000001, atMe: false })
  turnStart(h, sid, 2)
  assistant(h, sid, 'B-1 恢复后回答')
  await sleep(60)
  const recovered = h.server.sent.at(-1)
  check('B-1 新问题重新建立票据并恢复引用', recovered?.segments?.[0]?.type === 'reply' && recovered?.segments?.[0]?.data?.id === idC && h.sentText(recovered).includes('B-1 恢复后回答'))
  turnEnd(h, sid, 2)
  void idB
  h.dispose()
}
{
  // B-2 no start event: model reply must not be sent.
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '注入-无开始', groupId: 100000001, atMe: false, __injected: true })
  const sid = h.sessionOf('注入-无开始')?.sessionId
  const before = h.server.sent.length
  assistant(h, sid, 'B-2 没有开始事件的回复')
  await sleep(80)
  check('B-2 漏掉 turn/start：保护开启时真实发送为零', h.server.sent.length === before)
  check('B-2 记录身份不确定/无活动回合原因', h.bridge.trace.recent({ limit: 500 }).some((e) => String(e.reason).includes('身份不确定') && String(e.reason).includes('identity-uncertain')))
  h.dispose()
}
{
  // B-2 late reply after aborted turn/end.
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '注入-取消迟到', groupId: 100000001, atMe: false, __injected: true })
  const sid = h.sessionOf('注入-取消迟到')?.sessionId
  turnStart(h, sid, 1)
  turnEnd(h, sid, 1, { kind: 'aborted', reason: { kind: 'user' } })
  const before = h.server.sent.length
  assistant(h, sid, 'B-2 取消后迟到回复')
  await sleep(80)
  check('B-2 回合结束后迟到回复保护开启时零发送', h.server.sent.length === before)
  h.dispose()
}
{
  // Outbound tools also require a positively confirmed active turn.
  const h = makeHarness({ faceEnabled: true })
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '准备工具回合', groupId: 100000001, atMe: false })
  const sid = h.sessionOf('准备工具回合').sessionId
  const tool = h.mock.sessions.get(sid).tools.find((item) => item.name === 'qq_face_send')
  const before = h.server.sent.length
  const beforeTurn = await tool.execute({ name: '微笑' })
  check('B-2 工具出站：无活动回合时被拦截', beforeTurn.sent === false && h.server.sent.length === before)
  turnStart(h, sid, 1)
  const active = await tool.execute({ name: '微笑' })
  check('B-2 工具出站：绑定活动回合时放行', active.sent === true && h.server.sent.length === before + 1)
  turnEnd(h, sid, 1)
  const afterTurn = await tool.execute({ name: '微笑' })
  check('B-2 工具出站：回合结束后再次被拦截', afterTurn.sent === false && h.server.sent.length === before + 1)
  h.dispose()
}

// ---------------------------------------------------------------- B-3 lazy name learning
console.log('\n# B-3 first text @ with only a short alias')
{
  const h = makeHarness({ mentionAliases: ['小鲸'] })
  await h.sendGroup({ text: '@小鲸鱼 /status', groupId: 100000001, atMe: false })
  check('B-3 首条 @小鲸鱼 先学登录昵称再最长匹配', h.server.sent.some((item) => h.sentText(item).includes('QQ 桥状态')) && !h.sessionOf('@小鲸鱼 /status'))
  h.dispose()
}
{
  const h = makeHarness({ allowAllChats: true, allowGroups: [100000009], mentionAliases: [] })
  await h.sendGroup({ text: '@群A名片 /status', groupId: 100000001, atMe: false })
  check('B-3 全局放行且群不在 allowGroups 时仍学习当前群名片', h.server.sent.some((item) => h.sentText(item).includes('QQ 桥状态')) && !h.sessionOf('@群A名片 /status'))
  h.dispose()
}

// ---------------------------------------------------------------- B-4 quote opportunity timing
console.log('\n# B-4 quote opportunity: rate limit, forward card, parallel text')
{
  const h = makeHarness({ rateLimitEnabled: true, rateLimitMaxReplies: 1, rateLimitWindowSeconds: 5 })
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  const id = await h.sendGroup({ text: '限流后引用', groupId: 100000001, atMe: false })
  const sid = h.sessionOf('限流后引用').sessionId
  h.bridge.replyTimes.set('g:100000001', [Date.now()])
  turnStart(h, sid, 1)
  assistant(h, sid, '第一条被限流的回答')
  await sleep(60)
  check('B-4 第一条被限流时不消耗引用机会', h.server.sent.length === 0)
  h.bridge.replyTimes.set('g:100000001', [Date.now() - 60_000])
  assistant(h, sid, '窗口后续成功的回答')
  await sleep(60)
  const sent = h.server.sent.at(-1)
  check('B-4 窗口后的首条实际送达文本获得引用', sent?.segments?.[0]?.type === 'reply' && sent?.segments?.[0]?.data?.id === id && h.sentText(sent).includes('窗口后'))
  turnEnd(h, sid, 1)
  h.dispose()
}
{
  const h = makeHarness({ forwardLongReplies: true, forwardThresholdChars: 600 })
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  const id = await h.sendGroup({ text: '卡片后引用', groupId: 100000001, atMe: false })
  const sid = h.sessionOf('卡片后引用').sessionId
  turnStart(h, sid, 1)
  assistant(h, sid, '长'.repeat(700))
  await waitFor(() => h.server.forwardSent.length === 1, 1000)
  check('B-4 首条超长文本走合并转发', h.server.forwardSent.length === 1 && h.server.sent.length === 0)
  assistant(h, sid, '卡片后的普通文本')
  await sleep(60)
  const sent = h.server.sent.at(-1)
  check('B-4 合并卡片不消耗引用机会，后续普通文本带引用', sent?.segments?.[0]?.type === 'reply' && sent?.segments?.[0]?.data?.id === id)
  turnEnd(h, sid, 1)
  h.dispose()
}
{
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '并行文本', groupId: 100000001, atMe: false })
  const sid = h.sessionOf('并行文本').sessionId
  turnStart(h, sid, 1)
  assistant(h, sid, '并行回答一')
  assistant(h, sid, '并行回答二')
  await sleep(100)
  const replies = h.server.sent.slice(-2)
  check('B-4 并行消息只有第一条带引用，不重复占用', replies.length === 2 && replies[0].segments[0]?.type === 'reply' && replies[1].segments.every((x) => x.type !== 'reply'))
  turnEnd(h, sid, 1)
  h.dispose()
}

console.log('\n# disconnect / reconnect clears the old ticket')
{
  const h = makeHarness()
  const os = overrideStore(h)
  os.saveChange({ groupId: '100000001', generation: '', revision: 0, set: { replyOnlyWhenMentioned: false, quoteReplyEnabled: true } })
  await h.sendGroup({ text: '断开前问题', groupId: 100000001, atMe: false })
  const oldSid = h.sessionOf('断开前问题').sessionId
  turnStart(h, oldSid, 1)
  h.server.emit('bot-disconnect', h.server.socket)
  await sleep(25)
  const before = h.server.sent.length
  assistant(h, oldSid, '旧会话迟到回复')
  await sleep(50)
  check('断开后旧会话迟到回复不发送', h.server.sent.length === before)
  h.server.emit('bot-connect', h.server.socket)
  const idNew = await h.sendGroup({ text: '断开后的新问题', groupId: 100000001, atMe: false })
  const newRecord = h.sessionOf('断开后的新问题')
  const newSid = newRecord?.sessionId
  turnStart(h, newSid, 1)
  assistant(h, newSid, '断开后的新回答')
  await sleep(60)
  const sent = h.server.sent.at(-1)
  check('断开重连后新会话票据正确引用新消息', newSid && newSid !== oldSid && sent?.segments?.[0]?.type === 'reply' && sent?.segments?.[0]?.data?.id === idNew)
  turnEnd(h, newSid, 1)
  h.dispose()
}

// ---------------------------------------------------------------- forward-card explicit failures must survive a normal turn boundary
console.log('\n# six forward-card fallback scenarios')
{
  const badScenarios = []
  for (const mode of ['active', 'completed', 'next', 'aborted', 'abortedNext', 'success']) {
    const h = makeHarness({
      quoteReplyEnabled: true,
      injectDryRun: true,
      sessionMode: 'chat',
      forwardLongReplies: true,
      forwardThresholdChars: 600,
    })
    try {
      let rejectCard
      let resolveCard
      h.server.sendForwardMsg = () => new Promise((ok, fail) => {
        resolveCard = ok
        rejectCard = fail
      })
      await h.sendGroup({ text: '问题A', messageId: 'A', atMe: true })
      const sid = h.sessionOf('问题A').sessionId
      turnStart(h, sid, 1)
      const body = '长答'.repeat(350)
      assistant(h, sid, body)
      if (!(await waitFor(() => Boolean(rejectCard)))) throw new Error('forward-card request was not issued')
      const cancel = mode.startsWith('aborted')
      const next = mode === 'next' || mode === 'abortedNext'
      if (mode !== 'active') turnEnd(h, sid, 1, { kind: cancel ? 'aborted' : 'completed' })
      if (next) {
        await h.sendGroup({ text: '问题B', messageId: 'B', atMe: true })
        if (h.sessionOf('问题B').sessionId !== sid) throw new Error('B did not reuse the session')
        turnStart(h, sid, 2)
      }
      if (mode === 'success') resolveCard({ message_id: 42 })
      else rejectCard(new Error('explicit OneBot refusal'))
      await sleep(120)
      if (mode === 'active') turnEnd(h, sid, 1)
      if (next) {
        assistant(h, sid, '短答')
        turnEnd(h, sid, 2)
        await sleep(80)
      }
      const got = h.server.sent.map((item) => [
        h.sentText(item) === body ? 'A' : h.sentText(item) === '短答' ? 'B' : '?',
        item.segments.find((segment) => segment.type === 'reply')?.data?.id ?? null,
      ])
      const want = cancel || mode === 'success' ? [] : [['A', 'A']]
      if (next) want.push(['B', 'B'])
      const ok = JSON.stringify(got) === JSON.stringify(want)
      check(`卡片回退 ${mode}`, ok, JSON.stringify({ got, want }))
      if (!ok) badScenarios.push(mode)
      const traceText = h.bridge.trace.recent({ limit: 1000 }).map((event) => String(event.reason ?? '')).join('\n')
      if (mode === 'completed' || mode === 'next' || mode === 'active') {
        check(`卡片回退 ${mode} trace 记录实际成功`, traceText.includes('合并转发明确失败后已回退普通文本并发送成功'))
      } else if (cancel) {
        check(`卡片回退 ${mode} trace 记录实际拦截`, traceText.includes('文本回退被拦截') && !traceText.includes('合并转发明确失败后已回退普通文本并发送成功'))
      } else if (mode === 'success') {
        check('卡片成功 trace 不记录文本回退', !traceText.includes('已回退普通文本并发送成功') && !traceText.includes('尝试文本回退'))
      }
    } finally {
      h.dispose()
    }
  }
  check('六项卡片回退对照全部符合期望', badScenarios.length === 0, badScenarios.join(','))
}
{
  const h = makeHarness({
    quoteReplyEnabled: true, forwardLongReplies: true, forwardThresholdChars: 600,
  })
  try {
    await h.sendGroup({ text: '回执未知问题', messageId: 'unknown-ack', atMe: true })
    const sid = h.sessionOf('回执未知问题').sessionId
    turnStart(h, sid, 1)
    h.server.sendForwardMsg = () => Promise.reject(new Error('OneBot action send_group_forward_msg timed out'))
    assistant(h, sid, '长答'.repeat(350))
    await sleep(100)
    check('卡片回执未知时不扩大重试为普通文本', h.server.sent.length === 0 && h.bridge.trace.recent({ limit: 1000 }).some((event) => String(event.reason).includes('回执未知') && String(event.reason).includes('不重试普通文本')))
    turnEnd(h, sid, 1)
  } finally { h.dispose() }
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

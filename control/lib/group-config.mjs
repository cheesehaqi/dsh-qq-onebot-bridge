/**
 * Stage C console group configuration: real-group aggregation, snapshot/hash
 * gates, pure preview, save/clear/restore and recovery status.
 *
 * The file store itself is Stage A/B's GroupOverrideStore; this module adds the
 * HTTP-facing service, the saved-vs-loaded status and the fresh-snapshot gate.
 */
import {
  GROUP_OVERRIDE_FIELDS, canonicalGroupId, getGroupOverride, previewGroupChange, resolveGroupBehavior,
} from '../../lib/group-overrides.js'
import {
  canonicalGlobalBehavior, hashGlobalBehavior, GLOBAL_BEHAVIOR_HASH_VERSION, GLOBAL_BEHAVIOR_HASH_ALGORITHM,
} from '../../lib/global-behavior.js'
import { appendCappedLine } from '../../lib/store.js'

/** A runtime snapshot older than this is not allowed to authorize preview/save/restore. */
export const GROUP_SNAPSHOT_FRESH_MS = 120_000
export const GROUP_SNAPSHOT_FRESH_SECONDS = GROUP_SNAPSHOT_FRESH_MS / 1000

const ok = (extra = {}) => ({ ok: true, ...extra })
const fail = (code, reason, extra = {}) => ({ ok: false, code, reason, ...extra })
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

function parseGroupIdFromChatKey(chatKey) {
  const match = /^g:(\d+)(?::u:\d+)?$/.exec(String(chatKey ?? ''))
  return match ? match[1] : ''
}

function botAdminState(row) {
  if (!row) return { known: false, admin: null, stale: false, at: 0, text: '未知（还没收到过这个群的管理员变动通知）' }
  const at = Number(row.at) || 0
  if (row.stale === true) return { known: true, admin: row.admin === true, stale: true, at, text: '未知（上次通知已超过保鲜期）' }
  return {
    known: true,
    admin: row.admin === true,
    stale: false,
    at,
    text: row.admin === true ? '是本群管理员' : '不是本群管理员（写命令会被权限自愈拦下）',
  }
}

function warningsFor({ snapshot, gc, loadSource, loadError, recoveryPending, awaitingLoad, load, storeState, hints, botOnline }) {
  const warnings = []
  if (snapshot.staleReason) warnings.push(snapshot.staleReason)
  if (gc?.globalBehavior?.botQq === 0) {
    warnings.push('botQq=0：机器人 QQ 尚未配置，所有群消息都会被当作 @ 了机器人；请先在插件配置里填写 botQq')
  }
  if (recoveryPending) warnings.push(`群覆盖需要恢复：${loadError || storeState?.loadError || loadSource || '主文件不可用'}`)
  if (awaitingLoad) warnings.push(load?.detail || '已恢复，等待桥加载；不要重复恢复')
  if (load?.key === 'not-loaded') warnings.push(load.detail)
  if (botOnline === false) warnings.push('QQ 账号当前离线（桥进程仍在运行）；群配置可以继续编辑保存，但消息收发暂不可用')
  if (hints && hints.allowAllChats === true) warnings.push('allowAllChats=true：群白名单当前不限制准入，页面按“全局放行”显示')
  return warnings
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Inspect one bridge runtime snapshot. A usable gate requires all of:
 * snapshot fresh (not future/stopped), bridge process still alive, groupConfig
 * present, and its canonical global hash valid and internally consistent.
 */
export function inspectRuntimeSnapshot(runtime, { now = Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS, pidAlive = null } = {}) {
  const updatedAt = Number(runtime?.updatedAt) || 0
  const ageSeconds = updatedAt > 0 ? Math.max(0, Math.round((now - updatedAt) / 1000)) : -1
  const available = Boolean(runtime) && typeof runtime === 'object' && Object.keys(runtime).length > 0
  const stopped = Boolean(available && (runtime?.stopped === true || runtime?.state === 'stopped' || runtime?.bridgeStopped === true))
  const futureTooFar = available && updatedAt > 0 && updatedAt > now + 5000
  const pid = Number(runtime?.pid)
  let pidAliveState = null
  if (available && Number.isSafeInteger(pid) && pid > 0) {
    try { pidAliveState = (typeof pidAlive === 'function' ? pidAlive : defaultPidAlive)(pid) } catch { pidAliveState = null }
  }
  const groupConfig = runtime?.groupConfig && isObject(runtime.groupConfig) ? runtime.groupConfig : null
  let globalBehavior = null
  let globalBehaviorHash = ''
  let globalBehaviorKnown = false
  let globalIssue = ''
  if (groupConfig) {
    const rawBehavior = groupConfig.globalBehavior
    globalBehavior = canonicalGlobalBehavior(rawBehavior)
    const computed = hashGlobalBehavior(globalBehavior)
    const stored = typeof groupConfig.globalBehaviorHash === 'string' ? groupConfig.globalBehaviorHash : ''
    if (!rawBehavior || !isObject(rawBehavior)) globalIssue = '运行快照缺少 globalBehavior'
    else if (!stored) globalIssue = '运行快照缺少 globalBehaviorHash'
    else if (groupConfig.globalBehaviorHashVersion !== GLOBAL_BEHAVIOR_HASH_VERSION ||
             groupConfig.globalBehaviorHashAlgorithm !== GLOBAL_BEHAVIOR_HASH_ALGORITHM) {
      globalIssue = 'globalBehaviorHash 的算法或规范版本不受支持'
    } else if (stored !== computed) globalIssue = 'globalBehaviorHash 与 globalBehavior 不一致'
    else {
      globalBehaviorHash = stored
      globalBehaviorKnown = true
    }
  }
  const timeFresh = available && updatedAt > 0 && !futureTooFar && now - updatedAt <= freshWindowMs
  let staleReason = ''
  if (!available) staleReason = '没有运行快照（桥离线或尚未写出 qq-runtime.json）'
  else if (stopped) staleReason = '桥已停机：本实例快照已失效，不能预览或写入群配置'
  else if (pidAliveState === false) staleReason = `桥进程已退出（PID ${pid}），运行快照不再可信`
  else if (!groupConfig) staleReason = '运行快照缺少 groupConfig（桥版本可能过旧或尚未刷新）'
  else if (!globalBehaviorKnown) staleReason = `群配置全局快照无效：${globalIssue}`
  else if (futureTooFar) staleReason = '运行快照时间戳异常（在未来），拒绝用未来时间判断新鲜度'
  else if (!timeFresh) staleReason = `运行快照已过期（${ageSeconds}s，超过 ${Math.round(freshWindowMs / 1000)}s）；请等待桥刷新后再操作`
  return {
    available, updatedAt, ageSeconds, freshWindowMs, stopped, pidAlive: pidAliveState,
    instanceId: runtime?.instanceId ?? '', pid: Number.isSafeInteger(pid) && pid > 0 ? pid : 0,
    botOnline: runtime?.botOnline ?? null, botOnlineAt: Number(runtime?.botOnlineAt) || 0,
    fresh: Boolean(timeFresh && !stopped && pidAliveState !== false && !futureTooFar && groupConfig && globalBehaviorKnown),
    staleReason, groupConfig, globalBehavior, globalBehaviorHash, globalBehaviorKnown, globalIssue,
  }
}

/** Gate a preview/save/restore request against the current fresh runtime snapshot. */
export function checkSnapshotGate(runtime, { requestHash = '', now = Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS, pidAlive = null } = {}) {
  const snapshot = inspectRuntimeSnapshot(runtime, { now, freshWindowMs, pidAlive })
  if (!snapshot.fresh) {
    return { ...fail('snapshot-stale', snapshot.staleReason || '运行快照不可用'), status: 409, snapshot }
  }
  if (typeof requestHash !== 'string' || requestHash === '') {
    return { ...fail('invalid-change', '缺少 globalBehaviorHash'), status: 400, snapshot }
  }
  if (requestHash !== snapshot.globalBehaviorHash) {
    return {
      ...fail('global-behavior-changed', '全局行为配置在预览后发生变化，请刷新差异并重新确认'),
      status: 409, snapshot, currentHash: snapshot.globalBehaviorHash,
    }
  }
  return { ok: true, snapshot }
}

/** Pure group page model: one row per REAL group id, even when user sessions split a group. */
export function groupsConfigView(runtime, { now = Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS, storeState = null, pidAlive = null } = {}) {
  const features = runtime?.features ?? {}
  const sessions = (Array.isArray(runtime?.sessions) ? runtime.sessions : []).filter((session) => session && typeof session === 'object')
  const jobs = (Array.isArray(runtime?.jobs?.broadcast) ? runtime.jobs.broadcast : []).filter((job) => job && typeof job === 'object')
  const hints = runtime?.replay ?? runtime?.replayHints ?? null
  const allowAllChats = hints?.allowAllChats === true
  const allowGroupsRaw = hints?.allowGroups
  const allowGroupsKnown = Array.isArray(allowGroupsRaw)
  const allowGroups = allowGroupsKnown ? allowGroupsRaw.map(String) : []
  const allowUsersRaw = hints?.allowUsers
  const allowUsersKnown = Array.isArray(allowUsersRaw)
  const allowUsers = allowUsersKnown ? allowUsersRaw.map(String) : []
  const allowUsersPrivateOnly = hints?.allowUsersPrivateOnly === true
  const snapshot = inspectRuntimeSnapshot(runtime, { now, freshWindowMs, pidAlive })
  const gc = snapshot.groupConfig
  const fileOverrides = storeState && isObject(storeState.document?.groups) ? storeState.document.groups : null
  const gcFault = Boolean(gc && (gc.recoveryPending === true || ['backup-temp', 'memory-after-missing', 'memory-after-corrupt', 'none-invalid'].includes(gc.loadSource)))
  const storeDiskUnhealthy = Boolean(storeState && (storeState.mainState === 'invalid' ||
    (storeState.mainState === 'missing' && gc && gc.loadSource !== 'missing')))
  // If the bridge is holding a recovered-in-memory snapshot, its loaded overrides
  // are authoritative; a cold control store may only have an older backup.
  const bridgeAuthoritative = Boolean(gc && (gcFault || storeDiskUnhealthy))
  const overrides = bridgeAuthoritative
    ? (gc?.overrides && isObject(gc.overrides) ? gc.overrides : null)
    : (fileOverrides ?? (gc?.overrides && isObject(gc.overrides) ? gc.overrides : null))
  const globalFive = snapshot.globalBehavior
  const botAdmin = new Map((Array.isArray(runtime?.botAdmin) ? runtime.botAdmin : []).map((row) => [String(row?.groupId ?? ''), row]))
  const switches = [
    { key: 'engageEnabled', label: '互动包' },
    { key: 'pokeBackEnabled', label: '被戳回戳' },
    { key: 'typingEnabled', label: '私聊正在输入' },
    { key: 'emojiLikeEnabled', label: '自动贴表情' },
    { key: 'reactionStatsEnabled', label: '表情统计' },
    { key: 'sendLikeEnabled', label: '点赞' },
    { key: 'markReadEnabled', label: '标记已读' },
    { key: 'groupOpsEnabled', label: '群运营工具箱' },
    { key: 'nativeSignEnabled', label: '原生群打卡' },
    { key: 'opsKickEnabled', label: '批量踢' },
    { key: 'opsTodoEnabled', label: '群待办' },
    { key: 'opsFileEnabled', label: '文件整理' },
    { key: 'opsAlbumUploadEnabled', label: '相册上传' },
    { key: 'opsProfileEnabled', label: '群资料修改' },
    { key: 'opsPolicyEnabled', label: '入群与发言策略' },
    { key: 'opsReportEnabled', label: '运营周报' },
    { key: 'opsAdminEnabled', label: '管理员设置' },
    { key: 'opsInvitePolicyEnabled', label: '邀请策略' },
    { key: 'opsAddOptionEnabled', label: '加群方式' },
    { key: 'requestSyncEnabled', label: '申请补拉' },
    { key: 'adminWatchEnabled', label: '管理员变动播报' },
  ].map((row) => ({ ...row, on: features[row.key] === true }))

  const groups = new Map()
  const ensure = (groupId) => {
    const id = String(groupId ?? '')
    if (!/^\d+$/.test(id)) return null
    if (!groups.has(id)) {
      groups.set(id, {
        groupId: id, sessions: [], jobs: [], sessionId: '', status: '还没有会话',
        lastTurnAt: 0, lastTurnText: '—',
      })
    }
    return groups.get(id)
  }

  for (const session of sessions) {
    const chatKey = String(session.chatKey ?? '')
    const groupId = parseGroupIdFromChatKey(chatKey)
    if (groupId === '') continue
    const row = ensure(groupId)
    const lastTurnAt = Number(session.lastTurnAt) || 0
    row.sessions.push({
      chatKey, sessionId: String(session.sessionId ?? ''), userId: chatKey.includes(':u:') ? chatKey.slice(chatKey.lastIndexOf(':u:') + 3) : '',
      status: String(session.status ?? 'unknown'), lastTurnAt, resumed: session.resumed === true,
    })
    row.lastTurnAt = Math.max(row.lastTurnAt, lastTurnAt)
    if (row.sessionId === '') row.sessionId = String(session.sessionId ?? '')
  }
  for (const groupId of allowGroups) ensure(groupId)
  for (const groupId of botAdmin.keys()) ensure(groupId)
  if (overrides) for (const groupId of Object.keys(overrides)) ensure(groupId)
  if (gc?.effective && isObject(gc.effective)) for (const groupId of Object.keys(gc.effective)) ensure(groupId)

  for (const row of groups.values()) {
    const groupId = row.groupId
    row.sessions.sort((a, b) => b.lastTurnAt - a.lastTurnAt)
    if (row.sessions.length > 0) {
      row.sessionId = row.sessions[0].sessionId
      row.status = row.sessions.length === 1 ? row.sessions[0].status : `${row.sessions.length} 个会话`
      row.lastTurnText = row.lastTurnAt > 0 ? new Date(row.lastTurnAt).toLocaleString('zh-CN', { hour12: false }) : '—'
    }
    let admission
    let allowlisted
    if (!runtime) {
      admission = { known: false, allowed: null, text: '未知（没有运行快照）' }
      allowlisted = null
    } else if (allowAllChats) {
      admission = { known: true, allowed: true, text: '全局放行（allowAllChats=true；不受 allowGroups 名单限制）' }
      allowlisted = true
    } else if (!allowGroupsKnown) {
      admission = { known: false, allowed: null, text: '未知（快照缺少 allowGroups）' }
      allowlisted = null
    } else if (allowGroups.length === 0) {
      admission = { known: true, allowed: false, text: '未配置 allowGroups 名单：群聊默认拒绝（除非 allowAllChats=true）' }
      allowlisted = false
    } else {
      const inList = allowGroups.includes(groupId)
      admission = { known: true, allowed: inList, text: inList ? '在 allowGroups 名单内' : '不在 allowGroups 名单内：准入层会拒绝' }
      allowlisted = inList
    }
    let memberRestriction
    if (!runtime) memberRestriction = { known: false, restricted: null, count: null, text: '未知（没有运行快照）' }
    else if (allowAllChats) memberRestriction = { known: true, restricted: false, count: allowUsersKnown ? allowUsers.length : null, text: '全局放行（allowAllChats=true；发送者名单当前不参与准入）' }
    else if (!allowUsersKnown) memberRestriction = { known: false, restricted: null, count: null, text: '未知（快照缺少 allowUsers）' }
    else if (allowUsersPrivateOnly) memberRestriction = { known: true, restricted: false, count: allowUsers.length, text: '不限制群发送者（allowUsersPrivateOnly=true）' }
    else if (allowUsers.length === 0) memberRestriction = { known: true, restricted: false, count: 0, text: '不限制群发送者（allowUsers 为空）' }
    else memberRestriction = { known: true, restricted: true, count: allowUsers.length, text: `仅 allowUsers 名单内的 ${allowUsers.length} 位发送者可在群发言` }
    row.allowlisted = allowlisted
    row.admission = admission
    row.memberRestriction = memberRestriction
    row.botAdmin = botAdminState(botAdmin.get(groupId))
    row.jobs = jobs.filter((job) => {
      const chat = String(job.chat ?? '')
      return chat === `g:${groupId}` || chat.startsWith(`g:${groupId}:u:`)
    }).map((job) => ({ id: String(job.id ?? ''), chat: String(job.chat ?? ''), nextAt: Number(job.nextAt) || 0, enabled: job.enabled === true }))
    const rawOverride = overrides && isObject(overrides[groupId]) ? overrides[groupId] : null
    const overrideFields = {}
    if (rawOverride) for (const field of GROUP_OVERRIDE_FIELDS) if (Object.hasOwn(rawOverride, field)) overrideFields[field] = rawOverride[field]
    row.override = rawOverride ? overrideFields : null
    row.hasOverride = Boolean(rawOverride && Object.keys(overrideFields).length > 0)
    row.overrideUpdatedAt = rawOverride?.updatedAt ?? ''
    row.overrideUpdatedBy = rawOverride?.updatedBy ?? ''
    let effective = null
    if (gc && globalFive) {
      const fromSnapshot = gc.effective && isObject(gc.effective[groupId]) ? gc.effective[groupId] : null
      if (fromSnapshot && isObject(fromSnapshot.values) && isObject(fromSnapshot.sources)) {
        const values = {}
        const sources = {}
        for (const field of GROUP_OVERRIDE_FIELDS) {
          if (Object.hasOwn(fromSnapshot.values, field)) values[field] = fromSnapshot.values[field]
          if (Object.hasOwn(fromSnapshot.sources, field)) sources[field] = fromSnapshot.sources[field]
        }
        effective = { groupId, values, sources }
      } else if (overrides) {
        effective = resolveGroupBehavior(globalFive, { groups: overrides }, groupId)
      }
    }
    row.effective = effective
    row.values = effective?.values ?? null
    row.sources = effective?.sources ?? null
    row.behaviorKnown = Boolean(effective)
  }

  const store = storeState && isObject(storeState) ? storeState : null
  const loadedGeneration = gc?.loadedGeneration ?? null
  const loadedRevision = gc?.loadedRevision ?? null
  const savedGeneration = store ? (store.savedGeneration ?? null) : (gc?.savedGeneration ?? null)
  const savedRevision = store ? (store.savedRevision ?? null) : (gc?.savedRevision ?? null)
  const bridgeLoadSource = gc?.loadSource ?? ''
  const bridgeLoadError = gc?.loadError ?? ''
  const fileSource = store?.source ?? ''
  const loadSource = bridgeLoadSource || fileSource
  const loadError = bridgeLoadError || (store?.loadError ?? '')
  const bridgeRecoveryPending = Boolean(gc?.recoveryPending === true ||
    ['backup-temp', 'memory-after-missing', 'memory-after-corrupt', 'none-invalid'].includes(bridgeLoadSource))
  const fileRecoveryPending = Boolean(store?.recoveryPending === true ||
    ['backup-temp', 'memory-after-missing', 'memory-after-corrupt', 'none-invalid'].includes(fileSource))
  const fileLostAfterLoad = Boolean(store && gc && gc.loadSource === 'file' && store.mainState && store.mainState !== 'valid')
  const diskHealthy = store
    ? Boolean(store.mainState === 'valid' || (store.mainState === 'missing' && fileSource === 'missing' && !bridgeRecoveryPending && !fileLostAfterLoad))
    : Boolean(!gc || bridgeLoadSource === 'file' || bridgeLoadSource === 'missing')
  const awaitingBridgeLoad = Boolean(store && diskHealthy && bridgeRecoveryPending)
  const recoveryPending = Boolean(!awaitingBridgeLoad && (bridgeRecoveryPending || fileRecoveryPending || fileLostAfterLoad))
  let load
  if (!snapshot.available) load = { key: 'bridge-offline', label: '桥离线 / 无运行快照', detail: snapshot.staleReason }
  else if (!gc) load = { key: 'snapshot-old', label: '快照不支持群配置', detail: '运行快照缺少 groupConfig，请更新桥插件或等待快照刷新' }
  else if (!snapshot.globalBehaviorKnown) load = { key: 'snapshot-invalid', label: '全局配置快照无效', detail: snapshot.globalIssue }
  else if (!snapshot.fresh) load = { key: 'snapshot-stale', label: '快照过期', detail: snapshot.staleReason }
  else if (awaitingBridgeLoad) load = { key: 'awaiting-load', label: '已恢复，等待桥加载', detail: `主文件已健康（${savedGeneration}/${savedRevision}），桥仍报告 ${loadedGeneration ?? '—'}/${loadedRevision ?? '—'}（${bridgeLoadSource}）；请等桥刷新，不要重复恢复` }
  else if (recoveryPending) load = { key: 'recovery-pending', label: '需要恢复', detail: bridgeLoadError || store?.loadError || '主覆盖文件缺失或损坏，请先显式恢复/重建' }
  else if (savedGeneration !== null && savedRevision !== null && (loadedGeneration !== savedGeneration || loadedRevision !== savedRevision)) {
    load = { key: 'not-loaded', label: '保存后尚未生效', detail: `文件已到 ${savedGeneration}/${savedRevision}，桥仍加载 ${loadedGeneration ?? '—'}/${loadedRevision ?? '—'}；等桥刷新或下一条消息后再看` }
  } else if (loadSource === 'file') load = { key: 'effective', label: '已加载生效', detail: `已加载 ${loadedGeneration}/${loadedRevision}` }
  else if (loadSource === 'missing') load = { key: 'no-overrides', label: '尚无群覆盖，全部继承全局', detail: '首次保存才会创建覆盖文件' }
  else load = { key: 'unknown', label: '状态未知', detail: `loadSource=${loadSource || '—'}` }

  const canEdit = Boolean(snapshot.fresh && gc && diskHealthy && !recoveryPending && !awaitingBridgeLoad)
  const canPreview = Boolean(snapshot.fresh && gc && !awaitingBridgeLoad)
  const storeRecovery = store ? {
    pending: store.recoveryPending === true,
    source: store.source ?? '',
    mainState: store.mainState ?? '',
    loadError: store.loadError ?? '',
    savedGeneration: store.savedGeneration ?? null,
    savedRevision: store.savedRevision ?? null,
  } : null
  const recovery = {
    pending: recoveryPending,
    awaitingLoad: awaitingBridgeLoad,
    loadSource: bridgeLoadSource,
    fileSource,
    loadError: bridgeLoadError || store?.loadError || '',
    mainState: store?.mainState ?? null,
    backupAvailable: null,
    canRestore: Boolean(snapshot.fresh && snapshot.globalBehaviorKnown && !awaitingBridgeLoad),
    healthy: Boolean(diskHealthy && !awaitingBridgeLoad && !recoveryPending && bridgeLoadSource === 'file'),
  }
  const baseGeneration = store?.document?.generation ?? gc?.loadedGeneration ?? ''
  const baseRevision = store?.document?.revision ?? gc?.loadedRevision ?? 0
  return {
    generatedAt: now,
    switches,
    onCount: switches.filter((row) => row.on).length,
    groups: [...groups.values()].sort((a, b) => b.lastTurnAt - a.lastTurnAt || a.groupId.localeCompare(b.groupId)),
    allowlistKnown: allowGroupsKnown && allowGroups.length > 0 && !allowAllChats,
    allowAllChats,
    counters: {
      reactionMessages: Number(features.reactionMessageCount) || 0,
      opsEntries: Number(features.opsCounterEntries) || 0,
      pendingKickBatches: Number(features.pendingKickBatches) || 0,
      typingActive: Number(features.typingActiveCount) || 0,
    },
    note: '群行为的生效值来自桥的运行快照；群覆盖在控制台编辑并保存到 qq-group-overrides.json（全局开关仍在插件配置 cordis.patch.yml）。',
    snapshot: {
      available: snapshot.available, fresh: snapshot.fresh, updatedAt: snapshot.updatedAt,
      ageSeconds: snapshot.ageSeconds, freshWindowSeconds: Math.round(freshWindowMs / 1000),
      staleReason: snapshot.staleReason, globalBehaviorKnown: snapshot.globalBehaviorKnown,
      stopped: snapshot.stopped, pidAlive: snapshot.pidAlive, instanceId: snapshot.instanceId, pid: snapshot.pid,
      botOnline: snapshot.botOnline, botOnlineAt: snapshot.botOnlineAt,
    },
    bridge: {
      pid: snapshot.pid, instanceId: snapshot.instanceId, pidAlive: snapshot.pidAlive, stopped: snapshot.stopped,
      botOnline: snapshot.botOnline, botOnlineAt: snapshot.botOnlineAt,
    },
    globalBehavior: snapshot.globalBehavior,
    globalBehaviorHash: snapshot.globalBehaviorHash,
    globalBehaviorHashVersion: gc?.globalBehaviorHashVersion ?? null,
    globalBehaviorHashAlgorithm: gc?.globalBehaviorHashAlgorithm ?? null,
    load: { ...load, loadedGeneration, loadedRevision, loadedAt: gc?.loadedAt ?? null, savedGeneration, savedRevision, loadSource: bridgeLoadSource, loadError: bridgeLoadError, recoveryPending: gc?.recoveryPending === true, fileSource, mainState: store?.mainState ?? null, bridgeRecoveryPending, awaitingLoad: awaitingBridgeLoad },
    savedGeneration, savedRevision, loadedGeneration, loadedRevision,
    loadedAt: gc?.loadedAt ?? null, loadSource: bridgeLoadSource, loadError: bridgeLoadError, fileSource, mainState: store?.mainState ?? null, recoveryPending, awaitingLoad: awaitingBridgeLoad,
    saved: { generation: savedGeneration, revision: savedRevision },
    loaded: { generation: loadedGeneration, revision: loadedRevision },
    recovery,
    store: storeRecovery,
    base: { generation: baseGeneration, revision: baseRevision, globalBehaviorHash: snapshot.globalBehaviorHash },
    canEdit,
    canPreview,
    warnings: warningsFor({ snapshot, gc, loadSource: bridgeLoadSource, loadError: bridgeLoadError, recoveryPending, awaitingLoad: awaitingBridgeLoad, load, storeState: store, hints, botOnline: runtime?.botOnline }),
  }
}

function normalizeChangeRequest(input) {
  if (!isObject(input)) return fail('invalid-change', '变更必须是对象')
  const generation = input.generation !== undefined ? input.generation : input.baseGeneration
  const revision = input.revision !== undefined ? input.revision : input.baseRevision
  const globalBehaviorHash = typeof input.globalBehaviorHash === 'string' ? input.globalBehaviorHash : ''
  if (typeof globalBehaviorHash !== 'string' || globalBehaviorHash === '') return fail('invalid-change', '缺少 globalBehaviorHash')
  if (typeof generation !== 'string') return fail('invalid-change', '缺少 generation（或 baseGeneration）')
  if (!Number.isSafeInteger(revision) || revision < 0) return fail('invalid-change', 'revision 必须是非负安全整数')
  const set = input.set === undefined ? {} : input.set
  const unset = input.unset === undefined ? [] : input.unset
  if (!isObject(set) || !Array.isArray(unset)) return fail('invalid-change', 'set 必须是对象，unset 必须是数组')
  const change = { groupId: input.groupId, generation, revision, set, unset }
  if (input.clearGroup !== undefined) change.clearGroup = input.clearGroup
  return { ok: true, change, globalBehaviorHash }
}

function currentCredentials(store, readRuntime, now, freshWindowMs, pidAlive = null) {
  const state = store.readState()
  const snapshot = inspectRuntimeSnapshot(readRuntime(), { now, freshWindowMs, pidAlive })
  return {
    generation: state.document?.generation ?? null,
    revision: state.document?.revision ?? null,
    savedGeneration: state.savedGeneration ?? null,
    savedRevision: state.savedRevision ?? null,
    loadSource: state.source ?? '',
    recoveryPending: state.recoveryPending === true,
    globalBehaviorHash: snapshot.globalBehaviorHash ?? '',
    snapshotUpdatedAt: snapshot.updatedAt ?? 0,
    snapshotAgeSeconds: snapshot.ageSeconds,
  }
}

function mapStoreError(result) {
  if (!result || result.ok === true) return result
  let code = result.code ?? 'unknown-error'
  if (code === 'credential-conflict') code = 'override-revision-conflict'
  return { ...result, code }
}

function statusForStoreCode(code, fallback = 409) {
  if (code === 'invalid-change' || code === 'invalid-document') return 400
  if (code === 'lock-busy') return 423
  if (['credential-conflict', 'override-revision-conflict', 'recovery-required', 'recovery-confirmation-required',
    'recovery-confirmation-stale', 'backup-invalid', 'no-recovery-needed'].includes(code)) return 409
  return fallback
}

const shortAuditValue = (value) => {
  if (value === undefined) return 'inherit'
  const text = JSON.stringify(value)
  return text.length > 80 ? text.slice(0, 80) + '…' : text
}

function auditSummary(result) {
  const fields = Array.isArray(result?.changedFields) ? result.changedFields : []
  if (fields.length === 0) return ''
  const before = isObject(result.groupBefore) ? result.groupBefore : {}
  const after = isObject(result.groupAfter) ? result.groupAfter : {}
  return fields.map((field) => {
    if (!GROUP_OVERRIDE_FIELDS.includes(field)) return ''
    const b = Object.hasOwn(before, field) ? `本群覆盖=${shortAuditValue(before[field])}` : '继承全局'
    const a = Object.hasOwn(after, field) ? `本群覆盖=${shortAuditValue(after[field])}` : '继承全局'
    return `${field}{${b}->${a}}`
  }).filter(Boolean).join(';')
}

function requestedAuditFields(input) {
  const fields = []
  if (isObject(input?.set)) for (const field of Object.keys(input.set)) if (GROUP_OVERRIDE_FIELDS.includes(field)) fields.push(`set:${field}`)
  if (Array.isArray(input?.unset)) for (const field of input.unset) if (GROUP_OVERRIDE_FIELDS.includes(field)) fields.push(`unset:${field}`)
  if (input?.clearGroup === true) fields.push('clearGroup')
  return [...new Set(fields)].join(',')
}

function auditGroupId(input) {
  return canonicalGroupId(input?.groupId) || ''
}

function auditHash(value) {
  return typeof value === 'string' && /^sha256:[0-9a-f]{64}$/.test(value) ? value : ''
}

/**
 * Create the console-facing service. `readRuntime()` must return the supervisor
 * runtime() shape (updatedAt + groupConfig). All writes use the long-lived store
 * and pass a fresh-snapshot/hash preflight inside its exclusive lock.
 */
export function createGroupConfigService({
  store, readRuntime, now = () => Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS,
  auditFile = '', logger = console, pidAlive = null,
} = {}) {
  if (!store) throw new Error('createGroupConfigService requires a GroupOverrideStore')
  if (typeof readRuntime !== 'function') throw new Error('createGroupConfigService requires readRuntime')

  const audit = (action, detail) => {
    if (!auditFile) return
    try { appendCappedLine(auditFile, `${new Date(now()).toISOString()} ${action} ${detail}`) } catch (error) {
      logger?.warn?.(`group override audit failed: ${error.message}`)
    }
  }
  const auditRejected = (op, input, code, reason) => {
    void reason
    audit(`group-override-${op}`, `FAILED group=${auditGroupId(input)} revIn=${Number.isSafeInteger(input?.revision) ? input.revision : ''} fields=${requestedAuditFields(input)} hash=${auditHash(input?.globalBehaviorHash)} code=${code}`)
  }
  const gateFor = (hash) => checkSnapshotGate(readRuntime(), { requestHash: hash, now: now(), freshWindowMs, pidAlive })
  const preflightGate = (hash) => () => {
    const gate = gateFor(hash)
    return gate.ok ? { ok: true } : { ok: false, status: gate.status, code: gate.code, reason: gate.reason }
  }
  /**
   * Ordinary save/clear must also reject a disk that disappeared/corrupted after
   * the bridge had loaded it. This runs INSIDE the Store lock and combines the
   * fresh bridge load record with the current disk state, so a cold control
   * Store cannot mistake a lost file for a legitimate first save.
   */
  const preflightChange = (hash) => () => {
    const gate = gateFor(hash)
    if (!gate.ok) return { ok: false, status: gate.status, code: gate.code, reason: gate.reason }
    const gc = gate.snapshot.groupConfig
    const disk = store.inspectFile(store.file)
    const bridgeBad = Boolean(gc?.recoveryPending === true ||
      ['memory-after-missing', 'memory-after-corrupt', 'backup-temp', 'none-invalid'].includes(gc?.loadSource))
    const loadedEver = Boolean(gc && ((gc.loadedRevision !== null && gc.loadedRevision !== undefined) || gc.loadedGeneration !== null && gc.loadedGeneration !== undefined ||
      ['file', 'backup-temp', 'memory-after-missing', 'memory-after-corrupt', 'none-invalid'].includes(gc.loadSource)))
    const diskLostAfterLoad = Boolean(loadedEver && gc?.loadSource !== 'missing' && disk.state !== 'valid')
    if (bridgeBad || diskLostAfterLoad) {
      return {
        ok: false, status: 409, code: 'recovery-required',
        reason: '桥已加载过群覆盖，但当前主文件缺失或损坏；普通保存/清除已拒绝，请显式恢复/重建',
      }
    }
    return { ok: true }
  }
  const attachCurrent = (result) => {
    if (result.ok !== false || result.status !== 409) return result
    return { ...result, current: currentCredentials(store, readRuntime, now(), freshWindowMs, pidAlive) }
  }

  const getGroups = () => {
    let state = null
    try { state = store.readState() } catch (error) {
      return { ok: true, ...groupsConfigView(readRuntime(), { now: now(), freshWindowMs, storeState: null, pidAlive }), stateError: error.message }
    }
    const view = groupsConfigView(readRuntime(), { now: now(), freshWindowMs, storeState: state, pidAlive })
    view.recovery.backupAvailable = store.inspectFile(store.backupFile).state === 'valid'
    return { ok: true, ...view }
  }

  const preview = (input) => {
    const req = normalizeChangeRequest(input)
    if (!req.ok) return { ...req, status: 400 }
    const gate = gateFor(req.globalBehaviorHash)
    if (!gate.ok) return gate
    const state = store.readState()
    const applied = previewGroupChange({ ...gate.snapshot.globalBehavior }, state.document, req.change, { now: new Date(now()) })
    if (!applied.ok) return attachCurrent({ ...mapStoreError(applied), status: applied.status ?? statusForStoreCode(applied.code) })
    return {
      ok: true,
      previewOnly: true,
      changed: applied.changed,
      groupId: applied.groupId,
      changedFields: applied.changedFields,
      changes: applied.changes,
      before: applied.before,
      after: applied.after,
      baseGeneration: state.document?.generation ?? '',
      baseRevision: state.document?.revision ?? 0,
      savedGeneration: state.savedGeneration ?? null,
      savedRevision: state.savedRevision ?? null,
      globalBehaviorHash: gate.snapshot.globalBehaviorHash,
      snapshotUpdatedAt: gate.snapshot.updatedAt,
      snapshotAgeSeconds: gate.snapshot.ageSeconds,
      recoveryPending: state.recoveryPending === true,
      loadSource: state.source ?? '',
    }
  }

  const applyChange = (input, { operation = 'save' } = {}) => {
    const req = normalizeChangeRequest(input)
    if (!req.ok) {
      auditRejected(operation, input, req.code ?? 'invalid-change', req.reason)
      return { ...req, status: 400 }
    }
    const result = store.saveChange(req.change, { updatedBy: 'console', preflight: preflightChange(req.globalBehaviorHash) })
    const mapped = attachCurrent(mapStoreError(result))
    const groupId = canonicalGroupId(req.change.groupId) || String(req.change.groupId ?? '')
    const op = req.change.clearGroup === true ? 'clear-group' : (operation === 'clear' ? 'clear' : 'save')
    audit(`group-override-${op}`, `${mapped.ok ? 'OK' : 'FAILED'} group=${groupId} gen=${mapped.ok ? (mapped.generation ?? '') : ''} revIn=${req.change.revision} revOut=${mapped.revision ?? ''} fields=${[...(mapped.changedFields ?? [])].join(',')} hash=${auditHash(req.globalBehaviorHash)}${mapped.ok ? ` changes=${auditSummary(mapped)}` : ''}${mapped.code ? ` code=${mapped.code}` : ''}`)
    return mapped
  }

  const save = (input) => applyChange(input, { operation: 'save' })

  const clear = (input) => {
    if (!isObject(input)) {
      auditRejected('clear', input, 'invalid-change', '变更必须是对象')
      return { ok: false, status: 400, code: 'invalid-change', reason: '变更必须是对象' }
    }
    const request = { ...input }
    if (request.fields !== undefined || request.field !== undefined) {
      if (request.unset !== undefined) {
        auditRejected('clear', input, 'invalid-change', 'unset 与 fields 不能同时提供')
        return { ok: false, status: 400, code: 'invalid-change', reason: 'unset 与 fields 不能同时提供' }
      }
      const unset = Array.isArray(request.fields) ? request.fields
        : typeof request.field === 'string' ? [request.field] : request.fields
      if (unset !== undefined) request.unset = unset
      delete request.fields
      delete request.field
    }
    const hasClear = request.clearGroup === true ||
      (Array.isArray(request.unset) && request.unset.length > 0)
    if (!hasClear) {
      auditRejected('clear', input, 'invalid-change', '清除需要 clearGroup:true、unset 或 fields')
      return { ok: false, status: 400, code: 'invalid-change', reason: '清除需要 clearGroup:true、unset 或 fields' }
    }
    return applyChange(request, { operation: 'clear' })
  }

  const restore = (input = {}) => {
    if (!isObject(input)) {
      auditRejected('restore', input, 'invalid-change', '恢复请求必须是对象')
      return { ok: false, status: 400, code: 'invalid-change', reason: '恢复请求必须是对象' }
    }
    const hash = typeof input.globalBehaviorHash === 'string' ? input.globalBehaviorHash : ''
    if (hash === '') {
      auditRejected('restore', input, 'invalid-change', '缺少 globalBehaviorHash')
      return { ok: false, status: 400, code: 'invalid-change', reason: '缺少 globalBehaviorHash' }
    }
    const rawSource = input.source
    if (rawSource !== undefined && rawSource !== null && rawSource !== '' && rawSource !== 'backup' && rawSource !== 'empty') {
      auditRejected('restore', input, 'invalid-change', `恢复来源非法：${String(rawSource).slice(0, 40)}`)
      return { ok: false, status: 400, code: 'invalid-change', reason: '恢复来源只能是 backup 或 empty' }
    }
    const earlyGate = gateFor(hash)
    if (!earlyGate.ok) {
      auditRejected('restore', input, earlyGate.code, earlyGate.reason)
      return earlyGate
    }
    const state = store.readState()
    const healthy = state.source === 'file'
    const backupState = store.inspectFile(store.backupFile).state
    const source = rawSource === 'backup' ? 'backup' : rawSource === 'empty' ? 'empty' : (backupState === 'valid' ? 'backup' : 'empty')
    const options = { source, preflight: preflightGate(hash) }
    if (healthy) {
      options.generation = input.generation !== undefined ? input.generation : input.baseGeneration
      options.revision = input.revision !== undefined ? input.revision : input.baseRevision
    } else {
      let confirmationId = typeof input.confirmationId === 'string' ? input.confirmationId : ''
      if (confirmationId === '') {
        if (input.confirm === true) {
          auditRejected('restore', input, 'recovery-confirmation-required', 'rejected confirm-only')
          return {
            ok: false, status: 409, code: 'recovery-confirmation-required',
            reason: '不接受只带 confirm:true 的单步恢复；请先取得绑定当前故障、备份与来源的一次性 confirmationId，再提交该票据',
            current: currentCredentials(store, readRuntime, now(), freshWindowMs, pidAlive),
          }
        }
        const issued = store.issueRecoveryConfirmation({ source })
        if (!issued.ok) {
          const mapped = attachCurrent(mapStoreError(issued))
          auditRejected('restore', input, mapped.code, mapped.reason)
          return mapped
        }
        auditRejected('restore', input, 'recovery-confirmation-required', `source=${source}`)
        return {
          ok: false, status: 409, code: 'recovery-confirmation-required',
          reason: '主覆盖文件无法可靠读取 revision；已签发绑定本次故障/备份/来源的一次性确认。请确认来源与新代恢复后只提交该 confirmationId（仅 confirm:true 不会执行恢复）',
          confirmationId: issued.confirmationId, source, expiresAt: issued.expiresAt,
          current: currentCredentials(store, readRuntime, now(), freshWindowMs, pidAlive),
        }
      }
      options.confirmationId = confirmationId
    }
    const result = store.restore(options)
    const mapped = attachCurrent(mapStoreError(result))
    audit('group-override-restore', `${mapped.ok ? 'OK' : 'FAILED'} source=${source} healthy=${healthy} genOut=${mapped.generation ?? ''} revOut=${mapped.revision ?? ''} hash=${auditHash(hash)}${mapped.code ? ` code=${mapped.code}` : ''}`)
    return mapped
  }

  return { getGroups, preview, save, clear, restore }
}

export { GROUP_OVERRIDE_FIELDS, getGroupOverride }

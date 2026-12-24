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

function warningsFor({ snapshot, gc, loadSource, recoveryPending, load, storeState, hints }) {
  const warnings = []
  if (snapshot.staleReason) warnings.push(snapshot.staleReason)
  if (gc?.globalBehavior?.botQq === 0) {
    warnings.push('botQq=0：机器人 QQ 尚未配置，所有群消息都会被当作 @ 了机器人；请先在插件配置里填写 botQq')
  }
  if (recoveryPending) warnings.push(`群覆盖需要恢复：${gc?.loadError || storeState?.loadError || loadSource || '主文件不可用'}`)
  if (load?.key === 'not-loaded') warnings.push(load.detail)
  if (hints && hints.allowAllChats === true) warnings.push('allowAllChats=true：群白名单当前不限制准入，页面按“全局放行”显示')
  return warnings
}

/**
 * Inspect one bridge runtime snapshot. A usable gate requires all three:
 * runtime snapshot fresh, groupConfig present, and its canonical global hash
 * valid and internally consistent.
 */
export function inspectRuntimeSnapshot(runtime, { now = Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS } = {}) {
  const updatedAt = Number(runtime?.updatedAt) || 0
  const ageSeconds = updatedAt > 0 ? Math.max(0, Math.round((now - updatedAt) / 1000)) : -1
  const available = Boolean(runtime) && typeof runtime === 'object' && Object.keys(runtime).length > 0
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
  const timeFresh = available && updatedAt > 0 && now - updatedAt <= freshWindowMs
  let staleReason = ''
  if (!available) staleReason = '没有运行快照（桥离线或尚未写出 qq-runtime.json）'
  else if (!groupConfig) staleReason = '运行快照缺少 groupConfig（桥版本可能过旧或尚未刷新）'
  else if (!globalBehaviorKnown) staleReason = `群配置全局快照无效：${globalIssue}`
  else if (!timeFresh) staleReason = `运行快照已过期（${ageSeconds}s，超过 ${Math.round(freshWindowMs / 1000)}s）；请等待桥刷新后再操作`
  return {
    available, updatedAt, ageSeconds, freshWindowMs,
    fresh: Boolean(timeFresh && groupConfig && globalBehaviorKnown),
    staleReason, groupConfig, globalBehavior, globalBehaviorHash, globalBehaviorKnown, globalIssue,
  }
}

/** Gate a preview/save/restore request against the current fresh runtime snapshot. */
export function checkSnapshotGate(runtime, { requestHash = '', now = Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS } = {}) {
  const snapshot = inspectRuntimeSnapshot(runtime, { now, freshWindowMs })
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
export function groupsConfigView(runtime, { now = Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS, storeState = null } = {}) {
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
  const snapshot = inspectRuntimeSnapshot(runtime, { now, freshWindowMs })
  const gc = snapshot.groupConfig
  const fileOverrides = storeState && isObject(storeState.document?.groups) ? storeState.document.groups : null
  const overrides = fileOverrides ?? (gc?.overrides && isObject(gc.overrides) ? gc.overrides : null)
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
  const loadSource = store?.source ?? gc?.loadSource ?? ''
  const loadError = store?.loadError ?? gc?.loadError ?? ''
  const fileLostAfterLoad = Boolean(store && gc && gc.loadSource === 'file' && store.mainState && store.mainState !== 'valid')
  const recoveryPending = Boolean(store?.recoveryPending === true || gc?.recoveryPending === true ||
    fileLostAfterLoad || ['backup-temp', 'memory-after-missing', 'memory-after-corrupt', 'none-invalid'].includes(loadSource))
  const loadedMatchesSaved = savedGeneration !== null && savedRevision !== null &&
    loadedGeneration === savedGeneration && loadedRevision === savedRevision
  let load
  if (!snapshot.available) load = { key: 'bridge-offline', label: '桥离线 / 无运行快照', detail: snapshot.staleReason }
  else if (!gc) load = { key: 'snapshot-old', label: '快照不支持群配置', detail: '运行快照缺少 groupConfig，请更新桥插件或等待快照刷新' }
  else if (!snapshot.globalBehaviorKnown) load = { key: 'snapshot-invalid', label: '全局配置快照无效', detail: snapshot.globalIssue }
  else if (!snapshot.fresh) load = { key: 'snapshot-stale', label: '快照过期', detail: snapshot.staleReason }
  else if (recoveryPending) load = { key: 'recovery-pending', label: '需要恢复', detail: loadError || gc.loadError || '主覆盖文件缺失或损坏，请先显式恢复/重建' }
  else if (savedGeneration !== null && savedRevision !== null && (loadedGeneration !== savedGeneration || loadedRevision !== savedRevision)) {
    load = { key: 'not-loaded', label: '保存后尚未生效', detail: `文件已到 ${savedGeneration}/${savedRevision}，桥仍加载 ${loadedGeneration ?? '—'}/${loadedRevision ?? '—'}；等桥刷新或下一条消息后再看` }
  } else if (loadSource === 'file') load = { key: 'effective', label: '已加载生效', detail: `已加载 ${loadedGeneration}/${loadedRevision}` }
  else if (loadSource === 'missing') load = { key: 'no-overrides', label: '尚无群覆盖，全部继承全局', detail: '首次保存才会创建覆盖文件' }
  else load = { key: 'unknown', label: '状态未知', detail: `loadSource=${loadSource || '—'}` }

  const canEdit = Boolean(snapshot.fresh && gc && !recoveryPending)
  const canPreview = Boolean(snapshot.fresh && gc)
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
    loadSource,
    loadError,
    mainState: store?.mainState ?? null,
    backupAvailable: null,
    canRestore: Boolean(snapshot.fresh && snapshot.globalBehaviorKnown),
    healthy: Boolean(loadSource === 'file' && !store?.recoveryPending),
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
    },
    globalBehavior: snapshot.globalBehavior,
    globalBehaviorHash: snapshot.globalBehaviorHash,
    globalBehaviorHashVersion: gc?.globalBehaviorHashVersion ?? null,
    globalBehaviorHashAlgorithm: gc?.globalBehaviorHashAlgorithm ?? null,
    load: { ...load, loadedGeneration, loadedRevision, loadedAt: gc?.loadedAt ?? null, savedGeneration, savedRevision, loadSource, loadError, recoveryPending },
    savedGeneration, savedRevision, loadedGeneration, loadedRevision,
    loadedAt: gc?.loadedAt ?? null, loadSource, loadError, recoveryPending,
    saved: { generation: savedGeneration, revision: savedRevision },
    loaded: { generation: loadedGeneration, revision: loadedRevision },
    recovery,
    store: storeRecovery,
    base: { generation: baseGeneration, revision: baseRevision, globalBehaviorHash: snapshot.globalBehaviorHash },
    canEdit,
    canPreview,
    warnings: warningsFor({ snapshot, gc, loadSource, recoveryPending, load, storeState: store, hints }),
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

function currentCredentials(store, readRuntime, now, freshWindowMs) {
  const state = store.readState()
  const snapshot = inspectRuntimeSnapshot(readRuntime(), { now, freshWindowMs })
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

/**
 * Create the console-facing service. `readRuntime()` must return the supervisor
 * runtime() shape (updatedAt + groupConfig). All writes use the long-lived store
 * and pass a fresh-snapshot/hash preflight inside its exclusive lock.
 */
export function createGroupConfigService({
  store, readRuntime, now = () => Date.now(), freshWindowMs = GROUP_SNAPSHOT_FRESH_MS,
  auditFile = '', logger = console,
} = {}) {
  if (!store) throw new Error('createGroupConfigService requires a GroupOverrideStore')
  if (typeof readRuntime !== 'function') throw new Error('createGroupConfigService requires readRuntime')

  const audit = (action, detail) => {
    if (!auditFile) return
    try { appendCappedLine(auditFile, `${new Date(now()).toISOString()} ${action} ${detail}`) } catch (error) {
      logger?.warn?.(`group override audit failed: ${error.message}`)
    }
  }
  const preflight = (hash) => () => {
    const gate = checkSnapshotGate(readRuntime(), { requestHash: hash, now: now(), freshWindowMs })
    return gate.ok ? { ok: true } : { ok: false, status: gate.status, code: gate.code, reason: gate.reason }
  }
  const attachCurrent = (result) => {
    if (result.ok !== false || result.status !== 409) return result
    return { ...result, current: currentCredentials(store, readRuntime, now(), freshWindowMs) }
  }

  const getGroups = () => {
    let state = null
    try { state = store.readState() } catch (error) {
      return { ok: true, ...groupsConfigView(readRuntime(), { now: now(), freshWindowMs, storeState: null }), stateError: error.message }
    }
    const view = groupsConfigView(readRuntime(), { now: now(), freshWindowMs, storeState: state })
    view.recovery.backupAvailable = store.inspectFile(store.backupFile).state === 'valid'
    view.recovery.healthy = state.source === 'file' && state.mainState === 'valid'
    return { ok: true, ...view }
  }

  const preview = (input) => {
    const req = normalizeChangeRequest(input)
    if (!req.ok) return { ...req, status: 400 }
    const gate = checkSnapshotGate(readRuntime(), { requestHash: req.globalBehaviorHash, now: now(), freshWindowMs })
    if (!gate.ok) return gate
    const state = store.readState()
    const applied = previewGroupChange({ ...gate.snapshot.globalBehavior }, state.document, req.change, { now: new Date(now()) })
    if (!applied.ok) return attachCurrent({ ...mapStoreError(applied), status: applied.status ?? 409 })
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
    if (!req.ok) return { ...req, status: 400 }
    const result = store.saveChange(req.change, { updatedBy: 'console', preflight: preflight(req.globalBehaviorHash) })
    const mapped = attachCurrent(mapStoreError(result))
    const groupId = canonicalGroupId(req.change.groupId) || String(req.change.groupId ?? '')
    const op = req.change.clearGroup === true ? 'clear-group' : (operation === 'clear' ? 'clear' : 'save')
    audit(`group-override-${op}`, `${mapped.ok ? 'OK' : 'FAILED'} group=${groupId} gen=${req.change.generation} revIn=${req.change.revision} revOut=${mapped.revision ?? ''} fields=${[...(mapped.changedFields ?? [])].join(',')} hash=${req.globalBehaviorHash}${mapped.code ? ` code=${mapped.code}` : ''}${mapped.reason ? ` reason=${String(mapped.reason).slice(0, 160)}` : ''}`)
    return mapped
  }

  const save = (input) => applyChange(input, { operation: 'save' })

  const clear = (input) => {
    if (!isObject(input)) return { ok: false, status: 400, code: 'invalid-change', reason: '变更必须是对象' }
    const request = { ...input }
    let hasClear = false
    if (request.clearGroup === true) {
      hasClear = true
      delete request.set
      delete request.unset
      request.clearGroup = true
    } else {
      const unset = Array.isArray(request.unset) ? request.unset
        : Array.isArray(request.fields) ? request.fields
          : typeof request.field === 'string' ? [request.field] : null
      if (unset !== null) { request.unset = unset; delete request.fields; delete request.field; hasClear = true }
    }
    if (!hasClear) return { ok: false, status: 400, code: 'invalid-change', reason: '清除需要 clearGroup:true、unset 或 fields' }
    return applyChange(request, { operation: 'clear' })
  }

  const restore = (input = {}) => {
    if (!isObject(input)) return { ok: false, status: 400, code: 'invalid-change', reason: '恢复请求必须是对象' }
    const hash = typeof input.globalBehaviorHash === 'string' ? input.globalBehaviorHash : ''
    if (hash === '') return { ok: false, status: 400, code: 'invalid-change', reason: '缺少 globalBehaviorHash' }
    const earlyGate = checkSnapshotGate(readRuntime(), { requestHash: hash, now: now(), freshWindowMs })
    if (!earlyGate.ok) {
      audit('group-override-restore', `FAILED code=${earlyGate.code} hash=${hash} reason=${String(earlyGate.reason).slice(0, 160)}`)
      return earlyGate
    }
    const state = store.readState()
    const healthy = state.source === 'file'
    const backupState = store.inspectFile(store.backupFile).state
    const source = input.source === 'backup' ? 'backup' : input.source === 'empty' ? 'empty' : (backupState === 'valid' ? 'backup' : 'empty')
    const options = { source, preflight: preflight(hash) }
    if (healthy) {
      options.generation = input.generation !== undefined ? input.generation : input.baseGeneration
      options.revision = input.revision !== undefined ? input.revision : input.baseRevision
    } else {
      let confirmationId = typeof input.confirmationId === 'string' ? input.confirmationId : ''
      if (confirmationId === '') {
        const issued = store.issueRecoveryConfirmation({ source })
        if (!issued.ok) {
          const mapped = attachCurrent(mapStoreError(issued))
          audit(`group-override-restore`, `FAILED code=${mapped.code} hash=${hash} reason=${String(mapped.reason).slice(0, 160)}`)
          return mapped
        }
        if (input.confirm !== true) {
          audit('group-override-restore', `CONFIRMATION-REQUIRED source=${source} hash=${hash}`)
          return {
            ok: false, status: 409, code: 'recovery-confirmation-required',
            reason: '主覆盖文件无法可靠读取 revision；已签发本次故障的一次性确认。请确认来源与新代恢复后再次提交 confirmationId（或带 confirm:true 由已确认的界面完成）',
            confirmationId: issued.confirmationId, source, expiresAt: issued.expiresAt,
            current: currentCredentials(store, readRuntime, now(), freshWindowMs),
          }
        }
        confirmationId = issued.confirmationId
      }
      options.confirmationId = confirmationId
    }
    const result = store.restore(options)
    const mapped = attachCurrent(mapStoreError(result))
    audit('group-override-restore', `${mapped.ok ? 'OK' : 'FAILED'} source=${source} healthy=${healthy} genOut=${mapped.generation ?? ''} revOut=${mapped.revision ?? ''} hash=${hash}${mapped.code ? ` code=${mapped.code}` : ''}${mapped.reason ? ` reason=${String(mapped.reason).slice(0, 160)}` : ''}`)
    return mapped
  }

  return { getGroups, preview, save, clear, restore }
}

export { GROUP_OVERRIDE_FIELDS, getGroupOverride }

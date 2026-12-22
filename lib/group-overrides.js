/**
 * v0.9.0 Stage A: per-group chat-behavior overrides.
 *
 * Pure model helpers + a file-backed store. This module intentionally does not
 * touch bridge decisions or the HTTP console yet; Stage B/C wire it in.
 *
 * Override document: { version: 1, generation, revision, groups }
 * - generation is an opaque credential epoch. Normal saves keep it; a formal
 *   restore always rotates it, so an old page/preview credential can never
 *   become valid again even if its numeric revision is reused.
 * - revision monotonically increases inside one generation for effective
 *   changes. A formal restore starts a new generation at revision 1.
 *
 * The store is the only writer for qq-group-overrides.json. All writes and
 * restores take the same exclusive lock around the whole read/modify/write
 * (or recovery) operation. Bridge readers may call readState() without a lock.
 */
import {
  closeSync, copyFileSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import { normalizeQuietRanges } from './panel.js'

export const GROUP_OVERRIDE_VERSION = 1
export const GROUP_OVERRIDE_MAX_GROUPS = 500
export const GROUP_OVERRIDE_MAX_BYTES = 512 * 1024
export const GROUP_OVERRIDE_FILE = 'qq-group-overrides.json'

/** The only five fields a group may override. */
export const GROUP_OVERRIDE_FIELDS = Object.freeze([
  'replyOnlyWhenMentioned',
  'quietHoursEnabled',
  'quietHours',
  'quietWeekendExempt',
  'quoteReplyEnabled',
])

/** Quiet-hours fields are displayed as one group in the console. */
export const QUIET_HOURS_FIELDS = Object.freeze(['quietHoursEnabled', 'quietHours', 'quietWeekendExempt'])

const FIELD_SET = new Set(GROUP_OVERRIDE_FIELDS)
const GROUP_META_FIELDS = new Set(['updatedAt', 'updatedBy'])
const CHANGE_KEYS = new Set(['groupId', 'generation', 'revision', 'set', 'unset', 'clearGroup'])
const DOCUMENT_KEYS = new Set(['version', 'generation', 'revision', 'groups'])

/** Defaults used only when the caller does not provide a global value. */
const GLOBAL_DEFAULTS = Object.freeze({
  replyOnlyWhenMentioned: true,
  quietHoursEnabled: false,
  quietHours: [],
  quietWeekendExempt: true,
  quoteReplyEnabled: false,
})

const BOOLEAN_FIELDS = new Set([
  'replyOnlyWhenMentioned', 'quietHoursEnabled', 'quietWeekendExempt', 'quoteReplyEnabled',
])

/** Plain object check (null and arrays are not objects for this API). */
export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  if (value === undefined) return undefined
  try { return structuredClone(value) } catch { return JSON.parse(JSON.stringify(value)) }
}

function fail(code, reason) {
  return { ok: false, code, reason }
}

/**
 * Canonical positive decimal group id. Accepts a safe positive integer or a
 * canonical decimal string; rejects leading zeroes, signs, fractions, >MAX_SAFE.
 */
export function canonicalGroupId(value) {
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return ''
    return String(value)
  }
  if (typeof value !== 'string' || !/^[1-9]\d*$/.test(value)) return ''
  const number = Number(value)
  if (!Number.isSafeInteger(number) || String(number) !== value) return ''
  return value
}

/**
 * Validate and canonicalize one behavior field.
 * Returns { ok, value | reason }.
 */
export function validateFieldValue(field, value) {
  if (!FIELD_SET.has(field)) return fail('invalid-change', `未知的群覆盖字段：${String(field)}`)
  if (BOOLEAN_FIELDS.has(field)) {
    if (typeof value !== 'boolean') return fail('invalid-change', `${field} 必须是布尔值`)
    return { ok: true, value }
  }
  // quietHours: check element types before delegating to the existing strict
  // range validator. normalizeQuietRanges has no independent raw-string length
  // cap; the file/group/range limits are the bounds for this field.
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    return fail('invalid-change', 'quietHours 必须是字符串数组')
  }
  const normalized = normalizeQuietRanges(value)
  if (!normalized.ok) return fail('invalid-change', normalized.reason)
  return { ok: true, value: normalized.ranges }
}

/**
 * Validate an overlay object (the group's behavior fields only).
 * Returns { ok, value } where value is a fresh canonical object.
 */
export function validateGroupOverride(input) {
  if (!isPlainObject(input)) return fail('invalid-change', '群覆盖必须是对象')
  const value = {}
  for (const key of Object.keys(input)) {
    if (!FIELD_SET.has(key)) return fail('invalid-change', `未知的群覆盖字段：${key}`)
    const checked = validateFieldValue(key, input[key])
    if (!checked.ok) return checked
    value[key] = checked.value
  }
  return { ok: true, value }
}

/** Validate one group object inside a stored document (behavior + metadata). */
function validateStoredGroup(input) {
  if (!isPlainObject(input)) return fail('invalid-document', '群覆盖条目必须是对象')
  const value = {}
  let behaviorCount = 0
  for (const key of Object.keys(input)) {
    if (GROUP_META_FIELDS.has(key)) {
      if (typeof input[key] !== 'string') return fail('invalid-document', `${key} 必须是字符串`)
      value[key] = input[key]
      continue
    }
    if (!FIELD_SET.has(key)) return fail('invalid-document', `未知的群覆盖字段：${key}`)
    const checked = validateFieldValue(key, input[key])
    if (!checked.ok) return fail('invalid-document', checked.reason)
    value[key] = checked.value
    behaviorCount += 1
  }
  if (behaviorCount === 0) return fail('invalid-document', '群覆盖条目至少需要一个行为字段')
  return { ok: true, value }
}

/**
 * Strictly validate a stored override document. Returns a normalized copy.
 * Unknown top-level/group fields are rejected; there is no silent repair.
 */
export function validateGroupOverridesDocument(document, { maxGroups = GROUP_OVERRIDE_MAX_GROUPS } = {}) {
  if (!isPlainObject(document)) return fail('invalid-document', '覆盖文件根节点必须是对象')
  for (const key of Object.keys(document)) {
    if (!DOCUMENT_KEYS.has(key)) return fail('invalid-document', `未知的顶层字段：${key}`)
  }
  if (document.version !== GROUP_OVERRIDE_VERSION) return fail('invalid-document', `不支持的覆盖文件版本：${String(document.version)}`)
  if (typeof document.generation !== 'string' || document.generation.trim() === '' || document.generation.length > 128) {
    return fail('invalid-document', 'generation 必须是非空且不超过 128 字符的字符串')
  }
  if (!Number.isSafeInteger(document.revision) || document.revision < 0) {
    return fail('invalid-document', 'revision 必须是非负安全整数')
  }
  if (!isPlainObject(document.groups)) return fail('invalid-document', 'groups 必须是对象')
  const keys = Object.keys(document.groups)
  if (keys.length > maxGroups) return fail('invalid-document', `群覆盖最多 ${maxGroups} 个群（收到 ${keys.length} 个）`)
  const groups = {}
  for (const rawKey of keys) {
    const groupId = canonicalGroupId(rawKey)
    if (groupId === '' || groupId !== rawKey) return fail('invalid-document', `非法群号：${rawKey}`)
    const checked = validateStoredGroup(document.groups[rawKey])
    if (!checked.ok) return fail('invalid-document', `群 ${groupId}：${checked.reason}`)
    groups[groupId] = checked.value
  }
  return { ok: true, value: { version: GROUP_OVERRIDE_VERSION, generation: document.generation, revision: document.revision, groups } }
}

/** Return the override object for one group, or null. */
export function getGroupOverride(document, groupId) {
  const id = canonicalGroupId(groupId)
  if (id === '' || !document || !isPlainObject(document.groups)) return null
  const value = document.groups[id]
  return isPlainObject(value) ? value : null
}

/**
 * Resolve effective values and per-field sources for one group.
 * Missing keys inherit the current global value every time; explicit values
 * (including a value equal to the global) remain group-sourced.
 */
export function resolveGroupBehavior(globalConfig, document, groupId) {
  const id = canonicalGroupId(groupId)
  const group = getGroupOverride(document, id) ?? {}
  const global = isPlainObject(globalConfig) ? globalConfig : {}
  const values = {}
  const sources = {}
  for (const field of GROUP_OVERRIDE_FIELDS) {
    if (Object.hasOwn(group, field)) {
      values[field] = clone(group[field])
      sources[field] = 'group'
    } else {
      const fallback = GLOBAL_DEFAULTS[field]
      const raw = Object.hasOwn(global, field) && global[field] !== undefined ? global[field] : fallback
      if (field === 'quietHours') {
        values[field] = Array.isArray(raw) ? raw.slice() : []
      } else {
        values[field] = raw
      }
      sources[field] = 'global'
    }
  }
  return { groupId: id, values, sources }
}

/**
 * Validate the credential envelope + operation in a change object.
 * The change object is deliberately strict: server-owned metadata and extra
 * fields cannot be supplied by the client.
 */
function validateChangeShape(change) {
  if (!isPlainObject(change)) return fail('invalid-change', '变更必须是对象')
  for (const key of Object.keys(change)) {
    if (!CHANGE_KEYS.has(key)) return fail('invalid-change', `未知的变更字段：${key}`)
  }
  const groupId = canonicalGroupId(change.groupId)
  if (groupId === '' || groupId !== change.groupId) return fail('invalid-change', 'groupId 必须是规范的正整数十进制字符串')
  if (typeof change.generation !== 'string') return fail('invalid-change', 'generation 必须是字符串')
  if (!Number.isSafeInteger(change.revision) || change.revision < 0) return fail('invalid-change', 'revision 必须是非负安全整数')
  const setInput = change.set === undefined ? {} : change.set
  const unsetInput = change.unset === undefined ? [] : change.unset
  if (!isPlainObject(setInput)) return fail('invalid-change', 'set 必须是对象')
  if (!Array.isArray(unsetInput)) return fail('invalid-change', 'unset 必须是字段名数组')
  const clearGroup = change.clearGroup === true
  if (change.clearGroup !== undefined && typeof change.clearGroup !== 'boolean') return fail('invalid-change', 'clearGroup 必须是布尔值')
  if (clearGroup && (Object.keys(setInput).length > 0 || unsetInput.length > 0)) return fail('invalid-change', 'clearGroup 不能和 set/unset 同时使用')
  const unset = []
  const seenUnset = new Set()
  for (const key of unsetInput) {
    if (typeof key !== 'string' || !FIELD_SET.has(key)) return fail('invalid-change', `unset 含未知字段：${String(key)}`)
    if (seenUnset.has(key)) return fail('invalid-change', `unset 字段重复：${key}`)
    seenUnset.add(key)
    unset.push(key)
  }
  const set = {}
  for (const [key, raw] of Object.entries(setInput)) {
    if (!FIELD_SET.has(key)) return fail('invalid-change', `set 含未知字段：${key}`)
    if (seenUnset.has(key)) return fail('invalid-change', `同一字段不能同时 set 和 unset：${key}`)
    if (raw === null || raw === undefined) return fail('invalid-change', `${key} 不能为 null/undefined`)
    const checked = validateFieldValue(key, raw)
    if (!checked.ok) return checked
    set[key] = checked.value
  }
  return { ok: true, groupId, generation: change.generation, revision: change.revision, set, unset, clearGroup }
}

function behaviorEqual(a, b) {
  return JSON.stringify(behaviorObject(a)) === JSON.stringify(behaviorObject(b))
}

/** Strip metadata (and canonicalize keys in FIELD order) for comparisons. */
function behaviorObject(group) {
  if (!isPlainObject(group)) return {}
  const out = {}
  for (const field of GROUP_OVERRIDE_FIELDS) {
    if (Object.hasOwn(group, field)) out[field] = clone(group[field])
  }
  return out
}

/**
 * Pure apply of one change object to a document (or null for the initial
 * empty state). Never mutates inputs.
 *
 * - Missing global fields are NOT known here: setting a field creates an
 *   explicit group override even if its value equals the global later.
 * - Same-value/no-op changes do not increment revision or rewrite metadata.
 * - `clearGroup` removes the whole group; unsetting the last field also does.
 * - Generational restore is a store operation, not a change object.
 *
 * Returns { ok:true, changed, document, changedFields, ... }
 * or { ok:false, code:'invalid-change'|'credential-conflict'|'invalid-document', reason }.
 */
export function applyGroupChange(document, change, options = {}) {
  let current = null
  if (document !== null && document !== undefined) {
    const checkedDocument = validateGroupOverridesDocument(document)
    if (!checkedDocument.ok) return fail(checkedDocument.code, checkedDocument.reason)
    current = checkedDocument.value
  }
  const shape = validateChangeShape(change)
  if (!shape.ok) return shape
  const expectedGeneration = current ? current.generation : ''
  const expectedRevision = current ? current.revision : 0
  if (shape.generation !== expectedGeneration || shape.revision !== expectedRevision) {
    return fail('credential-conflict', '编辑凭据已过期：generation 或 revision 不匹配')
  }
  const now = options.now instanceof Date ? options.now : new Date(options.now ?? Date.now())
  const updatedBy = String(options.updatedBy ?? 'console')
  const makeGeneration = typeof options.makeGeneration === 'function' ? options.makeGeneration : () => randomUUID()

  const groups = current ? clone(current.groups) : {}
  const beforeGroup = Object.hasOwn(groups, shape.groupId) ? clone(groups[shape.groupId]) : null
  if (shape.clearGroup) {
    delete groups[shape.groupId]
  } else {
    const next = Object.hasOwn(groups, shape.groupId) ? clone(groups[shape.groupId]) : {}
    for (const key of shape.unset) delete next[key]
    for (const [key, value] of Object.entries(shape.set)) next[key] = clone(value)
    // Remove metadata-only leftovers if a group has no behavior fields.
    if (Object.keys(behaviorObject(next)).length === 0) delete groups[shape.groupId]
    else {
      next.updatedAt = now.toISOString()
      next.updatedBy = updatedBy
      groups[shape.groupId] = next
    }
  }
  const afterGroup = Object.hasOwn(groups, shape.groupId) ? clone(groups[shape.groupId]) : null
  const changed = !behaviorEqual(beforeGroup, afterGroup)
  if (!changed) {
    return {
      ok: true,
      changed: false,
      document: current,
      groupId: shape.groupId,
      groupBefore: beforeGroup,
      groupAfter: afterGroup,
      changedFields: [],
    }
  }
  const changedFields = []
  for (const field of GROUP_OVERRIDE_FIELDS) {
    const beforeHas = Boolean(beforeGroup && Object.hasOwn(beforeGroup, field))
    const afterHas = Boolean(afterGroup && Object.hasOwn(afterGroup, field))
    const before = beforeHas ? beforeGroup[field] : undefined
    const after = afterHas ? afterGroup[field] : undefined
    if (beforeHas !== afterHas || JSON.stringify(before) !== JSON.stringify(after)) changedFields.push(field)
  }
  const nextDocument = {
    version: GROUP_OVERRIDE_VERSION,
    generation: current ? current.generation : makeGeneration(),
    revision: expectedRevision + 1,
    groups,
  }
  return {
    ok: true,
    changed: true,
    document: nextDocument,
    groupId: shape.groupId,
    groupBefore: beforeGroup,
    groupAfter: afterGroup,
    changedFields,
    operation: shape.clearGroup ? 'clear-group' : 'update',
  }
}

/**
 * Pure preview using the same apply/validate/resolve path as a save.
 * It returns before/after values and sources; the caller must not treat the
 * returned document as persisted (Stage C adds the globalBehaviorHash gate).
 */
export function previewGroupChange(globalConfig, document, change, options = {}) {
  const before = document ?? null
  const applied = applyGroupChange(before, change, options)
  if (!applied.ok) return applied
  const beforeBehavior = resolveGroupBehavior(globalConfig, before, applied.groupId)
  const afterBehavior = resolveGroupBehavior(globalConfig, applied.document, applied.groupId)
  const changes = []
  for (const field of GROUP_OVERRIDE_FIELDS) {
    const valueChanged = JSON.stringify(beforeBehavior.values[field]) !== JSON.stringify(afterBehavior.values[field])
    const sourceChanged = beforeBehavior.sources[field] !== afterBehavior.sources[field]
    if (valueChanged || sourceChanged) {
      changes.push({
        field,
        valueChanged,
        sourceChanged,
        before: { value: clone(beforeBehavior.values[field]), source: beforeBehavior.sources[field] },
        after: { value: clone(afterBehavior.values[field]), source: afterBehavior.sources[field] },
      })
    }
  }
  return {
    ok: true,
    changed: applied.changed,
    document: applied.document,
    groupId: applied.groupId,
    changedFields: applied.changedFields,
    changes,
    before: beforeBehavior,
    after: afterBehavior,
  }
}

function errorStatus(code) {
  if (code === 'credential-conflict' || code === 'recovery-required' || code === 'recovery-confirmation-required' || code === 'backup-invalid') return 409
  if (code === 'lock-busy') return 423
  if (code === 'invalid-change' || code === 'invalid-document') return 400
  return 500
}

function withStatus(result) {
  return { ...result, status: result.status ?? errorStatus(result.code) }
}

/** Sleep only when a caller explicitly asks the lock to wait. */
function sleepSync(ms) {
  if (!(ms > 0)) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * File-backed store. All writes/restores acquire `lockFile` for their full
 * read/validate/recover/rename/audit cycle. Readers do not lock; they rely on
 * atomic replacement and validate every read.
 */
export class GroupOverrideStore {
  constructor({
    file,
    backupFile = file ? `${file}.bak` : '',
    lockFile = file ? join(dirname(file), 'qq-group-overrides.lock') : '',
    trashDir = file ? join(dirname(file), 'qq-trash') : '',
    now = () => new Date(),
    makeGeneration = () => randomUUID(),
    lockStaleMs = 30_000,
    lockWaitMs = 0,
    lockRetryMs = 25,
    maxBytes = GROUP_OVERRIDE_MAX_BYTES,
    maxGroups = GROUP_OVERRIDE_MAX_GROUPS,
  } = {}) {
    if (typeof file !== 'string' || file === '') throw new Error('GroupOverrideStore requires file')
    this.file = file
    this.backupFile = backupFile
    this.lockFile = lockFile
    this.trashDir = trashDir
    this.now = now
    this.makeGeneration = makeGeneration
    this.lockStaleMs = lockStaleMs
    this.lockWaitMs = lockWaitMs
    this.lockRetryMs = lockRetryMs
    this.maxBytes = maxBytes
    this.maxGroups = maxGroups
    /** Last valid document loaded from disk or written by this store. */
    this.lastValidDocument = null
    this.lastValidSource = ''
  }

  /** Read + validate a file without mutating it. */
  inspectFile(path) {
    let info
    try {
      info = statSync(path)
    } catch (error) {
      if (error && (error.code === 'ENOENT' || error.code === 'ENOTDIR')) return { state: 'missing' }
      return { state: 'invalid', reason: `无法读取文件：${error.message}`, error }
    }
    if (!info.isFile()) return { state: 'invalid', reason: '覆盖路径不是普通文件' }
    if (info.size > this.maxBytes) return { state: 'invalid', reason: `文件超过 ${this.maxBytes} 字节上限` }
    let text
    try { text = readFileSync(path, 'utf8') } catch (error) { return { state: 'invalid', reason: `读取失败：${error.message}`, error } }
    let raw
    try { raw = JSON.parse(text) } catch (error) { return { state: 'invalid', reason: `JSON 解析失败：${error.message}` } }
    const checked = validateGroupOverridesDocument(raw, { maxGroups: this.maxGroups })
    if (!checked.ok) return { state: 'invalid', reason: checked.reason }
    return { state: 'valid', document: checked.value }
  }

  /**
   * Non-writing state read for bridge/console. Remembers the last valid doc so
   * a later disappearance/corruption can keep running on memory instead of
   * silently falling back to global values.
   */
  readState() {
    const main = this.inspectFile(this.file)
    if (main.state === 'valid') {
      this.lastValidDocument = main.document
      this.lastValidSource = 'file'
      return this.#state(main.document, {
        source: 'file',
        savedRevision: main.document.revision,
        savedGeneration: main.document.generation,
        loadError: '',
        recoveryPending: false,
        mainState: 'valid',
      })
    }

    if (this.lastValidDocument) {
      const fromBackup = this.lastValidSource === 'backup-temp'
      const source = fromBackup ? 'backup-temp' : (main.state === 'missing' ? 'memory-after-missing' : 'memory-after-corrupt')
      return this.#state(this.lastValidDocument, {
        source,
        savedRevision: null,
        savedGeneration: null,
        loadError: main.reason ?? '主覆盖文件缺失',
        recoveryPending: true,
        mainState: main.state,
      })
    }

    const backup = this.inspectFile(this.backupFile)
    if (backup.state === 'valid') {
      this.lastValidDocument = backup.document
      this.lastValidSource = 'backup-temp'
      return this.#state(backup.document, {
        source: 'backup-temp',
        savedRevision: null,
        savedGeneration: null,
        loadError: main.state === 'missing' ? '主覆盖文件缺失，正在临时使用合法备份' : `主覆盖文件损坏，正在临时使用合法备份：${main.reason}`,
        recoveryPending: true,
        mainState: main.state,
      })
    }
    if (main.state === 'missing' && backup.state === 'invalid') {
      return this.#state(null, {
        source: 'none-invalid',
        savedRevision: null,
        savedGeneration: null,
        loadError: `主覆盖文件缺失，且备份不可用：${backup.reason}`,
        recoveryPending: true,
        mainState: 'missing',
      })
    }
    if (main.state === 'missing') {
      return this.#state(null, {
        source: 'missing',
        savedRevision: null,
        savedGeneration: null,
        loadError: '',
        recoveryPending: false,
        mainState: 'missing',
      })
    }
    return this.#state(null, {
      source: 'none-invalid',
      savedRevision: null,
      savedGeneration: null,
      loadError: main.reason ?? '主覆盖文件损坏',
      recoveryPending: true,
      mainState: 'invalid',
    })
  }

  #state(document, extra) {
    return {
      ok: true,
      document: document ? clone(document) : null,
      loadedRevision: document ? document.revision : null,
      loadedGeneration: document ? document.generation : null,
      ...extra,
    }
  }

  /** Acquire the exclusive lock; returns { ok, token } or { ok:false, code, reason }. */
  acquireLock() {
    mkdirSync(dirname(this.lockFile), { recursive: true })
    const tryCreate = () => {
      const token = `${process.pid}:${randomUUID()}`
      try {
        const fd = openSync(this.lockFile, 'wx')
        try {
          writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now(), token }), 'utf8')
          fsyncSync(fd)
        } finally { closeSync(fd) }
        return { ok: true, token }
      } catch (error) {
        if (error && error.code === 'EEXIST') return { ok: false, busy: true }
        return { ok: false, code: 'lock-failed', reason: `无法创建覆盖写锁：${error.message}` }
      }
    }
    const started = Date.now()
    while (true) {
      const got = tryCreate()
      if (got.ok) return got
      if (!got.busy) return got
      // A crash leaves the lock behind. Only break a lock that is demonstrably stale.
      let stale = false
      try {
        const info = statSync(this.lockFile)
        if (Date.now() - info.mtimeMs > this.lockStaleMs) {
          stale = true
          try {
            const owner = JSON.parse(readFileSync(this.lockFile, 'utf8'))
            if (Number.isSafeInteger(owner?.pid) && owner.pid > 0) {
              try { process.kill(owner.pid, 0); stale = false } catch (error) {
                if (error?.code !== 'ESRCH') stale = false
              }
            }
          } catch { /* unreadable lock metadata: age is the only evidence */ }
        }
      } catch { stale = true }
      if (stale) {
        try { unlinkSync(this.lockFile) } catch { /* another process may have won */ }
        const retried = tryCreate()
        if (retried.ok) return retried
        if (!retried.busy) return retried
      }
      if (Date.now() - started >= this.lockWaitMs) {
        return { ok: false, code: 'lock-busy', reason: '覆盖文件的排他锁正被占用，请稍后重试' }
      }
      sleepSync(this.lockRetryMs)
    }
  }

  releaseLock(token) {
    try {
      const raw = JSON.parse(readFileSync(this.lockFile, 'utf8'))
      if (raw?.token === token) unlinkSync(this.lockFile)
    } catch { /* lock already gone or replaced; never delete someone else's lock */ }
  }

  #withLock(fn) {
    const lock = this.acquireLock()
    if (!lock.ok) return withStatus(fail(lock.code ?? 'lock-busy', lock.reason ?? '无法获取覆盖文件锁'))
    try {
      return fn()
    } finally {
      this.releaseLock(lock.token)
    }
  }

  /** Atomically write one JSON file in its own directory. Never deletes the target first. */
  writeAtomic(file, value) {
    mkdirSync(dirname(file), { recursive: true })
    const text = `${JSON.stringify(value, null, 2)}\n`
    if (Buffer.byteLength(text, 'utf8') > this.maxBytes) throw new Error(`文件超过 ${this.maxBytes} 字节上限`)
    const tmp = join(dirname(file), `.${Date.now().toString(36)}-${process.pid}-${randomUUID()}.tmp`)
    let fd = null
    try {
      fd = openSync(tmp, 'wx')
      writeFileSync(fd, text, 'utf8')
      fsyncSync(fd)
      closeSync(fd)
      fd = null
      renameSync(tmp, file)
    } catch (error) {
      try { if (fd !== null) closeSync(fd) } catch { /* ignore */ }
      try { unlinkSync(tmp) } catch { /* ignore temp cleanup */ }
      throw error
    }
  }

  /** Keep corrupt bytes in qq-trash before a formal recovery replaces the file. */
  quarantineCorruptFile() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    let dest = join(this.trashDir, `group-overrides-corrupt-${stamp}.json`)
    let n = 1
    while (true) {
      try {
        statSync(dest)
        dest = join(this.trashDir, `group-overrides-corrupt-${stamp}-${n}.json`)
        n += 1
      } catch { break }
    }
    mkdirSync(this.trashDir, { recursive: true })
    copyFileSync(this.file, dest)
    return dest
  }

  /**
   * Apply one change object. On a healthy file (or the initial missing file)
   * it backs up the previous valid document, writes atomically and bumps the
   * revision. On a recovery-pending state it refuses until restore() is used.
   */
  saveChange(change, options = {}) {
    return this.#withLock(() => {
      const state = this.readState()
      if (state.recoveryPending || state.source === 'backup-temp' || state.source === 'memory-after-missing' || state.source === 'memory-after-corrupt' || state.source === 'none-invalid') {
        return withStatus(fail('recovery-required', '覆盖文件缺失或损坏，普通保存已拒绝；请先显式恢复/重建'))
      }
      if (state.source !== 'file' && state.source !== 'missing') {
        return withStatus(fail('recovery-required', '覆盖文件需要先恢复/重建'))
      }
      const date = this.now()
      const applied = applyGroupChange(state.document, change, {
        now: date,
        updatedBy: options.updatedBy ?? 'console',
        makeGeneration: this.makeGeneration,
      })
      if (!applied.ok) return withStatus(applied)
      if (!applied.changed) {
        return {
          ok: true,
          changed: false,
          document: applied.document,
          revision: applied.document?.revision ?? null,
          generation: applied.document?.generation ?? null,
          groupId: applied.groupId,
          changedFields: [],
          state,
        }
      }
      const bytes = Buffer.byteLength(`${JSON.stringify(applied.document, null, 2)}\n`, 'utf8')
      if (bytes > this.maxBytes) return withStatus(fail('invalid-change', `变更后的覆盖文件超过 ${this.maxBytes} 字节上限`))
      if (Object.keys(applied.document.groups).length > this.maxGroups) return withStatus(fail('invalid-change', `变更后的群覆盖超过 ${this.maxGroups} 个群上限`))
      try {
        // Only the last valid main document becomes .bak; never copy corrupt bytes there.
        if (state.source === 'file' && state.document) this.writeAtomic(this.backupFile, state.document)
        this.writeAtomic(this.file, applied.document)
      } catch (error) {
        return withStatus(fail('write-failed', `写入覆盖文件失败：${error.message}`))
      }
      this.lastValidDocument = applied.document
      this.lastValidSource = 'file'
      return {
        ok: true,
        changed: true,
        document: clone(applied.document),
        revision: applied.document.revision,
        generation: applied.document.generation,
        groupId: applied.groupId,
        groupBefore: applied.groupBefore,
        groupAfter: applied.groupAfter,
        changedFields: applied.changedFields,
        operation: applied.operation,
      }
    })
  }

  /**
   * Explicit formal restore/rebuild:
   * - healthy main: requires current generation + revision;
   * - corrupt/missing main (revision unreadable/untrusted): requires force:true;
   *   the explicit confirmation is the recovery authorization, and the new
   *   generation makes every old edit credential invalid;
   * - always rotates generation and writes revision 1, so old numeric
   *   revisions can never become valid again;
   * - never overwrites a corrupt main without preserving its bytes in trash;
   * - never overwrites a legal backup with corrupt bytes.
   * source: 'backup' (default if a valid backup exists) or 'empty'.
   */
  restore(options = {}) {
    return this.#withLock(() => {
      const main = this.inspectFile(this.file)
      const backup = this.inspectFile(this.backupFile)
      if (main.state === 'valid') {
        if (options.generation !== main.document.generation || options.revision !== main.document.revision) {
          return withStatus(fail('credential-conflict', '恢复凭据已过期：请先刷新当前群配置'))
        }
      } else if (options.force !== true) {
        return withStatus(fail('recovery-confirmation-required', '主覆盖文件无法可靠读取 revision；正式恢复需要显式 force 确认'))
      }

      const source = options.source ?? (backup.state === 'valid' ? 'backup' : 'empty')
      if (source !== 'backup' && source !== 'empty') return withStatus(fail('invalid-change', '恢复来源只能是 backup 或 empty'))
      let sourceDoc
      if (source === 'backup') {
        if (backup.state !== 'valid') return withStatus(fail('backup-invalid', '没有合法的覆盖备份可供恢复'))
        sourceDoc = backup.document
      } else {
        sourceDoc = { version: GROUP_OVERRIDE_VERSION, generation: '', revision: 0, groups: {} }
      }

      let quarantined = ''
      if (main.state === 'invalid') {
        try { quarantined = this.quarantineCorruptFile() } catch (error) {
          return withStatus(fail('recovery-failed', `无法保留损坏的原覆盖文件，已中止恢复：${error.message}`))
        }
      }

      try {
        // A valid old main becomes the last legal backup. A corrupt main is
        // never copied over the legal backup; it is quarantined above instead.
        if (main.state === 'valid') this.writeAtomic(this.backupFile, main.document)
        const newDocument = {
          version: GROUP_OVERRIDE_VERSION,
          generation: this.makeGeneration(),
          revision: 1,
          groups: clone(sourceDoc.groups),
        }
        if (Buffer.byteLength(`${JSON.stringify(newDocument, null, 2)}\n`, 'utf8') > this.maxBytes) {
          return withStatus(fail('recovery-failed', '恢复后的覆盖文件超过大小上限'))
        }
        this.writeAtomic(this.file, newDocument)
        this.lastValidDocument = newDocument
        this.lastValidSource = 'file'
        return {
          ok: true,
          changed: true,
          document: clone(newDocument),
          revision: newDocument.revision,
          generation: newDocument.generation,
          restoredFrom: source,
          quarantined,
        }
      } catch (error) {
        return withStatus(fail('recovery-failed', `正式恢复写入失败：${error.message}`))
      }
    })
  }
}

/** Convenience for Stage B/C: default store for a plugin cwd. */
export function createGroupOverrideStore(cwd, options = {}) {
  return new GroupOverrideStore({ file: join(cwd, GROUP_OVERRIDE_FILE), ...options })
}

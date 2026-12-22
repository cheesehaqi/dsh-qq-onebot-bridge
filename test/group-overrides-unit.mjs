/** Stage A unit tests: group override model, validation, sources, changes, lock, backup and recovery. */
import {
  mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync,
  utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  GROUP_OVERRIDE_FIELDS, GROUP_OVERRIDE_MAX_GROUPS, GroupOverrideStore,
  applyGroupChange, canonicalGroupId, getGroupOverride, isPlainObject,
  previewGroupChange, resolveGroupBehavior, validateFieldValue,
  validateGroupOverride, validateGroupOverridesDocument,
} from '../lib/group-overrides.js'

let passed = 0
let failed = 0
function check(name, ok, extra = '') {
  if (ok) { passed++; console.log('PASS', name, extra) }
  else { failed++; console.log('FAIL', name, extra) }
}
function section(title) { console.log(`\n# ${title}`) }

const tempDirs = []
function dir() {
  const d = mkdtempSync(join(tmpdir(), 'qq-group-overrides-unit-'))
  tempDirs.push(d)
  return d
}
const fixedNow = () => new Date('2026-12-23T01:02:03.000Z')
function generator() {
  let n = 0
  return () => `gen-${++n}`
}
const nextGeneration = generator()
function storeAt(d, extra = {}) {
  return new GroupOverrideStore({ file: join(d, 'qq-group-overrides.json'), now: fixedNow, makeGeneration: nextGeneration, ...extra })
}
function readMain(d) {
  return JSON.parse(readFileSync(join(d, 'qq-group-overrides.json'), 'utf8'))
}
function initialChange(overrides = {}) {
  return { groupId: '100000001', generation: '', revision: 0, ...overrides }
}

// ---------------------------------------------------------------- ids
section('canonicalGroupId')
check('字符串规范群号', canonicalGroupId('100000001') === '100000001')
check('数字群号转字符串', canonicalGroupId(100000001) === '100000001')
check('拒绝前导零', canonicalGroupId('0100000001') === '')
check('拒绝 0 与负数', canonicalGroupId(0) === '' && canonicalGroupId(-1) === '')
check('拒绝小数/非数字', canonicalGroupId('100.1') === '' && canonicalGroupId('abc') === '' && canonicalGroupId(1.5) === '')
check('拒绝超出安全整数', canonicalGroupId('9007199254740992') === '' && canonicalGroupId(Number.MAX_SAFE_INTEGER + 1) === '')
check('接受 MAX_SAFE_INTEGER 十进制串', canonicalGroupId('9007199254740991') === '9007199254740991')

// ---------------------------------------------------------------- fields / validation
section('field validation')
check('布尔字段严格', validateFieldValue('replyOnlyWhenMentioned', false).ok === true &&
  validateFieldValue('replyOnlyWhenMentioned', 0).ok === false &&
  validateFieldValue('quoteReplyEnabled', 'true').ok === false)
const quietFull = validateFieldValue('quietHours', ['２２：００－０７：００'])
check('全角时段归一化', quietFull.ok === true && JSON.stringify(quietFull.value) === JSON.stringify(['22:00-07:00']), JSON.stringify(quietFull))
check('空数组合法', validateFieldValue('quietHours', []).ok === true)
check('起止相同拒绝', validateFieldValue('quietHours', ['22:00-22:00']).ok === false)
check('越界拒绝', validateFieldValue('quietHours', ['24:00-07:00']).ok === false && validateFieldValue('quietHours', ['22:00-07:60']).ok === false)
check('第 9 段拒绝', validateFieldValue('quietHours', Array.from({ length: 9 }, () => '01:00-02:00')).ok === false)
check('元素必须是字符串', validateFieldValue('quietHours', [22]).ok === false && validateFieldValue('quietHours', [null]).ok === false)
check('跨夜合法', validateFieldValue('quietHours', ['22:00-07:00']).ok === true)
check('未知字段拒绝', validateFieldValue('allowGroups', ['1']).ok === false)
const groupOverride = validateGroupOverride({ quietHours: ['22:00-07:00'], replyOnlyWhenMentioned: true })
check('组覆盖验证通过', groupOverride.ok === true && Array.isArray(groupOverride.value.quietHours))
check('组覆盖拒绝未知字段', validateGroupOverride({ foo: true }).ok === false)
check('组覆盖拒绝 null', validateGroupOverride({ quoteReplyEnabled: null }).ok === false)

// ---------------------------------------------------------------- document validation
section('document validation')
const baseDoc = {
  version: 1, generation: 'gen-a', revision: 2,
  groups: { 100000001: { replyOnlyWhenMentioned: true, updatedAt: '2026-12-23T00:00:00.000Z', updatedBy: 'console' } },
}
check('合法文档通过', validateGroupOverridesDocument(baseDoc).ok === true)
check('未知顶层字段拒绝', validateGroupOverridesDocument({ ...baseDoc, extra: 1 }).ok === false)
check('错误版本拒绝', validateGroupOverridesDocument({ ...baseDoc, version: 2 }).ok === false)
check('空 generation 拒绝', validateGroupOverridesDocument({ ...baseDoc, generation: '' }).ok === false)
check('负 revision 拒绝', validateGroupOverridesDocument({ ...baseDoc, revision: -1 }).ok === false)
check('前导零群键拒绝', validateGroupOverridesDocument({ ...baseDoc, groups: { '0100000001': baseDoc.groups['100000001'] } }).ok === false)
check('未知群字段拒绝', validateGroupOverridesDocument({ ...baseDoc, groups: { 100000001: { foo: true } } }).ok === false)
check('只有元数据的群拒绝', validateGroupOverridesDocument({ ...baseDoc, groups: { 100000001: { updatedAt: 'x' } } }).ok === false)
check('群数上限拒绝', validateGroupOverridesDocument({
  ...baseDoc,
  groups: Object.fromEntries(Array.from({ length: GROUP_OVERRIDE_MAX_GROUPS + 1 }, (_, i) => [String(100000000 + i), { quoteReplyEnabled: true }])),
}).ok === false)
check('文档验证不改动输入', JSON.stringify(baseDoc) === JSON.stringify({
  version: 1, generation: 'gen-a', revision: 2,
  groups: { 100000001: { replyOnlyWhenMentioned: true, updatedAt: '2026-12-23T00:00:00.000Z', updatedBy: 'console' } },
}))

// ---------------------------------------------------------------- pure apply / sources
section('pure apply and sources')
const d1 = dir()
const s1 = storeAt(d1)
const first = s1.saveChange(initialChange({ set: { replyOnlyWhenMentioned: false, quietHours: ['22:00-07:00'], quoteReplyEnabled: true } }))
check('首次保存成功并生成代号', first.ok === true && first.changed === true && first.revision === 1 && first.generation === 'gen-1', JSON.stringify(first))
const firstGen = first.generation
const d1doc = readMain(d1)
check('首次文件结构', d1doc.version === 1 && d1doc.revision === 1 && d1doc.generation === firstGen && d1doc.groups['100000001'].replyOnlyWhenMentioned === false)
check('服务端写入元数据', d1doc.groups['100000001'].updatedAt === '2026-12-23T01:02:03.000Z' && d1doc.groups['100000001'].updatedBy === 'console')
const global1 = { replyOnlyWhenMentioned: true, quietHoursEnabled: true, quietHours: ['08:00-09:00'], quietWeekendExempt: true, quoteReplyEnabled: false }
const r1 = resolveGroupBehavior(global1, d1doc, '100000001')
check('字段继承与覆盖 values', r1.values.replyOnlyWhenMentioned === false && r1.values.quietHoursEnabled === true &&
  JSON.stringify(r1.values.quietHours) === JSON.stringify(['22:00-07:00']) && r1.values.quoteReplyEnabled === true &&
  r1.values.quietWeekendExempt === true)
check('字段来源逐字段', r1.sources.replyOnlyWhenMentioned === 'group' && r1.sources.quietHoursEnabled === 'global' &&
  r1.sources.quietHours === 'group' && r1.sources.quoteReplyEnabled === 'group' && r1.sources.quietWeekendExempt === 'global', JSON.stringify(r1.sources))
const untouchedGroup = resolveGroupBehavior(global1, d1doc, '100000002')
check('未覆盖群全部继承', untouchedGroup.sources.replyOnlyWhenMentioned === 'global' && untouchedGroup.values.replyOnlyWhenMentioned === true && untouchedGroup.sources.quoteReplyEnabled === 'global')

const sameValue = s1.saveChange({ groupId: '100000001', generation: firstGen, revision: 1, set: { replyOnlyWhenMentioned: false } })
check('相同值不算有效变更', sameValue.ok === true && sameValue.changed === false && readMain(d1).revision === 1)
const explicitSame = s1.saveChange({ groupId: '100000002', generation: firstGen, revision: 1, set: { quoteReplyEnabled: false } })
check('显式写成全局同值仍存本群', explicitSame.ok === true && explicitSame.changed === true && readMain(d1).groups['100000002']?.quoteReplyEnabled === false && readMain(d1).revision === 2)
const r2 = resolveGroupBehavior({ ...global1, quoteReplyEnabled: true }, readMain(d1), '100000002')
check('显式同值保留本群来源', r2.values.quoteReplyEnabled === false && r2.sources.quoteReplyEnabled === 'group')

const unsetOne = s1.saveChange({ groupId: '100000001', generation: firstGen, revision: 2, unset: ['quoteReplyEnabled'] })
check('清除单项后其他项保留并提升 revision', unsetOne.ok === true && readMain(d1).revision === 3 &&
  !Object.hasOwn(readMain(d1).groups['100000001'], 'quoteReplyEnabled') && readMain(d1).groups['100000001'].replyOnlyWhenMentioned === false)
const cleared = s1.saveChange({ groupId: '100000002', generation: firstGen, revision: 3, clearGroup: true })
check('清除整群删除群对象', cleared.ok === true && !Object.hasOwn(readMain(d1).groups, '100000002') && readMain(d1).revision === 4)
const clearAgain = s1.saveChange({ groupId: '100000002', generation: firstGen, revision: 4, clearGroup: true })
check('重复清除无变化', clearAgain.ok === true && clearAgain.changed === false && readMain(d1).revision === 4)
const removeLast = s1.saveChange({ groupId: '100000001', generation: firstGen, revision: 4, unset: ['replyOnlyWhenMentioned', 'quietHours'] })
check('清除最后字段删除群对象', removeLast.ok === true && Object.keys(readMain(d1).groups).length === 0 && readMain(d1).revision === 5)
const afterEmpty = s1.saveChange({ groupId: '100000001', generation: firstGen, revision: 5, clearGroup: true })
check('对已空群再次清除无变化', afterEmpty.ok === true && afterEmpty.changed === false && readMain(d1).revision === 5)
check('清空后继承新全局', resolveGroupBehavior({ ...global1, replyOnlyWhenMentioned: false }, readMain(d1), '100000001').sources.replyOnlyWhenMentioned === 'global')

// pure apply does not mutate
const pureBase = { version: 1, generation: 'g', revision: 1, groups: { 100000001: { quoteReplyEnabled: false } } }
const pureSnapshot = JSON.stringify(pureBase)
const pureApplied = applyGroupChange(pureBase, { groupId: '100000001', generation: 'g', revision: 1, set: { quoteReplyEnabled: true } })
check('纯函数返回新文档且不改输入', pureApplied.ok === true && pureApplied.document !== pureBase && pureBase.groups['100000001'].quoteReplyEnabled === false && JSON.stringify(pureBase) === pureSnapshot)
check('纯函数不改元数据以外用户输入', pureApplied.document.groups['100000001'].updatedBy === 'console')
check('getGroupOverride 返回条目', getGroupOverride(pureBase, '100000001')?.quoteReplyEnabled === false)
check('getGroupOverride 非法/无返回 null', getGroupOverride(pureBase, 'x') === null && getGroupOverride(null, '100000001') === null)

// invalid changes
function invalid(change, label) {
  const d = dir()
  const s = storeAt(d)
  const before = s.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
  const cred = { generation: before.generation, revision: 1 }
  const r = s.saveChange({ groupId: '100000001', ...cred, ...change })
  return r?.ok === false && r.status === 400 && readMain(d).revision === 1 && Boolean(r.reason)
}
check('未知变更顶层字段 400', invalid({ foo: true }, 'unknown'))
check('null 字段值 400', invalid({ set: { quoteReplyEnabled: null } }, 'null'))
check('未知 set 字段 400', invalid({ set: { allowGroups: ['1'] } }, 'unknown-set'))
check('错误类型 400', invalid({ set: { quietHours: '22:00-07:00' } }, 'type'))
check('同键 set+unset 400', invalid({ set: { quoteReplyEnabled: true }, unset: ['quoteReplyEnabled'] }, 'overlap'))
check('非法群号 400', (() => {
  const r = s1.saveChange({ groupId: '0100000001', generation: firstGen, revision: 5, set: { quoteReplyEnabled: true } })
  return r.ok === false && r.status === 400
})(), 'leading-zero')
const badCred = s1.saveChange({ groupId: '100000001', generation: 'wrong', revision: 5, set: { quoteReplyEnabled: true } })
check('generation 不匹配 409', badCred.ok === false && badCred.code === 'credential-conflict' && badCred.status === 409)
const oldRev = s1.saveChange({ groupId: '100000001', generation: firstGen, revision: 0, set: { quoteReplyEnabled: true } })
check('旧 revision 409 且文件不变', oldRev.ok === false && oldRev.status === 409 && readMain(d1).revision === 5)

// preview
section('preview')
const previewBase = { version: 1, generation: 'g', revision: 3, groups: { 100000001: { replyOnlyWhenMentioned: true, quoteReplyEnabled: true } } }
const preview = previewGroupChange(
  { replyOnlyWhenMentioned: true, quietHoursEnabled: false, quietHours: ['22:00-07:00'], quietWeekendExempt: true, quoteReplyEnabled: true },
  previewBase,
  { groupId: '100000001', generation: 'g', revision: 3, unset: ['replyOnlyWhenMentioned', 'quoteReplyEnabled'] },
)
check('预览成功且不写文件', preview.ok === true && preview.changed === true)
check('预览显示仅来源变化', preview.changes.some((x) => x.field === 'replyOnlyWhenMentioned' && x.sourceChanged === true && x.valueChanged === false) &&
  preview.changes.some((x) => x.field === 'quoteReplyEnabled' && x.sourceChanged === true && x.valueChanged === false), JSON.stringify(preview.changes))
check('预览 after 来源正确', preview.after.sources.replyOnlyWhenMentioned === 'global' && preview.after.sources.quoteReplyEnabled === 'global')
const previewNoop = previewGroupChange({}, previewBase, { groupId: '100000001', generation: 'g', revision: 3, set: { quoteReplyEnabled: true } })
check('预览无变化', previewNoop.ok === true && previewNoop.changed === false && previewNoop.changes.length === 0)

// ---------------------------------------------------------------- store persistence
section('store: first save, backup, no-op, lock')
const d2 = dir()
const s2 = storeAt(d2)
check('初始状态 missing 且无锁文件', s2.readState().source === 'missing' && s2.readState().recoveryPending === false &&
  readdirSync(d2).length === 0)
const s2first = s2.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
check('首次保存后文件存在且锁已释放', s2first.ok === true && statSync(join(d2, 'qq-group-overrides.json')).isFile() &&
  !readdirSync(d2).some((n) => n.endsWith('.lock')))
const s2second = s2.saveChange({ groupId: '100000001', generation: s2first.generation, revision: 1, set: { replyOnlyWhenMentioned: false } })
check('第二次保存 revision 2', s2second.ok === true && readMain(d2).revision === 2)
const s2bak = JSON.parse(readFileSync(join(d2, 'qq-group-overrides.json.bak'), 'utf8'))
check('备份是上一次合法文件', s2bak.revision === 1 && s2bak.groups['100000001'].quoteReplyEnabled === true && !Object.hasOwn(s2bak.groups['100000001'], 'replyOnlyWhenMentioned'))
const backupBeforeNoop = readFileSync(join(d2, 'qq-group-overrides.json.bak'), 'utf8')
const s2noop = s2.saveChange({ groupId: '100000001', generation: s2first.generation, revision: 2, set: { replyOnlyWhenMentioned: false } })
check('无变化不写主文件/备份', s2noop.ok === true && s2noop.changed === false && readMain(d2).revision === 2 && readFileSync(join(d2, 'qq-group-overrides.json.bak'), 'utf8') === backupBeforeNoop)
const s2state = s2.readState()
check('readState file 字段', s2state.source === 'file' && s2state.loadedRevision === 2 && s2state.loadedGeneration === s2first.generation &&
  s2state.recoveryPending === false && s2state.savedRevision === 2)

// fixed timestamp rapid writes: content is not cached by mtime
const d3 = dir()
const s3 = storeAt(d3)
const s3a = s3.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
const s3b = s3.saveChange({ groupId: '100000001', generation: s3a.generation, revision: 1, set: { replyOnlyWhenMentioned: false } })
check('同一时间戳连续写入仍递增 revision', s3a.ok === true && s3b.ok === true && s3.readState().loadedRevision === 2)

// lock busy / stale
const lockFile = join(d2, 'qq-group-overrides.lock')
writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: Date.now(), token: 'other' }), 'utf8')
const locked = s2.saveChange({ groupId: '100000001', generation: s2first.generation, revision: 2, set: { quoteReplyEnabled: false } })
check('排他锁占用时普通保存失败', locked.ok === false && locked.code === 'lock-busy' && locked.status === 423 && readMain(d2).revision === 2)
const lockedRestore = s2.restore({ source: 'backup', generation: s2first.generation, revision: 2 })
check('排他锁占用时恢复也失败', lockedRestore.ok === false && lockedRestore.code === 'lock-busy' && readMain(d2).revision === 2)
utimesSync(lockFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
const staleOk = s2.saveChange({ groupId: '100000001', generation: s2first.generation, revision: 2, set: { quoteReplyEnabled: false } })
check('陈旧锁可被清理后保存', staleOk.ok === true && readMain(d2).revision === 3 && !readdirSync(d2).some((n) => n.endsWith('.lock')))

// stale credential after save
const stale = s2.saveChange({ groupId: '100000001', generation: s2first.generation, revision: 1, set: { quoteReplyEnabled: true } })
check('旧窗口 revision 409', stale.ok === false && stale.status === 409 && stale.code === 'credential-conflict' && readMain(d2).revision === 3)

// ---------------------------------------------------------------- missing after successful load
section('recovery: missing after load')
const d4 = dir()
const s4 = storeAt(d4)
const s4a = s4.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
const s4b = s4.saveChange({ groupId: '100000001', generation: s4a.generation, revision: 1, set: { replyOnlyWhenMentioned: false } })
const s4c = s4.saveChange({ groupId: '100000001', generation: s4a.generation, revision: 2, set: { quietHoursEnabled: true } })
const s4docBefore = readMain(d4)
check('准备：主文件 rev3 备份 rev2', s4c.ok === true && s4docBefore.revision === 3 && JSON.parse(readFileSync(join(d4, 'qq-group-overrides.json.bak'), 'utf8')).revision === 2)
unlinkSync(join(d4, 'qq-group-overrides.json'))
const s4missing = s4.readState()
check('加载后主文件消失保留最后合法值', s4missing.source === 'memory-after-missing' && s4missing.recoveryPending === true &&
  s4missing.document.revision === 3 && s4missing.loadedRevision === 3 && s4missing.savedRevision === null && s4missing.groupId === undefined)
const s4save = s4.saveChange({ groupId: '100000001', generation: s4a.generation, revision: 3, set: { quoteReplyEnabled: false } })
check('丢失后普通保存被拒且不重建文件', s4save.ok === false && s4save.code === 'recovery-required' &&
  !readdirSync(d4).some((n) => n === 'qq-group-overrides.json'))
const s4restoreNoForce = s4.restore({ source: 'backup', generation: s4a.generation, revision: 3 })
check('主文件缺失正式恢复需显式 force', s4restoreNoForce.ok === false && s4restoreNoForce.code === 'recovery-confirmation-required')
const oldGen4 = s4a.generation
const s4restore = s4.restore({ source: 'backup', force: true, generation: oldGen4, revision: 3 })
check('主文件缺失正式恢复成功并轮换代次', s4restore.ok === true && s4restore.generation !== oldGen4 && s4restore.revision === 1 &&
  readMain(d4).generation === s4restore.generation && readMain(d4).revision === 1)
const s4old = s4.saveChange({ groupId: '100000001', generation: oldGen4, revision: 3, set: { replyOnlyWhenMentioned: true } })
check('正式恢复后旧凭据即使 revision 回退也失效', s4old.ok === false && s4old.status === 409 && readMain(d4).generation === s4restore.generation)
const s4new = s4.saveChange({ groupId: '100000001', generation: s4restore.generation, revision: 1, set: { replyOnlyWhenMentioned: true } })
check('恢复后新凭据可继续保存', s4new.ok === true && readMain(d4).revision === 2)

// ---------------------------------------------------------------- cold start missing main + raw backup
section('recovery: cold missing main with backup')
const d5 = dir()
const s5aStore = storeAt(d5)
const s5a = s5aStore.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
const s5b = s5aStore.saveChange({ groupId: '100000001', generation: s5a.generation, revision: 1, set: { replyOnlyWhenMentioned: false } })
unlinkSync(join(d5, 'qq-group-overrides.json'))
const s5cold = storeAt(d5)
const s5state = s5cold.readState()
check('冷启动缺失主文件时临时读取备份', s5state.source === 'backup-temp' && s5state.recoveryPending === true &&
  s5state.document.revision === 1 && s5state.savedRevision === null)
check('临时备份加载不创建主文件', !readdirSync(d5).some((n) => n === 'qq-group-overrides.json'))
const s5save = s5cold.saveChange({ groupId: '100000001', generation: s5a.generation, revision: 1, set: { quoteReplyEnabled: false } })
check('备份临时加载期间普通保存被拒', s5save.ok === false && s5save.code === 'recovery-required')
const s5restore = s5cold.restore({ source: 'backup', force: true, generation: s5a.generation, revision: 1 })
check('从备份正式恢复轮换代次且 revision=1', s5restore.ok === true && s5restore.revision === 1 && s5restore.generation !== s5a.generation && readMain(d5).revision === 1)
const s5old = s5cold.saveChange({ groupId: '100000001', generation: s5a.generation, revision: 1, set: { quoteReplyEnabled: false } })
check('缺失恢复后旧凭据失效', s5old.ok === false && s5old.status === 409)

// ---------------------------------------------------------------- running corrupt main: memory + backup + quarantine
section('recovery: running corrupt main')
const d6 = dir()
const s6 = storeAt(d6)
const s6a = s6.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
const s6b = s6.saveChange({ groupId: '100000001', generation: s6a.generation, revision: 1, set: { replyOnlyWhenMentioned: false } })
const s6c = s6.saveChange({ groupId: '100000001', generation: s6a.generation, revision: 2, set: { quietHoursEnabled: true } })
const s6goodBackup = readFileSync(join(d6, 'qq-group-overrides.json.bak'), 'utf8')
writeFileSync(join(d6, 'qq-group-overrides.json'), '{broken json', 'utf8')
const s6bad = s6.readState()
check('运行中损坏保留最后合法内存值', s6bad.source === 'memory-after-corrupt' && s6bad.recoveryPending === true &&
  s6bad.document.revision === 3 && s6bad.loadedRevision === 3)
const s6save = s6.saveChange({ groupId: '100000001', generation: s6a.generation, revision: 3, set: { quoteReplyEnabled: false } })
check('损坏期间普通保存被拒且不覆盖原件', s6save.ok === false && s6save.code === 'recovery-required' &&
  readFileSync(join(d6, 'qq-group-overrides.json'), 'utf8') === '{broken json' &&
  readFileSync(join(d6, 'qq-group-overrides.json.bak'), 'utf8') === s6goodBackup)
const s6restore = s6.restore({ source: 'backup', force: true, generation: s6a.generation, revision: 3 })
check('损坏主文件正式恢复成功', s6restore.ok === true && s6restore.revision === 1 && s6restore.generation !== s6a.generation && s6restore.restoredFrom === 'backup')
check('损坏原件进入 qq-trash 而非永久删除', (() => {
  const trash = readdirSync(join(d6, 'qq-trash'))
  return trash.length === 1 && readFileSync(join(d6, 'qq-trash', trash[0]), 'utf8') === '{broken json'
})(), JSON.stringify(s6restore))
const s6old = s6.saveChange({ groupId: '100000001', generation: s6a.generation, revision: 3, set: { quoteReplyEnabled: false } })
check('损坏恢复后旧凭据失效', s6old.ok === false && s6old.status === 409)

// cold corrupt + valid backup
section('recovery: cold corrupt main with backup')
const d7 = dir()
const s7aStore = storeAt(d7)
const s7a = s7aStore.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
const s7b = s7aStore.saveChange({ groupId: '100000001', generation: s7a.generation, revision: 1, set: { replyOnlyWhenMentioned: false } })
writeFileSync(join(d7, 'qq-group-overrides.json'), 'not json', 'utf8')
const s7cold = storeAt(d7)
const s7state = s7cold.readState()
check('冷启动损坏时临时加载合法备份', s7state.source === 'backup-temp' && s7state.document.revision === 1 && readdirSync(d7).some((n) => n === 'qq-group-overrides.json'))
const s7restore = s7cold.restore({ source: 'backup', force: true })
check('冷启动损坏正式恢复并隔离损坏原件', s7restore.ok === true && s7restore.quarantined !== '' &&
  readdirSync(join(d7, 'qq-trash')).length === 1 && readFileSync(join(d7, 'qq-trash', readdirSync(join(d7, 'qq-trash'))[0]), 'utf8') === 'not json')
check('损坏恢复后主文件合法且新代次', readMain(d7).revision === 1 && readMain(d7).generation === s7restore.generation && s7restore.generation !== s7a.generation)

// cold corrupt no backup -> explicit empty restore
const d8 = dir()
const s8 = storeAt(d8)
mkdirSync(d8, { recursive: true })
writeFileSync(join(d8, 'qq-group-overrides.json'), 'garbage', 'utf8')
const s8bad = s8.readState()
check('无合法备份时冷启动损坏回退空值并告警', s8bad.source === 'none-invalid' && s8bad.document === null && s8bad.recoveryPending === true && s8bad.loadError !== '')
const s8restore = s8.restore({ source: 'empty', force: true })
check('无备份可显式空恢复并保留损坏原件', s8restore.ok === true && readMain(d8).groups && Object.keys(readMain(d8).groups).length === 0 &&
  s8restore.quarantined !== '' && readdirSync(join(d8, 'qq-trash')).length === 1)
const s8save = s8.saveChange({ groupId: '100000001', generation: s8restore.generation, revision: 1, set: { quoteReplyEnabled: true } })
check('空恢复后新代次可正常保存', s8save.ok === true && readMain(d8).revision === 2)

// formal restore on healthy main requires current credentials
section('formal restore credentials')
const d9 = dir()
const s9 = storeAt(d9)
const s9a = s9.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
const s9b = s9.saveChange({ groupId: '100000001', generation: s9a.generation, revision: 1, set: { replyOnlyWhenMentioned: false } })
const s9wrong = s9.restore({ source: 'backup', generation: s9a.generation, revision: 1 })
check('健康主文件恢复要求当前凭据', s9wrong.ok === false && s9wrong.code === 'credential-conflict' && readMain(d9).revision === 2)
const s9restore = s9.restore({ source: 'backup', generation: s9a.generation, revision: 2 })
check('健康主文件用当前凭据正式恢复并轮换代次', s9restore.ok === true && s9restore.revision === 1 && s9restore.generation !== s9a.generation)
const s9old = s9.saveChange({ groupId: '100000001', generation: s9a.generation, revision: 2, set: { quoteReplyEnabled: false } })
check('健康恢复后旧凭据失效', s9old.ok === false && s9old.status === 409)

// backup invalid with corrupt main -> backup-invalid not silently empty
const d10 = dir()
const s10 = storeAt(d10)
writeFileSync(join(d10, 'qq-group-overrides.json'), 'bad main', 'utf8')
writeFileSync(join(d10, 'qq-group-overrides.json.bak'), 'bad backup', 'utf8')
const s10bad = s10.readState()
check('主/备均损坏时标记 none-invalid', s10bad.source === 'none-invalid' && s10bad.recoveryPending === true)
const s10restore = s10.restore({ source: 'backup', force: true })
check('无合法备份时拒绝备份恢复', s10restore.ok === false && s10restore.code === 'backup-invalid' && readFileSync(join(d10, 'qq-group-overrides.json'), 'utf8') === 'bad main')

// file-too-large input
const d11 = dir()
const s11 = storeAt(d11, { maxBytes: 32 })
writeFileSync(join(d11, 'qq-group-overrides.json'), JSON.stringify({ version: 1, generation: 'g', revision: 0, groups: {} }), 'utf8')
const s11state = s11.readState()
check('超限文件判为不可用', s11state.source === 'none-invalid' && s11state.recoveryPending === true)

// missing main with an existing but corrupt backup must not look like a clean first run
const d12 = dir()
const s12 = storeAt(d12)
writeFileSync(join(d12, 'qq-group-overrides.json.bak'), 'corrupt backup', 'utf8')
const s12state = s12.readState()
check('主文件缺失但备份损坏时告警并需恢复', s12state.source === 'none-invalid' && s12state.recoveryPending === true && s12state.loadError !== '')
const s12save = s12.saveChange(initialChange({ set: { quoteReplyEnabled: true } }))
check('主文件缺失且备份损坏时普通首次保存被拒', s12save.ok === false && s12save.code === 'recovery-required' && !readdirSync(d12).some((n) => n === 'qq-group-overrides.json'))

// ---------------------------------------------------------------- cleanup
for (const d of tempDirs) rmSync(d, { recursive: true, force: true })
console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

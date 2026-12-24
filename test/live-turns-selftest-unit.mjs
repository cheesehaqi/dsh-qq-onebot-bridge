/**
 * Negative self-checks for the live-turns host pairing assertion.
 * These do not connect to any host; they prove swapped/duplicate quotes fail and
 * an off-instruction model reply is marked inconclusive instead of pass/fail.
 */
import { evaluateTurnPairing } from './live-turns-eval.mjs'

let passed = 0
let failed = 0
function check(name, ok, detail = '') {
  if (ok) { passed++; console.log('PASS', name, detail) }
  else { failed++; console.log('FAIL', name, detail) }
}
const firstId = '100000001'
const secondId = '100000002'
const evaluate = (replies) => evaluateTurnPairing({ firstId, secondId, replies })
const first = { quote: firstId, text: '甲' }
const second = { quote: secondId, text: '乙' }

check('配对正常通过', evaluate([first, second]).status === 'pass')
const reversed = evaluate([{ quote: secondId, text: '乙' }, { quote: firstId, text: '甲' }])
check('正文顺序颠倒 → inconclusive（不误判）', reversed.status === 'inconclusive', reversed.detail)
const swapped = evaluate([{ quote: secondId, text: '甲' }, { quote: firstId, text: '乙' }])
check('引用交换 → fail', swapped.status === 'fail', swapped.detail)
const duplicate = evaluate([{ quote: firstId, text: '甲' }, { quote: firstId, text: '乙' }])
check('引用重复 → fail', duplicate.status === 'fail', duplicate.detail)
const textSwap = evaluate([{ quote: firstId, text: '乙' }, { quote: secondId, text: '甲' }])
check('正文交换 → inconclusive', textSwap.status === 'inconclusive', textSwap.detail)
const offInstruction = evaluate([{ quote: firstId, text: '收到' }, { quote: secondId, text: '好的' }])
check('模型未按甲/乙回答 → inconclusive', offInstruction.status === 'inconclusive', offInstruction.detail)
const missingQuote = evaluate([{ quote: '', text: '甲' }, second])
check('缺少引用 → fail', missingQuote.status === 'fail', missingQuote.detail)

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed > 0 ? 1 : 0)

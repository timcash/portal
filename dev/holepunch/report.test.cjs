const test = require('node:test')
const assert = require('node:assert/strict')
const report = require('./report.cjs')
const a = { target:'local', engine:'portal', round:1, count:100, confirmed_ms:100, samples_ms:[2,1], kv_samples_ms:[5,1] }
const b = { ...a, engine:'holepunch' }

test('pool samples and divide total messages by total elapsed burst time', () => {
  const c = { ...a, round:2, confirmed_ms:300, samples_ms:[7,4], kv_samples_ms:[3,9] }
  assert.ok(report([a,b,{ ...b, round:2 },c]).includes('| local | portal | 2 | 2 / 7 | 3 / 9 | 500 |'))
})
test('reject incomplete, duplicate and mismatched runs', () => {
  assert.throws(() => report([a]), /Incomplete/)
  assert.throws(() => report([a,b,a]), /Duplicate/)
  assert.throws(() => report([a,{ ...b, count:10 }]), /Mixed/)
  assert.throws(() => report([a,{ ...b, kv_samples_ms:[] }]), /missing/)
})

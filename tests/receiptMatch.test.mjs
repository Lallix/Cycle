// Scanned receipts that may already be in Cycle (lib/receiptMatch.js).
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { findReceiptMatches, sameShop } from '../src/lib/receiptMatch.js'

const bp = { id: 'a', transaction_date: '2026-08-17', amount: '75.81', description: 'BP Bokburg (Card 8746)' }
const spur = { id: 'b', transaction_date: '2026-08-17', amount: '850.00', description: 'Spur Kemptonpark (Card 8819)' }

test('part paid another way: same shop, same cents, smaller amount', () => {
  const m = findReceiptMatches({ total: 2075.81, date: '2026-08-15', store: 'BP The Village' }, [bp, spur])
  assert.deepEqual(m.map(x => [x.id, x.why]), [['a', 'part']])
})

test('same amount within 3 days, whatever the shop', () => {
  const m = findReceiptMatches({ total: 850, date: '2026-08-15', store: 'Spur' }, [bp, spur])
  assert.deepEqual(m.map(x => [x.id, x.why]), [['b', 'same']])
})

test('nothing when the dates are too far apart', () => {
  assert.equal(findReceiptMatches({ total: 850, date: '2026-08-10', store: 'Spur' }, [spur]).length, 0)
})

test('same cents at another shop is not a match', () => {
  assert.equal(findReceiptMatches({ total: 1075.81, date: '2026-08-17', store: 'Pick n Pay' }, [bp]).length, 0)
})

test('a bigger line with the same cents is not "part" of the slip', () => {
  assert.equal(findReceiptMatches({ total: 25.81, date: '2026-08-17', store: 'BP' }, [bp]).length, 0)
})

test('shop words ignore filler', () => {
  assert.equal(sameShop('The Family Store', { description: 'Family Store Benoni' }), false)
  assert.equal(sameShop('Pick n Pay', { description: 'Pick n Pay Benoni (Card 7132)' }), true)
})

test('closest date first', () => {
  const far = { ...bp, id: 'far', transaction_date: '2026-08-18', amount: '2075.81' }
  const near = { ...bp, id: 'near', transaction_date: '2026-08-15', amount: '2075.81' }
  assert.deepEqual(findReceiptMatches({ total: 2075.81, date: '2026-08-15', store: 'BP' }, [far, near]).map(x => x.id), ['near', 'far'])
})

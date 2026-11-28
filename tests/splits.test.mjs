// Split transactions (lib/splits.js) and how totals count them.
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { expandSplits, cashbackAmount, checkSplits } from '../src/lib/splits.js'
import { computeCycleTotals, spendByCategory } from '../src/lib/totals.js'

const cats = [
  { id: 'groc', name: 'Groceries', type: 'predicted', budget_amount: 5000 },
  { id: 'cash', name: 'Cash withdrawals', type: 'unplanned', budget_amount: 0 },
  { id: 'kids', name: 'Pocket money', type: 'predicted', budget_amount: 500 },
  { id: 'move', name: 'Own-account transfers', type: 'transfer', budget_amount: 0 },
]
const catMap = Object.fromEntries(cats.map(c => [c.id, c]))
const slip = {
  id: 't1', category_id: 'groc', amount: '1000.00', direction: 'out', balance: 5000,
  cycle_transaction_splits: [
    { id: 's1', category_id: 'cash', amount: '200.00', needs_review: true },
    { id: 's2', category_id: 'kids', amount: '30.00' },
  ],
}

test('a split line becomes its remainder plus one part per split', () => {
  const parts = expandSplits([slip])
  assert.deepEqual(parts.map(p => [p.category_id, p.amount]), [['groc', 770], ['cash', 200], ['kids', 30]])
  assert.equal(parts[1].split_of, 't1')
  assert.equal(parts[1].balance, null)                // parts never carry a balance
  assert.equal(parts[1].needs_review, true)
  assert.equal(expandSplits(parts).length, 3)          // safe to call twice
})

test('spending counts each part in its own category, never twice', () => {
  const by = spendByCategory([slip], catMap)
  assert.deepEqual(by, { groc: 770, cash: 200, kids: 30 })
  const t = computeCycleTotals({ categories: cats, transactions: [slip] })
  assert.equal(t.predictedSpent, 800)
  assert.equal(t.unplannedSpent, 200)
  assert.equal(t.spent, 1000)
})

test('a part moved to a transfer is not spending', () => {
  const tx = { ...slip, cycle_transaction_splits: [{ id: 's3', category_id: 'move', amount: '400.00' }] }
  assert.equal(computeCycleTotals({ categories: cats, transactions: [tx] }).spent, 600)
})

test('lines without splits are untouched', () => {
  const plain = { id: 't2', category_id: 'groc', amount: '50', direction: 'out' }
  assert.equal(expandSplits([plain])[0], plain)
})

test('cash drawn at the till is read from the bank description', () => {
  assert.equal(cashbackAmount('Card Purchase & Cashback (R150.00): Some Shop Town (Card 1234)'), 150)
  assert.equal(cashbackAmount('Card Purchase & Cashback (R1 000.00): Shop'), 1000)
  assert.equal(cashbackAmount('Fee: Card Purchase & Cashback (R285.00): Pick n Pay'), null)
  assert.equal(cashbackAmount('Card Purchase: Pick n Pay'), null)
})

test('parts must have amounts and not add up to more than the line', () => {
  assert.equal(checkSplits(100, [{ amount: 30 }, { amount: 20 }]), null)
  assert.match(checkSplits(100, [{ amount: 80 }, { amount: 30 }]), /more than the line/)
  assert.match(checkSplits(100, [{ amount: '' }]), /amount/)
})

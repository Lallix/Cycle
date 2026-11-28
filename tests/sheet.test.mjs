// Safety net for today's Budget sheet and cycle totals (lib/sheet.js, lib/totals.js).
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildSheet } from '../src/lib/sheet.js'
import { computeCycleTotals } from '../src/lib/totals.js'

const cats = [
  { id: 'sal', name: 'Salary', type: 'income', budget_amount: 30000 },
  { id: 'bond', name: 'Home loan', type: 'fixed', budget_amount: 12000 },
  { id: 'fees', name: 'Fees', type: 'fixed', budget_amount: 4000 },
  { id: 'net', name: 'Internet', type: 'fixed', budget_amount: 900 },
  { id: 'groc', name: 'Groceries', type: 'predicted', budget_amount: 6000 },
  { id: 'move', name: 'Own-account transfers', type: 'transfer', budget_amount: 0 },
]
const tx = (category_id, amount, direction = 'out') => ({ category_id, amount, direction })

test('fixed rows: on statement, ticked, still due', () => {
  const sheet = buildSheet({
    categories: cats,
    transactions: [tx('sal', 30000, 'in'), tx('bond', 12000), tx('groc', 1200), tx('move', 3300)],
    paidTicks: new Set(['net']),
  })
  const row = id => sheet.sections.fixed.rows.find(r => r.id === id)
  assert.equal(row('bond').autoPaid, true)
  assert.equal(row('bond').stillDue, 0)
  assert.equal(row('net').ticked, true)
  assert.equal(row('net').paidAmount, 900)          // ticked, not on statement: counts at budget
  assert.equal(row('fees').stillDue, 4000)
  assert.equal(sheet.sections.fixed.stillDue, 4000)
  assert.equal(sheet.sections.fixed.budget, 16900)
  assert.equal(sheet.toAllocate, 30000 - 16900 - 6000)
})

test('statement wins: ticked bill part-paid on the statement shows the statement amount', () => {
  const sheet = buildSheet({ categories: cats, transactions: [tx('fees', 3400)], paidTicks: new Set(['fees']) })
  const row = sheet.sections.fixed.rows.find(r => r.id === 'fees')
  assert.equal(row.paidAmount, 3400)
  assert.equal(row.diff, -600)
  assert.equal(row.stillDue, 0)
})

test('a tick with an amount counts that amount until the statement is in', () => {
  const sheet = buildSheet({ categories: cats, transactions: [], paidTicks: new Map([['fees', 3300], ['net', null]]) })
  const row = id => sheet.sections.fixed.rows.find(r => r.id === id)
  assert.equal(row('fees').paidAmount, 3300)
  assert.equal(row('fees').diff, -700)
  assert.equal(row('net').paidAmount, 900)
  assert.equal(row('bond').diff, 0)                  // not paid yet: no difference shown
})

test('a refund reduces spend; transfers are ignored', () => {
  const t = computeCycleTotals({
    categories: cats,
    transactions: [tx('sal', 30000, 'in'), tx('groc', 1000), tx('groc', 200, 'in'), tx('move', 3300)],
  })
  assert.equal(t.predictedSpent, 800)
  assert.equal(t.spent, 800)
})

test('left this cycle = income − spent − fixed still due', () => {
  const t = computeCycleTotals({
    categories: cats,
    transactions: [tx('sal', 30000, 'in'), tx('bond', 12000), tx('groc', 1000)],
  })
  assert.equal(t.fixedDue, 4000 + 900)
  assert.equal(t.remaining, 30000 - 13000 - 4900)
})

test('a bill that went off higher suggests the new amount', () => {
  const sheet = buildSheet({ categories: cats, transactions: [tx('net', 950)] })
  assert.equal(sheet.sections.fixed.rows.find(r => r.id === 'net').suggest, 950)
})

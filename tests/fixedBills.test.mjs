// Fixed bills: Budgeted vs Paid, shortfall and year so far (lib/fixedBills.js).
// Run: npm test
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { billCycle, budgetFor, fixedBillTracking, statementCyclesFrom } from '../src/lib/fixedBills.js'

test('a cycle counts as imported once a statement runs to its last day', () => {
  const cycles = [{ key: '2026-10-23', endKey: '2026-11-24' }, { key: '2026-11-25', endKey: '2026-12-23' }]
  assert.deepEqual(statementCyclesFrom([{ statement_to: '2026-11-05' }, { statement_to: '2026-11-25' }], cycles), ['2026-10-23'])
  assert.deepEqual(statementCyclesFrom([], cycles), [])
})

const out = (category_id, cycle_key, amount) => ({ category_id, cycle_key, amount, direction: 'out' })
const KEYS = ['2026-05-22', '2026-06-24', '2026-07-24', '2026-08-25', '2026-09-25', '2026-10-23', '2026-11-25']
const history = [{ category_id: 'fees', effective_from: '2026-10-23', amount: 4000 }]
const fees = (extra = {}) => ({ id: 'fees', name: 'Fees', type: 'fixed', budget_amount: 4000, shortfall_mode: 'catch_up', ...extra })

test('statement lines win over a tick', () => {
  const r = billCycle({ budgeted: 4000, txs: [out('fees', 'k', 3400)], tick: { amount: null } })
  assert.equal(r.paid, 3400)
  assert.equal(r.source, 'statement')
  assert.equal(r.diff, -600)
  assert.equal(r.done, true)
})

test('a tick counts at its amount, or at the budget when it has none', () => {
  assert.equal(billCycle({ budgeted: 4000, tick: { amount: 3300 } }).paid, 3300)
  assert.equal(billCycle({ budgeted: 4000, tick: { amount: null } }).paid, 4000)
  assert.equal(billCycle({ budgeted: 4000, tick: { amount: 3300 } }).source, 'tick')
})

test('not paid yet in the running cycle is not "behind"', () => {
  const r = billCycle({ budgeted: 4000, finished: false, statementIn: true })
  assert.equal(r.done, false)
})

test('a finished cycle counts only once its statement is in', () => {
  assert.equal(billCycle({ budgeted: 4000, finished: true, statementIn: false }).done, false)
  const missed = billCycle({ budgeted: 4000, finished: true, statementIn: true })
  assert.equal(missed.done, true)
  assert.equal(missed.diff, -4000)
})

test('before budgeting started, only bills tracked from earlier get a budget', () => {
  assert.equal(budgetFor(fees(), history, '2026-06-24'), 0)
  assert.equal(budgetFor(fees({ shortfall_from: '2026-05-22' }), history, '2026-06-24'), 4000)
  assert.equal(budgetFor(fees(), history, '2026-11-25'), 4000)
})

// A bill short in June, September and October
const feesTx = [
  out('fees', '2026-05-22', 4000), out('fees', '2026-06-24', 3300), out('fees', '2026-07-24', 4000),
  out('fees', '2026-08-25', 4000), out('fees', '2026-09-25', 3400), out('fees', '2026-10-23', 3400),
]
const track = cat => fixedBillTracking({
  categories: [cat], history, cycleKeys: KEYS, currentKey: '2026-11-25',
  transactions: feesTx, statementCycles: KEYS, ticks: [{ category_id: 'fees', cycle_key: '2026-10-23', amount: null }],
})[0]

test('catch-up from the first budget (23 Oct): R600 behind', () => {
  const t = track(fees())
  assert.equal(t.trackFrom, '2026-10-23')
  assert.equal(t.behind, 600)
  assert.equal(t.current.done, false)          // November not paid yet: not counted
  assert.deepEqual(t.ytd, { planned: 4000, paid: 3400, diff: -600 })
})

test('catch-up from May: R1 900 behind across three short cycles', () => {
  const t = track(fees({ shortfall_from: '2026-05-22' }))
  assert.equal(t.behind, 1900)
  assert.deepEqual(t.shortCycles.map(s => s.short), [700, 600, 600])
  assert.equal(t.ytd.planned, 6 * 4000)
})

test('already owed at the start: matches a statement of R1 300 (R700 from June + R600 Oct)', () => {
  const t = track(fees({ shortfall_from: '2026-10-23', shortfall_opening: 700 }))
  assert.equal(t.opening, 700)
  assert.equal(t.behind, 1300)
  assert.deepEqual(t.shortCycles.map(s => s.short), [600])
})

test('paying the R1 300 with November clears it', () => {
  const t = fixedBillTracking({
    categories: [fees({ shortfall_from: '2026-10-23', shortfall_opening: 700 })], history, cycleKeys: KEYS,
    currentKey: '2026-11-25', transactions: [...feesTx, out('fees', '2026-11-25', 4000 + 1300)], statementCycles: KEYS,
  })[0]
  assert.equal(t.behind, 0)
  assert.equal(t.ahead, 0)
})

test('variance bills ignore an opening amount', () => {
  assert.equal(track(fees({ shortfall_mode: 'variance', shortfall_opening: 700 })).behind, 0)
})

test('overpaying clears the shortfall, then shows ahead', () => {
  const t = fixedBillTracking({
    categories: [fees({ shortfall_from: '2026-05-22' })], history, cycleKeys: KEYS, currentKey: '2026-11-25',
    transactions: [...feesTx, out('fees', '2026-11-25', 4000 + 1900 + 100)], statementCycles: KEYS,
  })[0]
  assert.equal(t.behind, 0)
  assert.equal(t.ahead, 100)
})

test('variance bills never build a shortfall', () => {
  const t = track(fees({ shortfall_mode: 'variance', shortfall_from: '2026-05-22' }))
  assert.equal(t.mode, 'variance')
  assert.equal(t.behind, 0)
  assert.equal(t.ytd.diff, -1900)
})

test('no January reset: a shortfall carries into the new year', () => {
  const keys = ['2026-11-25', '2026-12-25', '2027-01-25']
  const t = fixedBillTracking({
    categories: [fees({ shortfall_from: '2026-11-25' })], history, cycleKeys: keys, currentKey: '2027-01-25',
    transactions: [out('fees', '2026-11-25', 3300), out('fees', '2026-12-25', 4000)], statementCycles: keys,
  })[0]
  assert.equal(t.behind, 700)
  assert.equal(t.ytd.planned, 0)               // nothing counted in 2027 yet
})

test('a R0 budget month with nothing paid is skipped', () => {
  const t = fixedBillTracking({
    categories: [{ id: 'x', name: 'Fees', type: 'fixed', budget_amount: 0, shortfall_mode: 'catch_up' }],
    history: [{ category_id: 'x', effective_from: '2026-10-23', amount: 0 }], cycleKeys: KEYS, currentKey: '2026-11-25',
    statementCycles: KEYS,
  })[0]
  assert.equal(t.cycles.filter(c => c.counted).length, 0)
  assert.equal(t.behind, 0)
})

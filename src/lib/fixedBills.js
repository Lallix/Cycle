// Fixed bills: Budgeted vs Paid, shortfall and year so far.
//
// For each fixed bill and each cycle:
//   budgeted   the budget in force for that cycle (budget history)
//   paid       statement lines always win; until that cycle's lines are in,
//              a tick counts as its amount, or as the budget when it has none
//   done       ticked, paid in full on the statement, or the cycle is over
//              and its statement has been imported
// Only "done" cycles count towards the shortfall and the year so far, so a
// bill that simply hasn't gone off yet is never shown as behind.
//
// "If I pay less" (cycle_categories.shortfall_mode):
//   catch_up   what wasn't paid is owed and adds up across cycles (no reset in
//              January); paying extra later clears it, then shows as "ahead"
//   variance   just a difference: shown per cycle and for the year, no carry
//
// Tracking starts at shortfall_from, else at the first budgeted cycle. A bill
// tracked from before budgeting started (e.g. a bill tracked "from January")
// uses its earliest known budget for those cycles, so the global budget
// start (and every other bill) is left alone.
//
// shortfall_opening: what was already owed when tracking started (catch-up
// only), e.g. a shortfall carried from before tracking started, so the app
// matches the supplier's own statement.
import { budgetStart } from './budgets.js'

const num = v => parseFloat(v || 0)
const round2 = v => Math.round(v * 100) / 100
export const SHORTFALL_MODES = ['catch_up', 'variance']
// A "just a difference" bill only stands out when the year's difference is
// more than R50 and more than 5% of what was planned (a small late-payment
// fee is not worth a mention; a bill R1 000 up is)
export const noticeable = (diff, planned) => Math.abs(diff) > Math.max(50, Math.abs(planned) * 0.05)
export const modeOf = c => (c?.shortfall_mode === 'catch_up' ? 'catch_up' : 'variance')

// Budget for one category in the cycle starting cycleKey
export function budgetFor(category, history, cycleKey, globalStart = budgetStart(history)) {
  const own = history.filter(h => h.category_id === category.id)
    .sort((a, b) => (a.effective_from < b.effective_from ? -1 : 1))
  if (globalStart && cycleKey < globalStart) {
    // Before budgeting started: only bills deliberately tracked from earlier
    const from = category.shortfall_from
    if (!from || cycleKey < from) return 0
    return own.length ? num(own[0].amount) : num(category.budget_amount)
  }
  const inForce = own.filter(h => h.effective_from <= cycleKey).pop()
  return inForce ? num(inForce.amount) : num(category.budget_amount)
}

// Net money out of a category in one cycle (refunds reduce it)
const netOut = txs => txs.reduce((s, t) => s + (t.direction === 'in' ? -num(t.amount) : num(t.amount)), 0)

/**
 * One cycle of one bill.
 * tick: the cycle_fixed_paid row ({ amount }) or null
 */
export function billCycle({ budgeted, txs = [], tick = null, finished = false, statementIn = false }) {
  const onStatement = round2(netOut(txs))
  const hasStatement = onStatement > 0.005
  const paid = hasStatement ? onStatement : tick ? (tick.amount != null ? num(tick.amount) : budgeted) : 0
  const source = hasStatement ? 'statement' : tick ? 'tick' : null
  const paidInFull = budgeted > 0 ? onStatement >= budgeted - 1 : hasStatement
  const done = !!tick || paidInFull || (finished && statementIn)
  return {
    budgeted: round2(budgeted), paid: round2(paid), onStatement, source, done,
    ticked: !!tick, tickAmount: tick?.amount != null ? num(tick.amount) : null,
    diff: round2(paid - budgeted),                 // + paid more, − paid less
  }
}

// Cycles whose statement is in: an imported statement runs to the cycle's
// last day or later. cycles: [{ key, endKey }], batches: cycle_import_batches
export function statementCyclesFrom(batches = [], cycles = []) {
  const last = batches.reduce((m, b) => (b.statement_to && b.statement_to > m ? b.statement_to : m), '')
  return last ? cycles.filter(c => c.endKey && c.endKey <= last).map(c => c.key) : []
}

/**
 * The whole picture for every fixed bill.
 * categories:  cycle_categories rows (only fixed ones are used)
 * history:     cycle_category_budgets rows
 * cycleKeys:   every cycle key (any order); keys after currentKey are ignored
 * currentKey:  the running cycle
 * transactions: lines in fixed categories (with category_id, cycle_key)
 * ticks:       cycle_fixed_paid rows ({ category_id, cycle_key, amount })
 * statementCycles: cycle keys that have imported statement lines
 * year:        'YYYY' for year so far (cycles counted in the year of their payday)
 */
export function fixedBillTracking({
  categories, history = [], cycleKeys, currentKey, transactions = [], ticks = [],
  statementCycles = [], year = String(currentKey).slice(0, 4),
}) {
  const globalStart = budgetStart(history)
  const keys = [...new Set(cycleKeys)].filter(k => k <= currentKey).sort()
  const withStatements = new Set(statementCycles)

  return categories
    .filter(c => c.type === 'fixed')
    .map(c => {
      const mode = modeOf(c)
      const trackFrom = c.shortfall_from || globalStart || keys[0]
      const txs = transactions.filter(t => t.category_id === c.id)
      const cycles = keys
        .filter(k => k >= trackFrom)
        .map(key => {
          const tick = ticks.find(t => t.category_id === c.id && t.cycle_key === key) || null
          const row = billCycle({
            budgeted: budgetFor(c, history, key, globalStart),
            txs: txs.filter(t => t.cycle_key === key),
            tick, finished: key < currentKey, statementIn: withStatements.has(key),
          })
          const counted = row.done && (row.budgeted > 0 || row.paid > 0)
          return { key, ...row, counted }
        })

      const counted = cycles.filter(r => r.counted)
      // Running balance: + behind (owed), − ahead. Catch-up bills only.
      const opening = mode === 'catch_up' ? num(c.shortfall_opening) : 0
      const owed = mode === 'catch_up' ? round2(counted.reduce((s, r) => s - r.diff, opening)) : 0
      const inYear = counted.filter(r => r.key.slice(0, 4) === String(year))
      const ytd = {
        planned: round2(inYear.reduce((s, r) => s + r.budgeted, 0)),
        paid: round2(inYear.reduce((s, r) => s + r.paid, 0)),
      }
      ytd.diff = round2(ytd.paid - ytd.planned)
      const current = cycles.find(r => r.key === currentKey) || null

      return {
        id: c.id, name: c.name, icon: c.icon, mode, trackFrom, opening,
        cycles, current, ytd,
        behind: owed > 0.5 ? owed : 0,
        ahead: owed < -0.5 ? -owed : 0,
        shortCycles: counted.filter(r => r.diff < -0.5).map(r => ({ key: r.key, short: -r.diff })),
      }
    })
}

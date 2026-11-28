// Split transactions (cycle_transaction_splits).
//
// One bank line can cover more than one thing, e.g. a Pick n Pay slip with
// groceries, a few extras and cash drawn at the till. A split moves part of
// the line's amount to another category; what is left stays in the line's
// own category. Every total in the app works on "parts": a split line
// becomes its remaining part plus one part per split, so the money is never
// counted twice.

const num = v => parseFloat(v || 0)
const round2 = v => Math.round(v * 100) / 100

// The splits a line was loaded with (embedded by Supabase)
export const splitsOf = tx => tx?.cycle_transaction_splits || []

/**
 * Lines → parts. A line without splits is returned as is. A line with splits
 * becomes: the line itself with what's left of its amount, plus one part per
 * split (category from the split). Parts carry split_of = the line's id and
 * never carry a balance (so balance maths isn't thrown off). Safe to call twice.
 */
export function expandSplits(transactions = []) {
  const out = []
  transactions.forEach(tx => {
    const splits = splitsOf(tx)
    if (!splits.length || tx._expanded) { out.push(tx); return }
    const moved = splits.reduce((s, p) => s + num(p.amount), 0)
    const rest = round2(num(tx.amount) - moved)
    if (rest > 0.005) out.push({ ...tx, amount: rest, _expanded: true })
    splits.forEach(p => out.push({
      ...tx,
      id: `${tx.id}:${p.id}`, split_of: tx.id, split_id: p.id, _expanded: true,
      amount: num(p.amount), category_id: p.category_id || null,
      cycle_categories: p.cycle_categories || null, categories: null,
      notes: p.note || tx.notes, balance: null, needs_review: !!p.needs_review,
    }))
  })
  return out
}

// "Card Purchase & Cashback (R150.00): Some Shop …" → 150
export function cashbackAmount(description) {
  const m = /^card purchase & cashback \(R([\d ,]+\.\d{2})\)/i.exec(String(description || '').trim())
  return m ? parseFloat(m[1].replace(/[ ,]/g, '')) : null
}

/**
 * Check a set of parts for one line before saving.
 * parts: [{ category_id, amount }] — the parts moved out (not the remainder)
 * Returns an error message, or null when it's fine.
 */
export function checkSplits(total, parts) {
  const sum = parts.reduce((s, p) => s + num(p.amount), 0)
  if (parts.some(p => !(num(p.amount) > 0))) return 'Each part needs an amount'
  if (sum > num(total) + 0.005) return `The parts add up to more than the line (R${num(total).toFixed(2)})`
  return null
}

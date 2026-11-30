// Before a scanned receipt is saved: is it already in Cycle?
//
// Statement import swaps a bank line in for a hand-added expense, but only
// when the statement is imported after the receipt. A slip from a period
// that's already imported would be counted twice, so saving a receipt first
// looks for money out within a few days that is:
//   - the same amount (the bank line, or the same slip scanned before), or
//   - the same cents at the same shop, for less (part of the slip paid
//     another way, e.g. R2,000 on a company card and R75.81 on yours).

export const RECEIPT_MATCH_DAYS = 3

const dayNumber = iso => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000
const cents = v => Math.round(parseFloat(v) * 100) % 100

const NOISE = new Set(['the', 'and', 'of', 'store', 'family', 'super', 'shop', 'pty', 'ltd', 'card', 'purchase', 'online', 'recurring', 'sa'])
const words = s => String(s || '').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 2 && !NOISE.has(w) && !/^\d+$/.test(w))

// Do the shop names share a word? ("BP The Village" vs "BP Bokburg (Card 8746)")
export function sameShop(store, line) {
  const a = new Set(words(store))
  if (!a.size) return false
  return words(`${line.description || ''} ${line.notes || ''}`).some(w => a.has(w))
}

/**
 * receipt: { total, date (YYYY-MM-DD), store }
 * lines:   money-out transactions { id, transaction_date, amount, description, notes }
 * Returns the lines that may be this receipt, closest first, each with why:
 * 'same' (same amount) or 'part' (same shop and cents, smaller amount).
 */
export function findReceiptMatches(receipt, lines, days = RECEIPT_MATCH_DAYS) {
  const total = parseFloat(receipt.total)
  if (!(total > 0) || !receipt.date) return []
  const day = dayNumber(receipt.date)
  return lines
    .map(l => {
      const gap = Math.abs(dayNumber(l.transaction_date) - day)
      if (gap > days) return null
      const amount = parseFloat(l.amount)
      if (Math.abs(amount - total) < 0.005) return { ...l, why: 'same', gap }
      if (amount < total && cents(amount) === cents(total) && sameShop(receipt.store, l)) return { ...l, why: 'part', gap }
      return null
    })
    .filter(Boolean)
    .sort((a, b) => a.gap - b.gap)
}

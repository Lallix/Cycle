import { useState } from 'react'
import { format, parseISO } from 'date-fns'
import { useBudget } from '../../context/BudgetContext'
import { useToast } from '../ui/Toast'
import CategoryPicker, { categoryGroups } from '../ui/CategoryPicker'
import { formatMoney } from '../../lib/format'

// "Needs a look": the few things only you can answer, so the numbers stay right.
//   • cash drawn at a till (split out of a card purchase): what was it for?
//     e.g. the garden service, pocket money, or just cash
//   • lines with no category in this cycle and the one before
// Each is answered in place; the list shrinks as you go.
const display = { fontFamily: 'var(--font-display)' }
const small = { fontFamily: 'Inter, sans-serif', fontSize: 11, color: 'rgb(var(--c-text-3))' }
const SHOW = 6

// Likely homes for till cash, by name: matched against your own categories
// (each entry: name patterns tried in order, first category found wins)
const CASH_HINTS = [[/garden service/i, /^garden/i], [/pocket money/i, /pocket/i], [/cash withdrawal/i]]

export default function NeedsLook() {
  const { needsLook, categories, resolveSplit, updateTransaction, loadNeedsLook, addCategory } = useBudget()
  const [all, setAll] = useState(false)
  const items = [
    ...needsLook.splits.map(s => ({ kind: 'split', key: `s${s.id}`, date: s.cycle_transactions?.transaction_date, s })),
    ...needsLook.uncategorised.map(t => ({ kind: 'line', key: `t${t.id}`, date: t.transaction_date, t })),
  ].sort((a, b) => String(b.date).localeCompare(String(a.date)))
  if (!items.length) return null
  const shown = all ? items : items.slice(0, SHOW)
  const groups = categoryGroups(categories)
  const hints = CASH_HINTS.map(res => res.map(re => categories.find(c => re.test(c.name))).find(Boolean)).filter(Boolean)

  return (
    <section className="px-4" style={{ marginTop: 16 }}>
      <div className="flex items-baseline justify-between" style={{ marginBottom: 8 }}>
        <h2 style={{ ...display, fontSize: 17, fontWeight: 800 }}>👀 Needs a look <span style={{ color: 'rgb(var(--c-warning))' }}>{items.length}</span></h2>
        <span style={small}>so the numbers stay right</span>
      </div>
      <div className="clay" style={{ padding: 0, overflow: 'hidden' }}>
        {shown.map(it => it.kind === 'split'
          ? <CashRow key={it.key} s={it.s} hints={hints} groups={groups} categories={categories} resolve={resolveSplit} addCategory={addCategory} />
          : <LineRow key={it.key} t={it.t} groups={groups} update={updateTransaction} reload={loadNeedsLook} addCategory={addCategory} />)}
        {items.length > SHOW && (
          <button onClick={() => setAll(a => !a)} className="tappable"
            style={{ ...small, display: 'block', width: '100%', padding: '10px 14px', background: 'none', border: 0, textAlign: 'left', cursor: 'pointer' }}>
            {all ? 'Show fewer' : `+ ${items.length - SHOW} more`}
          </button>
        )}
      </div>
    </section>
  )
}

const rowStyle = { padding: '11px 14px', borderBottom: '0.5px solid rgb(var(--c-border))' }
const when = d => (d ? format(parseISO(d), 'd MMM') : '')
const shop = d => String(d || '').replace(/^.*?\):\s*/, '').replace(/\s*\(Card \d+\)\s*$/, '')

function Chip({ children, onClick, on, busy }) {
  return (
    <button onClick={onClick} disabled={busy} className="tappable"
      style={{ padding: '6px 10px', borderRadius: 999, fontFamily: 'Inter, sans-serif', fontSize: 12, fontWeight: 600, cursor: 'pointer',
        border: `1px solid ${on ? 'rgb(var(--c-accent))' : 'rgb(var(--c-border-strong))'}`,
        background: on ? 'rgb(var(--c-accent) / 0.12)' : 'transparent', color: on ? 'rgb(var(--c-accent))' : 'rgb(var(--c-text))', opacity: busy ? 0.5 : 1 }}>
      {children}
    </button>
  )
}

// Cash drawn at a till: one tap on a likely purpose, or pick any category
function CashRow({ s, hints, groups, categories, resolve, addCategory }) {
  const toast = useToast()
  const [busy, setBusy] = useState(false)
  const tx = s.cycle_transactions || {}
  async function pick(id) {
    if (!id) return
    const cat = categories.find(c => c.id === id)
    setBusy(true)
    try {
      await resolve(s.id, id)
      toast(`${formatMoney(s.amount)} cash: ${cat?.name || 'saved'} ✓`, 'success')
    } catch (e) { toast(e.message, 'error'); setBusy(false) }
  }
  return (
    <div style={rowStyle}>
      <div className="flex justify-between gap-3">
        <span style={{ fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600 }}>💵 {formatMoney(s.amount)} cash drawn at the till</span>
        <span style={{ ...small, flexShrink: 0 }}>{when(tx.transaction_date)}</span>
      </div>
      <p style={{ ...small, marginTop: 2 }}>With a {formatMoney(tx.amount)} card purchase at {shop(tx.description)}. What was the cash for?</p>
      <div className="flex flex-wrap gap-2" style={{ marginTop: 8 }}>
        {hints.map(c => (
          <Chip key={c.id} busy={busy} onClick={() => pick(c.id)}>{c.icon} {c.id === s.category_id ? `Keep as ${c.name}` : c.name}</Chip>
        ))}
        <div style={{ minWidth: 150, flex: 1 }}>
          <CategoryPicker groups={groups} value={null} placeholder="Something else…" size="sm"
            onChange={pick}
            onCreate={async c => (await addCategory(c)).id} style={{ padding: '6px 10px', fontSize: 12 }} />
        </div>
      </div>
    </div>
  )
}

// A line with no category: pick one in place
function LineRow({ t, groups, update, reload, addCategory }) {
  const toast = useToast()
  async function pick(id) {
    if (!id) return
    try {
      await update(t.id, { amount: parseFloat(t.amount), category_id: id, account: t.account, date: t.transaction_date, notes: t.notes })
      await reload()
      toast('Filed ✓', 'success')
    } catch (e) { toast(e.message, 'error') }
  }
  return (
    <div style={rowStyle}>
      <div className="flex justify-between gap-3">
        <span className="truncate" style={{ fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600, minWidth: 0 }}>{t.description || t.notes || 'A line'}</span>
        <span style={{ ...display, fontSize: 13, flexShrink: 0, color: t.direction === 'in' ? 'rgb(var(--c-positive))' : 'inherit' }}>
          {t.direction === 'in' ? '+' : '−'}{formatMoney(t.amount)}
        </span>
      </div>
      <p style={{ ...small, marginTop: 2 }}>{when(t.transaction_date)} · no category yet</p>
      <div style={{ marginTop: 8 }}>
        <CategoryPicker groups={groups} value={null} placeholder="Pick a category…" size="sm" onChange={pick}
          onCreate={async c => (await addCategory(c)).id} style={{ padding: '6px 10px', fontSize: 12 }} />
      </div>
    </div>
  )
}

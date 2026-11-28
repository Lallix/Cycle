import { useEffect, useState } from 'react'
import { Plus, X, Scissors } from 'lucide-react'
import { useBudget } from '../../context/BudgetContext'
import { useToast } from '../ui/Toast'
import CategoryPicker, { categoryGroups } from '../ui/CategoryPicker'
import { splitsOf, checkSplits } from '../../lib/splits'
import { formatMoney } from '../../lib/format'

// Split one bank line across categories: e.g. a supermarket slip
// = groceries + a few household things + sweets off a child's pocket money,
// or the cash drawn at the till for the garden service. The parts listed
// here move out of the line; whatever is left stays in the line's own
// category. Saved on its own button, so the rest of the sheet is unchanged.
const label = { fontFamily: 'Inter, sans-serif', fontSize: 11, color: 'rgb(var(--c-text-3))', textTransform: 'uppercase', letterSpacing: '0.08em', display: 'block', marginBottom: 6 }
const small = { fontFamily: 'Inter, sans-serif', fontSize: 12, color: 'rgb(var(--c-text-3))' }
const input = {
  width: '100%', minWidth: 0, padding: '10px 12px', background: 'rgb(var(--c-surface-2))', border: '0.5px solid rgb(var(--c-border-strong))',
  borderRadius: 10, color: 'rgb(var(--c-text))', fontFamily: 'Inter, sans-serif', fontSize: 14, outline: 'none',
}

export default function SplitEditor({ tx, mainCategoryId, onSaved }) {
  const { categories, archivedCategories, saveSplits, addCategory } = useBudget()
  const toast = useToast()
  const [parts, setParts] = useState([])
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    const existing = splitsOf(tx).map(s => ({ id: s.id, category_id: s.category_id || '', amount: String(s.amount), note: s.note || '', source: s.source }))
    setParts(existing)
    setOpen(existing.length > 0)
  }, [tx?.id])

  if (!tx) return null
  const total = parseFloat(tx.amount || 0)
  const moved = parts.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0)
  const left = Math.round((total - moved) * 100) / 100
  const mainCat = [...categories, ...archivedCategories].find(c => c.id === mainCategoryId)
  const usedArchived = archivedCategories.filter(c => parts.some(p => p.category_id === c.id))
  const groups = categoryGroups([...categories, ...usedArchived])
  const set = (i, patch) => setParts(ps => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)))

  async function save() {
    const clean = parts.filter(p => p.amount !== '' || p.category_id)
    const err = checkSplits(total, clean)
    if (err) { toast(err, 'error'); return }
    if (clean.some(p => !p.category_id)) { toast('Pick a category for each part', 'error'); return }
    setBusy(true)
    try {
      const saved = await saveSplits(tx, clean)
      toast(clean.length ? `Split in ${clean.length + (left > 0.005 ? 1 : 0)} ✓` : 'Split removed', 'success')
      onSaved?.(saved)
    } catch (e) { toast(e.message, 'error') } finally { setBusy(false) }
  }

  if (!open) {
    return (
      <button onClick={() => { setOpen(true); setParts([{ category_id: '', amount: '', note: '' }]) }} className="tappable flex items-center justify-center gap-2"
        style={{ width: '100%', padding: '11px 0', borderRadius: 12, border: '1px dashed rgb(var(--c-border-strong))', background: 'transparent',
          color: 'rgb(var(--c-text-2))', fontFamily: 'Inter, sans-serif', fontSize: 13, cursor: 'pointer' }}>
        <Scissors size={15} /> Split this line (part of it was something else)
      </button>
    )
  }

  return (
    <div>
      <label style={label}>Split this line</label>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {parts.map((p, i) => (
          <div key={p.id || i} style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 92px 28px', gap: 6, alignItems: 'center' }}>
            <CategoryPicker groups={groups} value={p.category_id || null} placeholder="Category" none={null}
              onChange={id => set(i, { category_id: id || '' })} onCreate={async c => (await addCategory(c)).id}
              style={{ padding: '10px 12px', fontSize: 13 }} />
            <input type="number" inputMode="decimal" placeholder="R" value={p.amount} aria-label="Amount of this part"
              onChange={e => set(i, { amount: e.target.value })} style={{ ...input, textAlign: 'right' }} />
            <button onClick={() => setParts(ps => ps.filter((_, j) => j !== i))} aria-label="Remove this part" className="tappable"
              style={{ width: 28, height: 28, borderRadius: 14, border: 0, background: 'rgb(var(--c-surface-2))', display: 'grid', placeItems: 'center', cursor: 'pointer' }}>
              <X size={14} color="rgb(var(--c-text-3))" />
            </button>
            {p.source === 'cashback' && <span style={{ ...small, fontSize: 11, gridColumn: '1 / -1', marginTop: -4 }}>Cash drawn at the till (from the bank's description)</span>}
          </div>
        ))}
        <button onClick={() => setParts(ps => [...ps, { category_id: '', amount: left > 0 ? '' : '', note: '' }])} className="tappable flex items-center gap-1"
          style={{ background: 'none', border: 0, padding: 0, color: 'rgb(var(--c-accent))', fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600, cursor: 'pointer', alignSelf: 'flex-start' }}>
          <Plus size={14} /> Add a part
        </button>
        <p style={{ ...small, color: left < -0.005 ? 'rgb(var(--c-negative))' : small.color }}>
          {left < -0.005
            ? `The parts are ${formatMoney(-left)} more than the line (${formatMoney(total)})`
            : `${formatMoney(left)} stays in ${mainCat?.name || 'the line’s category'}`}
        </p>
        <button onClick={save} disabled={busy} className="tappable"
          style={{ width: '100%', padding: '11px 0', borderRadius: 12, border: '1px solid rgb(var(--c-accent) / 0.6)', background: 'rgb(var(--c-accent) / 0.12)',
            color: 'rgb(var(--c-accent))', fontFamily: 'Inter, sans-serif', fontSize: 14, fontWeight: 600, cursor: 'pointer', opacity: busy ? 0.6 : 1 }}>
          {busy ? 'Saving…' : 'Save split'}
        </button>
      </div>
    </div>
  )
}

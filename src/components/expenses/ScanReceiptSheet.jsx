import { useEffect, useMemo, useState } from 'react'
import { Plus, X, Sparkles, ChevronDown, ScanLine, AlertTriangle } from 'lucide-react'
import { format } from 'date-fns'
import { useBudget } from '../../context/BudgetContext'
import { useToast } from '../ui/Toast'
import BottomSheet from '../ui/BottomSheet'
import AccountPicker from '../ui/AccountPicker'
import CategoryPicker, { categoryGroups } from '../ui/CategoryPicker'
import { readReceipt } from '../../lib/claude'
import { formatMoney } from '../../lib/format'
import { supabase } from '../../lib/supabase'
import { findReceiptMatches, RECEIPT_MATCH_DAYS } from '../../lib/receiptMatch'
import { shiftDate } from '../../lib/import/matchManual'

// Scan a till slip: Claude reads the photo and shares the total across your
// categories (one part, or several when some lines clearly belong elsewhere).
// You check it, change anything, and save it as one expense; extra parts are
// saved as a split of that expense. When the bank statement comes in later,
// its line takes the place of this one and keeps the split.

const label = { fontFamily: 'Inter, sans-serif', fontSize: 11, fontWeight: 600, color: 'rgb(var(--c-text-3))', textTransform: 'uppercase', letterSpacing: '0.08em', display: 'block', marginBottom: 6 }
const small = { fontFamily: 'Inter, sans-serif', fontSize: 12, color: 'rgb(var(--c-text-3))' }
const input = {
  width: '100%', minWidth: 0, padding: '10px 12px', background: 'rgb(var(--c-surface-2))', border: '0.5px solid rgb(var(--c-border-strong))',
  borderRadius: 10, color: 'rgb(var(--c-text))', fontFamily: 'Inter, sans-serif', fontSize: 14, outline: 'none',
}
const round2 = v => Math.round(v * 100) / 100
const today = () => format(new Date(), 'yyyy-MM-dd')

// The account the slip was paid from: the card's last 4 digits, or Cash
function guessAccount(accounts, r) {
  if (r.card_last4) {
    const hit = accounts.find(a => String(a.account_number || '').endsWith(r.card_last4))
    if (hit) return hit.name
  }
  if (r.paid_by === 'cash') {
    const cash = accounts.find(a => /cash/i.test(a.name))
    if (cash) return cash.name
  }
  return accounts[0]?.name || 'Capitec'
}

export default function ScanReceiptSheet({ file, onClose }) {
  const { categories, accounts, addTransaction, saveSplits, addCategory } = useBudget()
  const toast = useToast()
  const [step, setStep] = useState('reading')      // reading | review | failed
  const [failure, setFailure] = useState('')
  const [preview, setPreview] = useState(null)
  const [cost, setCost] = useState(null)
  const [hint, setHint] = useState('')
  const [items, setItems] = useState([])
  const [showItems, setShowItems] = useState(false)
  const [form, setForm] = useState({ store: '', date: today(), total: '', account: '' })
  const [parts, setParts] = useState([])
  const [saving, setSaving] = useState(false)
  const [matches, setMatches] = useState(null)   // lines that may already be this receipt

  const groups = useMemo(() => categoryGroups(categories), [categories])
  const byName = useMemo(() => new Map(categories.map(c => [c.name.toLowerCase(), c.id])), [categories])

  useEffect(() => {
    if (!file) return
    const url = URL.createObjectURL(file)
    setPreview(url)
    setHint(''); setShowItems(false)
    read('')
    return () => URL.revokeObjectURL(url)
  }, [file])

  async function read(h) {
    setStep('reading')
    setMatches(null)
    try {
      const { receipt: r, cost_zar } = await readReceipt(file, h)
      setCost(c => (c || 0) + (cost_zar || 0))
      const date = r.date && r.date <= today() ? r.date : today()
      setForm({ store: r.store || '', date, total: r.total ? String(round2(r.total)) : '', account: guessAccount(accounts, r) })
      setItems(r.items || [])
      setParts((r.parts || []).map(p => ({
        category_id: byName.get(String(p.category).toLowerCase()) || '',
        amount: String(round2(p.amount)), note: p.what || '', cashback: !!p.is_cashback,
      })))
      setStep('review')
    } catch (e) {
      setFailure(e.message)
      setStep('failed')
    }
  }

  const total = parseFloat(form.total) || 0
  const sum = round2(parts.reduce((s, p) => s + (parseFloat(p.amount) || 0), 0))
  const gap = round2(total - sum)
  const set = (i, patch) => setParts(ps => ps.map((p, j) => (j === i ? { ...p, ...patch } : p)))
  const field = (k, v) => { setForm(f => ({ ...f, [k]: v })); setMatches(null) }

  // Everything in one category (e.g. "it was all groceries")
  function allIn(categoryId) {
    if (!categoryId) return
    setParts([{ category_id: categoryId, amount: String(total), note: '', cashback: false }])
  }

  // Is it already in Cycle? (a statement that's already imported, or the
  // same slip scanned before)
  async function alreadyIn() {
    const { data, error } = await supabase.from('cycle_transactions')
      .select('id, transaction_date, amount, description, notes, account, source')
      .eq('direction', 'out')
      .gte('transaction_date', shiftDate(form.date, -RECEIPT_MATCH_DAYS))
      .lte('transaction_date', shiftDate(form.date, RECEIPT_MATCH_DAYS))
    if (error) throw error
    return findReceiptMatches({ total, date: form.date, store: form.store }, data || [])
  }

  async function save(anyway = false) {
    if (!(total > 0)) { toast('Enter the total', 'error'); return }
    const clean = parts.filter(p => parseFloat(p.amount) > 0)
    if (!clean.length) { toast('Add at least one category', 'error'); return }
    if (clean.some(p => !p.category_id)) { toast('Pick a category for each part', 'error'); return }
    if (Math.abs(gap) > 0.005) { toast(`The parts add up to ${formatMoney(sum)}, not ${formatMoney(total)}`, 'error'); return }

    // The biggest part (not till cash) is the expense's own category; the
    // others are split out of it
    const order = [...clean].sort((a, b) => (a.cashback - b.cashback) || (parseFloat(b.amount) - parseFloat(a.amount)))
    const [main, ...rest] = order
    setSaving(true)
    try {
      if (!anyway) {
        const found = await alreadyIn()
        if (found.length) { setMatches(found); return }
      }
      const tx = await addTransaction({
        amount: total, category_id: main.category_id, account: form.account,
        date: form.date, notes: form.store.trim() || 'Receipt',
      })
      if (rest.length) {
        await saveSplits(tx, rest.map(p => ({
          category_id: p.category_id, amount: p.amount, note: p.note || null, source: p.cashback ? 'cashback' : 'manual',
        })))
      }
      toast(rest.length ? `Receipt saved, split in ${order.length} ✓` : 'Receipt saved ✓', 'success')
      onClose()
    } catch (e) {
      toast(e.message || 'Could not save', 'error')
    } finally { setSaving(false) }
  }

  return (
    <BottomSheet open={Boolean(file)} onClose={onClose} title="Scan receipt">
      <div style={{ padding: '0 20px 32px', display: 'flex', flexDirection: 'column', gap: 16 }}>

        {step === 'reading' && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14, padding: '12px 0 24px' }}>
            {preview && <img src={preview} alt="Your receipt" style={{ maxHeight: 220, maxWidth: '100%', borderRadius: 12, objectFit: 'contain', opacity: 0.85 }} />}
            <div className="flex items-center gap-2" style={{ ...small, fontSize: 14, color: 'rgb(var(--c-text-2))' }}>
              <ScanLine size={18} className="animate-pulse" color="rgb(var(--c-accent))" /> Claude is reading your receipt…
            </div>
          </div>
        )}

        {step === 'failed' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: '8px 0 16px' }}>
            <p style={{ ...small, fontSize: 14, color: 'rgb(var(--c-text))' }}>{failure}</p>
            <div style={{ display: 'flex', gap: 8 }}>
              <button onClick={() => read(hint)} className="tappable" style={{ ...input, width: 'auto', flex: 1, cursor: 'pointer', fontWeight: 600 }}>Try again</button>
              <button onClick={onClose} className="tappable" style={{ ...input, width: 'auto', flex: 1, cursor: 'pointer' }}>Close</button>
            </div>
          </div>
        )}

        {step === 'review' && (
          <>
            {/* Store and total */}
            <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 120px', gap: 8 }}>
              <div>
                <label style={label}>Shop</label>
                <input value={form.store} onChange={e => field('store', e.target.value)} placeholder="Where was it?" style={input} />
              </div>
              <div>
                <label style={label}>Total</label>
                <input type="number" inputMode="decimal" value={form.total} onChange={e => field('total', e.target.value)} style={{ ...input, textAlign: 'right', fontWeight: 600 }} />
              </div>
            </div>

            {/* Categories */}
            <div>
              <label style={label}>Categories</label>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {parts.map((p, i) => (
                  <div key={i}>
                    <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) 92px 28px', gap: 6, alignItems: 'center' }}>
                      <CategoryPicker groups={groups} value={p.category_id || null} placeholder="Category" none={null}
                        onChange={id => set(i, { category_id: id || '' })} onCreate={async c => (await addCategory(c)).id}
                        style={{ padding: '10px 12px', fontSize: 13 }} />
                      <input type="number" inputMode="decimal" placeholder="R" value={p.amount} aria-label="Amount for this category"
                        onChange={e => set(i, { amount: e.target.value })} style={{ ...input, textAlign: 'right' }} />
                      <button onClick={() => setParts(ps => ps.filter((_, j) => j !== i))} aria-label="Remove this part" className="tappable"
                        style={{ width: 28, height: 28, borderRadius: 14, border: 0, background: 'rgb(var(--c-surface-2))', display: 'grid', placeItems: 'center', cursor: 'pointer' }}>
                        <X size={14} color="rgb(var(--c-text-3))" />
                      </button>
                    </div>
                    {(p.note || p.cashback) && (
                      <p style={{ ...small, fontSize: 11, marginTop: 3 }}>{p.cashback ? 'Cash drawn at the till' : p.note}</p>
                    )}
                  </div>
                ))}
                <div className="flex items-center justify-between">
                  <button onClick={() => setParts(ps => [...ps, { category_id: '', amount: gap > 0 ? String(gap) : '', note: '', cashback: false }])} className="tappable flex items-center gap-1"
                    style={{ background: 'none', border: 0, padding: 0, color: 'rgb(var(--c-accent))', fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                    <Plus size={14} /> Add a category
                  </button>
                  <span style={{ ...small, color: Math.abs(gap) > 0.005 ? 'rgb(var(--c-negative))' : small.color }}>
                    {Math.abs(gap) > 0.005 ? (gap > 0 ? `${formatMoney(gap)} not shared yet` : `${formatMoney(-gap)} too much`) : 'Adds up ✓'}
                  </span>
                </div>
                <div style={{ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', gap: 8, alignItems: 'center', marginTop: 2 }}>
                  <span style={small}>All of it in</span>
                  <CategoryPicker groups={groups} value={null} placeholder="One category…" none={null} onChange={allIn}
                    onCreate={async c => (await addCategory(c)).id} style={{ padding: '8px 12px', fontSize: 13 }} />
                </div>
              </div>
            </div>

            {/* Tell Claude how to split it */}
            <div>
              <label style={label}>Or tell Claude how to split it</label>
              <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gap: 6 }}>
                <input value={hint} onChange={e => setHint(e.target.value)} placeholder="e.g. R50 general spending, rest groceries" style={input}
                  onKeyDown={e => { if (e.key === 'Enter' && hint.trim()) read(hint) }} />
                <button onClick={() => read(hint)} disabled={!hint.trim()} className="tappable flex items-center gap-1"
                  style={{ ...input, width: 'auto', cursor: hint.trim() ? 'pointer' : 'default', opacity: hint.trim() ? 1 : 0.5, color: 'rgb(var(--c-accent))', fontWeight: 600 }}>
                  <Sparkles size={14} /> Redo
                </button>
              </div>
            </div>

            {/* Account and date */}
            <div>
              <label style={label}>Paid from</label>
              <AccountPicker value={form.account} onChange={v => field('account', v)} />
            </div>
            <div>
              <label style={label}>Date</label>
              <input type="date" value={form.date} onChange={e => field('date', e.target.value)} style={{ ...input, padding: '12px 16px' }} />
            </div>

            {/* What Claude read */}
            {items.length > 0 && (
              <div>
                <button onClick={() => setShowItems(v => !v)} className="flex items-center gap-1"
                  style={{ background: 'none', border: 0, padding: 0, ...small, cursor: 'pointer' }}>
                  <ChevronDown size={12} style={{ transform: showItems ? 'rotate(180deg)' : 'none', transition: 'transform 0.15s' }} />
                  {showItems ? 'Hide' : 'Show'} the {items.length} line{items.length === 1 ? '' : 's'} Claude read
                </button>
                {showItems && (
                  <div style={{ marginTop: 8, padding: '8px 12px', borderRadius: 10, background: 'rgb(var(--c-surface-2))' }}>
                    {items.map((it, i) => (
                      <div key={i} className="flex justify-between gap-3" style={{ ...small, padding: '3px 0', color: 'rgb(var(--c-text-2))' }}>
                        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{it.name}</span>
                        <span style={{ flexShrink: 0 }}>{formatMoney(it.amount)}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {matches?.length > 0 && (
              <div style={{ padding: 14, borderRadius: 14, border: '1px solid rgb(var(--c-warning, 234 179 8) / 0.6)', background: 'rgb(var(--c-warning, 234 179 8) / 0.1)' }}>
                <div className="flex items-center gap-2" style={{ fontFamily: 'Inter, sans-serif', fontSize: 14, fontWeight: 600, color: 'rgb(var(--c-text))' }}>
                  <AlertTriangle size={16} color="rgb(var(--c-warning, 234 179 8))" /> This may already be in Cycle
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, marginTop: 8 }}>
                  {matches.slice(0, 3).map(m => (
                    <div key={m.id} style={{ padding: '8px 10px', borderRadius: 10, background: 'rgb(var(--c-surface-2))' }}>
                      <div className="flex justify-between gap-3" style={{ ...small, color: 'rgb(var(--c-text))', fontSize: 13 }}>
                        <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{m.description || m.notes || 'Expense'}</span>
                        <span style={{ flexShrink: 0, fontWeight: 600 }}>{formatMoney(m.amount)}</span>
                      </div>
                      <div style={{ ...small, fontSize: 11, marginTop: 2 }}>
                        {format(new Date(m.transaction_date + 'T00:00:00'), 'd MMM')} · {m.account || 'no account'} · {m.source === 'import' ? 'from your statement' : 'added by hand'}
                        {m.why === 'part' && ' · same shop, part of this slip'}
                      </div>
                    </div>
                  ))}
                </div>
                <p style={{ ...small, marginTop: 8 }}>
                  {matches[0].why === 'part'
                    ? `If you paid the rest another way (e.g. a company card), only ${formatMoney(matches[0].amount)} was yours and it's already counted.`
                    : 'Saving the receipt as well would count this spend twice.'}
                </p>
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8, marginTop: 10 }}>
                  <button onClick={onClose} className="tappable"
                    style={{ padding: '10px 8px', borderRadius: 11, border: 0, background: 'rgb(var(--c-accent))', color: 'rgb(var(--c-bg))', fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                    It's in, don't save
                  </button>
                  <button onClick={() => save(true)} disabled={saving} className="tappable"
                    style={{ padding: '10px 8px', borderRadius: 11, border: '0.5px solid rgb(var(--c-border-strong))', background: 'rgb(var(--c-surface-2))', color: 'rgb(var(--c-text))', fontFamily: 'Inter, sans-serif', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}>
                    Save anyway
                  </button>
                </div>
              </div>
            )}

            {!matches?.length && <button onClick={() => save()} disabled={saving}
              style={{ width: '100%', padding: '15px 0', background: saving ? 'rgb(var(--c-accent-dark))' : 'rgb(var(--c-accent))', borderRadius: 14, border: 'none',
                fontFamily: 'var(--font-display)', fontSize: 15, fontWeight: 600, color: 'rgb(var(--c-bg))', cursor: saving ? 'not-allowed' : 'pointer' }}>
              {saving ? 'Saving…' : `Save ${total > 0 ? formatMoney(total) : 'expense'}`}
            </button>}
            {cost != null && <p style={{ ...small, fontSize: 11, textAlign: 'center', marginTop: -6 }}>Read by Claude · about {formatMoney(cost)}</p>}
          </>
        )}
      </div>
    </BottomSheet>
  )
}

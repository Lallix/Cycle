import { format, parseISO } from 'date-fns'
import { supabase } from './supabase'
import { formatMoney } from './format'
import { payeeKey } from './import/categorise'
import { rememberPayee } from './payeeRules'

// The assistant's action cards. Claude only proposes a change (the server
// checks it against the person's data); the change is made here, with the
// person's own access, when they tap "Do it". Each kind has a description for
// the card and a run() that uses the same app functions the screens use.

const TYPE_LABEL = {
  fixed: 'Fixed', predicted: 'Predicted', unplanned: 'Unplanned', once_off: 'Once-off',
  income: 'Income', debt: 'Debt', transfer: 'Transfer',
}
const day = d => format(parseISO(d), 'd MMM')

// { icon, title, lines: [text], done: text } for the card
export function describeAction(a, cycle) {
  switch (a.kind) {
    case 'create_category':
      return {
        icon: a.icon || '🏷️', title: 'New category',
        lines: [`${a.name} · ${TYPE_LABEL[a.type] || a.type}`,
          a.budget != null ? `Budget ${formatMoney(a.budget)} a cycle, from this cycle` : 'No budget yet (set it on the Budget tab)'],
        done: `${a.name} created`,
      }
    case 'set_budget':
      return {
        icon: '🎯', title: 'Change budget',
        lines: [`${a.category}: ${a.was != null ? `${formatMoney(a.was)} → ` : ''}${formatMoney(a.amount)}`,
          a.from_cycle_key === cycle?.key ? 'From this cycle on' : `From the cycle starting ${day(a.from_cycle_key)} on`],
        done: `${a.category} budget is now ${formatMoney(a.amount)}`,
      }
    case 'recategorise': {
      const shown = a.lines.slice(0, 3).map(l => `${day(l.date)} · ${l.description} · ${formatMoney(l.amount)}`)
      const payees = [...new Set(a.lines.map(l => payeeKey(l.description)).filter(Boolean))]
      return {
        icon: '🔀', title: `Move ${a.lines.length} transaction${a.lines.length === 1 ? '' : 's'} to ${a.category}`,
        lines: [...shown, ...(a.lines.length > 3 ? [`+ ${a.lines.length - 3} more`] : []),
          ...(a.remember_payee ? [`And from now on: ${payees.slice(0, 2).join(', ')}${payees.length > 2 ? ` + ${payees.length - 2} more` : ''} → ${a.category}`] : [])],
        done: `Moved to ${a.category}${a.remember_payee ? ' and remembered' : ''}`,
      }
    }
    case 'add_expense':
      return {
        icon: '➕', title: 'Add expense',
        lines: [`${formatMoney(a.amount)} · ${a.category || 'No category'}`, `${a.account} · ${day(a.date)}${a.note ? ` · ${a.note}` : ''}`],
        done: `${formatMoney(a.amount)} added`,
      }
    case 'mark_paid':
      return {
        icon: '✅', title: 'Mark paid this cycle',
        lines: [`${a.category} · ${formatMoney(a.amount ?? a.budget)}`, ...(a.amount != null ? [`Budgeted ${formatMoney(a.budget)}`] : [])],
        done: `${a.category} marked paid`,
      }
    default:
      return { icon: '❔', title: 'Unknown action', lines: [], done: 'Done' }
  }
}

// Carry out a card. ctx = what useBudget() and useAuth() give.
export async function runAction(a, ctx) {
  const { user, cycle, addCategory, setCategoryBudget, addTransaction, setFixedPaidAmount, refresh } = ctx
  switch (a.kind) {
    case 'create_category':
      await addCategory({ name: a.name, type: a.type, icon: a.icon, budget_amount: a.budget })
      return
    case 'set_budget':
      await setCategoryBudget(a.category_id, a.amount, a.from_cycle_key)
      return
    case 'recategorise': {
      // Moving into a category Claude proposed in the same answer: it has no
      // id until its own card is done, so find it by name now
      let categoryId = a.category_id
      if (!categoryId) {
        const { data } = await supabase.from('cycle_categories').select('id')
          .eq('user_id', user.id).eq('is_active', true).ilike('name', a.category).limit(1)
        categoryId = data?.[0]?.id
        if (!categoryId) throw new Error(`Create ${a.category} first (the new-category card), then try this again.`)
      }
      a = { ...a, category_id: categoryId }
      const ids = a.lines.map(l => l.id)
      const { error } = await supabase.from('cycle_transactions')
        .update({ category_id: a.category_id }).eq('user_id', user.id).in('id', ids)
      if (error) throw error
      if (a.remember_payee) {
        const seen = new Set()
        for (const l of a.lines) {
          const key = payeeKey(l.description)
          if (!key || seen.has(key)) continue
          seen.add(key)
          await rememberPayee(user.id, l.description, a.category_id, 'Set by the Claude assistant')
        }
      }
      await refresh()
      return
    }
    case 'add_expense':
      await addTransaction({ amount: a.amount, category_id: a.category_id, account: a.account, date: a.date, notes: a.note })
      return
    case 'mark_paid':
      if (a.cycle_key !== cycle?.key) throw new Error('A new cycle has started since this was suggested. Ask again.')
      await setFixedPaidAmount(a.category_id, a.amount)
      return
    default:
      throw new Error('Cycle does not know how to do that yet.')
  }
}

// A short line about each card, added to the conversation sent back to
// Claude, so it knows what was done or turned down.
export function actionsSummary(actions = []) {
  if (!actions.length) return ''
  const label = { done: 'done', cancelled: 'turned down', failed: 'failed', pending: 'not answered yet' }
  return `\n\n[Cards: ${actions.map(a => `${describeAction(a).title} (${a.kind}) — ${label[a.state || 'pending']}`).join('; ')}]`
}

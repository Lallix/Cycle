import { supabase } from './supabase'
import { payeeKey, escapeRegex } from './import/categorise'

// "Use this for <payee> from now on": save a payee rule for this payee, ranked
// above the general rules (only the card-fee and income rules come first), and
// file that payee's uncategorised lines too. Returns how many were filed.
// Used by the transaction edit sheet and by the assistant's action cards.
export async function rememberPayee(userId, description, categoryId, notes = 'Set when editing a transaction') {
  const key = payeeKey(description)
  const pattern = escapeRegex(key)
  const { data: existing, error: rErr } = await supabase.from('cycle_payee_rules')
    .select('id').eq('user_id', userId).eq('pattern', pattern)
  if (rErr) throw rErr
  const rule = { category_id: categoryId, priority: 8, is_active: true, notes }
  const { error } = existing?.length
    ? await supabase.from('cycle_payee_rules').update(rule).in('id', existing.map(r => r.id))
    : await supabase.from('cycle_payee_rules').insert({ user_id: userId, pattern, ...rule })
  if (error) throw error

  const { data: loose, error: lErr } = await supabase.from('cycle_transactions')
    .select('id, description').eq('user_id', userId).is('category_id', null).not('description', 'is', null)
  if (lErr) throw lErr
  const ids = (loose || []).filter(t => payeeKey(t.description) === key).map(t => t.id)
  if (ids.length) {
    const { error: uErr } = await supabase.from('cycle_transactions').update({ category_id: categoryId }).in('id', ids)
    if (uErr) throw uErr
  }
  return ids.length
}

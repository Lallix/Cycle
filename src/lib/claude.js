import { useCallback, useEffect, useState } from 'react'
import { supabase } from './supabase'

// The Claude assistant. Each person uses their own Claude API key, saved
// encrypted on the server (the app never sees it again after saving). All
// calls go through the cycle-claude server function.

export const ZAR_PER_USD = 18.5   // rough; the server uses the same figure

export const MODEL_OPTIONS = [
  { id: 'claude-opus-5-5',   label: 'Opus 5.5',   note: 'Smartest. About R0.50 a question.' },
  { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', note: 'Good balance. About R0.25 a question.' },
  { id: 'claude-haiku-5-5',  label: 'Haiku 5.5',  note: 'Fast and cheapest. About 2c a question.' },
]

const CHANGED = 'cycle-claude-changed'

export async function callClaude(action, payload = {}) {
  const { data, error } = await supabase.functions.invoke('cycle-claude', { body: { action, ...payload } })
  if (error) {
    let message = 'Claude could not be reached. Check your connection and try again.'
    try { message = (await error.context.json()).error || message } catch { /* not a JSON error */ }
    const err = new Error(message)
    err.status = error.context?.status
    throw err
  }
  return data
}

// Ask Claude, receiving the answer as it's written. deep = think harder
// (planning questions get that automatically). onEvent gets
// { type: 'status', text } while it looks something up and
// { type: 'text', delta } for each piece of the answer. Resolves with the
// cost in Rand when the answer is complete.
export async function askClaude(messages, onEvent, { deep = false } = {}) {
  const { data: { session } } = await supabase.auth.getSession()
  let res
  try {
    res = await fetch(`${import.meta.env.VITE_SUPABASE_URL}/functions/v1/cycle-claude`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${session?.access_token}`,
        apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
      },
      body: JSON.stringify({ action: 'ask', messages, stream: true, deep }),
    })
  } catch {
    throw new Error('Claude could not be reached. Check your connection and try again.')
  }
  // Problems found before the answer starts (no key, limit reached) come as JSON
  if (!res.ok || !(res.headers.get('content-type') || '').includes('text/event-stream')) {
    let message = 'Claude could not be reached. Try again.'
    try { message = (await res.json()).error || message } catch { /* not JSON */ }
    throw new Error(message)
  }

  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const events = buffer.split('\n\n')
    buffer = events.pop()
    for (const raw of events) {
      if (!raw.startsWith('data: ')) continue
      const event = JSON.parse(raw.slice(6))
      if (event.type === 'done') return event.cost_zar
      if (event.type === 'error') throw new Error(event.error)
      onEvent(event)
    }
  }
  throw new Error('The answer was cut off. Try again.')
}

// Shrink a phone photo before sending it: Claude reads a slip just as well at
// 1600px, and a smaller photo is faster and cheaper. Returns base64 JPEG.
async function shrinkPhoto(file, max = 1600) {
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise((resolve, reject) => {
      const i = new Image()
      i.onload = () => resolve(i)
      i.onerror = () => reject(new Error("This photo couldn't be opened. Try a JPEG or PNG."))
      i.src = url
    })
    const scale = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.round(img.naturalWidth * scale)
    canvas.height = Math.round(img.naturalHeight * scale)
    canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/jpeg', 0.85).split(',')[1]
  } finally {
    URL.revokeObjectURL(url)
  }
}

// Read a till slip photo. hint = how the person wants it split (optional).
// Resolves with { receipt, cost_zar }; see readReceipt in the server function.
export async function readReceipt(file, hint = '') {
  const image = await shrinkPhoto(file)
  return callClaude('receipt', { image, media_type: 'image/jpeg', hint })
}

// Category suggestions for the payees an import couldn't place.
// lines: [{ key, description, direction, count, total, bank_category }]
// Resolves with { new_categories: [{ name, type, icon }], lines: [{ key, category, is_new, sure }], cost_zar }
export function suggestCategories(lines) {
  return callClaude('categorise', { lines })
}

// Open the assistant and ask something straight away (e.g. after an import).
// shown = the question as it appears in the chat; context = extra detail sent
// to Claude with it (not shown).
export const ASK_EVENT = 'cycle-ask-claude'
export function askAssistant(shown, context = '') {
  window.dispatchEvent(new CustomEvent(ASK_EVENT, { detail: { shown, context } }))
}

// Tell every open screen that the key or settings changed
export function claudeChanged() {
  window.dispatchEvent(new Event(CHANGED))
}

// The signed-in person's Claude set-up and what they've used this month
export function useClaude() {
  const [state, setState] = useState({ loading: true, hasKey: false, hint: null, model: MODEL_OPTIONS[0].id, limit: null, usedZar: 0 })

  const load = useCallback(async () => {
    const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0)
    const [{ data: s }, { data: usage }] = await Promise.all([
      supabase.from('cycle_ai_settings').select('key_hint, model, monthly_limit_zar').maybeSingle(),
      supabase.from('cycle_ai_usage').select('cost_usd').gte('created_at', monthStart.toISOString()),
    ])
    setState({
      loading: false,
      hasKey: Boolean(s?.key_hint),
      hint: s?.key_hint || null,
      model: s?.model || MODEL_OPTIONS[0].id,
      limit: s?.monthly_limit_zar != null ? Number(s.monthly_limit_zar) : null,
      usedZar: (usage || []).reduce((t, r) => t + Number(r.cost_usd), 0) * ZAR_PER_USD,
    })
  }, [])

  useEffect(() => {
    load()
    window.addEventListener(CHANGED, load)
    return () => window.removeEventListener(CHANGED, load)
  }, [load])

  return { ...state, reload: load }
}

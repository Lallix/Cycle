import { Fragment, useEffect, useRef, useState } from 'react'
import { Sparkles, Send, RotateCcw, Brain } from 'lucide-react'
import BottomSheet from '../ui/BottomSheet'
import { formatMoney } from '../../lib/format'
import { askClaude, claudeChanged, useClaude, ASK_EVENT } from '../../lib/claude'
import { describeAction, runAction, actionsSummary } from '../../lib/assistantActions'
import { useBudget } from '../../context/BudgetContext'
import { useAuth } from '../../context/AuthContext'

// "Ask Claude": a chat about your own budget. Shown only once you've added
// your Claude key in Settings. The conversation lasts until you start a new
// one or close the app; nothing is saved.

const font = { fontFamily: 'Inter, sans-serif' }

const STARTERS = [
  'Will I make it to payday?',
  'Where am I spending more than usual?',
  "What's due before payday, and is it covered?",
  'Can I afford R2,000 before payday?',
]

export default function AskClaude() {
  const claude = useClaude()
  const budget = useBudget()
  const { user } = useAuth()
  const [open, setOpen] = useState(false)
  const [messages, setMessages] = useState([])   // { role, content, cost? }
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')        // what Claude is doing before words arrive
  const [deep, setDeep] = useState(false)         // "Think harder" (planning questions get it anyway)
  const endRef = useRef(null)

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' }) }, [messages, busy, status, open])

  // Another screen can open the chat with a question, e.g. "Ask Claude about
  // this statement" after an import (lib/claude.js askAssistant)
  const sendRef = useRef(null)
  useEffect(() => {
    const onAsk = e => {
      setOpen(true)
      sendRef.current?.(e.detail.shown, { context: e.detail.context, fresh: true })
    }
    window.addEventListener(ASK_EVENT, onAsk)
    return () => window.removeEventListener(ASK_EVENT, onAsk)
  }, [])

  if (!claude.hasKey) return null

  // A card's "Do it" / "Cancel": the app makes the change, not Claude
  function setActionState(id, state, error) {
    setMessages(prev => prev.map(m => m.actions?.some(a => a.id === id)
      ? { ...m, actions: m.actions.map(a => a.id === id ? { ...a, state, error } : a) } : m))
  }
  async function doAction(action) {
    setActionState(action.id, 'running')
    try {
      await runAction(action, { ...budget, user })
      setActionState(action.id, 'done')
    } catch (err) {
      setActionState(action.id, 'failed', err.message)
    }
  }
  async function doAll(actions) {
    for (const a of actions.filter(x => x.state === 'pending')) await doAction(a)   // in order: a new category before its budget
  }

  // context: detail sent to Claude with the question but not shown in the chat.
  // fresh: start a new chat for it.
  async function send(question, { context = '', fresh = false } = {}) {
    const q = question.trim()
    if (!q || busy) return
    const base = fresh ? [] : messages
    const next = [...base, { role: 'user', content: context ? `${q}

${context}` : q, shown: q }]
    setMessages(next)
    setText('')
    setError('')
    setStatus('Looking at your figures…')
    setBusy(true)
    // The answer fills in as Claude writes it; proposed changes arrive as cards
    let answer = ''
    const actions = []
    const show = cost => setMessages([...next, { role: 'assistant', content: answer, cost, actions: [...actions] }])
    // Earlier cards' outcomes go along, so Claude knows what was done
    const history = next.map(({ role, content, actions: acts }) => ({ role, content: content + actionsSummary(acts) }))
    try {
      const cost = await askClaude(history, event => {
        if (event.type === 'status') setStatus(event.text)
        if (event.type === 'text') { answer += event.delta; setStatus(''); show() }
        if (event.type === 'action') { actions.push({ ...event.action, state: 'pending' }); setStatus(''); show() }
      }, { deep })
      if (!answer.trim() && !actions.length) answer = "Claude didn't give an answer. Try again."
      show(cost)
      claudeChanged()   // refresh "used this month"
    } catch (err) {
      if (answer.trim() || actions.length) {
        show()   // keep what arrived, and say it stopped
        setError(`${err.message} The answer above may be incomplete.`)
      } else {
        setMessages(base)   // let them try the same question again
        if (!context) setText(q)
        setError(err.message)
      }
    } finally {
      setBusy(false)
      setStatus('')
    }
  }

  sendRef.current = send

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        aria-label="Ask Claude"
        className="flex items-center justify-center rounded-full active:scale-90 transition-transform no-select"
        style={{
          position: 'fixed', right: 16, zIndex: 50, width: 46, height: 46,
          bottom: 'calc(60px + env(safe-area-inset-bottom) + 14px)',
          background: 'rgb(var(--c-surface))', border: '0.5px solid rgb(var(--c-accent) / 0.5)',
          color: 'rgb(var(--c-accent))', boxShadow: '0 6px 18px rgba(0,0,0,0.35)',
        }}
      >
        <Sparkles size={20} />
      </button>

      <BottomSheet open={open} onClose={() => setOpen(false)} title="Ask Claude">
        <div className="px-5 pb-4" style={{ minHeight: '50svh', display: 'flex', flexDirection: 'column' }}>
          {messages.length === 0 && !busy ? (
            <div className="space-y-2 mt-1">
              <p className="text-sm" style={{ ...font, color: 'rgb(var(--c-text-2))' }}>
                Ask about your spending, budgets and bills, or for a quick sum. Claude reads your Cycle figures to answer.
              </p>
              {STARTERS.map(s => (
                <button key={s} onClick={() => send(s)}
                  className="w-full text-left px-4 py-3 rounded-2xl text-sm tappable"
                  style={{ ...font, background: 'rgb(var(--c-surface-2))', border: '0.5px solid rgb(var(--c-border))', color: 'rgb(var(--c-text))' }}>
                  {s}
                </button>
              ))}
            </div>
          ) : (
            <div className="space-y-3 flex-1">
              {messages.map((m, i) => m.role === 'user' ? (
                <div key={i} className="flex justify-end">
                  <div className="px-4 py-2.5 rounded-2xl text-sm max-w-[85%]"
                    style={{ ...font, background: 'rgb(var(--c-accent))', color: 'rgb(var(--c-bg))', borderBottomRightRadius: 6 }}>
                    {m.shown ?? m.content}
                  </div>
                </div>
              ) : (
                <div key={i}>
                  {m.content.trim() && (
                    <div className="px-4 py-3 rounded-2xl text-sm"
                      style={{ ...font, background: 'rgb(var(--c-surface-2))', color: 'rgb(var(--c-text))', borderBottomLeftRadius: 6 }}>
                      <Answer text={m.content} />
                    </div>
                  )}
                  {m.actions?.length > 0 && (
                    <div className="space-y-2 mt-2">
                      {m.actions.map(a => (
                        <ActionCard key={a.id} action={a} cycle={budget.cycle}
                          onDo={() => doAction(a)} onCancel={() => setActionState(a.id, 'cancelled')} />
                      ))}
                      {m.actions.filter(a => a.state === 'pending').length > 1 && (
                        <button onClick={() => doAll(m.actions)} className="w-full py-2.5 rounded-xl text-sm font-semibold tappable"
                          style={{ ...font, background: 'rgb(var(--c-accent))', color: 'rgb(var(--c-bg))' }}>
                          Do all {m.actions.filter(a => a.state === 'pending').length}
                        </button>
                      )}
                    </div>
                  )}
                  {m.cost != null && (
                    <p className="text-xs mt-1 ml-1" style={{ ...font, color: 'rgb(var(--c-text-4))' }}>
                      about {m.cost < 0.1 ? 'under 10c' : formatMoney(m.cost)}
                    </p>
                  )}
                </div>
              ))}
              {busy && status && (
                <div className="px-4 py-3 rounded-2xl text-sm inline-flex items-center gap-2"
                  style={{ ...font, background: 'rgb(var(--c-surface-2))', color: 'rgb(var(--c-text-3))' }}>
                  <Sparkles size={14} style={{ animation: 'pulse 1.5s ease-in-out infinite' }} /> {status}
                </div>
              )}
              <div ref={endRef} />
            </div>
          )}

          {error && <p className="text-xs mt-3" style={{ ...font, color: 'rgb(var(--c-negative))' }}>{error}</p>}

          <form onSubmit={e => { e.preventDefault(); send(text) }} className="flex gap-2 mt-4 sticky bottom-0 pt-2"
            style={{ background: 'rgb(var(--c-surface))', paddingBottom: 'max(env(safe-area-inset-bottom), 16px)' }}>
            {messages.length > 0 && (
              <button type="button" onClick={() => { setMessages([]); setError('') }} aria-label="New chat"
                className="flex-shrink-0 w-11 h-11 rounded-xl flex items-center justify-center"
                style={{ background: 'rgb(var(--c-surface-2))', color: 'rgb(var(--c-text-3))' }}>
                <RotateCcw size={16} />
              </button>
            )}
            <button type="button" onClick={() => setDeep(d => !d)} aria-pressed={deep}
              aria-label="Think harder" title={deep ? 'Thinking harder: on' : 'Think harder (slower, a bit more expensive)'}
              className="flex-shrink-0 w-11 h-11 rounded-xl flex items-center justify-center transition-colors"
              style={{
                background: deep ? 'rgb(var(--c-accent) / 0.15)' : 'rgb(var(--c-surface-2))',
                color: deep ? 'rgb(var(--c-accent))' : 'rgb(var(--c-text-3))',
                border: `0.5px solid ${deep ? 'rgb(var(--c-accent) / 0.6)' : 'transparent'}`,
              }}>
              <Brain size={17} />
            </button>
            <input
              value={text} onChange={e => setText(e.target.value)} placeholder={deep ? 'Think it through…' : 'Ask about your money…'}
              aria-label="Your question" disabled={busy}
              className="flex-1 min-w-0"
              style={{
                ...font, padding: '11px 14px', fontSize: 14, borderRadius: 12, color: 'rgb(var(--c-text))',
                background: 'rgb(var(--c-surface-2))', border: '0.5px solid rgb(var(--c-border-strong))',
              }}
            />
            <button type="submit" disabled={busy || !text.trim()} aria-label="Send"
              className="flex-shrink-0 w-11 h-11 rounded-xl flex items-center justify-center transition-opacity"
              style={{ background: 'rgb(var(--c-accent))', color: 'rgb(var(--c-bg))', opacity: busy || !text.trim() ? 0.5 : 1 }}>
              <Send size={16} />
            </button>
          </form>
        </div>
      </BottomSheet>
    </>
  )
}

// A change Claude proposes. Nothing happens until "Do it"; then the app makes
// the change with your own access, and the card says it's done.
function ActionCard({ action, cycle, onDo, onCancel }) {
  const d = describeAction(action, cycle)
  const state = action.state
  const settled = state === 'done' || state === 'cancelled'
  return (
    <div className="rounded-2xl" style={{
      ...font, padding: '12px 14px', background: 'rgb(var(--c-surface))',
      border: `1px solid ${state === 'done' ? 'rgb(var(--c-positive) / 0.5)' : state === 'failed' ? 'rgb(var(--c-negative) / 0.5)' : 'rgb(var(--c-accent) / 0.35)'}`,
      opacity: state === 'cancelled' ? 0.55 : 1,
    }}>
      <div className="flex items-start gap-2.5">
        <span style={{ fontSize: 18, lineHeight: '20px', flexShrink: 0 }}>{d.icon}</span>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-semibold" style={{ color: 'rgb(var(--c-text))' }}>{d.title}</p>
          {d.lines.map((l, i) => (
            <p key={i} className="text-xs" style={{ color: 'rgb(var(--c-text-2))', marginTop: 2, overflowWrap: 'anywhere' }}>{l}</p>
          ))}
        </div>
      </div>
      {state === 'done' && <p className="text-xs mt-2 font-semibold" style={{ color: 'rgb(var(--c-positive))' }}>✓ {d.done}</p>}
      {state === 'cancelled' && <p className="text-xs mt-2" style={{ color: 'rgb(var(--c-text-3))' }}>Not done</p>}
      {state === 'failed' && <p className="text-xs mt-2" style={{ color: 'rgb(var(--c-negative))' }}>{action.error || "Couldn't do that."}</p>}
      {!settled && (
        <div className="flex gap-2 mt-3">
          <button onClick={onCancel} disabled={state === 'running'} className="flex-1 py-2 rounded-xl text-sm tappable"
            style={{ background: 'rgb(var(--c-surface-2))', color: 'rgb(var(--c-text-2))' }}>Cancel</button>
          <button onClick={onDo} disabled={state === 'running'} className="flex-1 py-2 rounded-xl text-sm font-semibold tappable"
            style={{ background: 'rgb(var(--c-accent))', color: 'rgb(var(--c-bg))', opacity: state === 'running' ? 0.6 : 1 }}>
            {state === 'running' ? 'Doing it…' : state === 'failed' ? 'Try again' : 'Do it'}
          </button>
        </div>
      )}
    </div>
  )
}

// Just enough Markdown for Claude's answers: paragraphs, bullet and numbered
// lists, **bold**, and tables.
function Answer({ text }) {
  const blocks = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows = []
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(lines[i++])
      i--
      const cells = rows.filter(r => !/^\s*\|[\s:|-]+\|\s*$/.test(r))
        .map(r => r.trim().slice(1, -1).split('|').map(c => c.trim()))
      blocks.push({ type: 'table', cells })
    } else if (/^\s*([-*]|\d+\.)\s+/.test(line)) {
      const items = []
      const ordered = /^\s*\d+\./.test(line)
      while (i < lines.length && /^\s*([-*]|\d+\.)\s+/.test(lines[i])) items.push(lines[i++].replace(/^\s*([-*]|\d+\.)\s+/, ''))
      i--
      blocks.push({ type: ordered ? 'ol' : 'ul', items })
    } else if (line.trim()) {
      blocks.push({ type: 'p', text: line.replace(/^#+\s*/, '') })
    }
  }
  return (
    <div className="space-y-2" style={{ lineHeight: 1.55 }}>
      {blocks.map((b, i) => {
        if (b.type === 'table') return (
          <div key={i} style={{ overflowX: 'auto' }}>
            <table style={{ borderCollapse: 'collapse', fontSize: 13, width: '100%' }}>
              <tbody>
                {b.cells.map((row, r) => (
                  <tr key={r} style={{ borderBottom: '0.5px solid rgb(var(--c-border))' }}>
                    {row.map((c, k) => {
                      const Cell = r === 0 ? 'th' : 'td'
                      return <Cell key={k} style={{ padding: '5px 8px 5px 0', textAlign: k > 0 && /^[-R\d\s,.%]+$/.test(c) ? 'right' : 'left', fontWeight: r === 0 ? 600 : 400, whiteSpace: 'nowrap' }}><Inline text={c} /></Cell>
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )
        if (b.type === 'ul' || b.type === 'ol') {
          const List = b.type
          return <List key={i} style={{ paddingLeft: 18, listStyle: b.type === 'ol' ? 'decimal' : 'disc' }}>{b.items.map((it, k) => <li key={k}><Inline text={it} /></li>)}</List>
        }
        return <p key={i}><Inline text={b.text} /></p>
      })}
    </div>
  )
}

function Inline({ text }) {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, i) =>
    /^\*\*[^*]+\*\*$/.test(part) ? <b key={i}>{part.slice(2, -2)}</b> : <Fragment key={i}>{part}</Fragment>)
}

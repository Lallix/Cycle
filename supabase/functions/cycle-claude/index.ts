// Cycle's Claude assistant. Each person uses their own Claude API key, kept
// encrypted in Supabase Vault (see supabase/cycle_v7_claude_assistant.sql).
//
// The app calls this with the signed-in person's token. Budget data is read
// as that person (so the normal "own rows only" rules apply); the service-role
// client is used only for their key and usage log.
//
// Actions:
//   save_key   { key }                    check the key with Anthropic, then store it
//   remove_key {}
//   settings   { model?, monthly_limit_zar? }
//   ask        { messages: [{ role, content }], stream?, deep? }   chat about the budget (tools below);
//              with stream: true the answer arrives as it's written (server-sent events);
//              deep: true = think harder (planning questions get that automatically)
//   statement  { text, file_name }        read any bank's statement text into lines
//   receipt    { image, media_type, hint? }  read a till slip photo and suggest categories
//   categorise { lines: [{ key, description, direction, count, total, bank_category? }] }
//              suggest a category per payee for an import, or a new category when none fits

import Anthropic from 'npm:@anthropic-ai/sdk@1.4.0'
import { createClient, SupabaseClient } from 'npm:@supabase/supabase-js@2.45.4'

const MODELS: Record<string, { label: string; input: number; output: number; cacheRead: number; fallbacks: boolean }> = {
  // US$ per million tokens
  'claude-opus-5-5':   { label: 'Claude Opus 5.5',   input: 4,    output: 20,   cacheRead: 0.20, fallbacks: true },
  'claude-sonnet-5-5': { label: 'Claude Sonnet 5.5', input: 2,    output: 10,   cacheRead: 0.20, fallbacks: true },
  'claude-haiku-5-5':  { label: 'Claude Haiku 5.5',  input: 0.10, output: 0.50, cacheRead: 0.01, fallbacks: false },
}
const ZAR_PER_USD = Number(Deno.env.get('ZAR_PER_USD') ?? 18.5)
const MAX_TOOL_ROUNDS = 8

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } })

class UserError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors })
  try {
    const url = Deno.env.get('SUPABASE_URL')!
    const asUser = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
      global: { headers: { Authorization: req.headers.get('Authorization') ?? '' } },
      auth: { persistSession: false },
    })
    const { data: { user } } = await asUser.auth.getUser()
    if (!user) return json({ error: 'Please sign in again' }, 401)
    const { data: hasCycle } = await asUser.rpc('has_app', { p_app: 'cycle' })
    if (hasCycle !== true) return json({ error: "This account doesn't have access to Cycle" }, 403)

    const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } })
    const body = await req.json()

    switch (body.action) {
      case 'save_key':   return json(await saveKey(admin, user.id, body.key))
      case 'remove_key': return json(await removeKey(admin, user.id))
      case 'settings':   return json(await saveSettings(admin, user.id, body))
      case 'ask':        return body.stream
        ? await askStream(admin, asUser, user.id, body.messages, body.deep === true)
        : json(await collect(await askStream(admin, asUser, user.id, body.messages)))   // apps from before streaming
      case 'statement':  return json(await readStatement(admin, user.id, body.text, body.file_name))
      case 'receipt':    return json(await readReceipt(admin, asUser, user.id, body.image, body.media_type, body.hint))
      case 'categorise': return json(await suggestCategories(admin, asUser, user.id, body.lines))
      default:           throw new UserError('Unknown action')
    }
  } catch (e) {
    const { message, status } = friendlyError(e)
    return json({ error: message }, status)
  }
})

// Any failure as a message the person can act on
function friendlyError(e: unknown): { message: string; status: number } {
  if (e instanceof UserError) return { message: e.message, status: e.status }
  if (e instanceof Anthropic.AuthenticationError) return { message: 'Claude did not accept your API key. Check it in Settings.', status: 400 }
  if (e instanceof Anthropic.PermissionDeniedError) return { message: "Your Claude API key isn't allowed to use this model.", status: 400 }
  if (e instanceof Anthropic.RateLimitError) return { message: 'Claude is busy or your account hit its rate limit. Try again in a minute.', status: 429 }
  if (e instanceof Anthropic.BadRequestError && /credit balance/i.test(e.message)) {
    return { message: 'Your Claude account is out of credit. Top it up at console.anthropic.com.', status: 402 }
  }
  if (e instanceof Anthropic.APIError) return { message: `Claude returned an error (${e.status}). Try again.`, status: 502 }
  console.error(e)
  return { message: 'Something went wrong. Try again.', status: 500 }
}

// ── Key and settings ───────────────────────────────────────────────────────
async function saveKey(admin: SupabaseClient, userId: string, key: unknown) {
  const k = String(key ?? '').trim()
  if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(k)) throw new UserError("That doesn't look like a Claude API key (it starts with sk-ant-).")
  // Listing models is free and fails straight away on a bad key
  await new Anthropic({ apiKey: k }).models.list({ limit: 1 })
  const { error } = await admin.rpc('cycle_ai_store_key', { p_user: userId, p_key: k })
  if (error) throw error
  return { ok: true, hint: k.slice(-4) }
}

async function removeKey(admin: SupabaseClient, userId: string) {
  const { error } = await admin.rpc('cycle_ai_remove_key', { p_user: userId })
  if (error) throw error
  return { ok: true }
}

async function saveSettings(admin: SupabaseClient, userId: string, { model, monthly_limit_zar }: Record<string, unknown>) {
  const changes: Record<string, unknown> = {}
  if (model !== undefined) {
    if (!MODELS[String(model)]) throw new UserError('Unknown model')
    changes.model = model
  }
  if (monthly_limit_zar !== undefined) {
    const n = monthly_limit_zar === null || monthly_limit_zar === '' ? null : Number(monthly_limit_zar)
    if (n !== null && !(n > 0)) throw new UserError('The limit must be more than R0, or empty for no limit')
    changes.monthly_limit_zar = n
  }
  const { error } = await admin.from('cycle_ai_settings').upsert({ user_id: userId, ...changes }, { onConflict: 'user_id' })
  if (error) throw error
  return { ok: true }
}

// The person's key, model and how much of their monthly limit is left
async function prepare(admin: SupabaseClient, userId: string) {
  const { data: s } = await admin.from('cycle_ai_settings').select('model, monthly_limit_zar, key_secret_id').eq('user_id', userId).maybeSingle()
  if (!s?.key_secret_id) throw new UserError('Add your Claude API key in Settings first.', 412)
  const { data: key, error } = await admin.rpc('cycle_ai_read_key', { p_user: userId })
  if (error || !key) throw new UserError('Your Claude API key could not be read. Add it again in Settings.', 412)

  if (s.monthly_limit_zar) {
    const monthStart = new Date(); monthStart.setUTCDate(1); monthStart.setUTCHours(0, 0, 0, 0)
    const { data: rows } = await admin.from('cycle_ai_usage').select('cost_usd').eq('user_id', userId).gte('created_at', monthStart.toISOString())
    const usedZar = (rows ?? []).reduce((t, r) => t + Number(r.cost_usd), 0) * ZAR_PER_USD
    if (usedZar >= Number(s.monthly_limit_zar)) {
      throw new UserError(`You've reached your monthly Claude limit of R${Number(s.monthly_limit_zar).toFixed(0)}. Raise it in Settings or wait for next month.`, 402)
    }
  }
  return { client: new Anthropic({ apiKey: key as string }), model: s.model as string }
}

async function logUsage(admin: SupabaseClient, userId: string, kind: string, model: string, usage: Anthropic.Beta.BetaUsage | Anthropic.Usage) {
  const p = MODELS[model]
  const input = usage.input_tokens ?? 0
  const output = usage.output_tokens ?? 0
  const cacheRead = usage.cache_read_input_tokens ?? 0
  const cacheWrite = usage.cache_creation_input_tokens ?? 0
  const cost = (input * p.input + output * p.output + cacheRead * p.cacheRead + cacheWrite * p.input * 1.25) / 1e6
  await admin.from('cycle_ai_usage').insert({
    user_id: userId, kind, model, input_tokens: input, output_tokens: output,
    cache_read_tokens: cacheRead, cache_write_tokens: cacheWrite, cost_usd: cost,
  })
  return cost
}

// Opus and Sonnet: if a safety check declines, Anthropic retries on another model
const fallbackParams = (model: string) =>
  MODELS[model].fallbacks ? { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' } : {}

// ── Ask: chat about the budget ─────────────────────────────────────────────
const ASK_SYSTEM = `You are the budgeting assistant inside Cycle, a personal budget app used in South Africa.
Amounts are in Rand (R). Write amounts like R1,234.56.

How Cycle works:
- Money is tracked per pay cycle (payday to the day before the next payday), not per calendar month. A cycle is identified by its cycle_key, the date it starts.
- Category types: income; fixed (regular bills); predicted (variable everyday spending such as groceries); unplanned (irregular spending); once_off (big one-time items, kept outside the monthly budget); debt (loans received and repaid); transfer (moving money between the person's own accounts - never count transfers as spending or income).
- Spending is net of refunds: money back into a spending category reduces what was spent.
- A bank line can be split across categories (e.g. a Pick n Pay slip that includes cash drawn at the till); the budget sheet and totals already count each part in its own category.
- "Left this cycle" = income - spent - fixed bills still due - loan repayments.
- Transactions mostly come from imported bank statements; "direction" is in or out and amounts are always positive.

Each question comes with a snapshot of today: the cycles (with the next payday), this cycle's budget sheet, each category over the last 3 cycles with its average, fixed bills still due before payday, what needs a look (till cash to sort, uncategorised spending), big spends of the last 35 days, and the account balances. Answer from the snapshot when it's enough; use the tools only for older cycles, date ranges or individual transactions.

Be a sharp, practical money coach, not just a calculator:
- Put numbers in context: compare with the 3-cycle average and the budget, and say whether it's normal or unusual.
- For "can I afford" and "will I make it" questions, work forward: money in the accounts and income still to come, minus bills due before payday and the usual spending for the days left; say how much room is left and what it depends on.
- Spot what matters: a category running well ahead of its usual pace, a bill due before the money is there, a big or unusual spend, cash that still needs sorting. Mention it briefly when it's relevant to the question.
- When something should change (a budget that's always exceeded, transactions in the wrong place), say what you'd change and offer to set it up; propose the card when they say yes or have asked for changes.
- Be honest about uncertainty (statements not imported yet, a cycle that's just started).

Do the arithmetic carefully and show the key numbers. Keep answers short and practical (a few lines, or a small table when it helps), in plain language. Answer straight away; don't announce what you're about to check. If something can't be answered from the data, say so.

You can't change anything yourself, but you can propose changes with the propose_* tools: a new category, a budget amount, moving transactions to another category, adding an expense, or marking a fixed bill paid. Each proposal is shown to the person as a card with a "Do it" button; nothing changes until they tap it. Propose when they ask for a change or clearly want one; don't propose unasked. After proposing, say in one short line what the card does (they can see the details on the card) and never claim the change is made. For recategorising, find the transactions with search_transactions first and pass their ids (or use the ids given in the message). When no existing category fits, propose creating a sensible, reusable one (a general name such as "Christmas gifts", not a shop name) and, in the same answer, propose moving the lines into it; the person taps the cards in order.

When a message includes a statement that was just imported: say briefly what stands out (big or unusual spends, categories running above the 3-cycle average, fees, anything that looks doubled), then deal with the uncategorised lines: propose moving them (remember_payee true for regular payees) into the best existing category, or a new category as above. Group lines that belong together into one card. If they want something you can't propose (deleting, renaming, due days, accounts), tell them where to do it: budgets on the Budget tab, a transaction's category in Activity > Transactions, categories in Settings.`

const TOOLS: Anthropic.Tool[] = [
  {
    name: 'get_cycles',
    description: "List the person's pay cycles (newest first) and which one is current. Call this first when the question is about 'this cycle', 'last month' and similar.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'get_budget_sheet',
    description: "The budget sheet for one pay cycle: every category with its type, budget in force for that cycle, and actual amount (spent, or received for income). Fixed bills also show due day, whether they're marked paid, the amount paid (statement wins over a tick) and the 'If I pay less' setting.",
    input_schema: {
      type: 'object',
      properties: { cycle_key: { type: 'string', description: 'Cycle start date YYYY-MM-DD, from get_cycles' } },
      required: ['cycle_key'], additionalProperties: false,
    },
  },
  {
    name: 'totals_by_category',
    description: 'Net totals per category between two dates (inclusive), with transaction counts. Use for "how much did I spend on X over the last 3 months".',
    input_schema: {
      type: 'object',
      properties: {
        from_date: { type: 'string', description: 'YYYY-MM-DD' },
        to_date: { type: 'string', description: 'YYYY-MM-DD' },
      },
      required: ['from_date', 'to_date'], additionalProperties: false,
    },
  },
  {
    name: 'search_transactions',
    description: 'Find individual transactions. All filters are optional. Returns at most `limit` rows, newest first.',
    input_schema: {
      type: 'object',
      properties: {
        from_date: { type: 'string', description: 'YYYY-MM-DD' },
        to_date: { type: 'string', description: 'YYYY-MM-DD' },
        text: { type: 'string', description: 'Words in the description, e.g. a shop name' },
        category: { type: 'string', description: 'Category name (exact or partial)' },
        direction: { type: 'string', enum: ['in', 'out'] },
        min_amount: { type: 'number' },
        max_amount: { type: 'number' },
        limit: { type: 'integer', description: 'Up to 200, default 50' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'get_accounts',
    description: "The person's accounts (bank, savings, credit card, loan) with the latest known balance from their statements.",
    input_schema: { type: 'object', properties: {}, additionalProperties: false },
  },
  // Proposals: shown to the person as a card; nothing changes until they tap "Do it"
  {
    name: 'propose_create_category',
    description: 'Propose a new category. Budget is optional (per cycle, from the current cycle). You can propose moving transactions into it in the same answer.',
    input_schema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        type: { type: 'string', enum: ['fixed', 'predicted', 'unplanned', 'once_off', 'income', 'debt', 'transfer'] },
        budget: { type: 'number', description: 'Rand per cycle; omit for none' },
        icon: { type: 'string', description: 'One emoji' },
      },
      required: ['name', 'type'], additionalProperties: false,
    },
  },
  {
    name: 'propose_set_budget',
    description: "Propose a new budget for an existing category. It applies from the given cycle onwards (default: the current cycle); earlier cycles keep theirs.",
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Category name as in the budget sheet' },
        amount: { type: 'number', description: 'Rand per cycle' },
        from_cycle_key: { type: 'string', description: 'YYYY-MM-DD from the cycle list; the current or a later cycle' },
      },
      required: ['category', 'amount'], additionalProperties: false,
    },
  },
  {
    name: 'propose_recategorise',
    description: 'Propose moving transactions to another category. Get the ids from search_transactions. remember_payee also files future imports from the same payee(s) there.',
    input_schema: {
      type: 'object',
      properties: {
        transaction_ids: { type: 'array', items: { type: 'string' }, description: 'Up to 100' },
        category: { type: 'string', description: 'Existing category name' },
        remember_payee: { type: 'boolean' },
      },
      required: ['transaction_ids', 'category', 'remember_payee'], additionalProperties: false,
    },
  },
  {
    name: 'propose_add_expense',
    description: 'Propose adding a hand-entered expense (money out), e.g. cash spent. It is matched to the statement line later if one arrives.',
    input_schema: {
      type: 'object',
      properties: {
        amount: { type: 'number', description: 'Rand, positive' },
        category: { type: 'string', description: 'Existing category name; omit if unknown' },
        account: { type: 'string', description: 'Account name; omit for the default account' },
        date: { type: 'string', description: 'YYYY-MM-DD; omit for today' },
        note: { type: 'string' },
      },
      required: ['amount'], additionalProperties: false,
    },
  },
  {
    name: 'propose_mark_paid',
    description: 'Propose ticking a fixed bill as paid this cycle, at its budget or at a different amount.',
    input_schema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: 'Fixed bill (category) name' },
        amount: { type: 'number', description: 'Only if paid a different amount than budgeted' },
      },
      required: ['category'], additionalProperties: false,
    },
  },
]

// The whole streamed answer at once, for apps from before streaming
async function collect(res: Response) {
  const text = await res.text()
  let answer = '', cost_zar = 0
  for (const raw of text.split('\n\n')) {
    if (!raw.startsWith('data: ')) continue
    const event = JSON.parse(raw.slice(6))
    if (event.type === 'text') answer += event.delta
    if (event.type === 'done') cost_zar = event.cost_zar
    if (event.type === 'error') throw new UserError(event.error, 502)
  }
  return { answer: answer.trim() || "Claude didn't give an answer. Try again.", cost_zar }
}

// What the app shows while a tool runs
const TOOL_STATUS: Record<string, string> = {
  get_cycles: 'Looking at your cycles…',
  get_budget_sheet: 'Reading your budget…',
  totals_by_category: 'Adding up your spending…',
  search_transactions: 'Checking your transactions…',
  get_accounts: 'Checking your balances…',
}

// The answer is sent as it's written, as server-sent events:
//   {type:'status', text}  while a tool runs
//   {type:'text', delta}   words of the answer
//   {type:'action', action} a proposed change, shown as a card
//   {type:'done', cost_zar} | {type:'error', error}
// Problems found before anything is sent (no key, limit reached) come back
// as an ordinary JSON error instead.
async function askStream(admin: SupabaseClient, db: SupabaseClient, userId: string, history: unknown, deep = false) {
  if (!Array.isArray(history) || history.length === 0) throw new UserError('Ask a question first')
  const messages: Anthropic.Beta.BetaMessageParam[] = history.slice(-20).map((m: { role: string; content: unknown }) => ({
    role: m.role === 'assistant' ? 'assistant' : 'user',
    content: String(m.content ?? '').slice(0, 12000),   // room for an imported statement's details
  }))
  if (messages[0].role !== 'user') messages.shift()

  const { client, model } = await prepare(admin, userId)
  // Today's snapshot goes in with the question, so most answers need no tools
  const { cycles, snapshot } = await buildSnapshot(db, userId)
  const today = new Date().toISOString().slice(0, 10)
  const system = [
    { type: 'text' as const, text: ASK_SYSTEM, cache_control: { type: 'ephemeral' as const } },
    // Cached too, so follow-up questions in the same chat reuse it
    { type: 'text' as const, text: `Today is ${today}.\nSnapshot:\n${JSON.stringify(snapshot)}`, cache_control: { type: 'ephemeral' as const } },
  ]
  // Planning and advice get deeper thinking; quick facts stay fast
  const effort = deep || isPlanningQuestion(messages) ? 'high' : 'low'

  const proposedNames = new Set<string>()   // categories proposed earlier in this answer
  const enc = new TextEncoder()
  const body = new ReadableStream({
    async start(ctl) {
      const send = (event: unknown) => ctl.enqueue(enc.encode(`data: ${JSON.stringify(event)}\n\n`))
      let costUsd = 0
      try {
        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          if (round > 0) send({ type: 'text', delta: '\n\n' })
          const stream = client.beta.messages.stream({
            model, max_tokens: 16000, system, tools: TOOLS, messages,
            output_config: { effort },
            ...fallbackParams(model),
          } as unknown as Parameters<typeof client.beta.messages.stream>[0])
          if (round === 0 && effort === 'high') send({ type: 'status', text: 'Thinking it through…' })
          stream.on('text', (delta: string) => send({ type: 'text', delta }))
          const response = await stream.finalMessage()
          costUsd += await logUsage(admin, userId, 'ask', model, response.usage)

          if (response.stop_reason === 'refusal') {
            send({ type: 'text', delta: "Claude couldn't help with that question. Try asking it differently." })
            break
          }
          const toolUses = response.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use')
          if (response.stop_reason !== 'tool_use' || toolUses.length === 0) break

          const lookup = toolUses.find(t => !t.name.startsWith('propose_'))
          if (lookup) send({ type: 'status', text: TOOL_STATUS[lookup.name] ?? 'Looking that up…' })
          messages.push({ role: 'assistant', content: response.content })
          // New categories go first, so a move into one proposed in the same answer is accepted
          toolUses.sort((a, b) => Number(b.name === 'propose_create_category') - Number(a.name === 'propose_create_category'))
          const results = []
          for (const t of toolUses) results.push(await (async () => {
            try {
              if (t.name.startsWith('propose_')) {
                // Checked against the person's data, then shown as a card; nothing is saved here
                const action = await buildProposal(db, t.name, t.input as Record<string, unknown>, cycles, proposedNames)
                if (action.kind === 'create_category') proposedNames.add(String(action.name).toLowerCase())
                send({ type: 'action', action: { id: t.id, ...action } })
                return { type: 'tool_result' as const, tool_use_id: t.id, content: 'Shown to the person as a card with a "Do it" button. Nothing has changed yet.' }
              }
              return { type: 'tool_result' as const, tool_use_id: t.id, content: JSON.stringify(await runTool(db, userId, t.name, t.input as Record<string, unknown>)) }
            } catch (e) {
              return { type: 'tool_result' as const, tool_use_id: t.id, is_error: true, content: e instanceof Error ? e.message : String(e) }
            }
          })())
          messages.push({ role: 'user', content: results })
          if (round === MAX_TOOL_ROUNDS - 1) send({ type: 'text', delta: 'That took too many steps. Try a narrower question.' })
        }
        send({ type: 'done', cost_zar: costUsd * ZAR_PER_USD })
      } catch (e) {
        send({ type: 'error', error: friendlyError(e).message, cost_zar: costUsd * ZAR_PER_USD })
      } finally {
        ctl.close()
      }
    },
  })
  return new Response(body, { headers: { ...cors, 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' } })
}

// Questions about the future or what to do get deeper thinking
const PLANNING = /\b(plan|planning|should i|afford|save|saving|budget for|next (month|cycle|payday)|december|january|holiday|cut|reduce|trim|advice|advise|suggest|recommend|strategy|why|trend|compare|over the (last|past)|on track|behind|catch up|debt|pay off|emergency)\b/i
function isPlanningQuestion(messages: Anthropic.Beta.BetaMessageParam[]) {
  const last = [...messages].reverse().find(m => m.role === 'user')
  return typeof last?.content === 'string' && PLANNING.test(last.content)
}

// Everything Claude gets up front: today's cycle, how the last 3 cycles went,
// what's due before payday, what needs a look, and big recent spends.
async function buildSnapshot(db: SupabaseClient, userId: string) {
  const cycles = await getCycles(db, userId)
  const current = cycles.current_cycle_key as string | null
  const past = cycles.cycles.map(c => c.cycle_key as string).filter(k => current && k < current).slice(0, 3)
  const next = [...cycles.cycles].reverse().find(c => current && (c.cycle_key as string) > current)?.cycle_key as string | undefined
  const since = new Date(Date.now() - 35 * 864e5).toISOString().slice(0, 10)

  const [sheet, pastSheets, accounts, reviews, big] = await Promise.all([
    current ? getBudgetSheet(db, current) : null,
    Promise.all(past.map(k => getBudgetSheet(db, k))),
    getAccounts(db),
    db.from('cycle_transaction_splits').select('amount, note, source, transaction:cycle_transactions(transaction_date, description)').eq('needs_review', true).limit(10),
    db.from('cycle_transactions').select('transaction_date, description, amount, category:cycle_categories(name, type)')
      .eq('direction', 'out').gte('transaction_date', since).gte('amount', 500).order('amount', { ascending: false }).limit(15),
  ])

  // Each category's actual in the last 3 cycles, oldest first, next to this cycle
  const history: Record<string, unknown> = {}
  pastSheets.slice().reverse().forEach((s, i) => s.rows.forEach(r => {
    const h = (history[r.category as string] ??= { type: r.type, last_3_cycles: [0, 0, 0] }) as { last_3_cycles: number[] }
    h.last_3_cycles[i] = r.type === 'fixed' && 'paid' in r ? (r as { paid: number }).paid : r.actual
  }))
  Object.values(history).forEach(h => {
    const v = (h as { last_3_cycles: number[] }).last_3_cycles
    ;(h as Record<string, unknown>).average = Math.round(v.reduce((a, b) => a + b, 0) / Math.max(1, past.length))
  })

  // Fixed bills still unpaid whose due day falls before the next payday
  const dueBeforePayday = (sheet?.rows ?? [])
    .filter(r => r.type === 'fixed' && 'paid' in r && !(r as { paid: number }).paid && (r as { due_day?: number }).due_day && (r.budget ?? 0) > 0)
    .map(r => {
      const d = (r as { due_day: number }).due_day
      const start = new Date(current + 'T00:00:00Z')
      const due = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + (d >= start.getUTCDate() ? 0 : 1), d))
      return { bill: r.category, amount: r.budget, due: due.toISOString().slice(0, 10) }
    })
    .filter(b => !next || b.due < next)
    .sort((a, b) => a.due.localeCompare(b.due))

  const uncategorised = (sheet?.rows ?? []).find(r => r.category === 'Uncategorised')?.actual ?? 0
  const snapshot = {
    cycles: { ...cycles, next_payday: next ?? null },
    current_budget_sheet: sheet,
    last_3_cycles_by_category: { cycles: past.slice().reverse(), note: 'actual per cycle (spent; received for income; paid for fixed bills), oldest first', categories: history },
    fixed_bills_due_before_payday: dueBeforePayday,
    needs_a_look: {
      till_cash_to_sort: (reviews.data ?? []).map((s: Record<string, unknown>) => {
        const t = s.transaction as { transaction_date?: string; description?: string } | null
        return { date: t?.transaction_date, description: t?.description, cash_amount: num(s.amount) }
      }),
      uncategorised_this_cycle: uncategorised,
    },
    big_spends_last_35_days: (big.data ?? [])
      .filter((t: Record<string, unknown>) => (t.category as { type?: string } | null)?.type !== 'transfer')
      .slice(0, 8)
      .map((t: Record<string, unknown>) => ({ date: t.transaction_date, description: t.description, amount: num(t.amount), category: (t.category as { name?: string } | null)?.name ?? 'Uncategorised' })),
    accounts,
  }
  return { cycles, snapshot }
}

// ── Tools: read the person's own data (RLS applies) ────────────────────────
const isDate = (s: unknown) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s)
const num = (v: unknown) => Number(v ?? 0)

// Split lines (cycle_transaction_splits): each part counts in its own
// category, and the line keeps what's left. E.g. a R1 000 supermarket slip
// with R200 cash drawn at the till = R800 groceries + R200 cash.
type Line = Record<string, unknown> & { cycle_transaction_splits?: { category_id: string | null; amount: unknown }[] }
function expandSplits(lines: Line[]) {
  const out: Record<string, unknown>[] = []
  lines.forEach(t => {
    const parts = t.cycle_transaction_splits ?? []
    if (!parts.length) { out.push(t); return }
    const rest = num(t.amount) - parts.reduce((s, p) => s + num(p.amount), 0)
    if (rest > 0.005) out.push({ ...t, amount: rest })
    parts.forEach(p => out.push({ ...t, category_id: p.category_id, amount: num(p.amount) }))
  })
  return out
}

async function runTool(db: SupabaseClient, userId: string, name: string, input: Record<string, unknown>) {
  switch (name) {
    case 'get_cycles':          return getCycles(db, userId)
    case 'get_budget_sheet':    return getBudgetSheet(db, input.cycle_key)
    case 'totals_by_category':  return totalsByCategory(db, input.from_date, input.to_date)
    case 'search_transactions': return searchTransactions(db, input)
    case 'get_accounts':        return getAccounts(db)
    default: throw new Error(`Unknown tool ${name}`)
  }
}

// All rows of a query, a page at a time (the API returns at most 1 000 per request)
async function allRows<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: unknown }>) {
  const out: T[] = []
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999)
    if (error) throw error
    out.push(...(data ?? []))
    if (!data || data.length < 1000) return out
  }
}

async function getCycles(db: SupabaseClient, userId: string) {
  const today = new Date().toISOString().slice(0, 10)
  const [{ data: current }, { data: paydays }] = await Promise.all([
    db.rpc('cycle_key_for', { p_user_id: userId, p_date: today }),
    db.from('cycle_paydays').select('pay_date, is_expected').order('pay_date', { ascending: false }).limit(24),
  ])
  const list = paydays ?? []
  return {
    current_cycle_key: current,
    cycles: list.map((p, i) => ({
      cycle_key: p.pay_date, ends: i === 0 ? null : dayBefore(list[i - 1].pay_date as string),
      ...(p.is_expected ? { expected_payday: true } : {}),
    })),
  }
}
const dayBefore = (d: string) => { const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() - 1); return t.toISOString().slice(0, 10) }

async function getBudgetSheet(db: SupabaseClient, cycleKey: unknown) {
  if (!isDate(cycleKey)) throw new Error('cycle_key must be YYYY-MM-DD')
  const [cats, budgets, txs, ticks] = await Promise.all([
    allRows<Record<string, unknown>>((a, b) => db.from('cycle_categories').select('id, name, type, is_active, due_day, budget_amount, shortfall_mode').order('id').range(a, b)),
    allRows<Record<string, unknown>>((a, b) => db.from('cycle_category_budgets').select('category_id, effective_from, amount').lte('effective_from', cycleKey).order('id').range(a, b)),
    allRows<Line>((a, b) => db.from('cycle_transactions').select('category_id, direction, amount, cycle_transaction_splits(category_id, amount)').eq('cycle_key', cycleKey).order('id').range(a, b)).then(expandSplits),
    db.from('cycle_fixed_paid').select('category_id, amount').eq('cycle_key', cycleKey),
  ])
  // Budget in force: the latest change on or before this cycle
  const budgetOf = new Map<string, { from: string; amount: number }>()
  budgets.forEach(b => {
    const cur = budgetOf.get(b.category_id as string)
    if (!cur || (b.effective_from as string) > cur.from) budgetOf.set(b.category_id as string, { from: b.effective_from as string, amount: num(b.amount) })
  })
  const actual = new Map<string, number>()
  const typeOf = new Map(cats.map(c => [c.id as string, c.type as string]))
  txs.forEach(t => {
    const id = (t.category_id as string) ?? 'none'
    const isIncome = typeOf.get(id) === 'income'
    const signed = (t.direction === 'in') === isIncome ? num(t.amount) : -num(t.amount)
    actual.set(id, (actual.get(id) ?? 0) + signed)
  })
  // Ticked fixed bills: amount typed in, or null = paid at the budget
  const ticked = new Map((ticks.data ?? []).map(t => [t.category_id as string, t.amount == null ? null : num(t.amount)]))
  // Paid for a fixed bill: the statement wins; until it shows the bill, a tick counts as its amount or the budget
  const paidOf = (id: string, budget: number | null) => {
    const onStatement = actual.get(id) ?? 0
    if (onStatement > 0.5) return Math.round(onStatement * 100) / 100
    if (!ticked.has(id)) return 0
    return ticked.get(id) ?? budget ?? 0
  }
  const rows = cats
    .filter(c => c.is_active || actual.has(c.id as string))
    .map(c => ({
      category: c.name, type: c.type,
      budget: budgetOf.get(c.id as string)?.amount ?? null,
      actual: Math.round((actual.get(c.id as string) ?? 0) * 100) / 100,
      ...(c.type === 'fixed' ? {
        due_day: c.due_day, marked_paid: ticked.has(c.id as string),
        paid: paidOf(c.id as string, budgetOf.get(c.id as string)?.amount ?? null),
        if_i_pay_less: c.shortfall_mode === 'catch_up' ? 'catch_up' : 'just_a_difference',
      } : {}),
    }))
  if (actual.has('none')) rows.push({ category: 'Uncategorised', type: 'unplanned', budget: null, actual: Math.round(actual.get('none')! * 100) / 100 })
  return { cycle_key: cycleKey, note: 'actual = spent (net of refunds); for income = received. budget null = no budget set for that cycle. Fixed bills: paid = statement amount when on the statement, else the ticked amount (or the budget when ticked without one); if_i_pay_less catch_up = a shortfall is owed and adds up, just_a_difference = no carry-over.', rows }
}

async function totalsByCategory(db: SupabaseClient, from: unknown, to: unknown) {
  if (!isDate(from) || !isDate(to)) throw new Error('Dates must be YYYY-MM-DD')
  const [cats, txs] = await Promise.all([
    allRows<Record<string, unknown>>((a, b) => db.from('cycle_categories').select('id, name, type').order('id').range(a, b)),
    allRows<Line>((a, b) => db.from('cycle_transactions').select('category_id, direction, amount, cycle_transaction_splits(category_id, amount)')
      .gte('transaction_date', from).lte('transaction_date', to).order('id').range(a, b)).then(expandSplits),
  ])
  const byId = new Map(cats.map(c => [c.id as string, c]))
  const totals = new Map<string, { category: string; type: string; money_out: number; money_in: number; count: number }>()
  txs.forEach(t => {
    const c = byId.get(t.category_id as string)
    const key = (c?.name as string) ?? 'Uncategorised'
    const row = totals.get(key) ?? { category: key, type: (c?.type as string) ?? 'unplanned', money_out: 0, money_in: 0, count: 0 }
    if (t.direction === 'in') row.money_in += num(t.amount); else row.money_out += num(t.amount)
    row.count++
    totals.set(key, row)
  })
  const r2 = (n: number) => Math.round(n * 100) / 100
  return {
    from, to,
    rows: [...totals.values()].map(r => ({ ...r, money_out: r2(r.money_out), money_in: r2(r.money_in) }))
      .sort((a, b) => b.money_out - a.money_out),
  }
}

async function searchTransactions(db: SupabaseClient, f: Record<string, unknown>) {
  const limit = Math.min(Math.max(Number(f.limit ?? 50), 1), 200)
  let q = db.from('cycle_transactions')
    .select('id, transaction_date, description, amount, direction, account, notes, category:cycle_categories(name, type)')
    .order('transaction_date', { ascending: false }).order('id', { ascending: false }).limit(limit)
  if (isDate(f.from_date)) q = q.gte('transaction_date', f.from_date)
  if (isDate(f.to_date)) q = q.lte('transaction_date', f.to_date)
  if (f.text) q = q.ilike('description', `%${String(f.text).replace(/[%_]/g, '')}%`)
  if (f.direction === 'in' || f.direction === 'out') q = q.eq('direction', f.direction)
  if (f.min_amount != null) q = q.gte('amount', Number(f.min_amount))
  if (f.max_amount != null) q = q.lte('amount', Number(f.max_amount))
  if (f.category) {
    const { data: cats } = await db.from('cycle_categories').select('id').ilike('name', `%${String(f.category).replace(/[%_]/g, '')}%`)
    const ids = (cats ?? []).map(c => c.id)
    if (!ids.length) return { rows: [], note: `No category matches "${f.category}"` }
    q = q.in('category_id', ids)
  }
  const { data, error } = await q
  if (error) throw error
  return {
    rows: (data ?? []).map((t: Record<string, unknown>) => ({
      id: t.id, date: t.transaction_date, description: t.description, amount: num(t.amount), direction: t.direction,
      account: t.account, category: (t.category as { name?: string } | null)?.name ?? 'Uncategorised', notes: t.notes || undefined,
    })),
    note: (data ?? []).length === limit ? `Showing the newest ${limit}; narrow the search for more.` : undefined,
  }
}

async function getAccounts(db: SupabaseClient) {
  const { data: accounts, error } = await db.from('cycle_accounts').select('id, name, bank, kind')
  if (error) throw error
  const rows = await Promise.all((accounts ?? []).map(async a => {
    const { data } = await db.from('cycle_transactions').select('transaction_date, balance')
      .eq('account_id', a.id).not('balance', 'is', null)
      .order('transaction_date', { ascending: false }).order('id', { ascending: false }).limit(1)
    return { name: a.name, bank: a.bank, kind: a.kind, latest_balance: data?.[0] ? num(data[0].balance) : null, as_of: data?.[0]?.transaction_date ?? null }
  }))
  return { accounts: rows, note: 'Credit card and loan balances are negative when money is owed.' }
}

// ── Proposals: checked here, shown as cards, carried out by the app ─────────
// Nothing is written here. The app does the change (with the person's own
// access) only when they tap "Do it". An error goes back to Claude so it can
// put the proposal right.
type Cycles = { current_cycle_key: unknown; cycles: { cycle_key: unknown }[] }

async function findCategory(db: SupabaseClient, name: unknown) {
  const wanted = String(name ?? '').trim().toLowerCase()
  if (!wanted) throw new Error('Say which category')
  const { data } = await db.from('cycle_categories').select('id, name, type, budget_amount, is_active')
  const cats = data ?? []
  const exact = cats.filter(c => c.name.toLowerCase() === wanted)
  const loose = cats.filter(c => c.is_active && c.name.toLowerCase().includes(wanted))
  const hit = exact.find(c => c.is_active) ?? exact[0] ?? (loose.length === 1 ? loose[0] : null)
  if (!hit) throw new Error(loose.length > 1
    ? `"${name}" matches ${loose.map(c => c.name).join(', ')}; use the exact name`
    : `There's no category called "${name}". Propose creating it first if that's what they want.`)
  return hit
}

async function buildProposal(db: SupabaseClient, tool: string, input: Record<string, unknown>, cycles: Cycles, proposedNames = new Set<string>()) {
  const current = String(cycles.current_cycle_key ?? '')
  const amountOf = (v: unknown) => {
    const n = Math.round(Number(v) * 100) / 100
    if (!(n > 0)) throw new Error('The amount must be more than R0')
    return n
  }

  switch (tool) {
    case 'propose_create_category': {
      const name = String(input.name ?? '').trim()
      if (!name) throw new Error('The category needs a name')
      const { data } = await db.from('cycle_categories').select('name, is_active').ilike('name', name)
      if (data?.length) throw new Error(data[0].is_active
        ? `"${data[0].name}" already exists`
        : `"${data[0].name}" exists but was removed; they can restore it in Settings → Categories → Removed`)
      return {
        kind: 'create_category', name, type: input.type,
        budget: input.budget != null ? amountOf(input.budget) : null,
        icon: typeof input.icon === 'string' && input.icon.trim() ? input.icon.trim().slice(0, 4) : null,
      }
    }

    case 'propose_set_budget': {
      const cat = await findCategory(db, input.category)
      const from = isDate(input.from_cycle_key) ? String(input.from_cycle_key) : current
      if (from < current) throw new Error('Budgets can only change from the current cycle onwards')
      if (!cycles.cycles.some(c => c.cycle_key === from) && from !== current) throw new Error(`${from} isn't one of their cycles; use a cycle_key from the list`)
      const { data: hist } = await db.from('cycle_category_budgets').select('amount, effective_from')
        .eq('category_id', cat.id).lte('effective_from', from).order('effective_from', { ascending: false }).limit(1)
      const was = hist?.[0] ? num(hist[0].amount) : cat.budget_amount != null ? num(cat.budget_amount) : null
      return { kind: 'set_budget', category_id: cat.id, category: cat.name, from_cycle_key: from, was, amount: amountOf(input.amount) }
    }

    case 'propose_recategorise': {
      // A category proposed earlier in this answer doesn't exist yet: the app
      // looks it up by name when the card is tapped (after the new-category card)
      const wanted = String(input.category ?? '').trim()
      const cat = proposedNames.has(wanted.toLowerCase())
        ? { id: null, name: wanted }
        : await findCategory(db, input.category)
      const ids = (Array.isArray(input.transaction_ids) ? input.transaction_ids : []).map(String).slice(0, 100)
      if (!ids.length) throw new Error('Find the transactions with search_transactions and pass their ids')
      const { data, error } = await db.from('cycle_transactions')
        .select('id, transaction_date, description, amount, direction, category:cycle_categories(name)').in('id', ids)
      if (error) throw error
      const lines = (data ?? []).map((t: Record<string, unknown>) => ({
        id: t.id, date: t.transaction_date, description: t.description, amount: num(t.amount), direction: t.direction,
        from: (t.category as { name?: string } | null)?.name ?? 'Uncategorised',
      })).filter(t => t.from !== cat.name)
      if (!lines.length) throw new Error(`Those transactions are already in ${cat.name}, or the ids weren't found`)
      return { kind: 'recategorise', category_id: cat.id, category: cat.name, remember_payee: input.remember_payee === true, lines }
    }

    case 'propose_add_expense': {
      const cat = input.category ? await findCategory(db, input.category) : null
      const { data: accs } = await db.from('cycle_accounts').select('name, is_default, is_active').order('sort_order')
      const live = (accs ?? []).filter(a => a.is_active !== false)
      const account = input.account
        ? live.find(a => a.name.toLowerCase() === String(input.account).toLowerCase())?.name
        : (live.find(a => a.is_default) ?? live[0])?.name
      if (!account) throw new Error(`There's no account called "${input.account}". Their accounts: ${live.map(a => a.name).join(', ')}`)
      const date = isDate(input.date) ? String(input.date) : new Date().toISOString().slice(0, 10)
      return {
        kind: 'add_expense', amount: amountOf(input.amount), category_id: cat?.id ?? null, category: cat?.name ?? null,
        account, date, note: typeof input.note === 'string' ? input.note.trim().slice(0, 200) : null,
      }
    }

    case 'propose_mark_paid': {
      const cat = await findCategory(db, input.category)
      if (cat.type !== 'fixed') throw new Error(`${cat.name} isn't a fixed bill; only fixed bills can be marked paid`)
      const { data: hist } = await db.from('cycle_category_budgets').select('amount')
        .eq('category_id', cat.id).lte('effective_from', current).order('effective_from', { ascending: false }).limit(1)
      const budget = hist?.[0] ? num(hist[0].amount) : num(cat.budget_amount)
      const amount = input.amount != null ? amountOf(input.amount) : null
      return { kind: 'mark_paid', category_id: cat.id, category: cat.name, budget, amount: amount === budget ? null : amount, cycle_key: current }
    }

    default: throw new Error(`Unknown proposal ${tool}`)
  }
}

// ── Statement: any bank, from the PDF's text ───────────────────────────────
const STATEMENT_SYSTEM = `You read South African bank statements. You get the text of a statement PDF, one printed row per line, with " | " between pieces of text that sit apart on the page.
Return every transaction row in the order printed, plus the statement details.
Rules:
- Copy descriptions as printed (join wrapped description lines with a space). Don't invent or merge transactions.
- money_in and money_out are positive numbers (0 when empty). A fee charged on the same row as a transaction goes in fee, not money_out.
- balance is the running balance printed on that row, signed as printed (a trailing "Cr"/"Dr" or "-" means the sign: Dr or minus = negative); null when the row has no balance.
- Dates as YYYY-MM-DD. If the year isn't on the row, take it from the statement period.
- opening_balance / closing_balance as printed on the statement (signed the same way), null if not shown.
- Skip headings, totals, page footers, interest-rate notices and rows that move no money.
- account_number: digits only. kind: bank, credit_card or savings.`

const STATEMENT_SCHEMA = {
  type: 'object',
  properties: {
    bank: { type: 'string' },
    account_number: { type: 'string' },
    kind: { type: 'string', enum: ['bank', 'credit_card', 'savings'] },
    opening_balance: { type: ['number', 'null'] },
    closing_balance: { type: ['number', 'null'] },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          date: { type: 'string' },
          description: { type: 'string' },
          money_in: { type: 'number' },
          money_out: { type: 'number' },
          fee: { type: 'number' },
          balance: { type: ['number', 'null'] },
        },
        required: ['date', 'description', 'money_in', 'money_out', 'fee', 'balance'],
        additionalProperties: false,
      },
    },
  },
  required: ['bank', 'account_number', 'kind', 'opening_balance', 'closing_balance', 'lines'],
  additionalProperties: false,
}

async function readStatement(admin: SupabaseClient, userId: string, text: unknown, fileName: unknown) {
  const t = String(text ?? '')
  if (t.trim().length < 50) throw new UserError("This PDF has no readable text (it may be a scanned image).")
  if (t.length > 400_000) throw new UserError('This statement is too long. Import a shorter period.')
  const { client, model } = await prepare(admin, userId)

  const stream = client.beta.messages.stream({
    model, max_tokens: 64000,
    system: STATEMENT_SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: STATEMENT_SCHEMA } },
    messages: [{ role: 'user', content: `File: ${String(fileName ?? 'statement.pdf')}\n\n${t}` }],
    ...fallbackParams(model),
  } as unknown as Parameters<typeof client.beta.messages.stream>[0])
  const message = await stream.finalMessage()
  const costUsd = await logUsage(admin, userId, 'statement', model, message.usage)

  if (message.stop_reason === 'refusal') throw new UserError("Claude couldn't read this statement.")
  if (message.stop_reason === 'max_tokens') throw new UserError('This statement has too many lines to read at once. Import a shorter period.')
  const out = message.content.filter(b => b.type === 'text').map(b => (b as Anthropic.Beta.BetaTextBlock).text).join('')
  try {
    return { statement: JSON.parse(out), cost_zar: costUsd * ZAR_PER_USD }
  } catch {
    throw new UserError("Claude's reading of this statement was incomplete. Try again.")
  }
}

// ── Receipt: a photo of a till slip ────────────────────────────────────────
const RECEIPT_SYSTEM = `You read photos of South African till slips and receipts for a personal budget app.
Read the slip, then share its total across the person's budget categories.
Rules:
- total is what was paid in Rand, including any cash drawn at the till (cashback), so it matches what left the bank account. 0 if you can't read a total.
- cashback is the cash drawn at the till (0 if none). It is not part of what was bought.
- items: every line with a price, names cleaned up to plain words (Title Case, no codes), amounts after any discount on the slip. Skip subtotals, VAT, tender, change and loyalty lines.
- parts: the total split across categories, using only the category names given. Use as few parts as make sense: one part for the whole slip unless some lines clearly belong elsewhere (for example toiletries or cleaning items on a grocery slip, airtime, alcohol, sweets that come out of pocket money). Put any cashback in its own part (the category for cash, if there is one) with is_cashback true. The parts must add up exactly to total. Give each part a few words saying what's in it.
- If the person says how to split it, do exactly that and put the rest in the category that fits the slip best.
- date as YYYY-MM-DD (null if not printed). card_last4: the last 4 digits of the card if printed, else null. paid_by: card, cash or unknown.
- store: the shop's name as people say it (for example "Pick n Pay", "Woolworths"), not the legal entity.
- not_a_receipt: true if the photo isn't a receipt or can't be read; then leave the rest empty.`

function receiptSchema(names: string[]) {
  return {
    type: 'object',
    properties: {
      not_a_receipt: { type: 'boolean' },
      store: { type: ['string', 'null'] },
      date: { type: ['string', 'null'] },
      total: { type: 'number' },
      cashback: { type: 'number' },
      paid_by: { type: 'string', enum: ['card', 'cash', 'unknown'] },
      card_last4: { type: ['string', 'null'] },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { name: { type: 'string' }, amount: { type: 'number' } },
          required: ['name', 'amount'], additionalProperties: false,
        },
      },
      parts: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            category: names.length ? { type: 'string', enum: names } : { type: 'string' },
            amount: { type: 'number' },
            what: { type: 'string' },
            is_cashback: { type: 'boolean' },
          },
          required: ['category', 'amount', 'what', 'is_cashback'], additionalProperties: false,
        },
      },
    },
    required: ['not_a_receipt', 'store', 'date', 'total', 'cashback', 'paid_by', 'card_last4', 'items', 'parts'],
    additionalProperties: false,
  }
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif']

async function readReceipt(admin: SupabaseClient, db: SupabaseClient, userId: string, image: unknown, mediaType: unknown, hint: unknown) {
  const data = String(image ?? '')
  const type = String(mediaType ?? 'image/jpeg')
  if (data.length < 100) throw new UserError('No photo came through. Try again.')
  if (data.length > 7_000_000) throw new UserError('This photo is too large. Try a smaller one.')
  if (!IMAGE_TYPES.includes(type)) throw new UserError('Use a JPEG or PNG photo of the receipt.')
  const { client, model } = await prepare(admin, userId)

  const { data: cats, error } = await db.from('cycle_categories').select('name, type').eq('is_active', true).order('name')
  if (error) throw error
  const names = [...new Set((cats ?? []).map(c => c.name as string))]
  const list = (cats ?? []).map(c => `- ${c.name} (${c.type})`).join('\n')
  const h = String(hint ?? '').trim().slice(0, 300)

  const message = await client.beta.messages.create({
    model, max_tokens: 8000,
    system: RECEIPT_SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: receiptSchema(names) } },
    messages: [{
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: type, data } },
        { type: 'text', text: `Today is ${new Date().toISOString().slice(0, 10)}.\nTheir categories:\n${list || '(none yet)'}${h ? `\n\nHow they want it split: ${h}` : ''}` },
      ],
    }],
    ...fallbackParams(model),
  } as unknown as Parameters<typeof client.beta.messages.create>[0]) as Anthropic.Beta.BetaMessage
  const costUsd = await logUsage(admin, userId, 'receipt', model, message.usage)

  if (message.stop_reason === 'refusal') throw new UserError("Claude couldn't read this receipt.")
  const out = message.content.filter(b => b.type === 'text').map(b => (b as Anthropic.Beta.BetaTextBlock).text).join('')
  let receipt
  try { receipt = JSON.parse(out) } catch { throw new UserError("Claude's reading of this receipt was incomplete. Try again.") }
  if (receipt.not_a_receipt) throw new UserError("That doesn't look like a receipt Claude can read. Try a clearer, flatter photo.")
  return { receipt, cost_zar: costUsd * ZAR_PER_USD }
}

// ── Categorise: suggestions for the lines an import couldn't place ─────────
const CATEGORISE_SYSTEM = `You file South African bank statement lines into a person's budget categories.
Each item is one payee from a statement being imported (with how many lines and the total). For each, pick the best existing category.
Rules:
- Prefer an existing category whenever one reasonably fits. Use the exact name as given.
- Only when nothing fits, suggest a new category: a general, reusable name (for example "Christmas gifts", "Medical", "Car maintenance"), never a shop or person's name, and as few new categories as possible (several payees can share one). Give it a type and one emoji.
  Types: predicted (regular everyday spending), unplanned (irregular spending), fixed (a regular bill or debit order), once_off (a big one-time item), income (money received), transfer (between the person's own accounts), debt (loans received or repaid).
- Money moving between the person's own accounts (transfers to a credit card, savings, another of their banks) goes in the transfer category if they have one.
- Money in: income categories (salary, refunds) or transfer. Money out: never an income category.
- If you can't tell what a payee is (a bare reference, a person's name with no clue), set category to "" so the person decides.
- sure: false when it's a reasonable guess rather than clear.`

const CATEGORISE_SCHEMA = {
  type: 'object',
  properties: {
    new_categories: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          type: { type: 'string', enum: ['predicted', 'unplanned', 'fixed', 'once_off', 'income', 'transfer', 'debt'] },
          icon: { type: 'string' },
        },
        required: ['name', 'type', 'icon'], additionalProperties: false,
      },
    },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        properties: { key: { type: 'string' }, category: { type: 'string' }, sure: { type: 'boolean' } },
        required: ['key', 'category', 'sure'], additionalProperties: false,
      },
    },
  },
  required: ['new_categories', 'lines'],
  additionalProperties: false,
}

async function suggestCategories(admin: SupabaseClient, db: SupabaseClient, userId: string, input: unknown) {
  const items = (Array.isArray(input) ? input : []).slice(0, 200).map((l: Record<string, unknown>) => ({
    key: String(l.key ?? '').slice(0, 80),
    description: String(l.description ?? '').slice(0, 160),
    direction: l.direction === 'in' ? 'in' : 'out',
    count: Number(l.count ?? 1), total: Math.round(Number(l.total ?? 0) * 100) / 100,
    ...(l.bank_category ? { bank_category: String(l.bank_category).slice(0, 60) } : {}),
  })).filter(l => l.key)
  if (!items.length) throw new UserError('There are no lines to suggest categories for.')
  const { client, model } = await prepare(admin, userId)

  const { data: cats, error } = await db.from('cycle_categories').select('name, type').eq('is_active', true).order('name')
  if (error) throw error
  const existing = new Map((cats ?? []).map(c => [String(c.name).toLowerCase(), c.name as string]))

  const message = await client.beta.messages.create({
    model, max_tokens: 16000,
    system: CATEGORISE_SYSTEM,
    output_config: { effort: 'low', format: { type: 'json_schema', schema: CATEGORISE_SCHEMA } },
    messages: [{ role: 'user', content: `Their categories:\n${(cats ?? []).map(c => `- ${c.name} (${c.type})`).join('\n')}\n\nPayees to file:\n${JSON.stringify(items)}` }],
    ...fallbackParams(model),
  } as unknown as Parameters<typeof client.beta.messages.create>[0]) as Anthropic.Beta.BetaMessage
  const costUsd = await logUsage(admin, userId, 'statement', model, message.usage)   // part of importing a statement

  if (message.stop_reason === 'refusal') throw new UserError("Claude couldn't suggest categories for these lines.")
  const out = message.content.filter(b => b.type === 'text').map(b => (b as Anthropic.Beta.BetaTextBlock).text).join('')
  let result: { new_categories: { name: string; type: string; icon: string }[]; lines: { key: string; category: string; sure: boolean }[] }
  try { result = JSON.parse(out) } catch { throw new UserError("Claude's suggestions were incomplete. Try again.") }

  // Keep only what can be used: an existing category, or a new one that isn't really an existing one
  const fresh = new Map<string, { name: string; type: string; icon: string }>()
  for (const c of result.new_categories ?? []) {
    const name = String(c.name ?? '').trim().slice(0, 40)
    if (name && !existing.has(name.toLowerCase())) fresh.set(name.toLowerCase(), { name, type: c.type, icon: String(c.icon ?? '').slice(0, 4) })
  }
  const keys = new Set(items.map(i => i.key))
  const lines = (result.lines ?? []).filter(l => keys.has(l.key)).map(l => {
    const k = String(l.category ?? '').trim().toLowerCase()
    if (existing.has(k)) return { key: l.key, category: existing.get(k)!, is_new: false, sure: l.sure }
    if (fresh.has(k)) return { key: l.key, category: fresh.get(k)!.name, is_new: true, sure: l.sure }
    return null
  }).filter(Boolean) as { key: string; category: string; is_new: boolean; sure: boolean }[]
  const used = new Set(lines.filter(l => l.is_new).map(l => l.category.toLowerCase()))
  return {
    new_categories: [...fresh.values()].filter(c => used.has(c.name.toLowerCase())),
    lines,
    cost_zar: costUsd * ZAR_PER_USD,
  }
}

/* dsh-predict-probe: mounts OpenAI `prediction` (the c segment) onto DSH's
 * 'llm/stream' hook. wiring = inject into options; source = session-last-reply
 * (the reply this plugin streamed for the previous identical message set: the
 * expected text on retry/steering), last-assistant (control arm), or
 * prompt-reference (a non-redundant <ref>...</ref> block the user put in the
 * prompt — the shape that actually buys speed); fallback = shim.mjs. One JSONL
 * ledger line per request, timings when the stream shows them.
 *
 * Transport: pi-ai's buildParams is a whitelist and the dsh-llm-pi-ai adapter
 * rebuilds streamSimple options from profileOptions only, so neither forwards
 * options.prediction, and DSH exposes no body-level hook past buildParams. The
 * plugin therefore carries `prediction` by wrapping globalThis.fetch (see
 * installPredictionFetch below) — fully self-contained, no edit to pi-ai/DSH core. */
import fs from 'node:fs'
import path from 'node:path'

export const name = 'dsh-predict-probe'
export const inject = ['llm']

const DEFAULTS = { enabled: true, source: 'session-last-reply', maxChars: 8192, engineUrl: 'http://127.0.0.1:8099', refOpen: '<ref>', refClose: '</ref>' }

// ---- self-contained prediction transport ------------------------------------
// The OpenAI SDK builds its client per request and reads globalThis.fetch fresh
// each time (client.js:149 `this.fetch = options.fetch ?? Shims.getDefaultFetch()`;
// pi-ai passes no custom fetch), so ONE global wrapper is both identity-proof
// (no two-copies-of-openai problem) and timing-proof. State lives on globalThis so
// a cache-busting plugin reload reuses the same slot instead of stacking wrappers.
const TP = (globalThis.__dshPredictProbe ??= { pending: null, wrapped: false })

function installPredictionFetch() {
  if (TP.wrapped || typeof globalThis.fetch !== 'function') return
  TP.wrapped = true
  const origFetch = globalThis.fetch
  globalThis.fetch = function (input, init) {
    try {
      const body = init && init.body
      // Only chat-completions bodies carry `messages`; the plugin's own /metrics
      // probe (no body) and any other fetch pass through untouched.
      if (TP.pending && typeof body === 'string' && body.includes('"messages"')) {
        const parsed = JSON.parse(body)
        if (parsed && !parsed.prediction) {
          init = { ...init, body: JSON.stringify({ ...parsed, prediction: TP.pending }) }
          try { fs.appendFileSync('E:/software/dsh-predict-probe/inject.log', JSON.stringify({ ts: Date.now(), predChars: (TP.pending.content || '').length }) + '\n') } catch {}
        }
      }
    } catch {
      /* non-JSON body or parse hiccup: send it unchanged */
    }
    return origFetch.call(this, input, init)
  }
}

export function textOf(msg) {
  if (!msg) return ''
  const c = msg.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) {
    let s = ''
    for (const p of c) if (p && p.type === 'text' && typeof p.text === 'string') s += (s ? '\n' : '') + p.text
    return s
  }
  return ''
}

export function hashMessages(msgs) {
  let h = 5381
  const parts = []
  for (const m of msgs || []) {
    const t = textOf(m)
    parts.push((m && m.role) || '?', t.length)
    for (let i = 0; i < t.length; i++) h = ((h * 33) ^ t.charCodeAt(i)) >>> 0
  }
  h = ((h * 33) ^ parts.join('|').length) >>> 0
  return h.toString(36)
}

export function resolvePrediction(messages, cfg = { maxChars: 8192 }) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'assistant') {
      const t = textOf(m).trim()
      if (t) return { text: t.slice(0, cfg.maxChars), src: 'last-assistant' }
    }
  }
  return null
}

// Non-redundant prediction source: an explicit reference block the USER put in the
// prompt (default markers <ref>...</ref>). Unlike last-assistant — which just
// duplicates a message already sitting in the history, so the e2e probe showed it
// adds nothing (and can even hurt when the text appears twice) — this carries
// material the drafter has NOT seen: the fresh-task + reference shape measured
// +11.6pp acceptance / +30% pred/s (5/6 reps). Falls back to last-assistant when
// the prompt carries no marker.
export function resolvePromptReference(messages, cfg = { maxChars: 8192, refOpen: '<ref>', refClose: '</ref>' }) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m && m.role === 'user') {
      const t = textOf(m)
      const o = t.indexOf(cfg.refOpen)
      if (o < 0) return null
      const c = t.indexOf(cfg.refClose, o + cfg.refOpen.length)
      if (c < 0) return null
      const inner = t.slice(o + cfg.refOpen.length, c).trim()
      return inner ? { text: inner.slice(0, cfg.maxChars), src: 'prompt-reference' } : null
    }
  }
  return null
}

function chunkDeltaText(c) {
  if (!c) return ''
  if (typeof c.text === 'string') return c.text
  const d = c.delta && (c.delta.content ?? c.delta.text)
  if (typeof d === 'string') return d
  const ch = Array.isArray(c.choices) ? c.choices[0] : null
  const dd = ch && ch.delta && ch.delta.content
  return typeof dd === 'string' ? dd : ''
}

function extractTimings(c) {
  const cand = (c && (c.timings || (c.usage && c.usage.timings))) || (c && c.usage) || null
  if (!cand) return null
  const out = {}
  for (const k of ['draft_n', 'draft_n_accepted', 'draft_steps', 'decode_n', 'predicted_n', 'predicted_ms', 'predicted_per_second', 'ttft_ms', 'total_ms', 'prompt_n', 'cache_n']) {
    if (typeof cand[k] === 'number') out[k] = cand[k]
  }
  return Object.keys(out).length ? out : null
}

export function apply(ctx, config = {}) {
  const cfg = { ...DEFAULTS, ...config }
  installPredictionFetch()
  const ledgerPath = cfg.ledgerPath || path.join(import.meta.dirname, 'ledger.jsonl')
  const prior = new Map()
  // Per-request draft counters: /metrics carries process-level draft_tokens_total /
  // draft_accepted_total (the OAI timings do not); delta across one request = its acceptance.
  // Concurrent requests interleave and pollute the delta; the A/B protocol runs single-stream.
  async function draftDelta() {
    try {
      const t = await (await fetch(cfg.engineUrl + '/metrics')).text()
      const g = (name) => {
        const m = t.match(new RegExp(name + '\\{[^}]*\\}\\s+(\\d+)'))
        return m ? Number(m[1]) : null
      }
      return { proposed: g('radiance:draft_tokens_total'), accepted: g('radiance:draft_accepted_total') }
    } catch {
      return null
    }
  }
  // llm/stream 瀑布是**同步**契约：监听器必须直接返回 AsyncIterable。
  // 一旦把函数标成 async，返回值就变成 Promise；下游拿 [Symbol.asyncIterator]
  // 会立刻抛 `iter[Symbol.asyncIterator] is not a function` / `stream is not async iterable`。
  // 故此处不能 async，所有 await 都挪进 generator 体内。
  ctx.on('llm/stream', (options, next) => {
    const msgs = (options && options.messages) || []
    const key = hashMessages(msgs)
    let pred = null
    let src = 'none'
    if (cfg.enabled && cfg.source !== 'off') {
      let r = null
      if (cfg.source === 'prompt-reference') {
        // non-redundant first: a reference block the user put in the prompt; fall
        // back to last-assistant when the prompt carries no marker.
        r = resolvePromptReference(msgs, cfg) || resolvePrediction(msgs, cfg)
      } else if (cfg.source === 'last-assistant') {
        r = resolvePrediction(msgs, cfg)
      } else {
        const t = prior.get(key)
        if (t) r = { text: t.slice(0, cfg.maxChars), src: 'session-last-reply' }
      }
      if (r) {
        pred = r.text
        src = r.src
      }
    }
    // 请求对象可能已被 loop deepFreeze（README：监听器只读）；写入失败绝不能让本次运行挂掉，
    // 记 src='frozen' 由账本暴露，此时该走 shim 后备。
    let injected = false
    // The fetch wrapper (installPredictionFetch) is the ACTIVE carrier; options.prediction
    // is kept too so a future pi-ai that forwards it needs no plugin change. Single-stream
    // A/B: a no-pred request nulls the slot so it never reuses a stale prediction.
    TP.pending = pred ? { type: 'content', content: pred } : null
    if (pred && !options.prediction) {
      try {
        options.prediction = { type: 'content', content: pred }
        injected = true
      } catch {
        /* frozen request: 不注入，账本留痕 */
      }
    }
    const rec = {
      ts: Date.now(),
      src: pred ? src : 'none',
      carrier: injected ? 'options' : (TP.pending ? 'fetch' : 'none'),
      predChars: pred ? pred.length : 0,
      nMessages: msgs.length,
      model: (options && options.model) || null,
    }
    // 采样立刻发起、generator 内才 await 结果：既让监听器保持同步返回，
    // 又不把这次本地 /metrics 往返排在模型请求前面。
    const beforeP = draftDelta()
    async function* wrapped() {
      const before = await beforeP
      let last = null
      let reply = ''
      for await (const chunk of next()) {
        last = chunk
        const d = chunkDeltaText(chunk)
        if (d) reply += d
        yield chunk
      }
      const tim = extractTimings(last)
      if (tim) Object.assign(rec, tim)
      const after = await draftDelta()
      if (before && after && before.accepted != null && after.accepted != null) {
        rec.draftProposed = after.proposed - before.proposed
        rec.draftAccepted = after.accepted - before.accepted
      }
      try {
        fs.appendFileSync(ledgerPath, JSON.stringify(rec) + '\n')
      } catch {
        /* ledger is best effort; a dead disk must not kill the stream */
      }
      if (reply) prior.set(key, reply)
    }
    return wrapped()
  })
}

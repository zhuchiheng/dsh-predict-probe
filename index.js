/* dsh-predict-probe: mounts OpenAI `prediction` (the c segment) onto DSH's
 * 'llm/stream' hook. wiring = inject into options; source = session-last-reply
 * (the reply this plugin streamed for the previous identical message set: the
 * expected text on retry/steering) or last-assistant (control arm); fallback =
 * shim.mjs. One JSONL ledger line per request, timings when the stream shows them. */
import fs from 'node:fs'
import path from 'node:path'

export const name = 'dsh-predict-probe'
export const inject = ['llm']

const DEFAULTS = { enabled: true, source: 'session-last-reply', maxChars: 8192, engineUrl: 'http://127.0.0.1:8099' }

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
  ctx.on('llm/stream', async (options, next) => {
    const msgs = (options && options.messages) || []
    const key = hashMessages(msgs)
    let pred = null
    let src = 'none'
    if (cfg.enabled && cfg.source !== 'off') {
      if (cfg.source === 'last-assistant') {
        const r = resolvePrediction(msgs, cfg)
        if (r) {
          pred = r.text
          src = r.src
        }
      } else {
        const t = prior.get(key)
        if (t) {
          pred = t.slice(0, cfg.maxChars)
          src = 'session-last-reply'
        }
      }
    }
    if (pred && !options.prediction) options.prediction = { type: 'content', content: pred }
    const rec = {
      ts: Date.now(),
      src: pred ? src : 'none',
      predChars: pred ? pred.length : 0,
      nMessages: msgs.length,
      model: (options && options.model) || null,
    }
    const before = await draftDelta()
    async function* wrapped() {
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

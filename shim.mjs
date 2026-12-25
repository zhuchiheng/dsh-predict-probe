/* Fallback wiring: a body-owning proxy between any client and the Radiance
 * engine. It owns the request body, so `prediction` injection does not depend
 * on pi-ai passthrough. Point a client (or curl) at this port instead of 8099. */
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { resolvePrediction } from './index.js'

const PORT = Number(process.env.PRED_SHIM_PORT || 8097)
const UPSTREAM = process.env.PRED_SHIM_UPSTREAM || 'http://127.0.0.1:8099'
const LEDGER = path.join(import.meta.dirname, 'ledger-shim.jsonl')
const CFG = { maxChars: 8192 }

export function injectPrediction(body, cfg = CFG) {
  if (!body || typeof body !== 'object') return { body, src: 'none' }
  if (body.prediction) return { body, src: 'client' }
  const r = resolvePrediction(body.messages, cfg)
  if (!r) return { body, src: 'none' }
  return { body: { ...body, prediction: { type: 'content', content: r.text } }, src: 'last-assistant' }
}

function pickHeaders(h) {
  const out = {}
  for (const k of ['authorization', 'content-type', 'accept']) if (h[k]) out[k] = h[k]
  return out
}

export const server = http.createServer(async (req, res) => {
  let raw = ''
  for await (const c of req) raw += c
  let out = raw
  let src = 'none'
  if (raw) {
    try {
      const r = injectPrediction(JSON.parse(raw))
      src = r.src
      out = JSON.stringify(r.body)
    } catch {
      /* not JSON (other endpoints): pass through untouched */
    }
  }
  const url = new URL(req.url, UPSTREAM)
  const upstream = await fetch(url, {
    method: req.method,
    headers: { ...pickHeaders(req.headers), 'content-length': String(Buffer.byteLength(out)) },
    body: out || undefined,
  })
  const headers = Object.fromEntries(upstream.headers)
  delete headers['content-length']
  delete headers['transfer-encoding']
  fs.appendFileSync(LEDGER, JSON.stringify({ ts: Date.now(), path: url.pathname, src }) + '\n')
  res.writeHead(upstream.status, headers)
  for await (const chunk of upstream.body) res.write(chunk)
  res.end()
})

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  server.listen(PORT, '127.0.0.1', () => console.log(`pred-shim listening on ${PORT} -> ${UPSTREAM}`))
}

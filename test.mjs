import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, resolvePrediction, hashMessages, textOf } from './index.js'
import { injectPrediction } from './shim.mjs'

// resolver: string content, parts content, empty, none
assert.deepStrictEqual(
  resolvePrediction([{ role: 'user', content: 'u' }, { role: 'assistant', content: 'abc' }]),
  { text: 'abc', src: 'last-assistant' },
)
assert.strictEqual(
  resolvePrediction([{ role: 'assistant', content: [{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text', text: 'b' }] }]).text,
  'a\nb',
)
assert.strictEqual(resolvePrediction([{ role: 'user', content: 'u' }]), null)
assert.strictEqual(resolvePrediction([]), null)
assert.strictEqual(textOf({ role: 'assistant', content: null }), '')

// hash stability
const m = [{ role: 'user', content: 'hello' }]
assert.strictEqual(hashMessages(m), hashMessages([{ role: 'user', content: 'hello' }]))
assert.notStrictEqual(hashMessages(m), hashMessages([{ role: 'user', content: 'hellp' }]))

// shim injection
assert.strictEqual(injectPrediction({ prediction: { type: 'content', content: 'x' }, messages: [] }).src, 'client')
assert.strictEqual(injectPrediction({ messages: [{ role: 'user', content: 'u' }] }).src, 'none')
const inj = injectPrediction({ messages: [{ role: 'assistant', content: 'reply' }] })
assert.strictEqual(inj.src, 'last-assistant')
assert.strictEqual(inj.body.prediction.content, 'reply')

// apply(): fake ctx + fake stream; ledger must carry src and timings
const ledgerPath = path.join(os.tmpdir(), `pred-probe-test-${Date.now()}.jsonl`)
let handler = null
const ctx = { on: (hook, fn) => { if (hook === 'llm/stream') handler = fn } }
apply(ctx, { source: 'last-assistant', ledgerPath })
assert.strictEqual(typeof handler, 'function')
async function* fakeNext() {
  yield { text: 'to' }
  yield { text: 'ken' }
  yield { timings: { draft_n: 5, draft_n_accepted: 3, draft_steps: 2 } }
}
const messages = [{ role: 'assistant', content: 'gold reply' }]
const options = { messages, model: 'qwen4-unc' }
// 契约：监听器必须**同步**返回 AsyncIterable。写成 `async (options, next) =>` 时返回值是
// Promise，`await` 一下看不出来，但 DSH 里下游直接取 [Symbol.asyncIterator] 就会炸：
// `iter[Symbol.asyncIterator] is not a function` / `stream is not async iterable`。
const gen = handler(options, fakeNext)
assert.ok(!(gen instanceof Promise), 'llm/stream listener must return an AsyncIterable, not a Promise')
assert.strictEqual(typeof gen[Symbol.asyncIterator], 'function')
let got = ''
for await (const c of gen) if (typeof c.text === 'string') got += c.text
assert.strictEqual(got, 'token')
assert.strictEqual(options.prediction.content, 'gold reply')
const line = JSON.parse(fs.readFileSync(ledgerPath, 'utf8').trim())
assert.strictEqual(line.src, 'last-assistant')
assert.strictEqual(line.draft_n_accepted, 3)
fs.rmSync(ledgerPath)

console.log('test.mjs: all assertions passed')

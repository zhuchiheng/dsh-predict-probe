import assert from 'node:assert'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { apply, resolvePrediction, resolvePromptReference, hashMessages, textOf } from './index.js'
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

// prompt-reference resolver: non-redundant <ref>...</ref> block from the last user msg
assert.deepStrictEqual(
  resolvePromptReference([{ role: 'user', content: '<ref>gold style</ref>\n写一段春天。' }]),
  { text: 'gold style', src: 'prompt-reference' },
)
// multiline ref block, trimmed
assert.strictEqual(
  resolvePromptReference([{ role: 'user', content: 'pre <ref>\n  line1\n  line2\n</ref> post' }]).text,
  'line1\n  line2',
)
// parts content carries the marker
assert.strictEqual(
  resolvePromptReference([{ role: 'user', content: [{ type: 'text', text: '<ref>abc</ref>' }] }]).text,
  'abc',
)
// no marker / unclosed / empty inner -> null (caller falls back to last-assistant)
assert.strictEqual(resolvePromptReference([{ role: 'user', content: 'no marker here' }]), null)
assert.strictEqual(resolvePromptReference([{ role: 'user', content: '<ref>unclosed' }]), null)
assert.strictEqual(resolvePromptReference([{ role: 'user', content: '<ref>   </ref>' }]), null)
assert.strictEqual(resolvePromptReference([{ role: 'assistant', content: '<ref>x</ref>' }]), null)
// custom markers
assert.strictEqual(
  resolvePromptReference([{ role: 'user', content: '[R]ref body[/R]' }], { refOpen: '[R]', refClose: '[/R]' }).text,
  'ref body',
)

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

// apply() with source='prompt-reference': a <ref> block in the user msg wins, and the
// ledger records src='prompt-reference'. Also verify the last-assistant fallback when
// the prompt carries no marker.
{
  const lp2 = path.join(os.tmpdir(), `pred-probe-pr-${Date.now()}.jsonl`)
  let h2 = null
  const ctx2 = { on: (hook, fn) => { if (hook === 'llm/stream') h2 = fn } }
  apply(ctx2, { source: 'prompt-reference', ledgerPath: lp2 })
  async function* fakeNext2() { yield { text: 'x' }; yield { text: 'y' } }
  const opts2 = { messages: [{ role: 'user', content: '<ref>STYLE</ref>\n写春天。' }], model: 'qwen4-unc' }
  const g2 = h2(opts2, fakeNext2)
  for await (const _c of g2) { /* drain */ }
  const l2 = JSON.parse(fs.readFileSync(lp2, 'utf8').trim())
  assert.strictEqual(l2.src, 'prompt-reference')
  assert.strictEqual(opts2.prediction.content, 'STYLE')
  // fallback: no marker -> last-assistant
  const opts3 = { messages: [{ role: 'user', content: 'no marker' }, { role: 'assistant', content: 'FB' }], model: 'qwen4-unc' }
  const g3 = h2(opts3, fakeNext2)
  for await (const _c of g3) { /* drain */ }
  const lines = fs.readFileSync(lp2, 'utf8').trim().split('\n').map((s) => JSON.parse(s))
  assert.strictEqual(lines[lines.length - 1].src, 'last-assistant')
  fs.rmSync(lp2)
}

console.log('test.mjs: all assertions passed')

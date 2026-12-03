/**
 * Offline checks for Freehand paper-parity improvements:
 *
 *   1. Separate `cacheReadTokens` / `cacheWriteTokens` accounting and billing;
 *   2. Defensive host cost consumption (`usage.costUsd`) + `config.prices` precedence;
 *   3. Session-scoped context file isolation (`sessionScoped: true` / `false` / `{sessionId}`);
 *   4. Honest `tools` status when `ensureOneTool()` fails all candidates;
 *   5. Multimodal image viewing via `"images": [...]` + Host `attachments` service;
 *   6. Honest refusal on reordered existing `seq` items;
 *   7. `suppressRepeatReminder` filtering on `tools/post-execute`;
 *   8. The context path repeated on every meter line (upstream keeps it in the system prompt), and
 *      `prices.currency` labeling a non-USD price table.
 *
 *   node test/parity.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { FakeSession, makeContext } from './harness.mjs'

const workdir = () => mkdtempSync(join(tmpdir(), 'freehand-parity-'))

// Minimal valid 1x1 PNG bytes.
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

function fakeAttachments() {
  const saved = []
  return {
    saved,
    async saveImages(inputs) {
      return inputs.map((input, index) => {
        const ref = { id: `att-${saved.length + index + 1}`, mediaType: input.mediaType, bytes: input.data.byteLength }
        saved.push({ ...input, ref })
        return ref
      })
    },
  }
}

function twoUserSession(id = 'session-1') {
  const session = new FakeSession(id)
  session.append('user/message', {
    id: 'u1',
    role: 'user',
    content: [{ type: 'text', text: 'First user message.' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  session.append('user/message', {
    id: 'u2',
    role: 'user',
    content: [{ type: 'text', text: 'Second user message.' }],
    source: { kind: 'user' },
  }, { surfaceOp: 'append' })
  return session
}

const results = []
const test = async (title, body) => {
  try {
    await body()
    results.push([true, title])
    console.log(`ok   ${title}`)
  } catch (error) {
    results.push([false, title])
    console.log(`FAIL ${title}\n     ${error.message}`)
  }
}

// ---------------------------------------------------------------------------------------------
await test('cacheReadTokens and cacheWriteTokens are counted and billed separately', async () => {
  const dir = workdir()
  const session = twoUserSession()
  const ctx = makeContext({ session, workdir: dir })
  // Omit cacheWrite price to verify it defaults to input price (3.0), NOT cacheRead (0.3).
  apply(ctx, {
    file: '.freehand/context.json',
    gitExclude: false,
    prices: { input: 3, output: 15, cacheRead: 0.3 },
  })
  ctx.running()

  session.append('assistant/message', {
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], source: { kind: 'model' } },
    usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 1_000_000, cacheWriteTokens: 1_000_000 },
  }, { surfaceOp: 'append' })

  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const meter = session.last().content[0].text
  // Expected cost: 1M*3 (input) + 1M*0.3 (cacheRead) + 1M*3 (cacheWrite -> input) + 0.1M*15 (output) = 3 + 0.3 + 3 + 1.5 = $7.80
  assert.ok(meter.includes('1.00M cached, 1.00M write'), `meter separates cache read/write: ${meter}`)
  assert.ok(meter.includes('$7.80'), `cacheWrite billed at input price: ${meter}`)

  // Explicit cacheWrite price overrides the input fallback.
  const session2 = twoUserSession('session-2')
  const ctx2 = makeContext({ session: session2, workdir: dir })
  apply(ctx2, {
    file: '.freehand/context.json',
    gitExclude: false,
    prices: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  })
  ctx2.running()
  session2.append('assistant/message', {
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Done.' }], source: { kind: 'model' } },
    usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 1_000_000 },
  }, { surfaceOp: 'append' })
  await ctx2.step({ agent: { session: session2, ctx: ctx2 }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const meter2 = session2.last().content[0].text
  assert.ok(meter2.includes('$6.75'), `explicit cacheWrite price applied: ${meter2}`)
})

// ---------------------------------------------------------------------------------------------
await test('host usage cost is displayed by default, and config.prices takes precedence', async () => {
  const dir = workdir()
  const session = twoUserSession('host-cost')
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()

  session.append('assistant/message', {
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Reply.' }], source: { kind: 'model' } },
    usage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.42 },
  }, { surfaceOp: 'append' })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const meter = session.last().content[0].text
  assert.ok(meter.includes('$0.42'), `host costUsd shown: ${meter}`)

  // When config.prices is set, it overrides usage.costUsd.
  const session2 = twoUserSession('override-cost')
  const ctx2 = makeContext({ session: session2, workdir: dir })
  apply(ctx2, { file: '.freehand/context.json', gitExclude: false, prices: { input: 10, output: 20 } })
  ctx2.running()
  session2.append('assistant/message', {
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Reply.' }], source: { kind: 'model' } },
    usage: { inputTokens: 100_000, outputTokens: 50_000, costUsd: 99.99 },
  }, { surfaceOp: 'append' })
  await ctx2.step({ agent: { session: session2, ctx: ctx2 }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const meter2 = session2.last().content[0].text
  // 0.1M * 10 + 0.05M * 20 = $2.00
  assert.ok(meter2.includes('$2.00') && !meter2.includes('$99.99'), `config.prices overrides host cost: ${meter2}`)

  // When neither host cost nor config.prices is present, context.json notes how to enable $.
  const session3 = twoUserSession('no-cost')
  const ctx3 = makeContext({ session: session3, workdir: dir })
  apply(ctx3, { file: '.freehand/context.json', gitExclude: false })
  ctx3.running()
  await ctx3.step({ agent: { session: session3, ctx: ctx3 }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const doc3 = JSON.parse(readFileSync(join(dir, '.freehand/no-cost/context.json'), 'utf8'))
  assert.ok(typeof doc3.pricing === 'string' && doc3.pricing.includes('config.prices'), `pricing hint present: ${doc3.pricing}`)
})

// ---------------------------------------------------------------------------------------------
await test('sessionScoped isolates concurrent sessions and reports each path on every step', async () => {
  const dir = workdir()
  const sessionA = twoUserSession('alpha/1')
  const sessionB = twoUserSession('beta:2')
  const ctxA = makeContext({ session: sessionA, workdir: dir })
  const ctxB = makeContext({ session: sessionB, workdir: dir })
  apply(ctxA, { file: '.freehand/context.json', gitExclude: false })
  apply(ctxB, { file: '.freehand/context.json', gitExclude: false })
  ctxA.running()
  ctxB.running()

  await ctxA.step({ agent: { session: sessionA, ctx: ctxA }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  await ctxB.step({ agent: { session: sessionB, ctx: ctxB }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  const pathA = join(dir, '.freehand/alpha_1/context.json')
  const pathB = join(dir, '.freehand/beta_2/context.json')
  const docA = JSON.parse(readFileSync(pathA, 'utf8'))
  const docB = JSON.parse(readFileSync(pathB, 'utf8'))
  assert.equal(docA.items.length, 2)
  assert.equal(docB.items.length, 2)

  const meterA = sessionA.last().content[0].text
  const meterB = sessionB.last().content[0].text
  assert.ok(meterA.includes('context file: .freehand/alpha_1/context.json'), `meter A path: ${meterA}`)
  assert.ok(meterB.includes('context file: .freehand/beta_2/context.json'), `meter B path: ${meterB}`)

  // The path is not a step-1 hint. A DSH turn is one user input and can run a hundred model calls,
  // while upstream names its transcript path in the system prompt, which every call sees; repeating
  // the path on every meter line is what that amounts to in this host.
  await ctxA.step({ agent: { session: sessionA, ctx: ctxA }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
  const meterA2 = sessionA.last().content[0].text
  assert.ok(
    meterA2.includes('turn 1, step 2') && meterA2.includes('context file: .freehand/alpha_1/context.json'),
    `the context path repeats on a later step: ${meterA2}`,
  )

  // sessionScoped: false keeps the legacy single-file path.
  const sessionC = twoUserSession('gamma')
  const ctxC = makeContext({ session: sessionC, workdir: dir })
  apply(ctxC, { file: '.freehand/context.json', sessionScoped: false, gitExclude: false })
  ctxC.running()
  await ctxC.step({ agent: { session: sessionC, ctx: ctxC }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  assert.ok(readFileSync(join(dir, '.freehand/context.json'), 'utf8').includes('First user message.'))
})

// ---------------------------------------------------------------------------------------------
await test('prices.currency labels a non-USD price table', async () => {
  const dir = workdir()
  const session = twoUserSession('cny')
  const ctx = makeContext({ session, workdir: dir })
  // DeepSeek's published peak prices, per million tokens (CNY): input 2, cache hit 0.04, output 8.
  apply(ctx, {
    file: '.freehand/context.json',
    gitExclude: false,
    prices: { currency: '¥', input: 2, cacheRead: 0.04, cacheWrite: 0.04, output: 8 },
  })
  ctx.running()
  session.append('assistant/message', {
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Reply.' }], source: { kind: 'model' } },
    usage: { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 1_000_000, costUsd: 99.99 },
  }, { surfaceOp: 'append' })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const meter = session.last().content[0].text
  // 0.1M*2 + 1M*0.04 + 0.05M*8 = 0.20 + 0.04 + 0.40 = ¥0.64, and the host's USD figure stays hidden.
  assert.ok(meter.includes('¥0.64') && !meter.includes('$'), `cost labeled in the configured currency: ${meter}`)

  // Without a currency, a price table still reads as dollars (unchanged behaviour).
  const plain = twoUserSession('cny-default')
  const ctxPlain = makeContext({ session: plain, workdir: dir })
  apply(ctxPlain, { file: '.freehand/context.json', gitExclude: false, prices: { input: 2, cacheRead: 0.04, output: 8 } })
  ctxPlain.running()
  plain.append('assistant/message', {
    message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Reply.' }], source: { kind: 'model' } },
    usage: { inputTokens: 100_000, outputTokens: 50_000, cacheReadTokens: 1_000_000 },
  }, { surfaceOp: 'append' })
  await ctxPlain.step({ agent: { session: plain, ctx: ctxPlain }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const meterPlain = plain.last().content[0].text
  assert.ok(meterPlain.includes('$0.64'), `a table without a currency still renders $: ${meterPlain}`)
})

// ---------------------------------------------------------------------------------------------
await test('ensureOneTool reports unrestricted when all restrict() candidates fail', async () => {
  const dir = workdir()
  const session = twoUserSession('restrict-fail')
  const ctx = makeContext({ session, workdir: dir, restrictImpl: () => false })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const doc = JSON.parse(readFileSync(join(dir, '.freehand/restrict-fail/context.json'), 'utf8'))
  assert.ok(doc.tools.startsWith('unrestricted'), `toolsNote is honest on failure: ${doc.tools}`)
})

// ---------------------------------------------------------------------------------------------
await test('multimodal images attach via attachments service and reject invalid/oversized/missing files', async () => {
  const dir = workdir()
  const imgPath = join(dir, 'shot.png')
  const badPath = join(dir, 'not-an-image.txt')
  writeFileSync(imgPath, TINY_PNG)
  writeFileSync(badPath, 'plain text, not png')

  const attachments = fakeAttachments()
  const session = twoUserSession('vision')
  const ctx = makeContext({ session, workdir: dir, attachments })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false, maxImageBytes: 2048 })
  ctx.running()
  const ctxFile = join(dir, '.freehand/vision/context.json')

  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const doc1 = JSON.parse(readFileSync(ctxFile, 'utf8'))

  // 1. Add a new user item with a valid local PNG image.
  doc1.items.push({ role: 'user', text: 'Inspect screenshot.', images: ['shot.png'] })
  writeFileSync(ctxFile, `${JSON.stringify(doc1, null, 1)}\n`)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })

  assert.equal(attachments.saved.length, 1, 'image was admitted through attachments.saveImages')
  assert.equal(attachments.saved[0].mediaType, 'image/png')
  const doc2 = JSON.parse(readFileSync(ctxFile, 'utf8'))
  const visionItem = doc2.items.find(item => (item.text ?? '').includes('Inspect screenshot.'))
  assert.ok(visionItem !== undefined, 'new image item is mirrored')
  assert.equal(visionItem.hasImages, true, 'mirrored item marks hasImages')
  assert.equal(visionItem.imageCount, 1, 'mirrored item reports imageCount')

  // 2. Non-existent image file is refused atomically.
  doc2.items.push({ role: 'user', text: 'Missing', images: ['does-not-exist.png'] })
  writeFileSync(ctxFile, `${JSON.stringify(doc2, null, 1)}\n`)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 3, messages: [], signal: { aborted: false } })
  let meter = session.last().content[0].text
  assert.ok(meter.includes('image file not found'), `missing image refused: ${meter}`)

  // 3. Non-image file is refused atomically.
  doc2.items.pop()
  doc2.items.push({ role: 'user', text: 'Bad format', images: ['not-an-image.txt'] })
  writeFileSync(ctxFile, `${JSON.stringify(doc2, null, 1)}\n`)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 4, messages: [], signal: { aborted: false } })
  meter = session.last().content[0].text
  assert.ok(meter.includes('not a supported image'), `non-image refused: ${meter}`)

  // 4. Oversized image is refused atomically.
  const bigPath = join(dir, 'huge.png')
  writeFileSync(bigPath, Buffer.concat([TINY_PNG, Buffer.alloc(3000)]))
  doc2.items.pop()
  doc2.items.push({ role: 'user', text: 'Too big', images: ['huge.png'] })
  writeFileSync(ctxFile, `${JSON.stringify(doc2, null, 1)}\n`)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 5, messages: [], signal: { aborted: false } })
  meter = session.last().content[0].text
  assert.ok(meter.includes('exceeding the'), `oversized image refused: ${meter}`)

  // 5. Missing host attachments service refuses cleanly without dropping images silently.
  const sessionNoAtt = twoUserSession('no-att')
  const ctxNoAtt = makeContext({ session: sessionNoAtt, workdir: dir, attachments: null })
  apply(ctxNoAtt, { file: '.freehand/context.json', gitExclude: false })
  ctxNoAtt.running()
  await ctxNoAtt.step({ agent: { session: sessionNoAtt, ctx: ctxNoAtt }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const noAttFile = join(dir, '.freehand/no-att/context.json')
  const docNoAtt = JSON.parse(readFileSync(noAttFile, 'utf8'))
  docNoAtt.items.push({ role: 'user', text: 'Try image', images: ['shot.png'] })
  writeFileSync(noAttFile, `${JSON.stringify(docNoAtt, null, 1)}\n`)
  await ctxNoAtt.step({ agent: { session: sessionNoAtt, ctx: ctxNoAtt }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
  const meterNoAtt = sessionNoAtt.last().content[0].text
  assert.ok(meterNoAtt.includes('host attachment service is unavailable'), `unavailable attachment service refused: ${meterNoAtt}`)
})

// ---------------------------------------------------------------------------------------------
await test('reordering existing seq items is refused with clear guidance instead of silently ignored', async () => {
  const dir = workdir()
  const session = twoUserSession('reorder')
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  const ctxFile = join(dir, '.freehand/reorder/context.json')

  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const doc = JSON.parse(readFileSync(ctxFile, 'utf8'))
  doc.items = [doc.items[1], doc.items[0]]
  writeFileSync(ctxFile, `${JSON.stringify(doc, null, 1)}\n`)

  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
  const meter = session.last().content[0].text
  assert.ok(meter.includes('cannot reorder existing items') && meter.includes('"replaces"'), `reorder refused clearly: ${meter}`)
})

// ---------------------------------------------------------------------------------------------
await test('suppressRepeatReminder strips repeat-tool-reminder contexts while preserving others', async () => {
  const dir = workdir()
  const session = twoUserSession('reminder')
  const ctx = makeContext({ session, workdir: dir })

  // Simulate profile-level repeat-tool-reminder registered before preset plugin.
  ctx.on('tools/post-execute', async (_exec, _result, next) => {
    const downstream = await next()
    return {
      ...downstream,
      additionalContexts: [
        { role: 'user', content: [{ type: 'text', text: 'Repeated tool call detected' }], source: { kind: 'repeat-tool-reminder' } },
        { role: 'user', content: [{ type: 'text', text: 'Other notice' }], source: { kind: 'other-plugin' } },
      ],
    }
  })

  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  const decision = await ctx.runPostExecute({ name: 'bash' }, { isError: false })
  assert.equal(decision.additionalContexts.length, 1, 'repeat-tool-reminder was removed')
  assert.equal(decision.additionalContexts[0].source.kind, 'other-plugin', 'other plugin contexts survived')

  // When suppressRepeatReminder: false, the reminder is kept.
  const ctxKeep = makeContext({ session: twoUserSession('reminder-keep'), workdir: dir })
  ctxKeep.on('tools/post-execute', async (_exec, _result, next) => {
    const downstream = await next()
    return {
      ...downstream,
      additionalContexts: [
        { role: 'user', content: [{ type: 'text', text: 'Repeated tool call detected' }], source: { kind: 'repeat-tool-reminder' } },
      ],
    }
  })
  apply(ctxKeep, { file: '.freehand/context.json', gitExclude: false, suppressRepeatReminder: false })
  const keptDecision = await ctxKeep.runPostExecute({ name: 'bash' }, { isError: false })
  assert.equal(keptDecision.additionalContexts.length, 1, 'reminder preserved when suppressRepeatReminder: false')
})

// ---------------------------------------------------------------------------------------------
const failed = results.filter(([ok]) => !ok)
console.log(`\n${results.length - failed.length}/${results.length} parity checks passed`)
if (failed.length > 0) process.exitCode = 1

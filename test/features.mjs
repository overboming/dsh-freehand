/**
 * Focused offline checks for the five hardening items:
 *
 *   1. the active-surface index, second-round edits, and span pairing;
 *   2. one-shot tool restriction with a cross-platform shell allow list;
 *   3. `.freehand/` isolation through `.git/info/exclude` (plain repo and linked worktree);
 *   4. the text-only guard against pasted base64 payloads;
 *   5. the meter's growth-since-last-edit figure.
 *
 *   node freehand/dsh-freehand-preset/test/features.mjs
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { FakeSession, makeContext } from './harness.mjs'

const workdir = () => mkdtempSync(join(tmpdir(), 'freehand-feature-'))
const contextPath = (dir, sessionId = 'session-1') => join(dir, '.freehand', sessionId, 'context.json')
const readFile = (dir, sessionId = 'session-1') => JSON.parse(readFileSync(contextPath(dir, sessionId), 'utf8'))
const writeFile = (dir, document, sessionId = 'session-1') => writeFileSync(contextPath(dir, sessionId), `${JSON.stringify(document, null, 1)}\n`)

/** A session with one user turn, one assistant reply and one tool result. */
function baseSession() {
  const session = new FakeSession()
  const user = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Find the TODOs and summarise them.' }], source: { kind: 'user' } }
  session.append('user/message', user, { surfaceOp: 'append' })
  session.append('assistant/message', {
    message: {
      id: 'a1',
      role: 'assistant',
      content: [{ type: 'text', text: 'Searching.' }, { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"command":"grep -rn TODO ."}' }],
      source: { kind: 'model', provider: 'p', model: 'm' },
    },
  }, { surfaceOp: 'append' })
  session.append('tool/result', {
    message: { id: 't1', role: 'tool', content: [{ type: 'text', text: 'x'.repeat(4000) }], source: { kind: 'tool', callId: 'call_1' } },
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
await test('a span replacement becomes an editable item, and a second span may cover it', async () => {
  const dir = workdir()
  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  // First edit: fold everything from the assistant reply on into one note.
  const first = readFile(dir)
  const replacements = first.items.filter(item => item.role === 'assistant' || item.role === 'tool').map(item => item.seq)
  writeFile(dir, {
    items: [
      { seq: first.items[0].seq, role: 'user', text: first.items[0].text },
      { replaces: [replacements[0], replacements.at(-1)], text: 'Searched for TODOs: 360 matches.' },
    ],
  })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
  const second = readFile(dir)
  const note = second.items.find(item => (item.text ?? '').includes('Searched for TODOs'))
  assert.ok(note !== undefined, 'the replacement is now an item of its own')
  assert.ok(note.seq > replacements.at(-1), 'the replacement carries a newer seq than what it shadowed')

  // Second edit: prune that note in place, then fold it together with the user turn in one span.
  note.text = 'TODO sweep done: 360 matches, 60 files.'
  writeFile(dir, second)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 3, messages: [], signal: { aborted: false } })
  const third = readFile(dir)
  const rewritten = third.items.find(item => (item.text ?? '').includes('TODO sweep done'))
  assert.ok(rewritten !== undefined, 'the replacement node is rewritable in place')
  assert.ok(rewritten.seq > note.seq, 'an in-place rewrite appends a replacement node')

  // Third edit: one span over everything the model has seen, including the node its own first span
  // produced and every item the framework appended since.
  const seen = third.items.map(item => item.seq)
  writeFile(dir, { items: [{ replaces: [third.items[0].seq, third.items.at(-1).seq], text: 'Everything condensed.' }] })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 4, messages: [], signal: { aborted: false } })
  const fourth = readFile(dir)
  const condensed = fourth.items.filter(item => (item.text ?? '').includes('Everything condensed'))
  assert.equal(condensed.length, 1, 'the collapsed surface holds the note once')
  const liveText = session.text().join('\n')
  assert.ok(!liveText.includes('TODO sweep done'), 'the earlier replacement node is gone')
  assert.ok(!liveText.includes('Find the TODOs'), 'the original user turn is gone')
  const spans = session.events.filter(event => event.surfaceOp?.op === 'replace').map(event => event.sourceEventSeqs)
  const lastSpan = spans.at(-1)
  for (const seq of seen) {
    assert.ok(lastSpan.includes(seq), `the span cites the surface node ${seq} it shadowed`)
  }
  assert.ok(spans.length >= 3, 'each edit landed as its own durable replacement')
  assert.ok(spans.every(span => span.every(seq => Number.isInteger(seq))), 'citations are surface ids')
})

// ---------------------------------------------------------------------------------------------
await test('items appended after the model read the file survive its edit', async () => {
  const dir = workdir()
  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  // The step now runs: a new assistant reply and its result are appended after the mirror.
  session.append('assistant/message', {
    message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'Second thought.' }], source: { kind: 'model', provider: 'p', model: 'm' } },
  }, { surfaceOp: 'append' })
  const freshSeq = session.surface.nodes.at(-1)

  // The model only shortens the old tool result; it has never seen the new message.
  const document = readFile(dir)
  const toolItem = document.items.find(item => item.role === 'tool')
  toolItem.text = '[pruned by the model]'
  writeFile(dir, document)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })

  const fresh = session.messages()[session.surface.nodes.indexOf(freshSeq)]
  assert.equal(fresh.content[0].text, 'Second thought.', 'the message produced after the mirror is untouched')
  const after = readFile(dir)
  assert.ok(after.items.some(item => item.text === 'Second thought.'), 'and it still appears in the next mirror')
  assert.ok(after.items.some(item => item.text === '[pruned by the model]'), 'the model edit landed')
})

// ---------------------------------------------------------------------------------------------
await test('an id the model never saw is refused instead of guessed', async () => {
  const dir = workdir()
  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  session.append('assistant/message', {
    message: { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'Unseen.' }], source: { kind: 'model', provider: 'p', model: 'm' } },
  }, { surfaceOp: 'append' })
  const unseen = session.surface.nodes.at(-1)

  const document = readFile(dir)
  document.items.push({ seq: unseen, role: 'user', text: 'edited blind' })
  writeFile(dir, document)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })

  const meter = session.last().content[0].text
  assert.ok(meter.includes('was added after you last read this file'), `unseen id refused: ${meter}`)
  assert.equal(readFileSync(contextPath(dir), 'utf8'), `${JSON.stringify(document, null, 1)}\n`, 'the file is left as written')
})

// ---------------------------------------------------------------------------------------------
await test('a span that splits a tool call from its result is refused both ways', async () => {
  const dir = workdir()
  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  const document = readFile(dir)
  const assistant = document.items.find(item => item.role === 'assistant')
  const tool = document.items.find(item => item.role === 'tool')

  // keep the call, drop the result (span covers only the tool result)
  const dropResult = { items: document.items.filter(item => item.seq !== tool.seq) }
  dropResult.items.push({ replaces: [tool.seq, tool.seq], text: 'result dropped' })
  writeFile(dir, dropResult)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
  let meter = session.last().content[0].text
  assert.ok(meter.includes('covers the tool result for "call_1"'), `result-only span refused: ${meter}`)
  assert.ok(meter.includes(`at item ${tool.seq}`), 'the refusal names the item')

  // keep the result, drop the call (span covers only the assistant item)
  const dropCall = { items: document.items.filter(item => item.seq !== assistant.seq) }
  dropCall.items.push({ replaces: [assistant.seq, assistant.seq], text: 'call dropped' })
  writeFile(dir, dropCall)
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 3, messages: [], signal: { aborted: false } })
  meter = session.last().content[0].text
  assert.ok(meter.includes('covers the tool call "call_1"'), `call-only span refused: ${meter}`)

  // the pair together is fine
  writeFile(dir, {
    items: [
      { seq: document.items[0].seq, role: 'user', text: document.items[0].text },
      { replaces: [assistant.seq, tool.seq], text: 'search result: 360 TODO matches' },
    ],
  })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 4, messages: [], signal: { aborted: false } })
  const after = readFile(dir)
  assert.ok(after.status.startsWith('context edit applied'), `a balanced span applies: ${after.status}`)
})

// ---------------------------------------------------------------------------------------------
await test('the tool restriction is registered once and follows the local shell', async () => {
  const dir = workdir()
  const session = baseSession()
  // Only pwsh exists in this composition, as on a Windows host that mounts just the pwsh row.
  const ctx = makeContext({
    session,
    workdir: dir,
    restrictImpl: filter => (filter.allow ?? []).includes('pwsh'),
  })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  ctx.running()
  ctx.running()

  assert.equal(ctx.tools.calls.length, 1, 'one accepted restriction for the session')
  assert.deepEqual(ctx.tools.calls[0].allow, ['pwsh'], 'the shell this composition actually mounts is the one kept')
  assert.ok(ctx.tools.attempts.length >= 1, 'candidates were tried in order')

  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const document = readFile(dir)
  assert.ok(document.tools.includes('pwsh'), `the file names the kept shell: ${document.tools}`)

  // A second agent in the same composition gets its own restriction.
  const other = baseSession()
  ctx.running.call(null)
  const otherCtx = makeContext({ session: other, workdir: dir, restrictImpl: filter => (filter.allow ?? []).includes('pwsh') })
  apply(otherCtx, { file: '.freehand/context.json', gitExclude: false })
  otherCtx.running()
  assert.equal(otherCtx.tools.calls.length, 1, 'each agent is narrowed on its own')
})

// ---------------------------------------------------------------------------------------------
await test('a repository gets .freehand/ in .git/info/exclude, idempotently, never in .gitignore', async () => {
  const dir = workdir()
  mkdirSync(join(dir, '.git/info'), { recursive: true })
  writeFileSync(join(dir, '.git/info/exclude'), '# git ignore rules\n')
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n')

  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json' })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  const exclude = readFileSync(join(dir, '.git/info/exclude'), 'utf8')
  assert.ok(exclude.includes('# dsh-freehand-preset'), 'the entry is labelled')
  assert.ok(/^\.freehand\/$/m.test(exclude), 'the directory is excluded')
  assert.equal(readFileSync(join(dir, '.gitignore'), 'utf8'), 'node_modules\n', '.gitignore is untouched')
  assert.ok(readFile(dir).workspace.includes('added .freehand/ to .git/info/exclude'))

  // A second plugin instance over the same repository must not append twice.
  const secondSession = baseSession()
  const secondCtx = makeContext({ session: secondSession, workdir: dir })
  apply(secondCtx, { file: '.freehand/context.json' })
  secondCtx.running()
  await secondCtx.step({ agent: { session: secondSession, ctx: secondCtx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const again = readFileSync(join(dir, '.git/info/exclude'), 'utf8')
  assert.equal(again.split('.freehand/').length - 1, 1, 'the entry is written once')
  assert.ok(readFile(dir).workspace.includes('already excluded'))
})

// ---------------------------------------------------------------------------------------------
await test('a linked worktree writes into the common git dir', async () => {
  const main = workdir()
  const worktree = join(main, 'wt')
  mkdirSync(join(main, '.git/info'), { recursive: true })
  mkdirSync(join(main, '.git/worktrees/wt'), { recursive: true })
  mkdirSync(worktree, { recursive: true })
  writeFileSync(join(main, '.git/worktrees/wt/commondir'), '../..\n')
  writeFileSync(join(worktree, '.git'), `gitdir: ${join(main, '.git/worktrees/wt')}\n`)

  const session = baseSession()
  const ctx = makeContext({ session, workdir: worktree })
  apply(ctx, { file: '.freehand/context.json' })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  const exclude = readFileSync(join(main, '.git/info/exclude'), 'utf8')
  assert.ok(/^\.freehand\/$/m.test(exclude), 'the common info/exclude holds the entry')
  assert.ok(readFile(worktree).workspace.includes('added .freehand/'))
})

// ---------------------------------------------------------------------------------------------
await test('a read-only or missing repository is skipped without failing the step', async () => {
  const dir = workdir()
  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json' })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  const document = readFile(dir)
  assert.ok(document.workspace.includes('no git repository'), `reported, not thrown: ${document.workspace}`)
})

// ---------------------------------------------------------------------------------------------
await test('pasted base64 payloads are refused, ordinary long prose is not', async () => {
  const dir = workdir()
  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })

  const document = readFile(dir)
  const tool = document.items.find(item => item.role === 'tool')
  const blob = `data:image/png;base64,${'iVBORw0KGgoAAAANSUhEUg'.repeat(40)}`
  writeFile(dir, { items: document.items.map(item => (item.seq === tool.seq ? { ...item, text: blob } : item)) })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
  let meter = session.last().content[0].text
  assert.ok(meter.includes('this file is text only'), `inline image refused: ${meter}`)
  assert.ok(/data:image|base64/.test(meter), 'the refusal names the payload')

  const rawBlob = 'iVBORw0KGgoAAAANSUhEUg'.repeat(120)
  writeFile(dir, { items: document.items.map(item => (item.seq === tool.seq ? { ...item, text: rawBlob } : item)) })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 3, messages: [], signal: { aborted: false } })
  meter = session.last().content[0].text
  assert.ok(meter.includes('characters of base64-looking text'), `bare base64 refused: ${meter}`)

  const prose = 'The build failed because the linker could not find libssl. '.repeat(120)
  writeFile(dir, { items: document.items.map(item => (item.seq === tool.seq ? { ...item, text: prose } : item)) })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 4, messages: [], signal: { aborted: false } })
  const after = readFile(dir)
  assert.ok(after.status.startsWith('context edit applied'), `long prose is accepted: ${after.status}`)
})

// ---------------------------------------------------------------------------------------------
await test('the meter reports growth since the last edit', async () => {
  const dir = workdir()
  const session = baseSession()
  const ctx = makeContext({ session, workdir: dir })
  apply(ctx, { file: '.freehand/context.json', gitExclude: false })
  ctx.running()
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [], signal: { aborted: false } })
  assert.ok(!session.last().content[0].text.includes('since'), 'no growth figure before any edit')

  const document = readFile(dir)
  const tool = document.items.find(item => item.role === 'tool')
  writeFile(dir, { items: document.items.map(item => (item.seq === tool.seq ? { ...item, text: '[pruned]' } : item)) })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
  const afterEdit = session.last().content[0].text
  assert.ok(afterEdit.includes('context edit applied') || afterEdit.includes('1 context edit'), 'the edit registered')

  // Grown by a large tool result, the next meter shows how much since that edit.
  session.append('tool/result', {
    message: { id: 't9', role: 'tool', content: [{ type: 'text', text: 'y'.repeat(40000) }], source: { kind: 'tool', callId: 'call_1' } },
  }, { surfaceOp: 'append' })
  await ctx.step({ agent: { session, ctx }, turn: 1, step: 3, messages: [], signal: { aborted: false } })
  const grown = session.last().content[0].text
  assert.ok(/[+-]\d/.test(grown) && grown.includes('since last edit'), `growth is reported: ${grown}`)
})

// ---------------------------------------------------------------------------------------------
const failed = results.filter(([ok]) => !ok)
console.log(`\n${results.length - failed.length}/${results.length} checks passed`)
if (failed.length > 0) process.exitCode = 1

/**
 * Offline self-test for the Freehand context plugin, against a stand-in session whose surface
 * semantics match @deepseek-ai/dsh-session (append, positional replace, source citations).
 *
 *   node freehand/dsh-freehand-preset/test/offline.mjs
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { FakeSession, makeContext, tokensOf } from './harness.mjs'

const workdir = mkdtempSync(join(tmpdir(), 'freehand-test-'))

// ---- build a session that looks like a turn in progress -------------------------------------
const session = new FakeSession()
const user = { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Find every TODO in the repo and summarise them by file.' }], source: { kind: 'user' } }
session.append('system/message', { message: { id: 's1', role: 'system', content: [{ type: 'text', text: 'You are a coding agent...' }], source: { kind: 'system-prompt' } } })
session.append('user/message', user, { surfaceOp: 'append' })
const call = { type: 'tool-call', id: 'call_1', name: 'bash', arguments: '{"command":"grep -rn TODO ."}' }
session.append('assistant/message', { message: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Searching for TODOs.' }, call], source: { kind: 'model', provider: 'p', model: 'm' } } }, { surfaceOp: 'append' })
const bigOutput = Array.from({ length: 60 }, (_, i) => `src/file${i}.ts:12: // TODO: tidy this up ${i}`.repeat(6)).join('\n')
session.append('tool/result', { message: { id: 't1', role: 'tool', content: [{ type: 'text', text: bigOutput }], source: { kind: 'tool', callId: 'call_1' } } }, { surfaceOp: 'append' })

const ctx = makeContext({ session, workdir })
apply(ctx, { file: '.freehand/context.json' })
ctx.running()
const contextPath = join(workdir, '.freehand/session-1/context.json')

console.log('== step 1: mirror the context and append the meter =========================')
let decision = await ctx.step({ agent: { session, ctx }, turn: 1, step: 1, messages: [user], signal: { aborted: false } })
const file = JSON.parse(readFileSync(contextPath, 'utf8'))
console.log('file items:', file.items.map(item => `${item.seq}:${item.role}`).join(' '))
console.log('how_to_edit entries:', file.how_to_edit.length, '| status:', file.status)
const meter = decision.messages.at(-1)
assert.equal(meter.source.kind, 'freehand-meter', 'meter rides with the admitted messages on step 1')
console.log('meter:', meter.content[0].text.split('\n')[0])
assert.ok(file.items.some(item => item.role === 'tool'), 'the tool result is mirrored')
assert.deepEqual(ctx.tools.calls.at(-1)?.allow, ['bash'], 'only bash survives the inherited tool list')

console.log('\n== the model edits its context =============================================')
const edited = JSON.parse(readFileSync(contextPath, 'utf8'))
// 1. shorten the huge tool result in place
const toolItem = edited.items.find(item => item.role === 'tool')
toolItem.text = 'grep -rn TODO . -> 360 matches in 60 files (output dropped)'
// 2. swap the assistant message for a one-line note (assistant replies cannot be rewritten)
const assistantItem = edited.items.find(item => item.role === 'assistant')
edited.items = edited.items.filter(item => item.seq !== assistantItem.seq && item.seq !== toolItem.seq)
edited.items.push({ replaces: [assistantItem.seq, toolItem.seq], text: 'Searched for TODOs; 360 matches across 60 files.' })
writeFileSync(contextPath, `${JSON.stringify(edited, null, 1)}\n`)

const before = tokensOf(session)
console.log('== step 2: adopt the edit ==================================================')
decision = await ctx.step({ agent: { session, ctx }, turn: 1, step: 2, messages: [], signal: { aborted: false } })
const after = tokensOf(session)
const refile = JSON.parse(readFileSync(contextPath, 'utf8'))
console.log('surface now:', refile.items.map(item => `${item.seq}:${item.role}`).join(' '))
console.log('tokens:', before, '->', after)
console.log('status:', refile.status)
const meter2 = session.messages().at(-1)
console.log('meter:', meter2.content[0].text.split('\n')[0])
assert.ok(after < before, 'the context shrank')
assert.ok(refile.items.some(item => (item.text ?? '').includes('360 matches')), 'the span replacement landed')
assert.ok(!refile.items.some(item => (item.text ?? '').includes('TODO: tidy')), 'the huge output is gone')

console.log('\n== a tool result may not be removed, only shortened ========================')
// A fresh call + result arrive, then the model drops the result on its own.
session.append('assistant/message', { message: { id: 'a2', role: 'assistant', content: [{ type: 'tool-call', id: 'call_2', name: 'bash', arguments: '{}' }], source: { kind: 'model', provider: 'p', model: 'm' } } }, { surfaceOp: 'append' })
session.append('tool/result', { message: { id: 't2', role: 'tool', content: [{ type: 'text', text: 'x'.repeat(4000) }], source: { kind: 'tool', callId: 'call_2' } } }, { surfaceOp: 'append' })
await ctx.step({ agent: { session, ctx }, turn: 1, step: 3, messages: [], signal: { aborted: false } })
const docA = JSON.parse(readFileSync(contextPath, 'utf8'))
const toolSeq = docA.items.find(item => item.role === 'tool' && item.callId === 'call_2')?.seq
assert.ok(toolSeq !== undefined, 'the new tool result is mirrored')
docA.items = docA.items.filter(item => item.seq !== toolSeq)
writeFileSync(contextPath, `${JSON.stringify(docA, null, 1)}\n`)
await ctx.step({ agent: { session, ctx }, turn: 1, step: 4, messages: [], signal: { aborted: false } })
const docB = JSON.parse(readFileSync(contextPath, 'utf8'))
const survived = docB.items.find(item => item.seq !== undefined && item.callId === 'call_2')
console.log('that result now reads:', JSON.stringify(survived?.text), '| status:', docB.status)
assert.equal(survived?.text, '[pruned]', 'a dropped tool result becomes a placeholder')
assert.ok(docB.items.some(item => item.role === 'assistant' && (item.toolCalls ?? []).some(call => call.id === 'call_2')), 'its call is untouched')

console.log('\n== a span may not separate a call from its result ==========================')
const docC = JSON.parse(readFileSync(contextPath, 'utf8'))
const callSeq = docC.items.find(item => item.role === 'assistant' && (item.toolCalls ?? []).some(call => call.id === 'call_2'))?.seq
const keep = docC.items.filter(item => item.seq !== callSeq && item.callId !== 'call_2')
keep.push({ replaces: [callSeq, callSeq], text: 'dropped the call only' })
writeFileSync(contextPath, `${JSON.stringify({ items: keep }, null, 1)}\n`)
await ctx.step({ agent: { session, ctx }, turn: 1, step: 5, messages: [], signal: { aborted: false } })
const meterC = session.messages().at(-1).content[0].text
console.log('meter:', meterC.split('\n').at(-1).slice(0, 170))
assert.ok(meterC.includes('covers the tool call "call_2"') && meterC.includes('not the result answering it'), 'a span that splits a call from its result is refused, naming the call')

console.log('\n== a malformed edit is refused, and nothing is overwritten =================')
writeFileSync(contextPath, '{ this is not json')
await ctx.step({ agent: { session, ctx }, turn: 1, step: 6, messages: [], signal: { aborted: false } })
assert.equal(readFileSync(contextPath, 'utf8'), '{ this is not json', 'the broken file is left for the model to fix')
const meter4 = session.messages().at(-1).content[0].text
console.log('meter:', meter4.split('\n').at(-1).slice(0, 120))
assert.ok(meter4.includes('not valid JSON'), 'the meter names the failure')

console.log('\n== an unknown seq is refused ==============================================')
const repaired = JSON.parse(readFileSync(contextPath.replace('context.json', 'context.json'), 'utf8').replace('{ this is not json', '{}')) ?? {}
repaired.items = [{ seq: 999, role: 'user', text: 'gone' }]
writeFileSync(contextPath, `${JSON.stringify(repaired, null, 1)}\n`)
await ctx.step({ agent: { session, ctx }, turn: 1, step: 7, messages: [], signal: { aborted: false } })
const meter5 = session.messages().at(-1).content[0].text
console.log('meter:', meter5.split('\n').at(-1).slice(0, 140))
assert.ok(meter5.includes('is not in your context'), 'the unknown seq is named')

console.log('\n== pass-through: an untouched file changes nothing =========================')
const surfaceBefore = [...session.surface.nodes]
const doc5 = JSON.parse(readFileSync(contextPath, 'utf8'))
doc5.items = JSON.parse(readFileSync(contextPath, 'utf8')).items
await ctx.step({ agent: { session, ctx }, turn: 1, step: 8, messages: [], signal: { aborted: false } })
console.log('surface nodes:', surfaceBefore.length, '->', session.surface.nodes.length, '(meter only)')

console.log('\nALL CHECKS PASSED')

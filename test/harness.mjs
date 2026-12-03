/**
 * Shared stand-ins for the offline tests: a session whose surface semantics match
 * `@deepseek-ai/dsh-session` (append, positional replace, source citations) and a plugin context
 * that records listeners and drives them like the agent loop does.
 */

import assert from 'node:assert/strict'

/** A session-shaped object: an event log plus the surface fold over it. */
export class FakeSession {
  constructor(id = 'session-1') {
    this.id = id
    this.events = []
    this.surface = { nodes: [], contentGeneration: 0 }
  }

  get seq() {
    return this.events.length
  }

  eventAt(seq) {
    return this.events[seq]
  }

  deriveEventMessage(event) {
    if (event.type === 'user/message') return event.data
    return event.data.message
  }

  append(type, data, options = {}) {
    const seq = this.events.length
    const event = { seq, type, data, ...options }
    const operation = options.surfaceOp ?? 'append'
    if (operation === 'append') {
      this.events.push(event)
      // The real surface folds the log in sequence order, so an append whose event number is
      // lower than a node already placed belongs before it.
      const at = this.surface.nodes.findIndex(node => node > seq)
      if (at === -1) this.surface.nodes.push(seq)
      else this.surface.nodes.splice(at, 0, seq)
    } else {
      const start = this.surface.nodes.indexOf(operation.startSeq)
      const end = this.surface.nodes.indexOf(operation.endSeq)
      assert.ok(start >= 0 && end >= start, `replace target ${operation.startSeq}..${operation.endSeq} is on the surface`)
      const shadowed = this.surface.nodes.slice(start, end + 1)
      for (const node of shadowed) {
        assert.ok(options.sourceEventSeqs.includes(node), `sourceEventSeqs cites shadowed node ${node}`)
      }
      this.events.push(event)
      this.surface.nodes.splice(start, end - start + 1, seq)
    }
    this.surface.contentGeneration += 1
    return event
  }

  /** Every model-visible message, in surface order. */
  messages() {
    return this.surface.nodes.map(node => this.deriveEventMessage(this.eventAt(node)))
  }

  /** Every model-visible message projected to plain text. */
  text() {
    return this.messages().map(message => {
      const content = Array.isArray(message.content) ? message.content : []
      return content.filter(block => block.type === 'text').map(block => block.text).join('')
    })
  }

  /** The last model-visible message. */
  last() {
    return this.messages().at(-1)
  }
}

/** Rough token count, so before/after numbers move like the real meter. */
export const tokensOf = session => Math.ceil(session.text().join('').length / 4)

/**
 * A plugin context stand-in: listeners, services, logger, and a runner that walks one pre-step the
 * way `dsh-agent-loop` does (admitted messages in, decision out).
 */
export function makeContext({ session, workdir, contextWindow = 180000, restrictImpl, attachments = undefined }) {
  const preStep = []
  const status = []
  const postExecute = []
  const ctx = {
    on(event, handler, options) {
      const target = event === 'agent/pre-step'
        ? preStep
        : event === 'tools/post-execute'
          ? postExecute
          : null
      if (target !== null) {
        if (options?.prepend === true) target.unshift({ handler, options })
        else target.push({ handler, options })
      }
      if (event === 'agent/status') status.push(handler)
      return () => {}
    },
    get(service) {
      if (service === 'workingDirectory') return { get: () => workdir }
      if (service === 'tokenMeter') {
        return {
          measure: () => ({ totalTokens: tokensOf(session), surfaceTokens: tokensOf(session) }),
          contextPressure: () => ({ contextWindow }),
        }
      }
      if (service === 'attachments') return attachments ?? undefined
      if (service === 'tools') return ctx.tools
      return undefined
    },
    tools: {
      /** Every restrict() attempt, in order, accepted or not. */
      attempts: [],
      /** The attempts the fake registry accepted. */
      calls: [],
      restrict(filter) {
        ctx.tools.attempts.push(filter)
        if (restrictImpl !== undefined && !restrictImpl(filter, ctx.tools.attempts.length)) {
          throw new Error(`unknown tool ${(filter.allow ?? []).join(', ')}`)
        }
        ctx.tools.calls.push(filter)
        return () => {}
      },
    },
    logger: { warn: message => console.log('  warn:', message) },
    /** Fire the lifecycle transition the loop emits before a turn drives. */
    running() {
      for (const handler of status) handler({ agent: { session, ctx }, status: 'running' })
    },
    /** Run one pre-step and return its decision. */
    async step(payload) {
      const chain = async (at, messages) => (at >= preStep.length
        ? { kind: 'enter', messages }
        : preStep[at].handler(payload, () => chain(at + 1, messages)))
      return chain(0, payload.messages ?? [])
    },
    /** Run one `tools/post-execute` waterfall and return its decision. */
    async runPostExecute(exec, result, baseDecision = { kind: 'accept' }) {
      const chain = async (at) => (at >= postExecute.length
        ? baseDecision
        : postExecute[at].handler(exec, result, () => chain(at + 1)))
      return chain(0)
    },
  }
  return ctx
}

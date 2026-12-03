/**
 * Freehand context: the conversation as a file the model can edit, plus one meter line per turn.
 *
 * This is the DeepSeek Harness port of Microsoft Research's Freehand harness (arXiv:2612.02442).
 * Freehand keeps three things and gives the model everything else: a short descriptive prompt, one
 * shell, and (a) its own editable transcript plus (b) a per-turn status footer carrying the context
 * size. This plugin supplies (a) and (b).
 *
 * A DSH request is immutable (`buildRequest` freezes it), so a transcript file cannot replace the
 * request. Instead the file mirrors the session surface, and an edit becomes an ordinary durable
 * surface replacement of the kind the compaction plugins use: one node rewritten in place, or a
 * contiguous span swapped for one message of the model's own text. Those edits are replay-safe,
 * visible in the UI, and priced by the token meter, so the model sees its own context shrink in the
 * very next footer.
 *
 * Every turn also appends one user-role meter line: turn, context size, tokens so far, elapsed
 * time, and the edits made. It is a normal message, so the model may keep it, shorten it, or prune
 * it like anything else in its context.
 *
 * Three properties of the surface keep the file honest, and this module enforces them:
 *
 * - A `replaces` span is resolved against the CURRENT surface, in surface order, never by counting
 *   sequence numbers; `sourceEventSeqs` is exactly the nodes that span covers, which is what replay
 *   needs to rebuild the replacement. A second edit over a node produced by a first edit therefore
 *   works: that node is simply the next link in the chain.
 * - A span may not separate an assistant tool call from the result that answers it (the provider
 *   rejects such a request), so a span containing one side must contain the other.
 * - Items appended after the model last read the file are never treated as deleted by it, and a
 *   `seq` the model could not have seen is refused rather than guessed at.
 *
 * @module dsh-freehand
 */
import { randomUUID } from 'node:crypto'
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'freehand-context'

/** The tool registry this plugin narrows. */
export const inject = ['tools']

const DEFAULTS = {
  /** Context file, relative to the session working directory. Supports `{sessionId}` placeholder. */
  file: '.freehand/context.json',
  /** Isolate each session under `.freehand/<sessionId>/context.json` to prevent concurrent overwrites. */
  sessionScoped: true,
  /** Append the meter line after every step, i.e. after every model call. */
  meter: true,
  /** Longest text one item keeps in the file; 0 keeps everything. */
  maxItemChars: 0,
  /**
   * Text longer than this many base64 characters is refused as a pasted binary payload. This file
   * carries text, and images should be referenced by local file path via `"images": [...]` so the
   * plugin can admit them through the attachment service. 0 disables it.
   */
  maxBase64TextChars: 2048,
  /** Maximum bytes per image file referenced via `"images": [...]`; 0 disables the cap. */
  maxImageBytes: 10 * 1024 * 1024,
  /** Keep only this preset's own shell: every tool inherited from the Host is denied for its agents. */
  singleTool: true,
  /** Shell names to keep, tried in order; null picks the platform default. */
  keepTools: null,
  /** Record `.freehand/` in the repository's `.git/info/exclude` so it never shows up in git status. */
  gitExclude: true,
  /** Suppress Host-level `repeat-tool-reminder` injections on Freehand agents. */
  suppressRepeatReminder: true,
  /**
   * Per-million-token price table shown in the meter's cost column:
   * `{ input, output, cacheRead, cacheWrite, currency }`. `cacheRead` and `cacheWrite` fall back to
   * `input`; `currency` labels the number (host-reported `usage.costUsd` is USD and uses `$`).
   */
  prices: null,
}

const HOW_TO_EDIT = [
  'This file mirrors your context: the messages the model will be sent, in order, with durable ids. Edit it with any tool (bash, python, jq, sed) to manage your own memory.',
  'Change an item\'s "text" to replace that message in place. What you delete there is gone from your context, so shorten what you no longer need.',
  'To swap a whole span of consecutive items for one message of your own, add an item with "replaces": [startSeq, endSeq] and the "text" that should stand in its place. Both ids must be items listed below, and "startSeq" must come first. Dropping items without a "replaces" entry also works: the framework folds each run of dropped items into one short note.',
  'Everything you fold into one "replaces" span must stay together: if the span contains an assistant item with "toolCalls", it must also contain the tool results answering those calls, and the other way round. Otherwise the request would carry a tool call without its result and be rejected.',
  'A tool result can be shortened in place but never removed (a dropped one becomes a short placeholder, because its call is still in your context); an assistant reply cannot be rewritten in place, only covered by a "replaces" span; an item you add must have role "user".',
  'Existing items cannot be moved past one another in place. To reorganize a section, use "replaces": [startSeq, endSeq] to rewrite that span in the order you want.',
  'Ids come from the surface: after an edit lands, the replacement keeps living as a new item with a new "seq", and the next version of this file lists it. Items added after you last read this file are kept as they are, so re-read the file when you are unsure instead of guessing an id.',
  'Images: to view a local image (PNG, JPEG, WebP, GIF), attach its file path in "images": ["path/to/image.png"] on a new "user" item, an edited "user" item, or a "replaces" item; you will see it on the next turn, and can drop that item afterwards to free tokens. Do not paste "data:image/...;base64,..." into "text" — raw base64 payloads in "text" are refused.',
  'Your edit applies before the next model call. An invalid edit is refused as a whole and named in the meter line after "status"; nothing is overwritten, so fix the file and it applies on the next turn.',
]

/** Text left where a tool result was dropped. */
const PRUNE_PLACEHOLDER = '[pruned]'

/** An inline image data URL, which is never context text here. */
const INLINE_IMAGE = /data:image\/[a-z0-9.+-]+;base64,/i

/** Read one message's text, naming the non-text blocks an in-place rewrite would drop. */
function textOf(content) {
  const parts = []
  for (const block of content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push('[image]')
    else if (block.type === 'file') parts.push('[file]')
  }
  return parts.join('')
}

/** How many image or file blocks one message carries. */
function richBlocks(content) {
  return content.filter(block => block.type === 'image' || block.type === 'file').length
}

/** How many image blocks one message carries. */
function imageBlocks(content) {
  return content.filter(block => block.type === 'image').length
}

/** Detect supported image media types from magic bytes. */
function detectImageMediaType(bytes) {
  if (bytes.length >= 8
    && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47
    && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    return 'image/png'
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }
  if (bytes.length >= 6
    && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38
    && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) {
    return 'image/gif'
  }
  if (bytes.length >= 12
    && bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46
    && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) {
    return 'image/webp'
  }
  return undefined
}

/**
 * Validate and load local image paths referenced by an edit entry.
 * @param rawImages - value of `entry.images`.
 * @param label - human label for error messages.
 * @param workspace - session working directory for resolving relative paths.
 * @param maxImageBytes - per-image byte limit; 0 disables the limit.
 * @returns `{ files }` or `{ reject }`.
 */
function loadImageRefs(rawImages, label, workspace, maxImageBytes) {
  if (rawImages === undefined) return { files: [] }
  if (!Array.isArray(rawImages)) return { reject: `${label}: "images" must be an array of file paths` }
  if (rawImages.length === 0) return { files: [] }
  const files = []
  for (const rawPath of rawImages) {
    if (typeof rawPath !== 'string' || rawPath.trim().length === 0) {
      return { reject: `${label}: every entry in "images" must be a non-empty file path string` }
    }
    const trimmed = rawPath.trim()
    const fullPath = isAbsolute(trimmed) ? trimmed : resolve(workspace, trimmed)
    let stats
    try {
      stats = statSync(fullPath)
    } catch {
      return { reject: `${label}: image file not found: "${trimmed}"` }
    }
    if (!stats.isFile()) {
      return { reject: `${label}: image path is not a regular file: "${trimmed}"` }
    }
    if (stats.size === 0) {
      return { reject: `${label}: image file is empty: "${trimmed}"` }
    }
    if (maxImageBytes > 0 && stats.size > maxImageBytes) {
      return { reject: `${label}: image "${trimmed}" is ${grouped(stats.size)} bytes, exceeding the ${grouped(maxImageBytes)}-byte limit` }
    }
    let data
    try {
      data = new Uint8Array(readFileSync(fullPath))
    } catch (error) {
      return { reject: `${label}: could not read image "${trimmed}" (${error.message})` }
    }
    const mediaType = detectImageMediaType(data)
    if (mediaType === undefined) {
      const ext = extname(trimmed) || '(no extension)'
      return { reject: `${label}: "${trimmed}" (${ext}) is not a supported image (expected PNG, JPEG, WebP, or GIF)` }
    }
    files.push({ path: fullPath, name: basename(fullPath), mediaType, data })
  }
  return { files }
}

/** Build a user message content array from optional text and admitted image attachment refs. */
function buildMessageContent(text, imageRefs = []) {
  const blocks = []
  if (text.length > 0) blocks.push({ type: 'text', text })
  for (const attachment of imageRefs) blocks.push({ type: 'image', attachment })
  if (blocks.length === 0) blocks.push({ type: 'text', text: '' })
  return blocks
}

/** Sanitize a session id into a safe single path segment. */
function sanitizeSessionId(id) {
  return String(id).replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^\.+/, '').slice(0, 64)
}

/** Resolve the session's context file path, isolating by session id when enabled. */
function resolveContextPath(cwd, fileTemplate, sessionId, sessionScoped) {
  const safeId = sessionId !== undefined && sessionId !== null && String(sessionId).trim().length > 0
    ? sanitizeSessionId(sessionId)
    : ''
  let target = fileTemplate
  if (target.includes('{sessionId}')) {
    target = target.replaceAll('{sessionId}', safeId || 'default')
  } else if (sessionScoped !== false && safeId.length > 0) {
    const dir = dirname(target)
    const base = basename(target)
    target = dir === '.' ? join(safeId, base) : join(dir, safeId, base)
  }
  return isAbsolute(target) ? target : join(cwd, target)
}

/** Short path shown in the meter line (relative to workspace when inside it). */
function displayContextPath(state) {
  const rel = relative(state.workspace, state.path)
  if (rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel)) return rel
  return state.path
}

/**
 * Mirror the current model-visible surface as editable items.
 * @param session - session whose surface is read.
 * @param maxItemChars - per-item text cap for this file only; 0 keeps everything.
 * @returns items in surface order, each carrying its durable seq.
 */
function buildItems(session, maxItemChars) {
  const items = []
  for (const seq of [...session.surface.nodes]) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    let message
    try {
      message = session.deriveEventMessage(event)
    } catch {
      continue
    }
    if (message === null || message === undefined) continue
    if (message.role === 'system' || message.role === 'developer') continue
    const content = Array.isArray(message.content) ? message.content : []
    const item = { seq: Number(seq), role: message.role }
    if (message.role === 'tool') {
      const callId = message.source === undefined ? undefined : message.source.callId
      item.callId = callId === undefined ? null : String(callId)
      if (message.isError === true) item.isError = true
    }
    let text = textOf(content)
    if (maxItemChars > 0 && text.length > maxItemChars) {
      text = `${text.slice(0, maxItemChars)}\n[truncated in this file only: ${text.length - maxItemChars} more characters]`
    }
    item.text = text
    if (message.role === 'assistant') {
      const calls = content
        .filter(block => block.type === 'tool-call')
        .map(block => ({ id: String(block.id), name: block.name, arguments: block.arguments }))
      if (calls.length > 0) item.toolCalls = calls
    }
    if (richBlocks(content) > 0) item.hasImages = true
    const images = imageBlocks(content)
    if (images > 0) item.imageCount = images
    items.push(item)
  }
  return items
}

/** Whether two texts are the same edit (line endings and trailing spaces do not count). */
function sameText(left, right) {
  const normalize = value => value.replace(/\r\n/g, '\n').replace(/[ \t]+$/gm, '').replace(/\s+$/, '')
  return normalize(left) === normalize(right)
}

/** Fold dropped seqs into runs of consecutive surface positions. */
function runsOf(seqs, positionOf) {
  const sorted = [...seqs].sort((left, right) => positionOf(left) - positionOf(right))
  const runs = []
  for (const seq of sorted) {
    const last = runs[runs.length - 1]
    if (last !== undefined && positionOf(last[last.length - 1]) + 1 === positionOf(seq)) last.push(seq)
    else runs.push([seq])
  }
  return runs
}

/**
 * Refuse a text that looks like a pasted binary payload.
 * @param text - the text an edit would install.
 * @param limit - base64 characters tolerated before refusing; 0 disables the check.
 * @returns the reason to refuse, or undefined.
 */
function binaryTextProblem(text, limit) {
  if (limit <= 0) return undefined
  const trimmed = text.trim()
  if (INLINE_IMAGE.test(trimmed)) {
    return 'it carries an inline "data:image/...;base64," payload, and this file is text only; pass local file paths via "images": ["path/to/image.png"] instead'
  }
  const compact = trimmed.replace(/\s+/g, '')
  if (compact.length >= limit && /^[A-Za-z0-9+/=]+$/.test(compact)) {
    return `it is ${grouped(compact.length)} characters of base64-looking text, and this file is text only; pass local file paths via "images": ["path/to/image.png"] instead`
  }
  return undefined
}

/**
 * Check one `replaces` span keeps every tool call with the result that answers it.
 * @param items - the surface items the span covers, in order.
 * @returns the reason to refuse the span, or undefined.
 */
function rangePairingProblem(items) {
  const calls = new Map()
  const results = new Map()
  for (const item of items) {
    if (item.role === 'assistant') {
      for (const call of item.toolCalls ?? []) calls.set(call.id, item.seq)
    } else if (item.role === 'tool' && item.callId !== null && item.callId !== undefined) {
      results.set(item.callId, item.seq)
    }
  }
  for (const [id, seq] of calls) {
    if (!results.has(id)) {
      return `this span covers the tool call "${id}" at item ${seq} but not the result answering it; widen the span to include that result, or shrink it to leave the pair outside`
    }
  }
  for (const [id, seq] of results) {
    if (!calls.has(id)) {
      return `this span covers the tool result for "${id}" at item ${seq} but not the assistant item that called it; widen the span to include that call, or shrink it`
    }
  }
  return undefined
}

/**
 * Check that the planned surface still pairs every tool call with its result.
 * A provider rejects a request whose assistant tool call has no result, or whose result has no call,
 * so an edit that separates them is refused instead of sent.
 * @param view - the current surface items.
 * @param plan - the plan about to be committed.
 * @returns the reason to refuse the edit, or undefined when the pairing holds.
 */
function pairingProblem(view, plan) {
  const replaced = new Set(plan.ranges.flatMap(range => range.seqs))
  const callSeqs = new Map()
  const resultSeqs = new Map()
  for (const item of view) {
    if (replaced.has(item.seq)) continue
    if (item.role === 'assistant') {
      for (const call of item.toolCalls ?? []) callSeqs.set(call.id, item.seq)
    } else if (item.role === 'tool' && item.callId !== null && item.callId !== undefined) {
      resultSeqs.set(item.callId, item.seq)
    }
  }
  for (const [id, seq] of callSeqs) {
    if (!resultSeqs.has(id)) {
      return `item ${seq} calls the tool "${id}" whose result you removed; remove the call and its result together, in one "replaces" span`
    }
  }
  for (const [id, seq] of resultSeqs) {
    if (!callSeqs.has(id)) {
      return `item ${seq} answers the tool call "${id}" that you removed; remove the call and its result together, in one "replaces" span`
    }
  }
  return undefined
}

/**
 * Turn an edited file into the surface operations to commit, or into the reason to refuse it.
 * Every id is resolved against `view`, the current surface in surface order; `knownSeqs` holds the
 * ids the model actually saw, so a guess at a newer id is refused instead of silently applied.
 * @param view - the current surface items.
 * @param document - the model's edited document.
 * @param knownSeqs - ids present in the version of the file the model last read.
 * @param options - resolved plugin options.
 * @returns `{ edits, ranges, adds, notes }`, or `{ reject }` when the edit cannot be applied.
 */
function planEdits(view, document, knownSeqs, options, workspace = process.cwd()) {
  if (document === null || typeof document !== 'object' || Array.isArray(document)) {
    return { reject: 'the file must be a JSON object with an "items" array' }
  }
  if (!Array.isArray(document.items)) return { reject: '"items" must be an array' }

  const position = new Map(view.map((item, index) => [item.seq, index]))
  const kept = new Set()
  const keptOrder = []
  const claimed = new Set()
  const edits = []
  const ranges = []
  const adds = []
  const notes = []

  const resolveKnown = (seq) => {
    if (!position.has(seq)) return `item ${seq} is not in your context`
    if (!knownSeqs.has(seq)) {
      return `item ${seq} was added after you last read this file; re-read it and edit the ids it now lists`
    }
    return undefined
  }

  for (const entry of document.items) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      return { reject: 'every item must be a JSON object' }
    }
    const text = typeof entry.text === 'string' ? entry.text : ''
    if (entry.replaces !== undefined) {
      const span = entry.replaces
      if (!Array.isArray(span) || span.length !== 2 || !span.every(Number.isInteger)) {
        return { reject: '"replaces" must be [startSeq, endSeq]' }
      }
      const [startSeq, endSeq] = span
      const unknown = resolveKnown(startSeq) ?? resolveKnown(endSeq)
      if (unknown !== undefined) return { reject: `"replaces" [${startSeq}, ${endSeq}]: ${unknown}` }
      const startIndex = position.get(startSeq)
      const endIndex = position.get(endSeq)
      if (startIndex > endIndex) {
        return { reject: `"replaces" [${startSeq}, ${endSeq}] is backwards: startSeq comes after endSeq in your context` }
      }
      const items = view.slice(startIndex, endIndex + 1)
      for (const item of items) {
        if (claimed.has(item.seq)) return { reject: `item ${item.seq} is claimed by two entries` }
        claimed.add(item.seq)
      }
      const problem = rangePairingProblem(items)
      if (problem !== undefined) return { reject: `"replaces" [${startSeq}, ${endSeq}]: ${problem}` }
      const binary = binaryTextProblem(text, options.maxBase64TextChars)
      if (binary !== undefined) return { reject: `"replaces" [${startSeq}, ${endSeq}]: ${binary}` }
      const loaded = loadImageRefs(entry.images, `"replaces" [${startSeq}, ${endSeq}]`, workspace, options.maxImageBytes)
      if (loaded.reject !== undefined) return { reject: loaded.reject }
      ranges.push({
        items,
        seqs: items.map(item => item.seq),
        startSeq,
        endSeq,
        text,
        images: loaded.files,
        pos: startIndex,
      })
      continue
    }
    if (entry.seq !== undefined) {
      const unknown = resolveKnown(entry.seq)
      if (unknown !== undefined) return { reject: unknown[0].toUpperCase() + unknown.slice(1) }
      const index = position.get(entry.seq)
      const base = view[index]
      if (kept.has(base.seq) || claimed.has(base.seq)) return { reject: `item ${base.seq} appears twice` }
      kept.add(base.seq)
      keptOrder.push({ seq: base.seq, index })
      const loaded = loadImageRefs(entry.images, `item ${base.seq}`, workspace, options.maxImageBytes)
      if (loaded.reject !== undefined) return { reject: loaded.reject }
      const hasNewImages = loaded.files.length > 0
      if (sameText(text, base.text ?? '') && !hasNewImages) continue
      if (base.role === 'assistant') {
        if (hasNewImages) {
          return { reject: `item ${base.seq} is an assistant reply and cannot attach "images"; add a new "user" item or use a "replaces" span` }
        }
        notes.push(`item ${base.seq} is an assistant reply, so it cannot be rewritten in place, only covered by a "replaces" span`)
        continue
      }
      if (base.role === 'tool' && hasNewImages) {
        return { reject: `item ${base.seq} is a tool result and cannot attach "images"; add a new "user" item with "images" instead` }
      }
      const binary = binaryTextProblem(text, options.maxBase64TextChars)
      if (binary !== undefined) return { reject: `item ${base.seq}: ${binary}` }
      edits.push({
        seq: base.seq,
        text: text.trim().length > 0 ? text : (hasNewImages ? '' : PRUNE_PLACEHOLDER),
        images: loaded.files,
        pos: index,
      })
      continue
    }
    if (entry.role !== undefined && entry.role !== 'user') {
      return { reject: 'an item you add must have role "user"' }
    }
    const binary = binaryTextProblem(text, options.maxBase64TextChars)
    if (binary !== undefined) return { reject: `the item you add: ${binary}` }
    const loaded = loadImageRefs(entry.images, 'the item you add', workspace, options.maxImageBytes)
    if (loaded.reject !== undefined) return { reject: loaded.reject }
    if (text.trim().length > 0 || loaded.files.length > 0) {
      adds.push({ text, images: loaded.files, pos: view.length + adds.length })
    }
  }

  // Detect out-of-order existing items instead of silently ignoring a reorder.
  for (let i = 1; i < keptOrder.length; i += 1) {
    if (keptOrder[i].index < keptOrder[i - 1].index) {
      return {
        reject: `item ${keptOrder[i].seq} was moved after item ${keptOrder[i - 1].seq}; DSH surface edits apply in place and cannot reorder existing items. Use "replaces": [startSeq, endSeq] to rewrite the span in your desired order`,
      }
    }
  }

  // Everything the model saw and did not keep or claim was dropped by it. A tool result must stay,
  // because its call is still in the transcript; an assistant message carrying tool calls must also
  // stay, because its results are still there. Items appended after the model read the file are not
  // the model's to delete here, so they are left alone.
  const dropped = view.filter(item => knownSeqs.has(item.seq) && !kept.has(item.seq) && !claimed.has(item.seq))
  for (const item of dropped) {
    if (item.role === 'tool') {
      claimed.add(item.seq)
      edits.push({ seq: item.seq, text: PRUNE_PLACEHOLDER, images: [], pos: position.get(item.seq) })
      notes.push(`item ${item.seq} is a tool result, so it was shortened to ${PRUNE_PLACEHOLDER} instead of removed`)
    } else if (item.role === 'assistant' && item.toolCalls !== undefined) {
      claimed.add(item.seq)
      notes.push(`item ${item.seq} carries tool calls whose results are still in your context, so it was kept`)
    }
  }
  const foldable = dropped.filter(item => !claimed.has(item.seq)).map(item => item.seq)
  for (const run of runsOf(foldable, seq => position.get(seq))) {
    const items = run.map(seq => view[position.get(seq)])
    ranges.push({
      items,
      seqs: run,
      startSeq: run[0],
      endSeq: run[run.length - 1],
      text: '',
      images: [],
      folded: run.length,
      pos: position.get(run[0]),
    })
  }
  const plan = { edits, ranges, adds, notes }
  const problem = pairingProblem(view, plan)
  if (problem !== undefined) return { reject: problem }
  return plan
}

/**
 * Admit all local images in a plan through the Host attachment service before committing any edit.
 * Fails atomically if attachments are unavailable or storage rejects an image.
 */
async function admitPlanImages(plan, attachments) {
  const targets = [...plan.edits, ...plan.ranges, ...plan.adds].filter(
    op => Array.isArray(op.images) && op.images.length > 0,
  )
  if (targets.length === 0) return { ok: true }
  if (attachments === null || attachments === undefined || typeof attachments.saveImages !== 'function') {
    return { reject: 'images cannot be attached because the host attachment service is unavailable' }
  }
  for (const target of targets) {
    try {
      target.imageRefs = await attachments.saveImages(
        target.images.map(({ data, mediaType, name }) => ({ data, mediaType, name })),
      )
    } catch (error) {
      return { reject: `could not store image attachment (${error.message})` }
    }
  }
  return { ok: true }
}

/**
 * Commit a plan as durable surface replacements and appends, in surface order.
 * @param session - session receiving the replacements.
 * @param plan - the plan to apply.
 * @returns the number of committed operations.
 */
function commitPlan(session, plan) {
  const operations = [
    ...plan.edits.map(edit => ({ kind: 'edit', ...edit })),
    ...plan.ranges.map(range => ({ kind: 'range', ...range })),
  ].sort((left, right) => left.pos - right.pos)
  let committed = 0
  for (const operation of operations) {
    if (operation.kind === 'edit') {
      const event = session.eventAt(operation.seq)
      if (event === undefined) continue
      if (event.type === 'tool/result') {
        session.append('tool/result', {
          ...event.data,
          message: { ...event.data.message, content: [{ type: 'text', text: operation.text }] },
        }, {
          surfaceOp: { op: 'replace', startSeq: operation.seq, endSeq: operation.seq },
          sourceEventSeqs: [operation.seq],
        })
      } else {
        session.append('user/message', {
          id: randomUUID(),
          role: 'user',
          content: buildMessageContent(operation.text, operation.imageRefs),
          source: { kind: 'freehand-edit', form: 'notice', summary: 'rewritten by the model' },
        }, {
          surfaceOp: { op: 'replace', startSeq: operation.seq, endSeq: operation.seq },
          sourceEventSeqs: [operation.seq],
        })
      }
      committed += 1
      continue
    }
    if (operation.kind === 'range') {
      const count = operation.seqs.length
      const hasImages = Array.isArray(operation.imageRefs) && operation.imageRefs.length > 0
      const text = operation.text.trim().length > 0
        ? operation.text
        : (hasImages ? '' : `[context pruned: ${count} message${count === 1 ? '' : 's'}]`)
      session.append('user/message', {
        id: randomUUID(),
        role: 'user',
        content: buildMessageContent(text, operation.imageRefs),
        source: {
          kind: 'freehand-prune',
          form: 'notice',
          summary: operation.folded === undefined
            ? `the model replaced ${count} messages`
            : `the model pruned ${count} messages`,
        },
      }, {
        surfaceOp: { op: 'replace', startSeq: operation.startSeq, endSeq: operation.endSeq },
        sourceEventSeqs: [...operation.seqs],
      })
      committed += 1
    }
  }
  for (const add of plan.adds) {
    session.append('user/message', {
      id: randomUUID(),
      role: 'user',
      content: buildMessageContent(add.text, add.imageRefs),
      source: { kind: 'freehand-edit', form: 'notice', summary: 'added by the model' },
    }, { surfaceOp: 'append' })
    committed += 1
  }
  return committed
}

/** Fold the session's provider usage since the last scan. */
function scanUsage(session, state) {
  const limit = Number(session.seq)
  for (let seq = state.scannedSeq; seq < limit; seq += 1) {
    const event = session.eventAt(seq)
    if (event === undefined) continue
    if (event.type !== 'assistant/message') continue
    const usage = event.data.usage
    if (usage === undefined || usage === null) continue
    state.usage.input += usage.inputTokens ?? 0
    state.usage.output += usage.outputTokens ?? 0
    state.usage.cacheRead += usage.cacheReadTokens ?? 0
    state.usage.cacheWrite += usage.cacheWriteTokens ?? 0
    const stepCost = usage.costUsd ?? usage.totalCostUsd ?? usage.cost
    if (typeof stepCost === 'number' && Number.isFinite(stepCost) && stepCost > 0) {
      state.usage.costUsd += stepCost
    }
  }
  state.scannedSeq = limit
}

/** Compact token counts: 12345 -> 12.3k. */
function short(number) {
  if (!Number.isFinite(number)) return '?'
  if (number < 1000) return String(Math.round(number))
  if (number < 1000000) return `${(number / 1000).toFixed(number < 10000 ? 1 : 0)}k`
  return `${(number / 1000000).toFixed(2)}M`
}

/** A signed compact count: +8.7k, -3.1k, +120. */
function signedShort(number) {
  const rounded = Math.round(number)
  if (rounded === 0) return '0'
  return `${rounded > 0 ? '+' : '-'}${short(Math.abs(rounded))}`
}

/** Whole numbers with thousands separators. */
function grouped(number) {
  return Math.round(number).toLocaleString('en-US')
}

/** Elapsed time, in Freehand's units. */
function elapsed(ms) {
  const seconds = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}.${Math.floor((seconds % 60) / 6)} min`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

/**
 * The exclude file git actually reads for a working tree.
 * `.git` is a directory in a plain repository, and a file holding `gitdir:` in a linked worktree or
 * a submodule; a linked worktree then keeps `info/` beside the common dir named by `commondir`.
 * @param start - directory to search upward from.
 * @returns the absolute exclude path, or undefined outside a repository.
 */
function gitExcludePath(start) {
  let directory = resolve(start)
  for (;;) {
    const dotGit = join(directory, '.git')
    let stats
    try {
      stats = statSync(dotGit)
    } catch {
      stats = undefined
    }
    if (stats !== undefined) {
      let gitDir = dotGit
      if (stats.isFile()) {
        let contents
        try {
          contents = readFileSync(dotGit, 'utf8')
        } catch {
          return undefined
        }
        const match = /^gitdir:\s*(.+)$/m.exec(contents)
        if (match === null) return undefined
        const target = match[1].trim()
        gitDir = isAbsolute(target) ? target : resolve(directory, target)
      }
      try {
        const common = readFileSync(join(gitDir, 'commondir'), 'utf8').trim()
        if (common.length > 0) gitDir = isAbsolute(common) ? common : resolve(gitDir, common)
      } catch {
        // A plain repository keeps no commondir.
      }
      return join(gitDir, 'info', 'exclude')
    }
    const parent = dirname(directory)
    if (parent === directory) return undefined
    directory = parent
  }
}

/**
 * Add `.freehand/` to the repository's own exclude file, once.
 * The project's `.gitignore` is never touched: untracked repository changes are the user's, not a
 * plugin's. Every failure is reported back and swallowed, so a read-only checkout cannot block a run.
 * @param start - the session working directory.
 * @returns one line describing what happened.
 */
function ensureGitExclude(start) {
  let path
  try {
    path = gitExcludePath(start)
  } catch (error) {
    return `skipped (${error.message})`
  }
  if (path === undefined) return 'no git repository above the workspace'
  try {
    let contents = ''
    try {
      contents = readFileSync(path, 'utf8')
    } catch {
      contents = ''
    }
    if (/^\s*\.freehand\/?\s*$/m.test(contents)) return 'already excluded in .git/info/exclude'
    mkdirSync(dirname(path), { recursive: true })
    appendFileSync(path, `${contents.length > 0 && !contents.endsWith('\n') ? '\n' : ''}# dsh-freehand-preset\n.freehand/\n`)
    return 'added .freehand/ to .git/info/exclude'
  } catch (error) {
    return `skipped (${error.message})`
  }
}

/** The one-line meter the model reads after every step, i.e. after every model call. */
function meterText(state, turn, step) {
  const meter = state.meter ?? { contextTokens: 0 }
  const window = meter.contextWindow
  const share = window === undefined || window === 0
    ? ''
    : ` (${((meter.contextTokens / window) * 100).toFixed(1)}% of ${grouped(window)})`
  const qualifier = meter.estimated === true ? ', estimated before the first request' : ''
  // How much context grew since the last curation, which is what decides whether to curate again.
  let delta = ''
  if (state.baselineTokens !== null && meter.estimated !== true) {
    const change = meter.contextTokens - state.baselineTokens
    if (state.edits > 0 || Math.abs(change) >= 2000) {
      const since = state.edits > 0 ? 'since last edit' : 'since the first call'
      delta = `, ${signedShort(change)} ${since}`
    }
  }
  const cacheNote = state.usage.cacheWrite > 0
    ? `${short(state.usage.cacheRead)} cached, ${short(state.usage.cacheWrite)} write`
    : `${short(state.usage.cacheRead)} cached`
  const parts = [
    `[freehand] turn ${turn}, step ${step}`,
    `context ${grouped(meter.contextTokens)} tokens${share}${qualifier}${delta}`,
    `${short(state.usage.input)} in (${cacheNote}) ${short(state.usage.output)} out`,
    `${elapsed(Date.now() - state.startedAt)} elapsed`,
  ]
  if (state.edits > 0) {
    const last = state.lastEdit === null ? '' : ` (last ${short(state.lastEdit.before)} -> ${short(state.lastEdit.after)})`
    parts.push(`${state.edits} context edit${state.edits === 1 ? '' : 's'}${last}`)
  }
  const cost = state.prices !== null
    ? (state.usage.input / 1e6) * state.prices.input
      + (state.usage.cacheRead / 1e6) * state.prices.cacheRead
      + (state.usage.cacheWrite / 1e6) * state.prices.cacheWrite
      + (state.usage.output / 1e6) * state.prices.output
    : state.usage.costUsd
  // `prices.currency` labels a configured price table (DeepSeek publishes CNY); the host's own
  // `usage.costUsd` is USD, so the default symbol stays `$`.
  if (cost > 0) parts.push(`${state.currency}${cost.toFixed(2)}`)
  // Every line, not just the first of a turn: in DSH a turn is one user message and can run for a
  // hundred steps, and upstream Freehand names its transcript path in the system prompt so the
  // affordance never goes stale mid-task. Repeating it here is what that amounts to in this host.
  parts.push(`context file: ${displayContextPath(state)}`)
  const lines = [parts.join(' | ')]
  if (state.status !== null && state.statusFresh) lines.push(`[freehand] ${state.status}`)
  return lines.join('\n')
}

/**
 * Register the editable-context mirror and the meter for every agent in this composition.
 * @param ctx - preset-scoped plugin context; listeners are disposed with it.
 * @param config - file placement and meter options.
 */
export function apply(ctx, config = {}) {
  const options = { ...DEFAULTS, ...config }
  const prices = config.prices === undefined || config.prices === null
    ? null
    : {
      input: Number(config.prices.input ?? 0),
      output: Number(config.prices.output ?? 0),
      cacheRead: Number(config.prices.cacheRead ?? config.prices.input ?? 0),
      cacheWrite: Number(config.prices.cacheWrite ?? config.prices.input ?? 0),
    }
  /** Symbol for the meter's cost column: a price table may be in any currency; host cost is USD. */
  const currency = prices === null ? '$' : String(config.prices.currency ?? '$')
  const shellCandidates = Array.isArray(options.keepTools) && options.keepTools.length > 0
    ? options.keepTools
    : process.platform === 'win32' ? ['pwsh', 'bash'] : ['bash', 'pwsh']
  const states = new WeakMap()

  const warn = (message) => {
    try {
      ctx.logger?.('freehand')?.warn?.(message)
    } catch {
      // A composition without a logger: the console keeps the diagnostic visible.
    }
    console.warn(`freehand: ${message}`)
  }

  /** Read a service without requiring this composition to provide it. */
  const serviceOf = (serviceName) => {
    try {
      const service = ctx.get(serviceName)
      if (service !== undefined && service !== null) return service
    } catch {
      // Not available here: fall through to the direct property.
    }
    const direct = ctx[serviceName]
    return direct === undefined ? null : direct
  }

  // Freehand gives the model exactly one tool. A restriction registered here, in the preset scope,
  // would be inherited by its own agents and would deny the preset's own shell with everything else,
  // so it is registered instead on each agent's own scope, where the inherited-name check can name
  // that shell and deny the rest. `agent/status` fires when a turn starts driving, before the step
  // that resolves the tool set, which is the earliest point that can still affect the first request.
  // A session is restricted once: resuming or retrying re-enters this listener, and a second
  // restriction would only stack an equivalent layer.
  const restricted = new WeakSet()
  const ensureOneTool = (agent) => {
    if (options.singleTool === false) return
    const session = agent.session
    if (restricted.has(session) || states.get(session)?.keepTool !== null) return
    let tools
    try {
      tools = agent.ctx.tools
    } catch (error) {
      warn(`could not reach the tool registry from the agent scope (${error.message})`)
      return
    }
    if (tools === undefined || typeof tools.restrict !== 'function') return
    // Each shell name alone first, then the whole set, so a composition that mounts only one shell
    // is narrowed to that one whatever the platform, and one that mounts both keeps both.
    const attempts = [...shellCandidates.map(shell => [shell]), [...shellCandidates]]
    for (const allowed of attempts) {
      try {
        tools.restrict({ allow: allowed })
      } catch {
        continue
      }
      restricted.add(session)
      const state = states.get(session)
      if (state !== undefined) {
        state.keepTool = allowed.join(', ')
        state.toolsNote = `${allowed.join(', ')} only; every other tool this Host mounts is denied`
      }
      return
    }
    restricted.add(session)
    const state = states.get(session)
    if (state !== undefined) {
      state.toolsNote = 'unrestricted (failed to restrict inherited tools; see host logs)'
    }
    warn(`could not keep any of ${shellCandidates.join(', ')}; the inherited tool list stays unrestricted`)
  }

  const stateFor = (agent) => {
    const session = agent.session
    const known = states.get(session)
    if (known !== undefined) return known
    const directories = serviceOf('workingDirectory')
    let cwd = process.cwd()
    if (directories !== null) {
      try {
        cwd = directories.get(session)
      } catch {
        cwd = process.cwd()
      }
    }
    const state = {
      path: resolveContextPath(cwd, options.file, session.id, options.sessionScoped),
      workspace: cwd,
      tokenMeter: serviceOf('tokenMeter'),
      prices,
      currency,
      view: null,
      written: null,
      blocked: null,
      scannedSeq: Number(session.seq),
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 },
      startedAt: Date.now(),
      edits: 0,
      keepTool: null,
      toolsNote: options.singleTool === false
        ? 'unrestricted (singleTool: false)'
        : `${shellCandidates.join(' or ')} only; every inherited tool is denied once the first turn starts`,
      gitNote: null,
      lastEdit: null,
      baselineTokens: null,
      status: null,
      statusFresh: false,
      meter: null,
    }
    states.set(session, state)
    return state
  }

  const write = (state, items, status) => {
    if (state.gitNote === null && options.gitExclude !== false) {
      state.gitNote = ensureGitExclude(state.workspace)
    }
    const document = {
      file: 'This file is your context: the messages the model will be sent, in order, with durable ids. You may rewrite it however you like.',
      how_to_edit: HOW_TO_EDIT,
      tools: state.toolsNote,
      ...state.gitNote === null ? {} : { workspace: state.gitNote },
      ...state.prices === null && state.usage.costUsd === 0
        ? { pricing: 'dollar cost omitted (configure config.prices on the freehand-context row to display $)' }
        : {},
      status,
      items,
    }
    const json = `${JSON.stringify(document, null, 1)}\n`
    mkdirSync(dirname(state.path), { recursive: true })
    const temporary = `${state.path}.tmp`
    writeFileSync(temporary, json, 'utf8')
    renameSync(temporary, state.path)
    state.written = json
    state.blocked = null
    state.view = items
    state.status = status
  }

  // The size to show the model is what the next request will carry: the priced current surface.
  // `totalTokens` is anchored on provider usage and drifts with cache reporting, and it reads 0
  // before the first call, so it is only the last resort.
  const measure = (session, state) => {
    const heuristic = Math.ceil((state.view ?? []).reduce((total, item) => total + (item.text?.length ?? 0), 0) / 3.6)
    if (state.tokenMeter === null) return { contextTokens: heuristic }
    try {
      const measurement = state.tokenMeter.measure(session)
      const contextTokens = measurement.surfaceTokens || measurement.totalTokens || heuristic
      let contextWindow
      try {
        contextWindow = state.tokenMeter.contextPressure(session).contextWindow
      } catch {
        contextWindow = undefined
      }
      return {
        contextTokens,
        ...contextWindow === undefined || contextWindow === 0 ? {} : { contextWindow },
      }
    } catch {
      return { contextTokens: heuristic }
    }
  }

  /** Adopt an edited file. Leaves `state.blocked` set when the edit cannot be applied. */
  const adopt = async (session, state, raw) => {
    let document
    try {
      document = JSON.parse(raw)
    } catch (error) {
      state.blocked = raw
      state.status = `context edit not applied: the file is not valid JSON (${error.message}). Your text is untouched; fix the file and it applies on the next turn`
      state.statusFresh = true
      return
    }
    // Index against the surface as it is now, but only accept ids from the version the model read:
    // replay needs the current order, and a guessed id must never be applied.
    const view = buildItems(session, options.maxItemChars)
    const knownSeqs = new Set((state.view ?? []).map(item => item.seq))
    const plan = planEdits(view, document, knownSeqs, options, state.workspace)
    if (plan.reject !== undefined) {
      state.blocked = raw
      state.status = `context edit not applied: ${plan.reject}. Your file is untouched; fix it and it applies on the next turn`
      state.statusFresh = true
      return
    }
    const admitted = await admitPlanImages(plan, serviceOf('attachments'))
    if (admitted.reject !== undefined) {
      state.blocked = raw
      state.status = `context edit not applied: ${admitted.reject}. Your file is untouched; fix it and it applies on the next turn`
      state.statusFresh = true
      return
    }
    const before = measure(session, state).contextTokens
    let committed
    try {
      committed = commitPlan(session, plan)
    } catch (error) {
      state.blocked = raw
      state.status = `context edit not applied: the session refused a replacement (${error.message})`
      state.statusFresh = true
      return
    }
    if (committed === 0) {
      if (plan.notes.length > 0) {
        state.status = `no context changes applied. Notes: ${plan.notes.join('; ')}.`
        state.statusFresh = true
      }
      write(state, buildItems(session, options.maxItemChars), state.status)
      return
    }
    const after = measure(session, state).contextTokens
    state.edits += 1
    state.lastEdit = { before, after }
    state.baselineTokens = after
    const notes = plan.notes.length > 0 ? ` Notes: ${plan.notes.join('; ')}.` : ''
    state.status = `context edit applied: ${committed} change${committed === 1 ? '' : 's'}, ${grouped(before)} -> ${grouped(after)} context tokens.${notes}`
    state.statusFresh = true
    write(state, buildItems(session, options.maxItemChars), state.status)
  }

  ctx.on('agent/status', ({ agent, status }) => {
    if (status !== 'running') return
    stateFor(agent)
    ensureOneTool(agent)
  })

  // Suppress Host-level `repeat-tool-reminder` injections on Freehand agents (A1 non-intervention).
  if (options.suppressRepeatReminder !== false) {
    ctx.on('tools/post-execute', async (_exec, _result, next) => {
      const decision = await next()
      if (decision === null || decision === undefined || !Array.isArray(decision.additionalContexts)) {
        return decision
      }
      const filtered = decision.additionalContexts.filter(
        message => message?.source?.kind !== 'repeat-tool-reminder',
      )
      if (filtered.length === decision.additionalContexts.length) return decision
      if (filtered.length === 0) {
        const { additionalContexts: _omitted, ...rest } = decision
        return rest
      }
      return { ...decision, additionalContexts: filtered }
    }, { prepend: true })
  }

  ctx.on('agent/pre-step', async (payload, next) => {
    const { agent, turn, step } = payload
    const session = agent.session
    const state = stateFor(agent)

    // The model may have edited the file during its last tool call: adopt it before this request.
    let raw = null
    try {
      raw = readFileSync(state.path, 'utf8')
    } catch {
      raw = null
    }
    // Adopt only a file this session wrote: a workspace can hold more than one session, and another
    // session's file must not be read as an edit of this one's context.
    if (state.written !== null && raw !== null && raw !== state.written && raw !== state.blocked) {
      await adopt(session, state, raw)
    }

    // Re-mirror the surface, but never over an edit we could not apply.
    const pristine = state.written === null || raw === null || raw === state.written
    if (pristine) {
      const items = buildItems(session, options.maxItemChars)
      if (state.written === null || JSON.stringify(items) !== JSON.stringify(state.view)) {
        write(state, items, state.status)
      }
    }

    const decision = await next()
    if (decision.kind === 'reject' || options.meter === false) return decision

    scanUsage(session, state)
    state.meter = measure(session, state)
    // The first pre-step runs before the loop commits its system prompt and the question, so the
    // surface is empty there: the admitted messages are the only thing to count.
    const pendingChars = (decision.messages ?? []).reduce((total, message) => total
      + (Array.isArray(message.content) ? message.content : [])
        .reduce((chars, block) => chars + (block.type === 'text' ? block.text.length : 0), 0), 0)
    if (pendingChars > 0) {
      state.meter = {
        ...state.meter,
        contextTokens: state.meter.contextTokens + Math.ceil(pendingChars / 3.6),
        ...state.meter.contextTokens === 0 ? { estimated: true } : {},
      }
    }
    if (state.baselineTokens === null && state.meter.estimated !== true) {
      state.baselineTokens = state.meter.contextTokens
    }
    const message = {
      id: randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: meterText(state, turn, step) }],
      source: { kind: 'freehand-meter', form: 'notice', summary: `freehand meter, turn ${turn} step ${step}` },
    }
    state.statusFresh = false
    // Step 1 of a turn: the message being answered is not on the surface yet, so the meter rides with
    // the admitted messages and lands after it. Later steps: the tool results are already committed,
    // so appending keeps the meter last.
    if (step === 1 && decision.messages.length > 0) return { ...decision, messages: [...decision.messages, message] }
    session.append('user/message', message, { surfaceOp: 'append' })
    return decision
  }, { prepend: true })
}

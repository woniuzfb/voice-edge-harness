/**
 * Deterministic CLI parser and attachment gate for the `/ve` slash command.
 *
 * @module @deepseek-ai/dsh-command-ve/cli
 */

import type { VeCliParseResult, VeDecisionKind } from './types.ts'

/** Canonical usage summary rendered for bare `/ve` and invalid invocations. */
export const VE_USAGE = [
  'Usage:',
  '  /ve',
  '  /ve task [requirement]',
  '  /ve resume <draft_id> [note]',
  '  /ve revise <draft_id> <instruction_or_review_path>',
  '  /ve audit <draft_id> [--loop [--max-rounds N]]',
  '  /ve check <draft_id>',
  '  /ve freeze <draft_id>',
  '  /ve review [--include-deferred]',
  '  /ve decide <prop_id> <merged_global|local_only|rejected|deferred> [--next-review-at <ISO>] [note]',
  '  /ve status',
].join('\n')

/** Default maximum rounds for `/ve audit <draft_id> --loop`. */
export const DEFAULT_AUDIT_LOOP_MAX_ROUNDS = 5

const ATTACHMENT_ALLOWED_COMMANDS: ReadonlySet<string> = new Set(['task', 'resume', 'revise'])
const VALID_DECISIONS: ReadonlySet<string> = new Set(['merged_global', 'local_only', 'rejected', 'deferred'])
const SAFE_DRAFT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u

/**
 * Check whether a `draft_id` token is strictly safe as a single directory name
 * (no path traversal, separators, NUL bytes, or leading punctuation).
 *
 * @param id - Candidate `draft_id` string.
 * @returns `true` when `id` matches the safe identifier pattern and does not contain `..`.
 */
export function isSafeDraftId(id: string): boolean {
  return SAFE_DRAFT_ID_PATTERN.test(id) && !id.includes('..')
}

/**
 * Check whether a string is a valid ISO-8601 date/timestamp accepted by `--next-review-at`.
 *
 * @param value - Raw timestamp token from CLI arguments.
 * @returns `true` when the value is a valid ISO-8601 date string.
 */
function isValidIsoTimestamp(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?)?$/u.test(value)) {
    return false
  }
  return !Number.isNaN(Date.parse(value))
}

/**
 * Split the first whitespace-delimited token from the remainder of a string.
 *
 * @param text - Trimmed input string.
 * @returns Tuple `[firstToken, remainder]`.
 */
function splitFirstToken(text: string): [string, string] {
  const idx = text.search(/\s/u)
  if (idx === -1) return [text, '']
  return [text.slice(0, idx), text.slice(idx).trim()]
}

/**
 * Parse `/ve audit <draft_id> [--loop [--max-rounds N]]` arguments.
 *
 * @param rest - Trimmed argument string after `audit`.
 * @returns Parsed audit command or error result.
 */
function parseAuditArgs(rest: string): VeCliParseResult {
  if (rest.length === 0) {
    return { ok: false, error: 'Missing <draft_id> for /ve audit.' }
  }
  const [draftId, ...flagTokens] = rest.split(/\s+/u) as [string, ...string[]]
  if (!isSafeDraftId(draftId)) {
    return { ok: false, error: `Invalid draft_id: ${draftId}` }
  }
  let loop = false
  let maxRounds = DEFAULT_AUDIT_LOOP_MAX_ROUNDS
  let hasMaxRounds = false

  for (let i = 0; i < flagTokens.length; i += 1) {
    const token = flagTokens[i]
    if (token === '--loop') {
      loop = true
      continue
    }
    if (token === '--max-rounds') {
      const value = flagTokens[i + 1]
      if (value === undefined || !/^[1-9]\d*$/u.test(value)) {
        return { ok: false, error: 'Invalid --max-rounds value: expected a positive integer.' }
      }
      maxRounds = Number(value)
      hasMaxRounds = true
      i += 1
      continue
    }
    return { ok: false, error: `Unknown argument for /ve audit: ${String(token)}` }
  }

  if (hasMaxRounds && !loop) {
    return { ok: false, error: '--max-rounds requires --loop.' }
  }

  return {
    ok: true,
    command: {
      kind: 'audit',
      draftId,
      loop,
      maxRounds,
    },
  }
}

/**
 * Parse `/ve decide <prop_id> <decision> [--next-review-at <ISO>] [note]` arguments.
 *
 * @param rest - Trimmed argument string after `decide`.
 * @returns Parsed decide command or error result.
 */
function parseDecideArgs(rest: string): VeCliParseResult {
  if (rest.length === 0) {
    return { ok: false, error: 'Missing <prop_id> and <decision> for /ve decide.' }
  }
  const [propId, afterProp] = splitFirstToken(rest)
  if (afterProp.length === 0) {
    return { ok: false, error: 'Missing <decision> for /ve decide.' }
  }
  const [decisionRaw, afterDecision] = splitFirstToken(afterProp)
  if (!VALID_DECISIONS.has(decisionRaw)) {
    return {
      ok: false,
      error: `Invalid decision "${decisionRaw}": expected merged_global, local_only, rejected, or deferred.`,
    }
  }
  const decision = decisionRaw as VeDecisionKind
  let nextReviewAt: string | undefined
  let noteRemainder = afterDecision

  const [firstNoteToken, afterFlag] = splitFirstToken(noteRemainder)
  if (firstNoteToken === '--next-review-at') {
    if (afterFlag.length === 0) {
      return { ok: false, error: 'Missing ISO timestamp after --next-review-at.' }
    }
    const [isoCandidate, afterIso] = splitFirstToken(afterFlag)
    if (!isValidIsoTimestamp(isoCandidate)) {
      return { ok: false, error: `Invalid --next-review-at ISO timestamp: ${isoCandidate}` }
    }
    nextReviewAt = isoCandidate
    noteRemainder = afterIso
  }

  if (decision === 'deferred' && nextReviewAt === undefined) {
    return { ok: false, error: 'Decision "deferred" requires --next-review-at <ISO>.' }
  }
  if (decision !== 'deferred' && nextReviewAt !== undefined) {
    return { ok: false, error: '--next-review-at is only allowed when decision is "deferred".' }
  }

  return {
    ok: true,
    command: {
      kind: 'decide',
      propId,
      decision,
      ...(nextReviewAt === undefined ? {} : { nextReviewAt }),
      ...(noteRemainder.length === 0 ? {} : { note: noteRemainder }),
    },
  }
}

/**
 * Parse a `/ve` slash command input string and enforce attachment gating.
 *
 * Only `task`, `resume`, and `revise` permit attachments. Bare `/ve`, `audit`,
 * `check`, `freeze`, `review`, `decide`, and `status` immediately reject attachments.
 * Reserved subcommand words inside `/ve task ...` (such as `/ve task review auth middleware`)
 * always route to `task`.
 *
 * @param rawInput - Raw text following `/ve`.
 * @param hasAttachments - Whether the invocation carries any attachments; defaults to `false`.
 * @returns Parsed command union or a deterministic error message.
 */
export function parseVeCommand(rawInput: string, hasAttachments = false): VeCliParseResult {
  const trimmed = rawInput.trim()
  if (trimmed.length === 0) {
    if (hasAttachments) {
      return {
        ok: false,
        error: 'Attachments are only allowed for /ve task, /ve resume, and /ve revise.',
      }
    }
    return { ok: true, command: { kind: 'bare' } }
  }

  const [head, rest] = splitFirstToken(trimmed)
  const subcommand = head.toLowerCase()

  if (hasAttachments && !ATTACHMENT_ALLOWED_COMMANDS.has(subcommand)) {
    return {
      ok: false,
      error: `Attachments are not allowed for /ve ${subcommand}. Only /ve task, /ve resume, and /ve revise accept attachments.`,
    }
  }

  switch (subcommand) {
    case 'task': {
      return {
        ok: true,
        command: {
          kind: 'task',
          ...(rest.length === 0 ? {} : { requirement: rest }),
        },
      }
    }
    case 'resume': {
      if (rest.length === 0) {
        return { ok: false, error: 'Missing <draft_id> for /ve resume.' }
      }
      const [draftId, note] = splitFirstToken(rest)
      if (!isSafeDraftId(draftId)) {
        return { ok: false, error: `Invalid draft_id: ${draftId}` }
      }
      return {
        ok: true,
        command: {
          kind: 'resume',
          draftId,
          ...(note.length === 0 ? {} : { note }),
        },
      }
    }
    case 'revise': {
      if (rest.length === 0) {
        return { ok: false, error: 'Missing <draft_id> and revision target for /ve revise.' }
      }
      const [draftId, target] = splitFirstToken(rest)
      if (!isSafeDraftId(draftId)) {
        return { ok: false, error: `Invalid draft_id: ${draftId}` }
      }
      if (target.length === 0) {
        return { ok: false, error: 'Missing instruction or review path for /ve revise.' }
      }
      return { ok: true, command: { kind: 'revise', draftId, target } }
    }
    case 'audit':
      return parseAuditArgs(rest)
    case 'check': {
      if (rest.length === 0 || /\s/u.test(rest)) {
        return { ok: false, error: 'Expected exactly one <draft_id> for /ve check.' }
      }
      if (!isSafeDraftId(rest)) {
        return { ok: false, error: `Invalid draft_id: ${rest}` }
      }
      return { ok: true, command: { kind: 'check', draftId: rest } }
    }
    case 'freeze': {
      if (rest.length === 0 || /\s/u.test(rest)) {
        return { ok: false, error: 'Expected exactly one <draft_id> for /ve freeze.' }
      }
      if (!isSafeDraftId(rest)) {
        return { ok: false, error: `Invalid draft_id: ${rest}` }
      }
      return { ok: true, command: { kind: 'freeze', draftId: rest } }
    }
    case 'review': {
      if (rest.length === 0) {
        return { ok: true, command: { kind: 'review', includeDeferred: false } }
      }
      if (rest === '--include-deferred') {
        return { ok: true, command: { kind: 'review', includeDeferred: true } }
      }
      return { ok: false, error: `Unknown argument for /ve review: ${rest}` }
    }
    case 'decide':
      return parseDecideArgs(rest)
    case 'status': {
      if (rest.length > 0) {
        return { ok: false, error: `/ve status does not accept arguments: ${rest}` }
      }
      return { ok: true, command: { kind: 'status' } }
    }
    default:
      return { ok: false, error: `Unknown /ve subcommand "${head}".\n${VE_USAGE}` }
  }
}

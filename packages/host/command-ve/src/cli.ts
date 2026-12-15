/**
 * Deterministic CLI parser and attachment gate for the `/ve` slash command.
 *
 * @module @deepseek-ai/dsh-command-ve/cli
 */

import type { VeCliParseResult, VeDecisionKind, VeRunMode, VeSubcommandName } from './types.ts'

/** Canonical usage summary rendered for bare `/ve` and invalid invocations. */
export const VE_USAGE = [
  'Usage:',
  '  /ve',
  '  /ve task [requirement]',
  '  /ve resume <draft_id> [instruction]',
  '  /ve audit <draft_id> [--max-rounds N] [--read-only]',
  '  /ve check <draft_id>',
  '  /ve close <draft_id>',
  '  /ve freeze <draft_id>',
  '  /ve run impl <draft_id>',
  '  /ve run audit <draft_id> [--max-rounds N] [--read-only]',
  '  /ve review [--include-deferred]',
  '  /ve decide <prop_id> <merged_global|local_only|rejected|deferred> [--next-review-at <ISO>] [note]',
  '  /ve status',
].join('\n')

/** Default maximum rounds for `/ve audit` and `/ve run audit`. */
export const DEFAULT_AUDIT_MAX_ROUNDS = 3

/** Result of resolving a CLI token against a controlled candidate list by unique prefix. */
export type PrefixResolution<T extends string> =
  | { readonly kind: 'match'; readonly value: T }
  | { readonly kind: 'ambiguous'; readonly matches: readonly T[] }
  | { readonly kind: 'none' }

const VE_SUBCOMMANDS: readonly VeSubcommandName[] = [
  'task',
  'resume',
  'audit',
  'check',
  'close',
  'freeze',
  'review',
  'decide',
  'status',
  'run',
]

const VE_DECISION_KINDS: readonly VeDecisionKind[] = [
  'merged_global',
  'local_only',
  'rejected',
  'deferred',
]

const VE_RUN_MODES: readonly VeRunMode[] = ['impl', 'audit']

const ATTACHMENT_ALLOWED_COMMANDS: ReadonlySet<VeSubcommandName> = new Set(['task', 'resume'])
const SAFE_DRAFT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u

/**
 * Resolve a raw CLI token against a controlled list of lowercase canonical candidates
 * using case-insensitive exact-match precedence followed by unique prefix matching.
 *
 * @param rawInput - Raw user-supplied token.
 * @param candidates - Controlled canonical candidate list in display order.
 * @returns A `match` when exact or unique prefix hits, `ambiguous` when multiple prefixes hit, or `none`.
 */
export function resolveUniquePrefix<T extends string>(
  rawInput: string,
  candidates: readonly T[],
): PrefixResolution<T> {
  const normalized = rawInput.toLowerCase()
  if (normalized.length === 0) {
    return { kind: 'none' }
  }
  let matched: T | undefined
  const ambiguousMatches: T[] = []
  for (const candidate of candidates) {
    if (candidate === normalized) {
      return { kind: 'match', value: candidate }
    }
    if (candidate.startsWith(normalized)) {
      if (matched === undefined) {
        matched = candidate
      } else {
        if (ambiguousMatches.length === 0) {
          ambiguousMatches.push(matched)
        }
        ambiguousMatches.push(candidate)
      }
    }
  }
  if (ambiguousMatches.length > 0) {
    return { kind: 'ambiguous', matches: ambiguousMatches }
  }
  if (matched !== undefined) {
    return { kind: 'match', value: matched }
  }
  return { kind: 'none' }
}

/**
 * Resolve a raw token against a controlled candidate list and map ambiguity or misses to CLI errors.
 *
 * @param rawInput - Raw user-supplied token.
 * @param candidates - Controlled canonical candidate list in display order.
 * @param label - Static human-readable label for ambiguity errors.
 * @param unknownError - Error message returned when no candidate matches.
 * @returns Resolved canonical value or deterministic error result.
 */
function resolveControlledToken<T extends string>(
  rawInput: string,
  candidates: readonly T[],
  label: string,
  unknownError: string,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string } {
  const resolved = resolveUniquePrefix(rawInput, candidates)
  if (resolved.kind === 'match') {
    return { ok: true, value: resolved.value }
  }
  if (resolved.kind === 'ambiguous') {
    return {
      ok: false,
      error: `Ambiguous ${label} "${rawInput}": matches ${resolved.matches.join(', ')}.`,
    }
  }
  return { ok: false, error: unknownError }
}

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

type ParsedAuditOptionsResult =
  | { readonly ok: true; readonly draftId: string; readonly readOnly: boolean; readonly maxRounds: number }
  | { readonly ok: false; readonly error: string }

/**
 * Shared parser for `/ve audit <draft_id> [--max-rounds N] [--read-only]` and
 * `/ve run audit <draft_id> [--max-rounds N] [--read-only]`.
 *
 * `--read-only` and `--max-rounds N` are orthogonal and valid in any order;
 * the removed `--loop` flag is rejected deterministically.
 */
function parseAuditOptions(
  rest: string,
  commandLabel: '/ve audit' | '/ve run audit',
): ParsedAuditOptionsResult {
  if (rest.length === 0) {
    return {
      ok: false,
      error: `Missing <draft_id> for ${commandLabel}. Usage: ${commandLabel} <draft_id> [--max-rounds N] [--read-only]`,
    }
  }
  const [draftId, ...flagTokens] = rest.split(/\s+/u) as [string, ...string[]]
  if (!isSafeDraftId(draftId)) {
    return {
      ok: false,
      error: `Invalid draft_id: ${draftId}. Expected a single safe identifier (alphanumeric start; letters, digits, ".", "_", "-"; no ".." or path separators).`,
    }
  }
  let readOnly = false
  let maxRounds = DEFAULT_AUDIT_MAX_ROUNDS

  for (let i = 0; i < flagTokens.length; i += 1) {
    const token = flagTokens[i]
    if (token === '--loop') {
      return {
        ok: false,
        error: `Unknown argument for ${commandLabel}: --loop (revisable multi-round audit is now the default; use --read-only for read-only audit).`,
      }
    }
    if (token === '--read-only') {
      readOnly = true
      continue
    }
    if (token === '--max-rounds') {
      const value = flagTokens[i + 1]
      if (value === undefined || !/^[1-9]\d*$/u.test(value)) {
        return {
          ok: false,
          error: `Invalid --max-rounds value: expected a positive integer (>= 1). Usage: ${commandLabel} <draft_id> [--max-rounds N] [--read-only]`,
        }
      }
      maxRounds = Number(value)
      i += 1
      continue
    }
    return {
      ok: false,
      error: `Unknown argument for ${commandLabel}: ${String(token)}. Usage: ${commandLabel} <draft_id> [--max-rounds N] [--read-only]`,
    }
  }

  return {
    ok: true,
    draftId,
    readOnly,
    maxRounds,
  }
}

/**
 * Parse `/ve audit <draft_id> [--max-rounds N] [--read-only]` arguments.
 *
 * @param rest - Trimmed argument string after `audit`.
 * @returns Parsed audit command or error result.
 */
function parseAuditArgs(rest: string): VeCliParseResult {
  const parsed = parseAuditOptions(rest, '/ve audit')
  if (!parsed.ok) {
    return parsed
  }
  return {
    ok: true,
    command: {
      kind: 'audit',
      draftId: parsed.draftId,
      readOnly: parsed.readOnly,
      maxRounds: parsed.maxRounds,
    },
  }
}

/**
 * Parse `/ve run <impl|audit> ...` arguments with unambiguous level-2 prefix shorthand.
 *
 * @param rest - Trimmed argument string after `run`.
 * @returns Parsed run command or error result.
 */
function parseRunArgs(rest: string): VeCliParseResult {
  if (rest.length === 0) {
    return {
      ok: false,
      error: 'Missing target mode (impl|audit) and <draft_id> for /ve run. Usage: /ve run impl <draft_id> | /ve run audit <draft_id> [--max-rounds N] [--read-only]',
    }
  }
  const [modeRaw, afterMode] = splitFirstToken(rest)
  const resolvedMode = resolveControlledToken(
    modeRaw,
    VE_RUN_MODES,
    '/ve run target',
    `Unknown /ve run target "${modeRaw}": expected impl or audit. Usage: /ve run impl <draft_id> | /ve run audit <draft_id> [--max-rounds N] [--read-only]`,
  )
  if (!resolvedMode.ok) {
    return resolvedMode
  }
  if (resolvedMode.value === 'impl') {
    if (afterMode.length === 0 || /\s/u.test(afterMode)) {
      return {
        ok: false,
        error: 'Expected exactly one <draft_id> for /ve run impl. Usage: /ve run impl <draft_id>',
      }
    }
    if (!isSafeDraftId(afterMode)) {
      return { ok: false, error: `Invalid draft_id: ${afterMode}` }
    }
    return {
      ok: true,
      command: { kind: 'run', mode: 'impl', draftId: afterMode },
    }
  }
  const parsedAudit = parseAuditOptions(afterMode, '/ve run audit')
  if (!parsedAudit.ok) {
    return parsedAudit
  }
  return {
    ok: true,
    command: {
      kind: 'run',
      mode: 'audit',
      draftId: parsedAudit.draftId,
      readOnly: parsedAudit.readOnly,
      maxRounds: parsedAudit.maxRounds,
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
    return {
      ok: false,
      error: 'Missing <prop_id> and <decision> for /ve decide. Usage: /ve decide <prop_id> <merged_global|local_only|rejected|deferred> [--next-review-at <ISO>] [note]',
    }
  }
  const [propId, afterProp] = splitFirstToken(rest)
  if (afterProp.length === 0) {
    return {
      ok: false,
      error: 'Missing <decision> for /ve decide. Allowed: merged_global | local_only | rejected | deferred. Usage: /ve decide <prop_id> <decision> [--next-review-at <ISO>] [note]',
    }
  }
  const [decisionRaw, afterDecision] = splitFirstToken(afterProp)
  const resolvedDecision = resolveControlledToken(
    decisionRaw,
    VE_DECISION_KINDS,
    'decision',
    `Invalid decision "${decisionRaw}": expected merged_global, local_only, rejected, or deferred.`,
  )
  if (!resolvedDecision.ok) {
    return resolvedDecision
  }
  const decision = resolvedDecision.value
  let nextReviewAt: string | undefined
  let noteRemainder = afterDecision

  const [firstNoteToken, afterFlag] = splitFirstToken(noteRemainder)
  if (firstNoteToken === '--next-review-at') {
    if (afterFlag.length === 0) {
      return {
        ok: false,
        error: 'Missing ISO timestamp after --next-review-at (e.g. --next-review-at 2026-12-31T00:00:00Z).',
      }
    }
    const [isoCandidate, afterIso] = splitFirstToken(afterFlag)
    if (!isValidIsoTimestamp(isoCandidate)) {
      return {
        ok: false,
        error: `Invalid --next-review-at ISO timestamp: ${isoCandidate}. Expected ISO-8601 format (e.g. 2026-12-31 or 2026-12-31T00:00:00Z).`,
      }
    }
    nextReviewAt = isoCandidate
    noteRemainder = afterIso
  }

  if (decision === 'deferred' && nextReviewAt === undefined) {
    return {
      ok: false,
      error: 'Decision "deferred" requires --next-review-at <ISO> (e.g. /ve decide <prop_id> deferred --next-review-at 2026-12-31T00:00:00Z).',
    }
  }
  if (decision !== 'deferred' && nextReviewAt !== undefined) {
    return {
      ok: false,
      error: '--next-review-at is only allowed when decision is "deferred"; remove --next-review-at or use decision "deferred".',
    }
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
 * Only `task` and `resume` permit attachments. Bare `/ve`, `audit`, `check`,
 * `close`, `freeze`, `run`, `review`, `decide`, and `status` immediately reject attachments.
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
        error: 'Attachments are only allowed for /ve task and /ve resume.',
      }
    }
    return { ok: true, command: { kind: 'bare' } }
  }

  const [head, rest] = splitFirstToken(trimmed)
  const resolvedSubcommand = resolveControlledToken(
    head,
    VE_SUBCOMMANDS,
    '/ve subcommand',
    `Unknown /ve subcommand "${head}".\n${VE_USAGE}`,
  )
  if (!resolvedSubcommand.ok) {
    return resolvedSubcommand
  }
  const subcommand = resolvedSubcommand.value

  if (hasAttachments && !ATTACHMENT_ALLOWED_COMMANDS.has(subcommand)) {
    return {
      ok: false,
      error: `Attachments are not allowed for /ve ${subcommand}. Only /ve task and /ve resume accept attachments.`,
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
        return {
          ok: false,
          error: 'Missing <draft_id> for /ve resume. Usage: /ve resume <draft_id> [instruction]',
        }
      }
      const [draftId, instruction] = splitFirstToken(rest)
      if (!isSafeDraftId(draftId)) {
        return {
          ok: false,
          error: `Invalid draft_id: ${draftId}. Expected a single safe identifier (alphanumeric start; letters, digits, ".", "_", "-"; no ".." or path separators).`,
        }
      }
      return {
        ok: true,
        command: {
          kind: 'resume',
          draftId,
          ...(instruction.length === 0 ? {} : { instruction }),
        },
      }
    }
    case 'audit':
      return parseAuditArgs(rest)
    case 'check': {
      if (rest.length === 0 || /\s/u.test(rest)) {
        return {
          ok: false,
          error: 'Expected exactly one <draft_id> for /ve check. Usage: /ve check <draft_id>',
        }
      }
      if (!isSafeDraftId(rest)) {
        return {
          ok: false,
          error: `Invalid draft_id: ${rest}. Expected a single safe identifier (alphanumeric start; letters, digits, ".", "_", "-"; no ".." or path separators).`,
        }
      }
      return { ok: true, command: { kind: 'check', draftId: rest } }
    }
    case 'close': {
      if (rest.length === 0 || /\s/u.test(rest)) {
        return {
          ok: false,
          error: 'Expected exactly one <draft_id> for /ve close. Usage: /ve close <draft_id>',
        }
      }
      if (!isSafeDraftId(rest)) {
        return {
          ok: false,
          error: `Invalid draft_id: ${rest}. Expected a single safe identifier (alphanumeric start; letters, digits, ".", "_", "-"; no ".." or path separators).`,
        }
      }
      return { ok: true, command: { kind: 'close', draftId: rest } }
    }
    case 'freeze': {
      if (rest.length === 0 || /\s/u.test(rest)) {
        return {
          ok: false,
          error: 'Expected exactly one <draft_id> for /ve freeze. Usage: /ve freeze <draft_id>',
        }
      }
      if (!isSafeDraftId(rest)) {
        return {
          ok: false,
          error: `Invalid draft_id: ${rest}. Expected a single safe identifier (alphanumeric start; letters, digits, ".", "_", "-"; no ".." or path separators).`,
        }
      }
      return { ok: true, command: { kind: 'freeze', draftId: rest } }
    }
    case 'run':
      return parseRunArgs(rest)
    case 'review': {
      if (rest.length === 0) {
        return { ok: true, command: { kind: 'review', includeDeferred: false } }
      }
      if (rest === '--include-deferred') {
        return { ok: true, command: { kind: 'review', includeDeferred: true } }
      }
      return {
        ok: false,
        error: `Unknown argument for /ve review: ${rest}. Usage: /ve review [--include-deferred]`,
      }
    }
    case 'decide':
      return parseDecideArgs(rest)
    case 'status': {
      if (rest.length > 0) {
        return {
          ok: false,
          error: `/ve status does not accept arguments: ${rest}. Usage: /ve status`,
        }
      }
      return { ok: true, command: { kind: 'status' } }
    }
  }
}

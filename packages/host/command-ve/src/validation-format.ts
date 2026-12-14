/**
 * Pure, read-only, two-layer deduplicating formatters for repo artifact checks,
 * draft gate checks, `/ve freeze` rejections, and Foreman follow-up summaries.
 *
 * Strictly acyclic: imports only `./types.ts` and `./validation-hints.ts`.
 *
 * @module @deepseek-ai/dsh-command-ve/validation-format
 */

import type {
  ArtifactKind,
  ArtifactValidationIssue,
  RepoArtifactsCheckResult,
} from './types.ts'
import {
  DRAFT_GATE_FIXES,
  MINIMAL_ARTIFACT_EXAMPLES,
  type DraftGateFailureCategory,
  type MinimalExampleArtifactType,
} from './validation-hints.ts'

const ALLOWED_CLAUSE_PATTERN = /\b(Allowed(?: keys)?):\s*([^;\n)]+?)(?:\.(?=\s*(?:\)|;|$))|(?=\)|;|$))/gu
const GATE4_MISSING_SECTION_PATTERN = /^Gate 4 failed: missing required section \((.+); detected headings: (.+)\)\.$/u

function normalizeForComparison(text: string): string {
  return text
    .trim()
    .replace(/\s+/gu, ' ')
    .replace(/[.!?]+$/u, '')
    .toLowerCase()
}

function normalizeListTokens(rawList: string): string {
  return rawList
    .split(/[|,]/u)
    .map(part => part.trim().toLowerCase())
    .filter(part => part.length > 0)
    .join('|')
}

/**
 * Layer 1 (intra-issue deduplication): strip redundant `hint` text whose semantic
 * content (or allowed-values / allowed-keys list) is already present in `message`.
 *
 * @param message - Primary issue message.
 * @param hint - Optional remediation hint.
 * @returns Trimmed non-redundant hint, or `undefined` when fully redundant or absent.
 */
export function deduplicateIssueHint(
  message: string,
  hint: string | undefined,
): string | undefined {
  if (hint === undefined) return undefined
  const trimmedHint = hint.trim()
  if (trimmedHint.length === 0) return undefined

  const normMsg = normalizeForComparison(message)
  const normHint = normalizeForComparison(trimmedHint)
  if (normHint.length === 0 || normMsg.includes(normHint)) {
    return undefined
  }

  // Collect normalized Allowed / Allowed keys token sets already present in message
  const messageLists = new Set<string>()
  for (const match of message.matchAll(ALLOWED_CLAUSE_PATTERN)) {
    const listText = match[2]
    if (listText !== undefined) {
      const normalized = normalizeListTokens(listText)
      if (normalized.length > 0) {
        messageLists.add(normalized)
      }
    }
  }

  if (messageLists.size === 0) {
    return trimmedHint
  }

  // Remove any Allowed / Allowed keys clause from hint that duplicates a list already in message
  let cleaned = trimmedHint.replace(ALLOWED_CLAUSE_PATTERN, (full, _label: string, listText: string) => {
    const normalized = normalizeListTokens(listText)
    return messageLists.has(normalized) ? '' : full
  })

  // Also strip parenthesized enum lists in hint that repeat the exact token set from message
  cleaned = cleaned.replace(/\(([^()\n]+)\)/gu, (full, inner: string) => {
    const normalized = normalizeListTokens(inner)
    return messageLists.has(normalized) ? '' : full
  })

  cleaned = cleaned.replace(/\s{2,}/gu, ' ').replace(/\s+([.,;:])/gu, '$1').trim()
  if (cleaned.length === 0 || normalizeForComparison(cleaned).length === 0) {
    return undefined
  }
  if (normMsg.includes(normalizeForComparison(cleaned))) {
    return undefined
  }
  return cleaned
}

/**
 * Layer 2A (report-level `Allowed:` / `Allowed keys:` deduplication): keep the first
 * occurrence of every distinct allowed-values or allowed-keys list intact and replace
 * subsequent occurrences with lightweight references (`(see Allowed #N)` / `(see Allowed keys #N)`).
 *
 * Supports boundaries at end-of-line, before `)` (e.g. Gate 3 wrapped review errors),
 * and before `;` (e.g. `Invalid draft state: ...; ...`).
 *
 * @param messages - Ordered list of rendered error messages.
 * @returns Deduplicated messages with identical length and order.
 */
export function deduplicateAllowedClauses(messages: readonly string[]): string[] {
  const allowedIds = new Map<string, number>()
  const allowedKeysIds = new Map<string, number>()

  return messages.map(msg =>
    msg.replace(ALLOWED_CLAUSE_PATTERN, (full, label: string, listText: string) => {
      const normalized = normalizeListTokens(listText)
      if (normalized.length === 0) return full

      const isKeys = label === 'Allowed keys'
      const map = isKeys ? allowedKeysIds : allowedIds
      const existingId = map.get(normalized)
      if (existingId === undefined) {
        const nextId = map.size + 1
        map.set(normalized, nextId)
        return full
      }
      return isKeys ? `(see Allowed keys #${existingId})` : `(see Allowed #${existingId})`
    }),
  )
}

function mapIssueToMinimalExampleType(issue: ArtifactValidationIssue): MinimalExampleArtifactType | null {
  const triggersExample = issue.code === 'invalid_json'
    || issue.code === 'schema_invalid'
    || issue.code === 'state_machine_invalid'
    || issue.code === 'draft_state_missing'
    || issue.code.startsWith('audit_')
    || issue.code.startsWith('role_lessons_')
    || (issue.code === 'manifest_missing' && !issue.message.includes('.memory/report/'))

  if (!triggersExample) {
    return null
  }

  const kind: ArtifactKind = issue.kind
  switch (kind) {
    case 'run_manifest':
    case 'draft_state':
    case 'external_review':
    case 'lesson_stats':
    case 'proposal_queue':
    case 'role_lessons':
      return kind
    case 'repo_lessons':
      return null
  }
}

function renderMinimalExamplesBlock(types: readonly MinimalExampleArtifactType[]): string[] {
  if (types.length === 0) return []
  const lines: string[] = ['', 'Minimal Valid Example(s):']
  for (const artifactType of types) {
    const entry = MINIMAL_ARTIFACT_EXAMPLES[artifactType]
    lines.push(`- ${entry.label}:`)
    for (const exampleLine of entry.example.split('\n')) {
      lines.push(`  ${exampleLine}`)
    }
  }
  return lines
}

/**
 * Format a `RepoArtifactsCheckResult` into a structured human- and agent-readable report
 * using the strict 4-step deduplication pipeline:
 * 1. Layer 1: trim per-issue `hint` redundant with `message`.
 * 2. Layer 2A: deduplicate repeated `Allowed:` / `Allowed keys:` clauses across the report.
 * 3. Layer 2B: inline unique remaining hints (`Fix: ...`) and hoist repeated hints (`>= 2`)
 *    into a single `Shared Fixes:` block with `[See Fix #N]` references.
 * 4. Layer 2C: emit each triggered `Minimal Valid Example` at most once per artifact type.
 *
 * @param result - Result returned by `checkRepoArtifacts`.
 * @returns Single-line `PASSED` or deduplicated multiline `FAILED` report.
 */
export function formatRepoArtifactsReport(result: RepoArtifactsCheckResult): string {
  const scopeParts: string[] = []
  if (result.runId !== undefined) scopeParts.push(`run: ${result.runId}`)
  if (result.stage !== undefined) scopeParts.push(`stage: ${result.stage}`)
  const scope = scopeParts.length > 0 ? ` (${scopeParts.join(', ')})` : ''
  if (result.ok) {
    return `VE Repo Artifacts Check PASSED for ${result.repoRoot}${scope}: ${result.checkedCount} artifact(s) checked, 0 issue(s).`
  }

  // Step 1 (Layer 1): per-issue message vs hint deduplication
  const effectiveHints = result.issues.map(issue => deduplicateIssueHint(issue.message, issue.hint))

  // Step 2 (Layer 2A): report-level Allowed / Allowed keys deduplication
  const dedupedMessages = deduplicateAllowedClauses(result.issues.map(issue => issue.message))

  // Step 3 (Layer 2B): count remaining effective hints after Layer 1
  const hintCounts = new Map<string, number>()
  for (const hint of effectiveHints) {
    if (hint === undefined) continue
    hintCounts.set(hint, (hintCounts.get(hint) ?? 0) + 1)
  }

  const sharedHintIds = new Map<string, number>()
  const sharedHintOrder: { readonly id: number; readonly hint: string }[] = []
  for (const hint of effectiveHints) {
    if (hint === undefined) continue
    if ((hintCounts.get(hint) ?? 0) >= 2 && !sharedHintIds.has(hint)) {
      const id = sharedHintOrder.length + 1
      sharedHintIds.set(hint, id)
      sharedHintOrder.push({ id, hint })
    }
  }

  const issueLines = result.issues.map((issue, idx) => {
    const location = issue.line !== undefined ? `${issue.file}:${issue.line}` : issue.file
    const message = dedupedMessages[idx] ?? issue.message
    const hint = effectiveHints[idx]
    if (hint === undefined) {
      return `- [${issue.owner}/${issue.code}] ${location}: ${message}`
    }
    const sharedId = sharedHintIds.get(hint)
    if (sharedId !== undefined) {
      return `- [${issue.owner}/${issue.code}] ${location}: ${message} [See Fix #${sharedId}]`
    }
    return `- [${issue.owner}/${issue.code}] ${location}: ${message} Fix: ${hint}`
  })

  const sharedFixLines = sharedHintOrder.length > 0
    ? [
      '',
      'Shared Fixes:',
      ...sharedHintOrder.map(entry => `- [Fix #${entry.id}] ${entry.hint}`),
    ]
    : []

  // Step 4 (Layer 2C): unique Minimal Valid Example(s) per artifact type
  const exampleTypes: MinimalExampleArtifactType[] = []
  const seenExamples = new Set<MinimalExampleArtifactType>()
  for (const issue of result.issues) {
    const exampleType = mapIssueToMinimalExampleType(issue)
    if (exampleType !== null && !seenExamples.has(exampleType)) {
      seenExamples.add(exampleType)
      exampleTypes.push(exampleType)
    }
  }
  const exampleLines = renderMinimalExamplesBlock(exampleTypes)

  return [
    `VE Repo Artifacts Check FAILED for ${result.repoRoot}${scope} (${result.issues.length} issue(s) across ${result.checkedCount} artifact(s)):`,
    ...issueLines,
    ...sharedFixLines,
    ...exampleLines,
  ].join('\n')
}

function classifyDraftGateFailure(failure: string): DraftGateFailureCategory | null {
  if (failure.startsWith('Invalid draft_id:')) return 'invalid_draft_id'
  if (failure.startsWith('Draft not found:')) return 'draft_not_found'
  if (failure.startsWith('Invalid draft state:')) return 'invalid_draft_state'
  if (failure.includes('is already in terminal status')) return 'terminal_status'
  if (failure.startsWith('Draft execution guard failed: copy-paste header')) return 'execution_guard_copy_paste'
  if (failure.startsWith('Draft execution guard failed: forbidden VE_FROZEN_PROOF')) return 'execution_guard_frozen_proof'
  if (failure.startsWith('Draft execution guard failed: invalid design summary')) return 'execution_guard_summary'
  if (failure.startsWith('Gate 1 failed:')) return 'gate_1_placeholders'
  if (failure.startsWith('Gate 2 failed:')) return 'gate_2_open_blockers'
  if (failure.startsWith('Gate 3 failed:')) {
    if (failure.includes('invalid review schema') || failure.includes('invalid JSON syntax.')) {
      return 'gate_3_review_schema'
    }
    if (failure.includes('audit_batch_id')) {
      return 'gate_3_review_batch'
    }
    if (failure.includes('failed hash verification')) {
      return 'gate_3_review_hash'
    }
    if (failure.includes('NEEDS_RECONFIRM') || failure.includes('blocking ')) {
      return 'gate_3_review_findings'
    }
    return 'gate_3_review_schema'
  }
  if (failure.startsWith('Gate 4 failed:')) return 'gate_4_missing_sections'
  if (failure.startsWith('Gate 5 failed:')) return 'gate_5_hashes'
  if (failure.startsWith('Gate 6 failed: draft version file missing')) return 'gate_6_version_missing'
  if (failure.startsWith('Gate 6 failed:')) return 'gate_6_hash_mismatch'
  if (failure.startsWith('Gate 7 failed:')) return 'gate_7_basis_stale'
  return null
}

/**
 * Render deduplicated failure lines, shared Gate 4 headings context, deduplicated
 * per-category remediation guidance, and unique minimal valid examples for
 * `formatDraftGateCheckResult` and `/ve freeze` rejections without mutating `failures`.
 *
 * @param failures - Original immutable failure array from `checkDraftGates` or `freezeDraft`.
 * @returns Rendered lines placed beneath the header line.
 */
export function formatDraftGateFailures(failures: readonly string[]): string[] {
  // 1. Extract shared Gate 4 `detected headings:` tail when >= 2 Gate 4 failures share it
  const gate4HeadingsCounts = new Map<string, number>()
  for (const failure of failures) {
    const match = GATE4_MISSING_SECTION_PATTERN.exec(failure)
    if (match?.[2] !== undefined) {
      gate4HeadingsCounts.set(match[2], (gate4HeadingsCounts.get(match[2]) ?? 0) + 1)
    }
  }

  const hoistedHeadings: string[] = []
  const hoistedHeadingsSet = new Set<string>()
  for (const [headings, count] of gate4HeadingsCounts.entries()) {
    if (count >= 2) {
      hoistedHeadings.push(headings)
      hoistedHeadingsSet.add(headings)
    }
  }

  const normalizedFailures = failures.map((failure) => {
    const match = GATE4_MISSING_SECTION_PATTERN.exec(failure)
    if (match?.[1] !== undefined && match[2] !== undefined && hoistedHeadingsSet.has(match[2])) {
      return `Gate 4 failed: missing required section (${match[1]}).`
    }
    return failure
  })

  // 2. Apply Layer 2A Allowed / Allowed keys deduplication across all rendered failure lines
  const dedupedFailures = deduplicateAllowedClauses(normalizedFailures)

  const lines: string[] = dedupedFailures.map(f => `- ${f}`)

  if (hoistedHeadings.length > 0) {
    for (const headings of hoistedHeadings) {
      lines.push(`- Shared Gate 4 context — detected headings: ${headings}`)
    }
  }

  // 3. Deduplicated per-category fixes (each hit category rendered at most once)
  const categories: DraftGateFailureCategory[] = []
  const seenCategories = new Set<DraftGateFailureCategory>()
  for (const failure of failures) {
    const category = classifyDraftGateFailure(failure)
    if (category !== null && !seenCategories.has(category)) {
      seenCategories.add(category)
      categories.push(category)
    }
  }

  if (categories.length > 0) {
    lines.push('', 'Fixes:')
    for (const category of categories) {
      lines.push(`- ${DRAFT_GATE_FIXES[category]}`)
    }
  }

  // 4. Unique Minimal Valid Example(s) for schema/state failures
  const exampleTypes: MinimalExampleArtifactType[] = []
  if (seenCategories.has('invalid_draft_state')) {
    exampleTypes.push('draft_state')
  }
  if (seenCategories.has('gate_3_review_schema')) {
    exampleTypes.push('external_review')
  }
  lines.push(...renderMinimalExamplesBlock(exampleTypes))

  return lines
}

/**
 * Format a truncated slice of actionable artifact issues for `buildForemanFollowupPrompt`,
 * applying Layer 1, Layer 2A, and Layer 2B deduplication strictly within the displayed
 * slice while preserving the exact truncation line contract.
 *
 * @param actionable - Full list of Foreman-actionable artifact validation issues.
 * @param maxInline - Maximum number of inline issues to display.
 * @returns Rendered lines ready to splice into the Foreman follow-up prompt.
 */
export function formatInlineArtifactIssuesForFollowup(
  actionable: readonly ArtifactValidationIssue[],
  maxInline: number,
): string[] {
  const displayed = actionable.slice(0, maxInline)
  const effectiveHints = displayed.map(issue => deduplicateIssueHint(issue.message, issue.hint))
  const dedupedMessages = deduplicateAllowedClauses(displayed.map(issue => issue.message))

  const hintCounts = new Map<string, number>()
  for (const hint of effectiveHints) {
    if (hint === undefined) continue
    hintCounts.set(hint, (hintCounts.get(hint) ?? 0) + 1)
  }

  const sharedHintIds = new Map<string, number>()
  const sharedHintOrder: { readonly id: number; readonly hint: string }[] = []
  for (const hint of effectiveHints) {
    if (hint === undefined) continue
    if ((hintCounts.get(hint) ?? 0) >= 2 && !sharedHintIds.has(hint)) {
      const id = sharedHintOrder.length + 1
      sharedHintIds.set(hint, id)
      sharedHintOrder.push({ id, hint })
    }
  }

  const lines = displayed.map((issue, idx) => {
    const loc = issue.line !== undefined ? `${issue.file}:${issue.line}` : issue.file
    const msg = dedupedMessages[idx] ?? issue.message
    const hint = effectiveHints[idx]
    if (hint === undefined) {
      return `  - [${issue.code}] ${loc}: ${msg}`
    }
    const sharedId = sharedHintIds.get(hint)
    if (sharedId !== undefined) {
      return `  - [${issue.code}] ${loc}: ${msg} [See Fix #${sharedId}]`
    }
    return `  - [${issue.code}] ${loc}: ${msg} Fix: ${hint}`
  })

  for (const entry of sharedHintOrder) {
    lines.push(`  - [Fix #${entry.id}] ${entry.hint}`)
  }

  if (actionable.length > maxInline) {
    lines.push(
      `  - ... and ${actionable.length - maxInline} more issue(s); call \`ve_check_artifacts\` to inspect the full list.`,
    )
  }

  return lines
}

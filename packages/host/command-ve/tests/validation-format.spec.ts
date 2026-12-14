import { describe, expect, it } from 'vitest'
import { parseVeCommand } from '../src/cli.ts'
import { validateRelativePath } from '../src/path-safety.ts'
import {
  validateDeferredProposalEntry,
  validateDraftState,
  validateExternalReviewBatches,
  validateExternalReviewRecord,
  validateLessonStatsFile,
  validateProposalRecord,
  validateReviewedProposalEntry,
  validateRunManifest,
  validateSeedMetaFile,
  validateWorkspaceRegistry,
} from '../src/schemas.ts'
import { validateManifestTransition } from '../src/state-machine.ts'
import type { ArtifactValidationIssue, RepoArtifactsCheckResult } from '../src/types.ts'
import {
  deduplicateAllowedClauses,
  deduplicateIssueHint,
  formatDraftGateFailures,
  formatInlineArtifactIssuesForFollowup,
  formatRepoArtifactsReport,
} from '../src/validation-format.ts'
import {
  ARTIFACT_SHARED_HINTS,
  DRAFT_GATE_FIXES,
  formatAllowedKeys,
  formatAllowedValues,
  MINIMAL_ARTIFACT_EXAMPLES,
  ROLE_LESSON_ALLOWED_FILE_LIST,
  ROLE_LESSON_ROLES,
  WORKFLOW_STAGE_IDS,
} from '../src/validation-hints.ts'

function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0
  let count = 0
  let pos = 0
  while (true) {
    const idx = haystack.indexOf(needle, pos)
    if (idx === -1) break
    count += 1
    pos = idx + needle.length
  }
  return count
}

describe('validation-format [EXHAUSTIVE_CHECK_AUDIT]', () => {
  it('enforces Layer 1 intra-issue hint deduplication before Layer 2 shared-fix counting', () => {
    expect(deduplicateIssueHint('Field invalid. Allowed: a | b.', 'Field invalid. Allowed: a | b.')).toBeUndefined()
    expect(
      deduplicateIssueHint(
        `Invalid stage "x". ${formatAllowedValues(WORKFLOW_STAGE_IDS)}`,
        `Pass a valid stage (${WORKFLOW_STAGE_IDS.join(', ')}) with run_id.`,
      ),
    ).toBe('Pass a valid stage with run_id.')

    // Ordering check: issue 1's hint is completely redundant with message (stripped in Layer 1),
    // leaving only 1 remaining occurrence on issue 2 -> MUST stay inline, NOT hoisted to Shared Fixes.
    const result: RepoArtifactsCheckResult = {
      ok: false,
      repoRoot: '/tmp/repo',
      checkedCount: 2,
      issues: [
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r1/manifest.json',
          code: 'dual_review_invalid',
          message: 'Ensure unique review_round_id.',
          hint: 'Ensure unique review_round_id.',
        },
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r2/manifest.json',
          code: 'dual_review_invalid',
          message: 'duplicate review_round_id "x".',
          hint: 'Ensure unique review_round_id.',
        },
      ],
    }
    const report = formatRepoArtifactsReport(result)
    expect(report).not.toContain('Shared Fixes:')
    expect(countOccurrences(report, 'Ensure unique review_round_id.')).toBe(2) // once as message #1, once as Fix #2
  })

  it('deduplicates Allowed and Allowed keys across EOL, closing paren, and semicolon boundaries', () => {
    const messages = [
      'Gate 3 failed: invalid review schema (r1.json: stop_reason invalid. Allowed: a | b.)',
      'Gate 3 failed: invalid review schema (r2.json: stop_reason invalid. Allowed: a | b.)',
      'Invalid draft state: state.json: field "status" invalid. Allowed: X | Y.; state.json: field "status" invalid. Allowed: X | Y.',
      'manifest.json: unexpected property "k1". Allowed keys: foo, bar.',
      'manifest.json: unexpected property "k2". Allowed keys: foo, bar.',
    ]
    const deduped = deduplicateAllowedClauses(messages)
    expect(deduped[0]).toContain('Allowed: a | b.')
    expect(deduped[1]).toContain('(see Allowed #1))')
    expect(deduped[2]).toContain('Allowed: X | Y.')
    expect(deduped[2]).toContain('(see Allowed #2)')
    expect(deduped[3]).toContain('Allowed keys: foo, bar.')
    expect(deduped[4]).toContain('(see Allowed keys #1)')
  })

  it('renders role_lessons layout example, clean manifest_missing example, and omits Fix/Example for plain custom issues', () => {
    const roleReport = formatRepoArtifactsReport({
      ok: false,
      repoRoot: '/tmp/repo',
      checkedCount: 2,
      issues: [
        {
          kind: 'role_lessons',
          owner: 'foreman',
          file: '.memory/ve/roles/unknown',
          code: 'schema_invalid',
          message: `Unknown role directory. ${formatAllowedValues(ROLE_LESSON_ROLES)}`,
          hint: ARTIFACT_SHARED_HINTS.roleLessonsUnknownRole,
        },
        {
          kind: 'role_lessons',
          owner: 'foreman',
          file: '.memory/ve/roles/foreman/extra.md',
          code: 'schema_invalid',
          message: `Unexpected file. ${formatAllowedValues(ROLE_LESSON_ALLOWED_FILE_LIST)}`,
          hint: ARTIFACT_SHARED_HINTS.roleLessonsUnexpectedFile,
        },
      ],
    })
    expect(roleReport).toContain('Minimal Valid Example(s):')
    expect(countOccurrences(roleReport, MINIMAL_ARTIFACT_EXAMPLES.role_lessons.example)).toBe(1)

    const cleanMissingReport = formatRepoArtifactsReport({
      ok: false,
      repoRoot: '/tmp/repo',
      checkedCount: 1,
      issues: [
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r1/manifest.json',
          code: 'manifest_missing',
          message: 'manifest.json is missing at .memory/DEGRADED_REVIEW/r1/manifest.json.',
          hint: ARTIFACT_SHARED_HINTS.manifestMissingClean,
        },
      ],
    })
    expect(cleanMissingReport).toContain('- manifest.json (RunManifest Schema v2):')

    const misplacedReport = formatRepoArtifactsReport({
      ok: false,
      repoRoot: '/tmp/repo',
      checkedCount: 1,
      issues: [
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r1/manifest.json',
          code: 'manifest_missing',
          message: 'manifest.json is missing at .memory/DEGRADED_REVIEW/r1/manifest.json (found misplaced file at .memory/report/r1/manifest.json).',
          hint: 'Move .memory/report/r1/manifest.json to .memory/DEGRADED_REVIEW/r1/manifest.json.',
        },
      ],
    })
    expect(misplacedReport).toContain('.memory/report/r1/manifest.json')
    expect(misplacedReport).not.toContain('Minimal Valid Example(s):')

    const customReport = formatRepoArtifactsReport({
      ok: false,
      repoRoot: '/tmp/repo',
      checkedCount: 1,
      issues: [
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/x/manifest.json',
          code: 'custom',
          message: 'plain error',
        },
      ],
    })
    expect(customReport).toContain('- [impl-lead/custom] .memory/DEGRADED_REVIEW/x/manifest.json: plain error')
    expect(customReport).not.toContain('Fix:')
    expect(customReport).not.toContain('Minimal Valid Example(s):')
  })

  it('does not mutate failures[] in formatDraftGateFailures and deduplicates all hit categories cleanly', () => {
    const original = [
      'Invalid draft state: state.json: field "status" invalid. Allowed: DRAFTING | FROZEN.; state.json: field "status" invalid. Allowed: DRAFTING | FROZEN.',
      'Draft execution guard failed: copy-paste header found.',
      'Draft execution guard failed: forbidden VE_FROZEN_PROOF marker found.',
      'Draft execution guard failed: invalid design summary.',
      'Gate 1 failed: unresolved placeholder <foo>.',
      'Gate 1 failed: unresolved placeholder <bar>.',
      'Gate 2 failed: open_blockers is non-empty.',
      'Gate 3 failed: invalid review schema (r1.json: bad. Allowed: P0 | P1 | P2.)',
      'Gate 3 failed: invalid review schema (r2.json: bad. Allowed: P0 | P1 | P2.)',
      'Gate 3 failed: audit_batch_id "b1" exceeded max_rounds=2.',
      'Gate 3 failed: r3.json failed hash verification.',
      'Gate 3 failed: blocking P0 finding F1.',
      'Gate 4 failed: missing required section (目标 / Goals; detected headings: 概览, 风险).',
      'Gate 4 failed: missing required section (Oracle; detected headings: 概览, 风险).',
      'Gate 5 failed: effective_lessons_sha256 missing.',
      'Gate 6 failed: draft version file missing: versions/v001.md',
      'Gate 6 failed: content hash mismatch.',
      'Gate 7 failed: BASIS_STALE without ack.',
    ]
    const snapshot = [...original]
    const rendered = formatDraftGateFailures(original).join('\n')

    expect(original).toEqual(snapshot)
    expect(countOccurrences(rendered, 'detected headings: 概览, 风险')).toBe(1)
    expect(countOccurrences(rendered, 'Allowed: DRAFTING | FROZEN.')).toBe(1)
    expect(countOccurrences(rendered, 'Allowed: P0 | P1 | P2.')).toBe(1)
    expect(countOccurrences(rendered, DRAFT_GATE_FIXES.gate_1_placeholders)).toBe(1)
    expect(countOccurrences(rendered, DRAFT_GATE_FIXES.gate_3_review_schema)).toBe(1)
    expect(countOccurrences(rendered, '- state.json (DraftState Schema v2):')).toBe(1)
    expect(countOccurrences(rendered, '- reviews/<review_id>.json (ExternalReviewRecord):')).toBe(1)
  })

  it('scopes formatInlineArtifactIssuesForFollowup deduplication strictly to the displayed slice', () => {
    const issues: ArtifactValidationIssue[] = [
      {
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: 'f1.json',
        code: 'schema_invalid',
        message: 'err1',
        hint: 'Hint A',
      },
      {
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: 'f2.json',
        code: 'schema_invalid',
        message: 'err2',
        hint: 'Hint B',
      },
      {
        kind: 'run_manifest',
        owner: 'impl-lead',
        file: 'f3.json',
        code: 'schema_invalid',
        message: 'err3',
        hint: 'Hint A', // outside maxInline=2, must NOT cause Hint A to be hoisted!
      },
    ]
    const lines = formatInlineArtifactIssuesForFollowup(issues, 2)
    const text = lines.join('\n')
    expect(text).toContain('Fix: Hint A')
    expect(text).toContain('Fix: Hint B')
    expect(text).not.toContain('[See Fix #1]')
    expect(text).toContain('  - ... and 1 more issue(s); call `ve_check_artifacts` to inspect the full list.')
  })

  it('audits self-contained error messages across remaining schemas, state-machine, path-safety, and CLI branches', () => {
    // Schemas non-object & enum checks
    expect(validateWorkspaceRegistry(null, 'ws.json').ok).toBe(false)
    expect(validateLessonStatsFile(null, 'stats.json').ok).toBe(false)
    expect(validateSeedMetaFile(null, 'meta.json').ok).toBe(false)

    const revProp = validateReviewedProposalEntry(
      { decision_id: 'd1', prop_id: 'p1', decision: 'bad', timestamp: '2026-12-09T00:00:00.000Z' },
      'rev.jsonl:1',
    )
    expect(revProp.ok).toBe(false)
    if (!revProp.ok) {
      expect(revProp.errors[0]).toContain('Allowed: merged_global | local_only | rejected.')
    }

    const defProp = validateDeferredProposalEntry(
      { decision_id: 'd1', prop_id: 'p1', next_review_at: '2026-12-10T00:00:00.000Z', status: 'bad', timestamp: '2026-12-09T00:00:00.000Z' },
      'def.jsonl:1',
    )
    expect(defProp.ok).toBe(false)
    if (!defProp.ok) {
      expect(defProp.errors[0]).toContain('Allowed: active | resolved.')
    }

    const extRev = validateExternalReviewRecord(
      {
        review_id: 'r1',
        draft_id: 'd1',
        target_state: 'BAD',
        prompt_sha256: 'a'.repeat(64),
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'BAD',
        findings: [{ finding_id: 'f1', severity: 'BAD', location: '', summary: '', evidence: '', suggestion: '', rationale: '', status: 'BAD', fixed_in_version: null }],
        audit_batch_id: 'b1',
        audit_mode: 'revisable',
        round: 1,
        max_rounds: 3,
        review_kind: 'fresh_pair',
      },
      'ext.json',
    )
    expect(extRev.ok).toBe(false)
    if (!extRev.ok) {
      const joined = extRev.errors.join('\n')
      expect(joined).toContain('Allowed: DRAFT | FROZEN.')
      expect(joined).toContain('Allowed: READY | FIX_BEFORE_FREEZE | SUPERSEDE_AND_REVISE | PROMPT_HASH_MISMATCH.')
      expect(joined).toContain('Allowed: P0 | P1 | P2.')
      expect(joined).toContain('Allowed: OPEN | ACCEPTED | REJECTED | DEFERRED | FIXED | NEEDS_RECONFIRM.')
      expect(joined).toContain('Use "initial_dual" (revisable) or "read_only_dual" (read_only) for round 1.')
    }

    // State-machine concrete candidate error
    const smCand = validateManifestTransition({
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'PASS',
        comparison_status: 'VALID',
      },
      selected_candidate: 'PENDING',
      final_outcome: 'PASS',
      comparisons: [{ verdict: 'ADOPT_A' }],
    })
    expect(smCand.valid).toBe(false)
    if (!smCand.valid) {
      expect(smCand.reason).toContain("Allowed: A | B | A' | B' | C.")
    }

    // Path-safety checks
    const absPath = validateRelativePath('/etc/passwd')
    expect(absPath.valid).toBe(false)
    if (!absPath.valid) {
      expect(absPath.reason).toContain('Use a repo-relative POSIX path')
    }

    // CLI unlocked branches
    const cliCases = ['freeze', 'resume', 'audit', 'run badmode d1', 'decide P1']
    for (const input of cliCases) {
      const parsed = parseVeCommand(input)
      expect(parsed.ok).toBe(false)
      if (!parsed.ok) {
        expect(parsed.error).toContain('Usage: /ve')
      }
    }

    // Formatters sanity
    expect(formatAllowedValues(['a', 'b'])).toBe('Allowed: a | b.')
    expect(formatAllowedKeys(['k1', 'k2'])).toBe('Allowed keys: k1, k2.')
  })

  it('reports complete mode-specific stop_reason allowed values for revisable and read_only audit modes (S3-2)', () => {
    const baseRecord = {
      review_id: 'rev-s3-2',
      draft_id: 'draft-1',
      target_state: 'DRAFT',
      prompt_sha256: 'a'.repeat(64),
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
      audit_batch_id: 'batch-s3-2',
      round: 1,
      max_rounds: 3,
    }

    const revisableRes = validateExternalReviewRecord(
      {
        ...baseRecord,
        audit_mode: 'revisable',
        review_kind: 'initial_dual',
        stop_reason: 'read_only_report',
      },
      'revisable.json',
    )
    expect(revisableRes.ok).toBe(false)
    if (!revisableRes.ok) {
      expect(revisableRes.errors[0]).toBe(
        'revisable.json: audit_mode "revisable" forbids stop_reason "read_only_report". Allowed: converged_zero_defects | terminal_round_recheck_closed | max_rounds_reached | human_architecture_decision | basis_stale | oscillation | user_intent_deviation.',
      )
    }

    const readOnlyRes = validateExternalReviewRecord(
      {
        ...baseRecord,
        audit_mode: 'read_only',
        review_kind: 'read_only_dual',
        stop_reason: 'oscillation',
      },
      'readonly.json',
    )
    expect(readOnlyRes.ok).toBe(false)
    if (!readOnlyRes.ok) {
      expect(readOnlyRes.errors[0]).toBe(
        'readonly.json: audit_mode "read_only" forbids stop_reason "oscillation". Allowed: converged_zero_defects | max_rounds_reached | human_architecture_decision | basis_stale | read_only_report | user_intent_deviation.',
      )
    }
  })

  it('deduplicates multiple audit_premature_fix_before_freeze Allowed clauses while preserving actionable fix text (S3-1)', () => {
    const violations = validateExternalReviewBatches([
      {
        sourceLabel: 'b1-r1.json',
        record: {
          review_id: 'rev-b1-1',
          draft_id: 'd1',
          target_state: 'DRAFT',
          prompt_sha256: 'a'.repeat(64),
          start_sha256_verified: true,
          end_sha256_verified: true,
          verdict: 'FIX_BEFORE_FREEZE',
          findings: [],
          audit_batch_id: 'batch-1',
          audit_mode: 'revisable',
          round: 1,
          max_rounds: 3,
          review_kind: 'initial_dual',
          is_final_handoff: true,
        },
      },
      {
        sourceLabel: 'b2-r1.json',
        record: {
          review_id: 'rev-b2-1',
          draft_id: 'd1',
          target_state: 'DRAFT',
          prompt_sha256: 'a'.repeat(64),
          start_sha256_verified: true,
          end_sha256_verified: true,
          verdict: 'FIX_BEFORE_FREEZE',
          findings: [],
          audit_batch_id: 'batch-2',
          audit_mode: 'revisable',
          round: 1,
          max_rounds: 3,
          review_kind: 'initial_dual',
          is_final_handoff: true,
        },
      },
    ])
    expect(violations).toHaveLength(2)
    const deduped = deduplicateAllowedClauses(violations.map(v => v.message))
    expect(deduped[0]).toContain(
      'continue to the next round or set an allowed early-escalation stop_reason. Allowed: human_architecture_decision | basis_stale | oscillation | user_intent_deviation.',
    )
    expect(deduped[1]).toContain(
      'continue to the next round or set an allowed early-escalation stop_reason. (see Allowed #1)',
    )
    const joined = deduped.join('\n')
    expect(countOccurrences(joined, 'Allowed: human_architecture_decision | basis_stale | oscillation | user_intent_deviation.')).toBe(1)
    expect(countOccurrences(joined, 'continue to the next round or set an allowed early-escalation stop_reason.')).toBe(2)
  })

  it('deduplicates Allowed keys across multiple non-object applied_lessons[] entries via Layer 2A (S3-3)', () => {
    const manifestObj = JSON.parse(MINIMAL_ARTIFACT_EXAMPLES.run_manifest.example) as Record<string, unknown>
    manifestObj.applied_lessons = ['bad-1', 42]
    const validated = validateRunManifest(manifestObj, 'manifest.json')
    expect(validated.ok).toBe(false)
    if (!validated.ok) {
      expect(validated.errors).toHaveLength(2)
      const deduped = deduplicateAllowedClauses(validated.errors)
      expect(deduped[0]).toContain('Allowed keys: namespaced_id, ring, origin_sha256, outcome.')
      expect(deduped[1]).toContain('(see Allowed keys #1)')
      expect(countOccurrences(deduped.join('\n'), 'Allowed keys: namespaced_id, ring, origin_sha256, outcome.')).toBe(1)
    }
  })

  it('round-trip validates all 5 JSON/JSONL entries in MINIMAL_ARTIFACT_EXAMPLES as ok: true (S3-4)', () => {
    const manifestParsed: unknown = JSON.parse(MINIMAL_ARTIFACT_EXAMPLES.run_manifest.example)
    expect(validateRunManifest(manifestParsed, 'manifest.json').ok).toBe(true)

    const draftStateParsed: unknown = JSON.parse(MINIMAL_ARTIFACT_EXAMPLES.draft_state.example)
    expect(validateDraftState(draftStateParsed, 'state.json').ok).toBe(true)

    const reviewParsed: unknown = JSON.parse(MINIMAL_ARTIFACT_EXAMPLES.external_review.example)
    expect(validateExternalReviewRecord(reviewParsed, 'review.json').ok).toBe(true)

    const statsParsed: unknown = JSON.parse(MINIMAL_ARTIFACT_EXAMPLES.lesson_stats.example)
    expect(validateLessonStatsFile(statsParsed, '03-lessons.stats.json').ok).toBe(true)

    const proposalParsed: unknown = JSON.parse(MINIMAL_ARTIFACT_EXAMPLES.proposal_queue.example)
    expect(validateProposalRecord(proposalParsed, 'pending_global_backprop.jsonl:1').ok).toBe(true)
  })
})

describe('2.22.0 dual_review shared hints Layer 2 folding', () => {
  it('folds ARTIFACT_SHARED_HINTS.dualReviewSwapMissing and dualReviewCrossExamMissing into Shared Fixes without Layer 1 interference', () => {
    const report = formatRepoArtifactsReport({
      ok: false,
      repoRoot: '/tmp/repo',
      checkedCount: 2,
      issues: [
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r1/manifest.json',
          code: 'dual_review_swap_missing',
          message: '.memory/DEGRADED_REVIEW/r1/manifest.json: dual_reviews[0] (stage3-r1): mode "swapped_focus" requires swapped_focus_completed === true.',
          hint: ARTIFACT_SHARED_HINTS.dualReviewSwapMissing,
        },
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r2/manifest.json',
          code: 'dual_review_swap_missing',
          message: '.memory/DEGRADED_REVIEW/r2/manifest.json: dual_reviews[0] (stage3-r2): mode "swapped_focus" requires swapped_focus_completed === true.',
          hint: ARTIFACT_SHARED_HINTS.dualReviewSwapMissing,
        },
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r1/manifest.json',
          code: 'dual_review_cross_exam_missing',
          message: '.memory/DEGRADED_REVIEW/r1/manifest.json: dual_reviews[0] (stage3-r1): defects found (p0=0, p1=1, p2=0) require cross_exam_completed === true.',
          hint: ARTIFACT_SHARED_HINTS.dualReviewCrossExamMissing,
        },
        {
          kind: 'run_manifest',
          owner: 'impl-lead',
          file: '.memory/DEGRADED_REVIEW/r2/manifest.json',
          code: 'dual_review_cross_exam_missing',
          message: '.memory/DEGRADED_REVIEW/r2/manifest.json: dual_reviews[0] (stage3-r2): defects found (p0=0, p1=1, p2=0) require cross_exam_completed === true.',
          hint: ARTIFACT_SHARED_HINTS.dualReviewCrossExamMissing,
        },
      ],
    })
    expect(report).toContain('Shared Fixes:')
    expect(countOccurrences(report, ARTIFACT_SHARED_HINTS.dualReviewSwapMissing)).toBe(1)
    expect(countOccurrences(report, ARTIFACT_SHARED_HINTS.dualReviewCrossExamMissing)).toBe(1)
  })

  it('BUG_REPRO (Gate 1 dual-branch guidance): DRAFT_GATE_FIXES.gate_1_placeholders distinguishes unfilled slots from literal syntax', () => {
    const rendered = formatDraftGateFailures([
      'Gate 1 failed: unresolved <...> placeholder remains in draft (L12: <foo>).',
    ]).join('\n')
    expect(rendered).toContain(DRAFT_GATE_FIXES.gate_1_placeholders)
    expect(DRAFT_GATE_FIXES.gate_1_placeholders).toContain('(1) if it is an unfilled template slot')
    expect(DRAFT_GATE_FIXES.gate_1_placeholders).toContain('(2) if it is a legitimate code example')
    expect(DRAFT_GATE_FIXES.gate_1_placeholders).toContain('\\<...>')
  })
})

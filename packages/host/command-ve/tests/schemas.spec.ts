import { describe, expect, it } from 'vitest'
import {
  isPlainRecord,
  isStringRecord,
  parseJsonlSafe,
  parseJsonSafe,
  validateDecisionJournalEntry,
  validateDeferredProposalEntry,
  validateDraftState,
  validateExternalReviewRecord,
  validateLessonStatsFile,
  validateManifestForStats,
  validateProposalRecord,
  validateReviewedProposalEntry,
  validateRunManifest,
  validateSeedMetaFile,
  validateWorkspaceRegistry,
} from '../src/schemas.ts'

const SHA = 'a'.repeat(64)

describe('Runtime JSON/JSONL schema defense (Oracle-1)', () => {
  it('validates primitive helpers isPlainRecord, isStringRecord, parseJsonSafe, and parseJsonlSafe', () => {
    expect(isPlainRecord({})).toBe(true)
    expect(isPlainRecord(null)).toBe(false)
    expect(isPlainRecord([])).toBe(false)
    expect(isPlainRecord('str')).toBe(false)

    expect(isStringRecord({ a: '1', b: '2' })).toBe(true)
    expect(isStringRecord({ a: 1 })).toBe(false)
    expect(isStringRecord(null)).toBe(false)

    expect(parseJsonSafe('{"ok":true}', 'test.json')).toEqual({ ok: true, value: { ok: true } })
    expect(parseJsonSafe('{bad', 'test.json')).toEqual({
      ok: false,
      errors: ['test.json: invalid JSON syntax.'],
    })

    const validProp = JSON.stringify({
      prop_id: 'PROP-1',
      run_id: 'run-1',
      target_file: '03-lessons.md',
      summary: 'Valid summary',
      patch: '- lesson',
      status: 'unreviewed',
    })
    const badSchemaProp = JSON.stringify({
      prop_id: 'PROP-2',
      source_run_id: 'run-2',
      target_file: '03-lessons.md',
      patch: '- missing summary and run_id',
      status: 'unreviewed',
    })
    const parsed = parseJsonlSafe(
      `${validProp}\n\n{not-json\n${badSchemaProp}\n`,
      'queue.jsonl',
      validateProposalRecord,
    )
    expect(parsed.items).toHaveLength(1)
    expect(parsed.items[0]?.prop_id).toBe('PROP-1')
    expect(parsed.warnings.length).toBeGreaterThanOrEqual(2)
    expect(parsed.rawLines).toHaveLength(3)
    expect(parsed.rawLines[0]?.ok).toBe(true)
    expect(parsed.rawLines[1]).toEqual({ ok: false, lineNumber: 3, rawLine: '{not-json' })
    expect(parsed.rawLines[2]?.ok).toBe(false)
  })

  it('BUG_REPRO: validateProposalRecord rejects missing summary, source_run_id alias, non-object, bad status, and bad optionals', () => {
    expect(validateProposalRecord(null, 'p').ok).toBe(false)
    const missingSummary = validateProposalRecord({
      prop_id: 'PROP-20261129-1705',
      source_run_id: 'run-x',
      target_file: '03-lessons.md',
      patch: '- lesson',
      status: 'unreviewed',
    }, 'p')
    expect(missingSummary.ok).toBe(false)
    if (!missingSummary.ok) {
      expect(missingSummary.errors.some(e => e.includes('"run_id"'))).toBe(true)
      expect(missingSummary.errors.some(e => e.includes('"summary"'))).toBe(true)
    }

    const badStatusAndOptionals = validateProposalRecord({
      prop_id: 'PROP-1',
      run_id: 'run-1',
      target_file: '03-lessons.md',
      summary: 'ok',
      patch: '- ok',
      status: 'unknown',
      decision_id: 123,
      source_repo: false,
    }, 'p')
    expect(badStatusAndOptionals.ok).toBe(false)

    const valid = validateProposalRecord({
      prop_id: 'PROP-1',
      run_id: 'run-1',
      target_file: '03-lessons.md',
      summary: 'ok',
      patch: '- ok',
      status: 'merged_global',
      decision_id: 'DEC-PROP-1-r1',
      source_repo: '/tmp/repo',
    }, 'p')
    expect(valid.ok).toBe(true)
  })

  it('BUG_REPRO & PRESERVATION: validateManifestForStats passes active runs without noise and strictly validates finalized applied_lessons', () => {
    expect(validateManifestForStats('not-obj', 'm').ok).toBe(false)

    // Active run without applied_lessons -> passes cleanly (zero noise warnings)
    const active = validateManifestForStats({
      schema_version: 2,
      run_id: 'run-active',
      lifecycle_state: 'active',
    }, 'm')
    expect(active).toEqual({
      ok: true,
      value: {
        schema_version: 2,
        run_id: 'run-active',
        lifecycle_state: 'active',
        applied_lessons: [],
      },
    })

    // Finalized run missing applied_lessons -> rejected
    const missingApplied = validateManifestForStats({
      schema_version: 2,
      run_id: 'run-fin',
      lifecycle_state: 'finalized',
    }, 'm')
    expect(missingApplied.ok).toBe(false)

    // Finalized run with bad fields & bad applied_lessons items
    const badItems = validateManifestForStats({
      schema_version: 1,
      run_id: '',
      lifecycle_state: 'finalized',
      applied_lessons: [
        'not-an-object',
        { namespaced_id: '', ring: '', origin_sha256: '', outcome: 'BOGUS' },
      ],
    }, 'm')
    expect(badItems.ok).toBe(false)

    // Bad lifecycle_state
    expect(validateManifestForStats({
      schema_version: 2,
      run_id: 'run-1',
      lifecycle_state: 'unknown',
    }, 'm').ok).toBe(false)

    // Valid finalized run
    const validFin = validateManifestForStats({
      schema_version: 2,
      run_id: 'run-ok',
      lifecycle_state: 'finalized',
      applied_lessons: [
        {
          namespaced_id: 'global:L-001',
          ring: '02',
          origin_sha256: SHA,
          outcome: 'EFFECTIVE',
        },
      ],
    }, 'm')
    expect(validFin.ok).toBe(true)
  })

  it('validates WorkspaceRegistryFile and LessonStatsFile', () => {
    expect(validateWorkspaceRegistry(null, 'ws').ok).toBe(false)
    expect(validateWorkspaceRegistry({ schema_version: 2, workspaces: 'bad' }, 'ws').ok).toBe(false)
    expect(validateWorkspaceRegistry({
      schema_version: 1,
      workspaces: ['bad-item', { repo_root: '', last_seen_at: '' }],
    }, 'ws').ok).toBe(false)
    expect(validateWorkspaceRegistry({
      schema_version: 1,
      workspaces: [{ repo_root: '/repo', last_seen_at: '2026-11-29T00:00:00Z' }],
    }, 'ws').ok).toBe(true)

    expect(validateLessonStatsFile(null, 'st').ok).toBe(false)
    expect(validateLessonStatsFile({
      schema_version: 1,
      aggregated_run_ids: [123],
      lessons: 'bad',
    }, 'st').ok).toBe(false)
    expect(validateLessonStatsFile({
      schema_version: 2,
      aggregated_run_ids: [],
      lessons: {
        badObj: null,
        badFields: {
          hits: -1,
          last_used: 123,
          ineffective_streak: 1.5,
          retirement_candidate: 'no',
        },
      },
    }, 'st').ok).toBe(false)
    expect(validateLessonStatsFile({
      schema_version: 2,
      aggregated_run_ids: ['run-1'],
      lessons: {
        'global:L-001': {
          hits: 1,
          last_used: 'run-1',
          ineffective_streak: 0,
          retirement_candidate: false,
        },
        'global:L-002': {
          hits: 0,
          last_used: null,
          ineffective_streak: 0,
          retirement_candidate: false,
        },
      },
    }, 'st').ok).toBe(true)
  })

  it('validates DecisionJournalEntry, ReviewedProposalEntry, and DeferredProposalEntry', () => {
    expect(validateDecisionJournalEntry(null, 'j').ok).toBe(false)
    expect(validateDecisionJournalEntry({
      decision_id: '',
      decision_revision: 0,
      prop_id: '',
      decision: 'bad',
      stage: 'bad',
      expected_patch_sha256: '',
      source_repo: 123,
      target_file: '',
      next_review_at: 456,
      note: false,
      timestamp: '',
    }, 'j').ok).toBe(false)
    expect(validateDecisionJournalEntry({
      decision_id: 'DEC-P1-r1',
      decision_revision: 1,
      prop_id: 'P1',
      decision: 'deferred',
      stage: 'started',
      expected_patch_sha256: SHA,
      source_repo: null,
      target_file: '03-lessons.md',
      next_review_at: '2026-12-01T00:00:00Z',
      note: 'later',
      timestamp: '2026-11-29T00:00:00Z',
    }, 'j').ok).toBe(true)

    expect(validateReviewedProposalEntry(null, 'r').ok).toBe(false)
    expect(validateReviewedProposalEntry({
      decision_id: '',
      prop_id: '',
      decision: 'deferred',
      note: 123,
      timestamp: '',
    }, 'r').ok).toBe(false)
    expect(validateReviewedProposalEntry({
      decision_id: 'DEC-P1-r1',
      prop_id: 'P1',
      decision: 'merged_global',
      timestamp: '2026-11-29T00:00:00Z',
    }, 'r').ok).toBe(true)

    expect(validateDeferredProposalEntry(null, 'd').ok).toBe(false)
    expect(validateDeferredProposalEntry({
      decision_id: 'DEC-P1-r1',
      prop_id: 'P1',
      next_review_at: 'not-a-valid-date',
      status: 'unknown',
      note: 99,
      timestamp: '2026-11-29T00:00:00Z',
    }, 'd').ok).toBe(false)
    expect(validateDeferredProposalEntry({
      decision_id: '',
      prop_id: '',
      next_review_at: '',
      status: 'active',
      timestamp: '',
    }, 'd').ok).toBe(false)
    expect(validateDeferredProposalEntry({
      decision_id: 'DEC-P1-r1',
      prop_id: 'P1',
      next_review_at: '2026-12-01T00:00:00Z',
      status: 'active',
      timestamp: '2026-11-29T00:00:00Z',
    }, 'd').ok).toBe(true)
  })

  it('validates DraftState, SeedMetaFile, and ExternalReviewRecord (preserving { ok: true, record } contract)', () => {
    const validDraft = {
      schema_version: 2,
      draft_id: 'd-1',
      task_slug: 'demo',
      status: 'DRAFTING',
      basis_status: 'FRESH',
      revision: 1,
      current_version_file: 'versions/v001.md',
      current_version_sha256: SHA,
      requirement: 'do thing',
      requirement_sha256: SHA,
      attachment_hashes: [],
      frozen_basis_hashes: { a: SHA },
      basis_override_ack: {
        acknowledged: true,
        acknowledged_by: 'user',
        acknowledged_at: '2026-11-29T00:00:00Z',
        frozen_basis_hashes: { a: SHA },
        current_basis_hashes: { a: SHA },
      },
      effective_lessons_sha256: null,
      template_sha256: null,
      open_blockers: [],
      head_sha: null,
      created_at: '2026-11-29T00:00:00Z',
      updated_at: '2026-11-29T00:00:00Z',
      frozen_export_path: null,
      final_prompt_sha256: null,
      frozen_export_sha256: SHA,
      frozen_at: null,
      superseded_by: null,
      archived_export_path: null,
      parent_draft_id: null,
    }
    expect(validateDraftState(validDraft, 'state.json').ok).toBe(true)
    expect(validateDraftState({ ...validDraft, basis_override_ack: null }, 'state.json').ok).toBe(true)
    expect(validateDraftState(null, 'state.json').ok).toBe(false)
    expect(validateDraftState({
      ...validDraft,
      schema_version: 1,
      requirement: 123,
      status: 'BAD',
      basis_status: 'BAD',
      revision: 0,
      attachment_hashes: 'bad',
      frozen_basis_hashes: null,
      open_blockers: [123],
      effective_lessons_sha256: 42,
      final_prompt_sha256: 99,
      basis_override_ack: 'bad',
    }, 'state.json').ok).toBe(false)
    expect(validateDraftState({
      ...validDraft,
      basis_override_ack: {
        acknowledged: false,
        acknowledged_by: 'agent',
        acknowledged_at: '',
        frozen_basis_hashes: null,
        current_basis_hashes: { a: 123 },
      },
    }, 'state.json').ok).toBe(false)

    expect(validateSeedMetaFile(null, 'meta').ok).toBe(false)
    expect(validateSeedMetaFile({ schema_version: 0, seed_version: '', files: { a: 1 } }, 'meta').ok).toBe(false)
    expect(validateSeedMetaFile({ schema_version: 2, seed_version: '2.4.0', files: { '00-kickoff.md': SHA } }, 'meta').ok).toBe(true)

    expect(validateExternalReviewRecord(null, 'rev').ok).toBe(false)
    const badRev = validateExternalReviewRecord({
      review_id: '',
      draft_id: '',
      target_state: 'BAD',
      prompt_sha256: 'short',
      start_sha256_verified: 'yes',
      end_sha256_verified: 1,
      verdict: 'BAD',
      findings: 'not-array',
    }, 'rev')
    expect(badRev.ok).toBe(false)

    const badFinding = validateExternalReviewRecord({
      review_id: 'rev-1',
      draft_id: 'd-1',
      target_state: 'DRAFT',
      prompt_sha256: SHA,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [
        'not-obj',
        {
          finding_id: '',
          severity: 'P9',
          location: 1,
          summary: 2,
          evidence: 3,
          suggestion: 4,
          status: 'CUSTOM',
          fixed_in_version: 5,
          rationale: 6,
        },
      ],
    }, 'rev')
    expect(badFinding.ok).toBe(false)

    const okRev = validateExternalReviewRecord({
      review_id: 'rev-1',
      draft_id: 'd-1',
      target_state: 'DRAFT',
      prompt_sha256: SHA,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [
        {
          finding_id: 'F-01',
          severity: 'P2',
          location: 'v001.md:1',
          summary: 'minor',
          evidence: 'line 1',
          suggestion: 'fix',
          status: 'FIXED',
          fixed_in_version: 'versions/v002.md',
          rationale: 'done',
        },
      ],
    }, 'rev')
    expect(okRev.ok).toBe(true)
    if (okRev.ok) {
      expect(okRev.record.review_id).toBe('rev-1')
    }
  })

  it('VALIDATION_AUDIT_REGRESSION: validateRunManifest enforces manifest.schema.json strictly and shares validateAppliedLessonEntry', () => {
    const validManifest = {
      schema_version: 2,
      run_id: '2026-12-03_0001_demo',
      repo_root: '/tmp/demo',
      draft_id: '2026-12-03_0001_draft',
      task_prompt: '.memory/prompt/2026-12-03_0001_draft.md',
      task_prompt_sha256: SHA,
      lifecycle_state: 'finalized',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
      },
      final_outcome: 'PASS',
      selected_candidate: 'A',
      selected_attempt_id: 'att-a1',
      base_head: 'deadbeef',
      stage0_tmp_dir: '/tmp/stage0',
      base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash',
      base_a_tree_manifest_sha256: SHA,
      base_b_tree_manifest_sha256: null,
      frozen_contracts: {},
      runtime_meta: { agents: [] },
      attempts: [],
      comparisons: [],
      verifications: [],
      applied_lessons: [
        {
          namespaced_id: 'global:L-001',
          ring: '02',
          origin_sha256: SHA,
          outcome: 'EFFECTIVE',
        },
      ],
      new_proposal_ids: ['PROP-1'],
    }

    // Valid finalized manifest (without optional evidence_waiver_signed)
    const okFinalized = validateRunManifest(validManifest, 'm')
    expect(okFinalized.ok).toBe(true)
    if (okFinalized.ok) {
      expect(okFinalized.value.evidence_waiver_signed).toBeUndefined()
      expect(okFinalized.value.applied_lessons).toHaveLength(1)
    }

    // Valid active manifest with optional evidence_waiver_signed: true
    const okActive = validateRunManifest({
      ...validManifest,
      lifecycle_state: 'active',
      selected_attempt_id: null,
      evidence_waiver_signed: true,
      applied_lessons: [],
    }, 'm')
    expect(okActive.ok).toBe(true)
    if (okActive.ok) {
      expect(okActive.value.evidence_waiver_signed).toBe(true)
    }

    // Non-object root
    expect(validateRunManifest('not-obj', 'm').ok).toBe(false)

    // Rejects string schema_version "2.0", unknown top-level key, bad status object, and all field type violations
    const badAll = validateRunManifest({
      schema_version: '2.0',
      run_id: '',
      repo_root: '',
      draft_id: '',
      task_prompt: '',
      task_prompt_sha256: 'short',
      lifecycle_state: 'draft',
      status: 'not-object',
      final_outcome: 'BOGUS',
      selected_candidate: 'Z',
      selected_attempt_id: 123,
      evidence_waiver_signed: 'yes',
      base_head: '',
      stage0_tmp_dir: '',
      base_tree_hash_algorithm: 'md5',
      base_a_tree_manifest_sha256: 'UPPER',
      base_b_tree_manifest_sha256: 456,
      frozen_contracts: null,
      runtime_meta: [],
      attempts: 'bad',
      comparisons: 'bad',
      verifications: 'bad',
      applied_lessons: 'bad',
      new_proposal_ids: [123],
      extra_field: 'forbidden',
    }, 'm')
    expect(badAll.ok).toBe(false)
    if (!badAll.ok) {
      expect(badAll.errors.some(e => e.includes('unexpected property "extra_field"'))).toBe(true)
      expect(badAll.errors.some(e => e.includes('"schema_version"'))).toBe(true)
      expect(badAll.errors.some(e => e.includes('"status"'))).toBe(true)
      expect(badAll.errors.some(e => e.includes('"evidence_waiver_signed"'))).toBe(true)
    }

    // Rejects bad status inner enums, unexpected status key, and invalid applied_lessons items (including additionalProperties)
    const badNested = validateRunManifest({
      ...validManifest,
      lifecycle_state: 'active',
      status: {
        implementation_status: 'BAD',
        runtime_verification: 'BAD',
        ci_verification: 'BAD',
        comparison_status: 'BAD',
        extra_status_key: 1,
      },
      applied_lessons: [
        'not-an-object',
        {
          namespaced_id: 'global:L-001',
          ring: '02',
          origin_sha256: SHA,
          outcome: 'EFFECTIVE',
          extra_lesson_key: true,
        },
      ],
    }, 'm')
    expect(badNested.ok).toBe(false)
    if (!badNested.ok) {
      expect(badNested.errors.some(e => e.includes('status: unexpected property "extra_status_key"'))).toBe(true)
      expect(badNested.errors.some(e => e.includes('applied_lessons[1]: unexpected property "extra_lesson_key"'))).toBe(true)
    }

    // Shared helper also rejects unexpected keys on validateManifestForStats finalized entries
    const badStatsExtra = validateManifestForStats({
      schema_version: 2,
      run_id: 'run-extra',
      lifecycle_state: 'finalized',
      applied_lessons: [
        {
          namespaced_id: 'global:L-001',
          ring: '02',
          origin_sha256: SHA,
          outcome: 'EFFECTIVE',
          unknown_key: 1,
        },
      ],
    }, 'm')
    expect(badStatsExtra.ok).toBe(false)
  })

  it('CONTRACT_REGRESSION (R2): validateProposalRecord accepts Foreman draft:<draft_id> and foreman:<ts> run_id provenance and rejects empty run_id', () => {
    const draftProvenance = validateProposalRecord({
      prop_id: 'PROP-FOREMAN-DRAFT-01',
      run_id: 'draft:2026-12-06_1750_demo',
      target_file: '03-lessons.md',
      summary: 'Cross-repo Foreman lesson proposal from draft review',
      patch: '- Verify scope isolation before freezing drafts.',
      status: 'unreviewed',
    }, 'p')
    expect(draftProvenance.ok).toBe(true)

    const foremanProvenance = validateProposalRecord({
      prop_id: 'PROP-FOREMAN-GOV-01',
      run_id: 'foreman:2026-12-06_1750',
      target_file: '04-compare-backprop.md',
      summary: 'Cross-repo governance proposal from Foreman',
      patch: '- Clarify proposal ownership.',
      status: 'unreviewed',
    }, 'p')
    expect(foremanProvenance.ok).toBe(true)

    const emptyRunId = validateProposalRecord({
      prop_id: 'PROP-FOREMAN-EMPTY',
      run_id: '   ',
      target_file: '03-lessons.md',
      summary: 'Missing provenance',
      patch: '- Should fail closed',
      status: 'unreviewed',
    }, 'p')
    expect(emptyRunId.ok).toBe(false)
  })
})

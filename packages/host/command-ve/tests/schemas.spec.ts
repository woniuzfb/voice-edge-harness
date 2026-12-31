import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  isPlainRecord,
  isStringRecord,
  parseJsonlSafe,
  parseJsonSafe,
  validateDecisionJournalEntry,
  validateDeferredProposalEntry,
  validateDraftState,
  validateExternalReviewBatches,
  validateExternalReviewRecord,
  validateLessonStatsFile,
  validateManifestForStats,
  validateProposalRecord,
  validateReviewedProposalEntry,
  validateRunManifest,
  validateSeedMetaFile,
  validateWorkspaceRegistry,
} from '../src/schemas.ts'
import {
  EARLY_ESCALATION_STOP_REASONS,
  READ_ONLY_STOP_REASONS,
  REVISABLE_ESCALATION_STOP_REASONS,
  REVISABLE_STOP_REASONS,
  STOP_REASONS,
  SUBAGENT_FAILURE_TOOL_NAMES,
} from '../src/validation-hints.ts'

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
    const validWithoutLayout = validateWorkspaceRegistry({
      schema_version: 1,
      workspaces: [{ repo_root: '/repo', last_seen_at: '2026-11-29T00:00:00Z' }],
    }, 'ws')
    expect(validWithoutLayout.ok).toBe(true)
    if (validWithoutLayout.ok) {
      expect(validWithoutLayout.value.workspaces[0]).toEqual({
        repo_root: '/repo',
        last_seen_at: '2026-11-29T00:00:00Z',
      })
      expect('layout_version' in validWithoutLayout.value.workspaces[0]!).toBe(false)
    }

    const validWithLayout = validateWorkspaceRegistry({
      schema_version: 1,
      workspaces: [{ repo_root: '/repo', last_seen_at: '2026-11-29T00:00:00Z', layout_version: 2 }],
    }, 'ws')
    expect(validWithLayout.ok).toBe(true)
    if (validWithLayout.ok) {
      expect(validWithLayout.value.workspaces[0]?.layout_version).toBe(2)
    }

    for (const badVersion of [0, -1, 1.5, '2', null]) {
      const invalid = validateWorkspaceRegistry({
        schema_version: 1,
        workspaces: [{ repo_root: '/repo', last_seen_at: '2026-11-29T00:00:00Z', layout_version: badVersion }],
      }, 'ws')
      expect(invalid.ok).toBe(false)
    }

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
      task_prompt: '.memory/ve/prompts/2026-12-03_0001_draft.md',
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

  it('CONTRACT_REGRESSION (R2): validateProposalRecord accepts Foreman draft:<draft_id> and foreman:<ts> run_id prefixes and rejects empty run_id', () => {
    const draftRunIdRecord = validateProposalRecord({
      prop_id: 'PROP-FOREMAN-DRAFT-01',
      run_id: 'draft:2026-12-06_1750_demo',
      target_file: '03-lessons.md',
      summary: 'Cross-repo Foreman lesson proposal from draft review',
      patch: '- Verify scope isolation before freezing drafts.',
      status: 'unreviewed',
    }, 'p')
    expect(draftRunIdRecord.ok).toBe(true)

    const foremanRunIdRecord = validateProposalRecord({
      prop_id: 'PROP-FOREMAN-GOV-01',
      run_id: 'foreman:2026-12-06_1750',
      target_file: '04-compare-backprop.md',
      summary: 'Cross-repo governance proposal from Foreman',
      patch: '- Clarify proposal ownership.',
      status: 'unreviewed',
    }, 'p')
    expect(foremanRunIdRecord.ok).toBe(true)

    const emptyRunId = validateProposalRecord({
      prop_id: 'PROP-FOREMAN-EMPTY',
      run_id: '   ',
      target_file: '03-lessons.md',
      summary: 'Missing source run_id',
      patch: '- Should fail closed',
      status: 'unreviewed',
    }, 'p')
    expect(emptyRunId.ok).toBe(false)
  })

  it('BUG_REPRO (a): validateRunManifest accepts valid dual_reviews/stage_gates, enforces additionalProperties:false, and preserves historical v2 manifests', async () => {
    const { isWorkflowStageId, WORKFLOW_STAGE_IDS } = await import('../src/schemas.ts')
    expect(WORKFLOW_STAGE_IDS).toEqual([
      'stage_0',
      'stage_1_milestone_a',
      'stage_2_milestone_b',
      'stage_3_pre_pass',
      'stage_4_compare',
      'stage_5_rework',
      'stage_6_finalize',
    ])
    expect(isWorkflowStageId('stage_3_pre_pass')).toBe(true)
    expect(isWorkflowStageId('stage_99')).toBe(false)

    const baseManifest = {
      schema_version: 2,
      run_id: '2026-12-08_2104_demo',
      repo_root: '/tmp/demo',
      draft_id: '2026-12-08_2104_draft',
      task_prompt: '.memory/ve/prompts/2026-12-08_2104_draft.md',
      task_prompt_sha256: SHA,
      lifecycle_state: 'active',
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      final_outcome: 'PASS',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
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
      applied_lessons: [],
      new_proposal_ids: [],
    }

    // Historical v2 manifest without dual_reviews / stage_gates passes 100%
    expect(validateRunManifest(baseManifest, 'legacy-m').ok).toBe(true)

    const validWithStages = {
      ...baseManifest,
      dual_reviews: [
        {
          review_round_id: 'dr-m1-r1',
          phase: 'milestone_a',
          round: 1,
          reviewer_a: 'rev-a',
          reviewer_b: 'rev-b',
          focus_a: 'arch',
          focus_b: 'security',
          mode: 'swapped_focus',
          swapped_focus_completed: true,
          small_scope_exemption: null,
          p0_count: 0,
          p1_count: 0,
          p2_count: 0,
          cross_exam_completed: false,
          report_ref: '.memory/ve/runs/2026-12-08_2104_demo/01_milestone_a_design.md',
        },
      ],
      stage_gates: [
        {
          stage: 'stage_1_milestone_a',
          passed: true,
          checked_at: '2026-12-08T21:04:00Z',
          required_artifacts: ['.memory/ve/runs/2026-12-08_2104_demo/01_milestone_a_design.md'],
          dual_review_ids: ['dr-m1-r1'],
        },
      ],
    }
    const okStages = validateRunManifest(validWithStages, 'stages-m')
    expect(okStages.ok).toBe(true)

    // additionalProperties: false rejected on dual_reviews, small_scope_exemption, and stage_gates
    const badExtra = validateRunManifest({
      ...baseManifest,
      dual_reviews: [{
        ...validWithStages.dual_reviews[0],
        extra_dr_key: true,
        small_scope_exemption: {
          kind: 'doc',
          touches_arch_or_state_machine: false,
          touches_security_or_schema: false,
          extra_ex_key: 1,
        },
      }],
      stage_gates: [{
        ...validWithStages.stage_gates[0],
        extra_sg_key: 'bad',
      }],
    }, 'bad-extra-m')
    expect(badExtra.ok).toBe(false)
    if (!badExtra.ok) {
      expect(badExtra.errors.some(e => e.includes('extra_dr_key'))).toBe(true)
      expect(badExtra.errors.some(e => e.includes('extra_ex_key'))).toBe(true)
      expect(badExtra.errors.some(e => e.includes('extra_sg_key'))).toBe(true)
    }
  })

  it('BUG_REPRO (f) & PRESERVATION: ExternalReviewRecord preserves legacy round/extra keys and enforces --max-rounds N single & cross-round invariants', async () => {
    const { validateExternalReviewBatches } = await import('../src/schemas.ts')

    // PRESERVATION: legacy historical record with standalone "round" and extra legacy keys passes 100%
    const legacyWithRound = validateExternalReviewRecord({
      review_id: 'rev-20261128-legacy',
      draft_id: 'd-legacy',
      target_state: 'DRAFT',
      prompt_sha256: SHA,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      findings: [],
      round: 1,
      legacy_reviewer_notes: 'old schema field must not fail',
    }, 'legacy.json')
    expect(legacyWithRound.ok).toBe(true)

    // New-protocol single-record checks
    const baseNew = {
      review_id: 'rev-new-r1',
      draft_id: 'd-1',
      target_state: 'DRAFT' as const,
      prompt_sha256: SHA,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY' as const,
      findings: [],
      audit_batch_id: 'batch-1',
      audit_mode: 'revisable' as const,
      round: 1,
      max_rounds: 2,
      review_kind: 'dual_review' as const,
    }
    expect(validateExternalReviewRecord(baseNew, 'ok-new.json').ok).toBe(true)

    // Unknown key in new-protocol record is rejected (anti-typo bypass)
    expect(validateExternalReviewRecord({ ...baseNew, max_round: 2 }, 'typo.json').ok).toBe(false)
    // Unified dual_review is valid on round=1 and max_rounds=1; round > max_rounds rejected
    expect(validateExternalReviewRecord({ ...baseNew, max_rounds: 1, review_kind: 'dual_review' }, 'n1-dr.json').ok).toBe(true)
    expect(validateExternalReviewRecord({ ...baseNew, round: 1, review_kind: 'dual_review' }, 'r1-dr.json').ok).toBe(true)
    expect(validateExternalReviewRecord({ ...baseNew, round: 3, max_rounds: 2 }, 'over.json').ok).toBe(false)
    // stop_reason max_rounds_reached requires round === max_rounds
    expect(validateExternalReviewRecord({
      ...baseNew,
      verdict: 'FIX_BEFORE_FREEZE',
      stop_reason: 'max_rounds_reached',
      is_final_handoff: true,
    }, 'early-max.json').ok).toBe(false)
    // Revisable final handoff FIX_BEFORE_FREEZE requires valid escalation stop_reason
    expect(validateExternalReviewRecord({
      ...baseNew,
      verdict: 'FIX_BEFORE_FREEZE',
      is_final_handoff: true,
    }, 'no-reason.json').ok).toBe(false)
    expect(validateExternalReviewRecord({
      ...baseNew,
      verdict: 'FIX_BEFORE_FREEZE',
      stop_reason: 'basis_stale',
      is_final_handoff: true,
    }, 'valid-esc.json').ok).toBe(true)

    // Cross-round batch rules (1)-(5)
    const shaV2 = 'b'.repeat(64)
    const r1Defect = {
      sourceLabel: 'r1.json',
      record: {
        ...baseNew,
        verdict: 'FIX_BEFORE_FREEZE' as const,
        max_rounds: 3,
        is_final_handoff: false,
        findings: [{
          finding_id: 'F-1',
          severity: 'P1' as const,
          location: 'v001.md:1',
          summary: 'bug',
          evidence: 'ev',
          suggestion: 'fix',
          status: 'OPEN' as const,
          fixed_in_version: null,
          rationale: '',
        }],
      },
    }

    // Rule 1: inconsistent max_rounds / audit_mode
    const r2Inconsistent = {
      sourceLabel: 'r2.json',
      record: { ...baseNew, review_id: 'rev-r2', round: 2, max_rounds: 4, audit_mode: 'read_only' as const, review_kind: 'read_only_dual' as const },
    }
    const v1 = validateExternalReviewBatches([r1Defect, r2Inconsistent])
    expect(v1.filter(x => x.code === 'audit_batch_inconsistent').length).toBe(2)

    // Rule 3: N>=2 defect in r1 then READY in r2 without next-round dual review -> blocked
    const r2NoFresh = {
      sourceLabel: 'r2-nofresh.json',
      record: { ...baseNew, review_id: 'rev-r2', prompt_sha256: shaV2, round: 2, max_rounds: 3, review_kind: 'rework_recheck' as const, verdict: 'READY' as const },
    }
    const v3 = validateExternalReviewBatches([r1Defect, r2NoFresh])
    expect(v3.some(x => x.code === 'audit_next_round_required')).toBe(true)

    // Rule 3 pass + Rule 4: N=3 round 2 next-round dual review converges, then round 3 dispatched -> blocked
    const r2Fresh = {
      sourceLabel: 'r2-fresh.json',
      record: { ...baseNew, review_id: 'rev-r2', prompt_sha256: shaV2, round: 2, max_rounds: 3, review_kind: 'dual_review' as const, verdict: 'READY' as const },
    }
    expect(validateExternalReviewBatches([r1Defect, r2Fresh])).toEqual([])
    const r3Extra = {
      sourceLabel: 'r3-extra.json',
      record: { ...baseNew, review_id: 'rev-r3', prompt_sha256: shaV2, round: 3, max_rounds: 3, review_kind: 'dual_review' as const, verdict: 'READY' as const },
    }
    const v4 = validateExternalReviewBatches([r1Defect, r2Fresh, r3Extra])
    expect(v4.some(x => x.code === 'audit_post_convergence_round_forbidden')).toBe(true)

    // Rule 5: intermediate r1 (is_final_handoff: false) on old version does NOT block newer shaV2,
    // while omitting is_final_handoff on currentVersionSha256 DOES block.
    expect(validateExternalReviewBatches([r1Defect], { currentVersionSha256: shaV2 })).toEqual([])
    const r1OmittedFlag = {
      sourceLabel: 'r1-omit.json',
      record: { ...baseNew, prompt_sha256: shaV2, verdict: 'FIX_BEFORE_FREEZE' as const, max_rounds: 3 },
    }
    const v5 = validateExternalReviewBatches([r1OmittedFlag], { currentVersionSha256: shaV2 })
    expect(v5.some(x => x.code === 'audit_premature_fix_before_freeze')).toBe(true)

    // Stage 3 next-round dual review P1: audit_mode <-> review_kind / stop_reason mutual exclusion
    expect(validateExternalReviewRecord({
      ...baseNew,
      audit_mode: 'read_only',
      review_kind: 'dual_review',
    }, 'ro-bad-kind.json').ok).toBe(false)
    expect(validateExternalReviewRecord({
      ...baseNew,
      audit_mode: 'read_only',
      review_kind: 'read_only_dual',
      stop_reason: 'oscillation',
    }, 'ro-bad-stop.json').ok).toBe(false)
    expect(validateExternalReviewRecord({
      ...baseNew,
      audit_mode: 'revisable',
      review_kind: 'read_only_dual',
    }, 'rev-bad-kind.json').ok).toBe(false)
    expect(validateExternalReviewRecord({
      ...baseNew,
      audit_mode: 'revisable',
      review_kind: 'dual_review',
      stop_reason: 'read_only_report',
    }, 'rev-bad-stop.json').ok).toBe(false)
    expect(validateExternalReviewRecord({
      ...baseNew,
      audit_mode: 'read_only',
      review_kind: 'read_only_dual',
      verdict: 'FIX_BEFORE_FREEZE',
      stop_reason: 'read_only_report',
      is_final_handoff: true,
    }, 'ro-valid.json').ok).toBe(true)

    // Stage 3 next-round dual review P1: duplicate round in same audit_batch_id & record count > max_rounds
    const dupR1A = {
      sourceLabel: 'dup-a.json',
      record: { ...baseNew, review_id: 'rev-dup-a', audit_batch_id: 'batch-dup', round: 1, max_rounds: 1 },
    }
    const dupR1B = {
      sourceLabel: 'dup-b.json',
      record: { ...baseNew, review_id: 'rev-dup-b', audit_batch_id: 'batch-dup', round: 1, max_rounds: 1 },
    }
    const vDup = validateExternalReviewBatches([dupR1A, dupR1B])
    expect(vDup.some(x => x.code === 'audit_duplicate_round')).toBe(true)
    expect(vDup.some(x => x.code === 'audit_max_rounds_exceeded')).toBe(true)
  })

  it('BUG_REPRO & PRESERVATION (2.19.0): supports terminal_round_recheck_closed READY closure, blocks fake-green READY and misuse, and preserves intermediate/read_only/max_rounds guards', () => {
    const sha1 = '1'.repeat(64)
    const sha2 = '2'.repeat(64)
    const sha3 = '3'.repeat(64)
    const sha4 = '4'.repeat(64)

    const makeFinding = (
      id: string,
      status: 'OPEN' | 'ACCEPTED' | 'REJECTED' | 'DEFERRED' | 'FIXED' | 'NEEDS_RECONFIRM',
      severity: 'P0' | 'P1' | 'P2' = 'P1',
      fixedInVersion: string | null = status === 'FIXED' ? 'versions/v004.md' : null,
    ) => ({
      finding_id: id,
      severity,
      location: 'versions/v003.md:12-18',
      summary: `Finding ${id}`,
      evidence: 'Concrete evidence',
      suggestion: 'Concrete fix',
      status,
      fixed_in_version: fixedInVersion,
      rationale: status === 'OPEN' ? '' : 'Verified closed',
    })

    // BUG_REPRO-1a: max_rounds=3 terminal round
    // (r1 defect -> r2 next-round dual review defect -> r3 terminal next-round dual review READY + terminal_round_recheck_closed + FIXED)
    const r1 = validateExternalReviewRecord({
      review_id: 'rev-term-r1',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha1,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      audit_batch_id: 'batch-term-3',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: 3,
      review_kind: 'dual_review',
      is_final_handoff: false,
      findings: [makeFinding('F-01', 'OPEN')],
    }, 'term-r1.json')
    expect(r1.ok).toBe(true)

    const r2 = validateExternalReviewRecord({
      review_id: 'rev-term-r2',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha2,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      audit_batch_id: 'batch-term-3',
      audit_mode: 'revisable',
      round: 2,
      max_rounds: 3,
      review_kind: 'dual_review',
      is_final_handoff: false,
      findings: [makeFinding('F-02', 'OPEN')],
    }, 'term-r2.json')
    expect(r2.ok).toBe(true)

    const r3 = validateExternalReviewRecord({
      review_id: 'rev-term-r3',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha4,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-term-3',
      audit_mode: 'revisable',
      round: 3,
      max_rounds: 3,
      review_kind: 'dual_review',
      stop_reason: 'terminal_round_recheck_closed',
      is_final_handoff: true,
      findings: [
        makeFinding('F-03', 'FIXED', 'P1', 'versions/v004.md'),
        makeFinding('F-04', 'FIXED', 'P2', 'versions/v004.md'),
        makeFinding('F-05', 'DEFERRED', 'P2', null),
        makeFinding('F-06', 'REJECTED', 'P2', null),
      ],
    }, 'term-r3.json')
    expect(r3.ok).toBe(true)

    if (r1.ok && r2.ok && r3.ok) {
      const batchViolations = validateExternalReviewBatches(
        [
          { sourceLabel: 'term-r1.json', record: r1.record },
          { sourceLabel: 'term-r2.json', record: r2.record },
          { sourceLabel: 'term-r3.json', record: r3.record },
        ],
        { currentVersionSha256: sha4 },
      )
      expect(batchViolations).toEqual([])
    }

    // BUG_REPRO-1b: max_rounds=1 terminal round dual_review READY + terminal_round_recheck_closed
    const maxOne = validateExternalReviewRecord({
      review_id: 'rev-max1-r1',
      draft_id: '2026-12-10_0300_max1',
      target_state: 'DRAFT',
      prompt_sha256: sha2,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-max1',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: 1,
      review_kind: 'dual_review',
      stop_reason: 'terminal_round_recheck_closed',
      is_final_handoff: true,
      findings: [makeFinding('F-01', 'FIXED', 'P1', 'versions/v002.md')],
    }, 'max1-r1.json')
    expect(maxOne.ok).toBe(true)
    if (maxOne.ok) {
      expect(validateExternalReviewBatches([{ sourceLabel: 'max1-r1.json', record: maxOne.record }], { currentVersionSha256: sha2 })).toEqual([])
    }

    // BUG_REPRO-2a: fake-green READY with escalation stop_reasons must fail
    for (const badStop of ['max_rounds_reached', 'basis_stale', 'oscillation', 'user_intent_deviation'] as const) {
      const fakeGreenStop = validateExternalReviewRecord({
        review_id: `rev-fake-${badStop}`,
        draft_id: '2026-12-10_0300_term',
        target_state: 'DRAFT',
        prompt_sha256: sha3,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-fake-stop',
        audit_mode: 'revisable',
        round: 3,
        max_rounds: 3,
        review_kind: 'dual_review',
        stop_reason: badStop,
        is_final_handoff: true,
        findings: [],
      }, `fake-${badStop}.json`)
      expect(fakeGreenStop.ok).toBe(false)
    }

    // BUG_REPRO-2b: fake-green READY with active findings (OPEN / ACCEPTED / NEEDS_RECONFIRM) must fail
    for (const activeStatus of ['OPEN', 'ACCEPTED', 'NEEDS_RECONFIRM'] as const) {
      const fakeGreenFinding = validateExternalReviewRecord({
        review_id: `rev-fake-${activeStatus}`,
        draft_id: '2026-12-10_0300_term',
        target_state: 'DRAFT',
        prompt_sha256: sha3,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: 'batch-fake-finding',
        audit_mode: 'revisable',
        round: 3,
        max_rounds: 3,
        review_kind: 'dual_review',
        stop_reason: 'terminal_round_recheck_closed',
        is_final_handoff: true,
        findings: [makeFinding('F-ACT', activeStatus)],
      }, `fake-${activeStatus}.json`)
      expect(fakeGreenFinding.ok).toBe(false)
    }

    // BUG_REPRO-3: misuse of terminal_round_recheck_closed (round < max_rounds, read_only, or FIX_BEFORE_FREEZE) must fail
    const earlyTerminal = validateExternalReviewRecord({
      review_id: 'rev-early-term',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha2,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-early',
      audit_mode: 'revisable',
      round: 2,
      max_rounds: 3,
      review_kind: 'dual_review',
      stop_reason: 'terminal_round_recheck_closed',
      is_final_handoff: true,
      findings: [],
    }, 'early-term.json')
    expect(earlyTerminal.ok).toBe(false)

    const readOnlyTerminal = validateExternalReviewRecord({
      review_id: 'rev-ro-term',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha1,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-ro-term',
      audit_mode: 'read_only',
      round: 1,
      max_rounds: 1,
      review_kind: 'read_only_dual',
      stop_reason: 'terminal_round_recheck_closed',
      is_final_handoff: true,
      findings: [],
    }, 'ro-term.json')
    expect(readOnlyTerminal.ok).toBe(false)
    if (!readOnlyTerminal.ok) {
      expect(readOnlyTerminal.errors[0]).toContain(
        'Allowed: converged_zero_defects | max_rounds_reached | basis_stale | read_only_report | user_intent_deviation.',
      )
    }

    const fixBeforeFreezeTerminal = validateExternalReviewRecord({
      review_id: 'rev-fbf-term',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha3,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'FIX_BEFORE_FREEZE',
      audit_batch_id: 'batch-fbf-term',
      audit_mode: 'revisable',
      round: 3,
      max_rounds: 3,
      review_kind: 'dual_review',
      stop_reason: 'terminal_round_recheck_closed',
      is_final_handoff: true,
      findings: [makeFinding('F-01', 'OPEN')],
    }, 'fbf-term.json')
    expect(fixBeforeFreezeTerminal.ok).toBe(false)

    // PRESERVATION: round < max_rounds non-dual_review closure, premature FIX_BEFORE_FREEZE, round > max_rounds
    const nonFpR2 = validateExternalReviewRecord({
      review_id: 'rev-nonfp-r2',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha2,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-term-3',
      audit_mode: 'revisable',
      round: 2,
      max_rounds: 3,
      review_kind: 'rework_recheck',
      is_final_handoff: true,
      findings: [],
    }, 'nonfp-r2.json')
    expect(nonFpR2.ok).toBe(true)
    if (r1.ok && nonFpR2.ok) {
      const vNonFp = validateExternalReviewBatches([
        { sourceLabel: 'term-r1.json', record: r1.record },
        { sourceLabel: 'nonfp-r2.json', record: nonFpR2.record },
      ])
      expect(vNonFp.some(x => x.code === 'audit_next_round_required')).toBe(true)
    }

    expect(validateExternalReviewRecord({
      review_id: 'rev-over',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha4,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-over',
      audit_mode: 'revisable',
      round: 4,
      max_rounds: 3,
      review_kind: 'dual_review',
      is_final_handoff: true,
      findings: [],
    }, 'over.json').ok).toBe(false)

    expect(validateExternalReviewRecord({
      review_id: 'rev-max1-fp',
      draft_id: '2026-12-10_0300_term',
      target_state: 'DRAFT',
      prompt_sha256: sha2,
      start_sha256_verified: true,
      end_sha256_verified: true,
      verdict: 'READY',
      audit_batch_id: 'batch-max1-dr',
      audit_mode: 'revisable',
      round: 1,
      max_rounds: 1,
      review_kind: 'dual_review',
      is_final_handoff: true,
      findings: [],
    }, 'max1-dr.json').ok).toBe(true)
  })

  it('VE 2.26.0 Problem C: enforces user_intent_deviation requires FIX_BEFORE_FREEZE + >=1 OPEN P0/P1 across both modes and allows early escalation at round < max_rounds', () => {
    const sha = 'c'.repeat(64)
    const openP1Finding = {
      finding_id: 'F-INTENT-1',
      severity: 'P1' as const,
      location: 'v001.md:12',
      summary: 'Draft narrows scope without user authorization',
      evidence: 'state.json.requirement vs v001.md:12',
      suggestion: 'Ask user to clarify true intent',
      status: 'OPEN' as const,
      fixed_in_version: null,
      rationale: '',
    }

    for (const mode of ['revisable', 'read_only'] as const) {
      const reviewKind = mode === 'revisable' ? 'dual_review' : 'read_only_dual'
      // Valid: FIX_BEFORE_FREEZE + OPEN P1
      const valid = validateExternalReviewRecord({
        review_id: `rev-intent-ok-${mode}`,
        draft_id: '2026-12-14_1400_intent',
        target_state: 'DRAFT',
        prompt_sha256: sha,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: `batch-intent-${mode}`,
        audit_mode: mode,
        round: 1,
        max_rounds: 3,
        review_kind: reviewKind,
        stop_reason: 'user_intent_deviation',
        is_final_handoff: true,
        findings: [openP1Finding],
      }, `intent-ok-${mode}.json`)
      expect(valid.ok).toBe(true)

      // Invalid: READY with user_intent_deviation
      const badVerdict = validateExternalReviewRecord({
        review_id: `rev-intent-ready-${mode}`,
        draft_id: '2026-12-14_1400_intent',
        target_state: 'DRAFT',
        prompt_sha256: sha,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'READY',
        audit_batch_id: `batch-intent-ready-${mode}`,
        audit_mode: mode,
        round: 1,
        max_rounds: 3,
        review_kind: reviewKind,
        stop_reason: 'user_intent_deviation',
        is_final_handoff: true,
        findings: [openP1Finding],
      }, `intent-ready-${mode}.json`)
      expect(badVerdict.ok).toBe(false)

      // Invalid: 0 OPEN P0/P1 findings
      const noOpenFinding = validateExternalReviewRecord({
        review_id: `rev-intent-empty-${mode}`,
        draft_id: '2026-12-14_1400_intent',
        target_state: 'DRAFT',
        prompt_sha256: sha,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: `batch-intent-empty-${mode}`,
        audit_mode: mode,
        round: 1,
        max_rounds: 3,
        review_kind: reviewKind,
        stop_reason: 'user_intent_deviation',
        is_final_handoff: true,
        findings: [],
      }, `intent-empty-${mode}.json`)
      expect(noOpenFinding.ok).toBe(false)
    }

    // Batch Rule 5: round 1 < max_rounds 3 with user_intent_deviation does NOT trigger audit_premature_fix_before_freeze
    const batchViolations = validateExternalReviewBatches([
      {
        sourceLabel: 'rev-intent-early.json',
        record: {
          review_id: 'rev-intent-early',
          draft_id: '2026-12-14_1400_intent',
          target_state: 'DRAFT',
          prompt_sha256: sha,
          start_sha256_verified: true,
          end_sha256_verified: true,
          verdict: 'FIX_BEFORE_FREEZE',
          audit_batch_id: 'batch-early-intent',
          audit_mode: 'revisable',
          round: 1,
          max_rounds: 3,
          review_kind: 'dual_review',
          stop_reason: 'user_intent_deviation',
          is_final_handoff: true,
          findings: [openP1Finding],
        },
      },
    ])
    expect(batchViolations).toEqual([])
  })

  it('BUG_REPRO: rejects removed stop_reason human_architecture_decision and excludes it from all stop_reason lists', () => {
    expect(STOP_REASONS).toEqual([
      'converged_zero_defects',
      'terminal_round_recheck_closed',
      'max_rounds_reached',
      'basis_stale',
      'oscillation',
      'read_only_report',
      'user_intent_deviation',
    ])
    expect(REVISABLE_STOP_REASONS).toEqual([
      'converged_zero_defects',
      'terminal_round_recheck_closed',
      'max_rounds_reached',
      'basis_stale',
      'oscillation',
      'user_intent_deviation',
    ])
    expect(READ_ONLY_STOP_REASONS).toEqual([
      'converged_zero_defects',
      'max_rounds_reached',
      'basis_stale',
      'read_only_report',
      'user_intent_deviation',
    ])
    expect(REVISABLE_ESCALATION_STOP_REASONS).toEqual([
      'max_rounds_reached',
      'basis_stale',
      'oscillation',
      'user_intent_deviation',
    ])
    expect(EARLY_ESCALATION_STOP_REASONS).toEqual([
      'basis_stale',
      'oscillation',
      'user_intent_deviation',
    ])
    expect((STOP_REASONS as readonly string[]).includes('human_architecture_decision')).toBe(false)

    for (const auditMode of ['revisable', 'read_only'] as const) {
      const rejected = validateExternalReviewRecord({
        review_id: `rev-removed-${auditMode}`,
        draft_id: '2026-12-14_1646_removed',
        target_state: 'DRAFT',
        prompt_sha256: SHA,
        start_sha256_verified: true,
        end_sha256_verified: true,
        verdict: 'FIX_BEFORE_FREEZE',
        audit_batch_id: `batch-removed-${auditMode}`,
        audit_mode: auditMode,
        round: 1,
        max_rounds: 3,
        review_kind: auditMode === 'revisable' ? 'dual_review' : 'read_only_dual',
        stop_reason: 'human_architecture_decision',
        is_final_handoff: true,
        findings: [],
      }, `removed-${auditMode}.json`)
      expect(rejected.ok).toBe(false)
      if (!rejected.ok) {
        const firstErr = rejected.errors[0] ?? ''
        expect(firstErr).toContain(
          'Allowed: converged_zero_defects | terminal_round_recheck_closed | max_rounds_reached | basis_stale | oscillation | read_only_report | user_intent_deviation.',
        )
        const allowedClause = firstErr.split('Allowed:')[1] ?? ''
        expect(allowedClause).not.toContain('human_architecture_decision')
      }
    }
  })

  it('enforces the 3-tool subagent_failure_guard.events[].tool_name whitelist in runtime validation and manifest.schema.json', async () => {
    expect(SUBAGENT_FAILURE_TOOL_NAMES).toEqual(['subagent', 'subagent_fork', 'send_message'])

    const schemaRaw = await readFile(
      join(process.cwd(), 'packages/host/command-ve/src/schemas/manifest.schema.json'),
      'utf8',
    )
    const schemaJson = JSON.parse(schemaRaw) as {
      properties: {
        subagent_failure_guard: {
          properties: {
            events: {
              items: {
                properties: {
                  tool_name: { enum: string[] }
                }
              }
            }
          }
        }
      }
    }
    expect(schemaJson.properties.subagent_failure_guard.properties.events.items.properties.tool_name.enum).toEqual([
      'subagent',
      'subagent_fork',
      'send_message',
    ])

    const makeManifestWithTool = (toolName: string) => ({
      schema_version: 2,
      run_id: '2026-12-14_1200_schema_tool_whitelist',
      repo_root: '/tmp/demo',
      draft_id: '2026-12-14_1141_schema_tool_whitelist',
      task_prompt: '.memory/ve/prompts/2026-12-14_1141_schema_tool_whitelist.md',
      task_prompt_sha256: SHA,
      lifecycle_state: 'active',
      status: {
        implementation_status: 'BLOCKED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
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
      applied_lessons: [],
      new_proposal_ids: [],
      subagent_failure_guard: {
        consecutive_failures: 2,
        threshold: 2,
        tripped: true,
        halted_at_stage: 'stage_2_milestone_b',
        progress_reported_to_user: true,
        last_error: 'timeout',
        events: [
          {
            occurred_at: '2026-12-14T12:00:00.000Z',
            stage: 'stage_2_milestone_b',
            agent_role: 'worker-a',
            tool_name: toolName,
            error_summary: 'timeout 1',
          },
          {
            occurred_at: '2026-12-14T12:00:05.000Z',
            stage: 'stage_2_milestone_b',
            agent_role: 'worker-a',
            tool_name: toolName,
            error_summary: 'timeout 2',
          },
        ],
      },
    })

    for (const allowedTool of ['subagent', 'subagent_fork', 'send_message'] as const) {
      const accepted = validateRunManifest(makeManifestWithTool(allowedTool), 'manifest.json')
      expect(accepted.ok, `${allowedTool} must be accepted`).toBe(true)
    }

    for (const rejectedTool of ['workflow', 'wait_agent'] as const) {
      const rejected = validateRunManifest(makeManifestWithTool(rejectedTool), 'manifest.json')
      expect(rejected.ok, `${rejectedTool} must be rejected`).toBe(false)
      if (!rejected.ok) {
        expect(rejected.errors.some(e => e.includes('"tool_name"') && e.includes('Allowed: subagent | subagent_fork | send_message.'))).toBe(true)
      }
    }
  })

  it('BUG_REPRO & PRESERVATION (2.31.0): validates optional dual_reviews[].rework_batch (rework phases only, positive integer, omits when absent, preserves additionalProperties: false)', () => {
    const makeBaseManifest = (dualReviews: readonly Record<string, unknown>[]) => ({
      schema_version: 2,
      run_id: '2026-12-18_1547_rework_batch_schema',
      repo_root: '/tmp/repo',
      draft_id: '2026-12-18_1547_rework_batch_schema',
      task_prompt: '.memory/ve/prompts/draft.md',
      task_prompt_sha256: SHA,
      lifecycle_state: 'active',
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      final_outcome: 'LOCAL_PASS_ONLY',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      base_head: 'abc1234',
      stage0_tmp_dir: '/tmp/ve_stage0',
      base_tree_hash_algorithm: 'sha256-sorted-relpath-type-mode-hash',
      base_a_tree_manifest_sha256: SHA,
      base_b_tree_manifest_sha256: null,
      frozen_contracts: {},
      runtime_meta: { agents: [] },
      attempts: [],
      comparisons: [],
      verifications: [],
      applied_lessons: [],
      new_proposal_ids: [],
      dual_reviews: dualReviews,
    })

    const makeDualReview = (overrides: Record<string, unknown> = {}) => ({
      review_round_id: 'dr-1',
      phase: 'post_finalize_rework',
      round: 1,
      reviewer_a: 'rev-a',
      reviewer_b: 'rev-b',
      focus_a: 'arch',
      focus_b: 'security',
      mode: 'swapped_focus',
      swapped_focus_completed: true,
      small_scope_exemption: null,
      p0_count: 0,
      p1_count: 0,
      p2_count: 0,
      cross_exam_completed: false,
      report_ref: '.memory/ve/runs/2026-12-18_1547_rework_batch_schema/07_post_finalize_rework_r1.md',
      ...overrides,
    })

    // 1. Valid rework_batch on stage_5_rework and post_finalize_rework (preserved on output)
    const validRework = validateRunManifest(
      makeBaseManifest([
        makeDualReview({ review_round_id: 'dr-s5-b1', phase: 'stage_5_rework', rework_batch: 1 }),
        makeDualReview({ review_round_id: 'dr-pfr-b2', phase: 'post_finalize_rework', rework_batch: 2 }),
      ]),
      'manifest.json',
    )
    expect(validRework.ok).toBe(true)
    if (validRework.ok) {
      expect(validRework.value.dual_reviews?.[0]?.rework_batch).toBe(1)
      expect(validRework.value.dual_reviews?.[1]?.rework_batch).toBe(2)
    }

    // 2. Omitted rework_batch stays absent on validated output (backward compatible)
    const omittedBatch = validateRunManifest(
      makeBaseManifest([makeDualReview({ review_round_id: 'dr-pfr-legacy', phase: 'post_finalize_rework' })]),
      'manifest.json',
    )
    expect(omittedBatch.ok).toBe(true)
    if (omittedBatch.ok) {
      expect(omittedBatch.value.dual_reviews?.[0]).toBeDefined()
      expect('rework_batch' in (omittedBatch.value.dual_reviews?.[0] ?? {})).toBe(false)
    }

    // 3. Invalid rework_batch values (0, -1, 1.5, '2') rejected
    for (const badValue of [0, -1, 1.5, '2', null] as const) {
      const badRes = validateRunManifest(
        makeBaseManifest([makeDualReview({ rework_batch: badValue })]),
        'manifest.json',
      )
      expect(badRes.ok, `rework_batch=${String(badValue)} must be rejected`).toBe(false)
      if (!badRes.ok) {
        expect(badRes.errors.some(e => e.includes('"rework_batch"') && e.includes('positive integer'))).toBe(true)
      }
    }

    // 4. Non-rework phases carrying rework_batch are rejected Fail-Closed
    for (const nonReworkPhase of ['milestone_a', 'stage_3', 'stage_4_compare'] as const) {
      const badPhase = validateRunManifest(
        makeBaseManifest([makeDualReview({ phase: nonReworkPhase, rework_batch: 1 })]),
        'manifest.json',
      )
      expect(badPhase.ok, `${nonReworkPhase} with rework_batch must be rejected`).toBe(false)
      if (!badPhase.ok) {
        expect(badPhase.errors.some(e => e.includes('"rework_batch"') && e.includes('only allowed for rework phases'))).toBe(true)
      }
    }

    // 5. Unknown property still rejected (additionalProperties: false preserved)
    const unknownKey = validateRunManifest(
      makeBaseManifest([makeDualReview({ rework_batch: 1, attempt_batch_extra: 1 })]),
      'manifest.json',
    )
    expect(unknownKey.ok).toBe(false)
    if (!unknownKey.ok) {
      expect(unknownKey.errors.some(e => e.includes('unexpected property "attempt_batch_extra"'))).toBe(true)
    }

    // 6. Unified stage_3 phase accepted; legacy removed phase/flag keys rejected via additionalProperties: false
    const unifiedRound = makeDualReview({
      review_round_id: 'dr-s3-r1',
      phase: 'stage_3',
      round: 1,
    })
    const validUnified = validateRunManifest(makeBaseManifest([unifiedRound]), 'manifest.json')
    expect(validUnified.ok).toBe(true)
    if (validUnified.ok) {
      expect(validUnified.value.dual_reviews?.[0]?.phase).toBe('stage_3')
    }

    const legacyFlagKey = ['is', 'fresh', 'pair'].join('_')
    const badLegacyFlag = validateRunManifest(
      makeBaseManifest([makeDualReview({ phase: 'stage_3', [legacyFlagKey]: true })]),
      'manifest.json',
    )
    expect(badLegacyFlag.ok).toBe(false)
    if (!badLegacyFlag.ok) {
      expect(badLegacyFlag.errors.some(e => e.includes(`unexpected property "${legacyFlagKey}"`))).toBe(true)
    }
  })
})

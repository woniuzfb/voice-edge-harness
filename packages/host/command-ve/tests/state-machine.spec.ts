import { describe, expect, it } from 'vitest'
import {
  loadDraftStateSchema,
  loadManifestSchema,
  resolveFinalOutcome,
  validateManifestTransition,
} from '../src/state-machine.ts'
import type { FinalOutcome, RunManifest, StateMachineInput } from '../src/types.ts'

const SAMPLE_HASH = 'a'.repeat(64)

function makeManifest(overrides?: Partial<RunManifest>): RunManifest {
  return {
    schema_version: 2,
    run_id: '2026-11-28_0001_demo',
    repo_root: '/tmp/demo',
    draft_id: '2026-11-28_0010_demo',
    task_prompt: '.memory/prompt/2026-11-28_0010_demo.md',
    task_prompt_sha256: SAMPLE_HASH,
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
    base_a_tree_manifest_sha256: SAMPLE_HASH,
    base_b_tree_manifest_sha256: SAMPLE_HASH,
    frozen_contracts: {
      task_contract_sha256: SAMPLE_HASH,
      effective_lessons_sha256: SAMPLE_HASH,
      compare_template_source: '~/.veh/ve/templates/compare-team-vs-degraded.template.md',
      compare_template_sha256: SAMPLE_HASH,
    },
    runtime_meta: { agents: [] },
    attempts: [],
    comparisons: [
      {
        comparison_id: 'cmp-1',
        a_attempt_id: 'att-a1',
        b_attempt_id: 'att-b1',
        status: 'VALID',
        root_cause_verifiability: 'VERIFIED',
        evidence_gap: false,
        verdict: 'ADOPT_A',
        report_path: '04_compare_team_vs_degraded.md',
      },
    ],
    verifications: [],
    applied_lessons: [],
    new_proposal_ids: [],
    ...overrides,
  }
}

describe('Static schemas and state machine (Oracle 5)', () => {
  it('loads bundled manifest and draft-state JSON Schemas v2', () => {
    const manifestSchema = loadManifestSchema()
    const draftSchema = loadDraftStateSchema()
    expect(manifestSchema.title).toBe('VE Run Manifest v2')
    expect(draftSchema.title).toBe('VE Foreman Draft State v2')
    const properties = draftSchema.properties as Record<string, { type?: string | string[]; const?: number; pattern?: string }>
    expect(draftSchema.additionalProperties).toBe(false)
    expect(properties.schema_version?.const).toBe(2)
    expect(draftSchema.required).toHaveLength(24)
    expect(draftSchema.required).not.toContain('final_prompt_sha256')
    expect(draftSchema.required).not.toContain('frozen_export_sha256')

    const versionPattern = new RegExp(properties.current_version_file!.pattern!)
    expect(versionPattern.test('versions/v001.md')).toBe(true)
    expect(versionPattern.test('versions/v999.md')).toBe(true)
    expect(versionPattern.test('versions/v1.md')).toBe(false)
    expect(versionPattern.test('../versions/v001.md')).toBe(false)
    expect(versionPattern.test('versions/v001.txt')).toBe(false)

    for (const field of ['final_prompt_sha256', 'frozen_export_sha256'] as const) {
      expect(properties[field]?.type).toEqual(['string', 'null'])
      const shaPattern = new RegExp(properties[field]!.pattern!)
      expect(shaPattern.test('a'.repeat(64))).toBe(true)
      expect(shaPattern.test('0123456789abcdef'.repeat(4))).toBe(true)
      expect(shaPattern.test('A'.repeat(64))).toBe(false)
      expect(shaPattern.test('a'.repeat(63))).toBe(false)
      expect(shaPattern.test('g'.repeat(64))).toBe(false)
    }
  })

  const reachableCases: readonly {
    readonly name: string
    readonly input: StateMachineInput
    readonly expectedOutcome: FinalOutcome
    readonly expectedReports: readonly string[]
  }[] = [
    {
      name: '1. TEAM_MODE_REQUIRED early preflight stop',
      input: {
        implementation_status: 'TEAM_MODE_REQUIRED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
        selected_candidate: 'PENDING',
      },
      expectedOutcome: 'TEAM_MODE_REQUIRED',
      expectedReports: [],
    },
    {
      name: '2. BLOCKED',
      input: {
        implementation_status: 'BLOCKED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
        selected_candidate: 'PENDING',
      },
      expectedOutcome: 'BLOCKED',
      expectedReports: ['06_finalize.md'],
    },
    {
      name: '3. HUMAN_DECISION_REQUIRED',
      input: {
        implementation_status: 'HUMAN_DECISION_REQUIRED',
        runtime_verification: 'FAIL',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
        selected_candidate: 'A',
      },
      expectedOutcome: 'HUMAN_DECISION_REQUIRED',
      expectedReports: ['06_finalize.md'],
    },
    {
      name: '4. LOCAL_PASS_ONLY when verification pending',
      input: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PENDING',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
        selected_candidate: 'A',
      },
      expectedOutcome: 'LOCAL_PASS_ONLY',
      expectedReports: ['06_finalize.md'],
    },
    {
      name: '5. PASS (VALID, non-C candidate)',
      input: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'VALID',
        selected_candidate: 'B',
        verdict: 'ADOPT_B',
      },
      expectedOutcome: 'PASS',
      expectedReports: ['06_finalize.md', '03_team_final_pass.md'],
    },
    {
      name: '6. FUSION_C_PASS (EVIDENCE_UNAVAILABLE with evidence_gap=false, C)',
      input: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'EVIDENCE_UNAVAILABLE',
        evidence_gap: false,
        selected_candidate: 'C',
        verdict: 'FUSE_BASE_A',
      },
      expectedOutcome: 'FUSION_C_PASS',
      expectedReports: ['06_finalize.md', '05_fusion_c_pass.md'],
    },
    {
      name: '7. PASS_WITH_BASE_MISMATCH (A / A\' / B\')',
      input: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'PASS',
        comparison_status: 'BASE_MISMATCH',
        selected_candidate: "B'",
        verdict: 'REWORK_REQUIRED',
      },
      expectedOutcome: 'PASS_WITH_BASE_MISMATCH',
      expectedReports: ['06_finalize.md', '03_team_final_pass.md'],
    },
    {
      name: '8. PASS_WITHOUT_DEGRADED (DEGRADED_FAILED + SKIPPED + A)',
      input: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'DEGRADED_FAILED',
        selected_candidate: 'A',
        verdict: 'SKIPPED',
      },
      expectedOutcome: 'PASS_WITHOUT_DEGRADED',
      expectedReports: ['06_finalize.md', '03_team_final_pass.md'],
    },
    {
      name: '9. PASS_WITH_EVIDENCE_WAIVER (signed waiver, non-C)',
      input: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'EVIDENCE_UNAVAILABLE',
        evidence_gap: true,
        evidence_waiver_signed: true,
        selected_candidate: "A'",
      },
      expectedOutcome: 'PASS_WITH_EVIDENCE_WAIVER',
      expectedReports: ['06_finalize.md', '03_team_final_pass.md'],
    },
    {
      name: '10. FUSION_C_PASS_WITH_EVIDENCE_WAIVER (signed waiver, C)',
      input: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'PASS',
        comparison_status: 'EVIDENCE_UNAVAILABLE',
        evidence_gap: true,
        evidence_waiver_signed: true,
        selected_candidate: 'C',
      },
      expectedOutcome: 'FUSION_C_PASS_WITH_EVIDENCE_WAIVER',
      expectedReports: ['06_finalize.md', '05_fusion_c_pass.md'],
    },
  ]

  it.each(reachableCases)('maps reachable terminal state: $name', ({ input, expectedOutcome, expectedReports }) => {
    expect(resolveFinalOutcome(input)).toEqual({
      valid: true,
      final_outcome: expectedOutcome,
      reports: expectedReports,
    })
  })

  it('rejects all illegal transitions and forbidden combinations', () => {
    // Non-terminal IN_PROGRESS
    expect(resolveFinalOutcome({
      implementation_status: 'IN_PROGRESS',
      runtime_verification: 'NOT_REQUESTED',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'NOT_RUN',
      selected_candidate: 'PENDING',
    })).toMatchObject({ valid: false })

    // BASE_MISMATCH forbidding ADOPT_B / FUSE_BASE_A / FUSE_BASE_B and candidate B/C
    for (const verdict of ['ADOPT_B', 'FUSE_BASE_A', 'FUSE_BASE_B'] as const) {
      expect(resolveFinalOutcome({
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'BASE_MISMATCH',
        selected_candidate: 'A',
        verdict,
      })).toMatchObject({ valid: false })
    }
    for (const candidate of ['B', 'C'] as const) {
      expect(resolveFinalOutcome({
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'BASE_MISMATCH',
        selected_candidate: candidate,
      })).toMatchObject({ valid: false })
    }
    for (const candidate of ['A', "A'", "B'"] as const) {
      expect(resolveFinalOutcome({
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PASS',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'BASE_MISMATCH',
        selected_candidate: candidate,
      })).toEqual({
        valid: true,
        final_outcome: 'PASS_WITH_BASE_MISMATCH',
        reports: ['06_finalize.md', '03_team_final_pass.md'],
      })
    }

    // DEGRADED_FAILED / DEGRADED_PROTOCOL_VIOLATION forbidding ADOPT_A or non-A candidate
    expect(resolveFinalOutcome({
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'PASS',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'DEGRADED_FAILED',
      selected_candidate: 'A',
      verdict: 'ADOPT_A',
    })).toMatchObject({ valid: false })
    expect(resolveFinalOutcome({
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'PASS',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'DEGRADED_PROTOCOL_VIOLATION',
      selected_candidate: 'B',
      verdict: 'SKIPPED',
    })).toMatchObject({ valid: false })

    // TEAM_MODE_REQUIRED with non-PENDING candidate
    expect(resolveFinalOutcome({
      implementation_status: 'TEAM_MODE_REQUIRED',
      runtime_verification: 'NOT_REQUESTED',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'VALID',
      selected_candidate: 'A',
    })).toMatchObject({ valid: false })

    // LOCAL_PASS with FAIL verification, PENDING candidate, NOT_RUN comparison, or unwaived evidence_gap
    expect(resolveFinalOutcome({
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'FAIL',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'VALID',
      selected_candidate: 'A',
    })).toMatchObject({ valid: false })
    expect(resolveFinalOutcome({
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'PASS',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'VALID',
      selected_candidate: 'PENDING',
    })).toMatchObject({ valid: false })
    expect(resolveFinalOutcome({
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'PASS',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'NOT_RUN',
      selected_candidate: 'A',
    })).toMatchObject({ valid: false })
    expect(resolveFinalOutcome({
      implementation_status: 'LOCAL_PASS',
      runtime_verification: 'PASS',
      ci_verification: 'NOT_REQUESTED',
      comparison_status: 'EVIDENCE_UNAVAILABLE',
      evidence_gap: true,
      selected_candidate: 'A',
    })).toMatchObject({ valid: false })
  })

  it('validates complete RunManifest objects, rejects mismatched final_outcome, and guards against malformed inputs (BUG_REPRO)', () => {
    const manifestSchema = loadManifestSchema()
    const appliedItems = (
      manifestSchema.properties as Record<string, { items?: { required?: string[]; properties?: Record<string, { enum?: string[] }> } }>
    ).applied_lessons?.items
    expect(appliedItems?.required).toEqual(['namespaced_id', 'ring', 'origin_sha256', 'outcome'])
    expect(appliedItems?.properties?.outcome?.enum).toEqual(['NOT_APPLICABLE', 'EFFECTIVE', 'INEFFECTIVE', 'HARMFUL'])

    expect(validateManifestTransition(null as unknown as RunManifest)).toMatchObject({ valid: false })
    expect(validateManifestTransition({ status: null, comparisons: [] } as unknown as RunManifest)).toMatchObject({ valid: false })
    expect(validateManifestTransition({ status: {}, comparisons: 'bad' } as unknown as RunManifest)).toMatchObject({ valid: false })

    expect(validateManifestTransition(makeManifest())).toEqual({
      valid: true,
      final_outcome: 'PASS',
      reports: ['06_finalize.md', '03_team_final_pass.md'],
    })
    expect(validateManifestTransition(makeManifest({ final_outcome: 'FUSION_C_PASS' }))).toMatchObject({
      valid: false,
    })
    expect(validateManifestTransition(makeManifest({
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
    }))).toMatchObject({ valid: false })
  })

  it('enforces T1 subagent_failure_guard whitelist, T2 stage_gates progression, T3 attempt checks, and active early return', () => {
    const trippedGuard = {
      threshold: 2,
      consecutive_failures: 2,
      tripped: true,
      halted_at_stage: 'stage_2_milestone_b' as const,
      progress_reported_to_user: true,
      last_error: 'subagent timeout',
      events: [
        {
          occurred_at: '2026-12-13T10:00:00Z',
          stage: 'stage_2_milestone_b' as const,
          agent_role: 'worker',
          tool_name: 'subagent' as const,
          error_summary: 'err 1',
        },
        {
          occurred_at: '2026-12-13T10:01:00Z',
          stage: 'stage_2_milestone_b' as const,
          agent_role: 'worker',
          tool_name: 'send_message' as const,
          error_summary: 'err 2',
        },
      ],
    }

    // T1: tripped guard whitelist rejects HUMAN_DECISION_REQUIRED / TEAM_MODE_REQUIRED / PASS and LOCAL_PASS
    for (const badOutcome of ['HUMAN_DECISION_REQUIRED', 'TEAM_MODE_REQUIRED', 'PASS', 'LOCAL_PASS_ONLY'] as const) {
      const res = validateManifestTransition(makeManifest({
        lifecycle_state: 'active',
        final_outcome: badOutcome,
        status: {
          implementation_status: 'IN_PROGRESS',
          runtime_verification: 'NOT_REQUESTED',
          ci_verification: 'NOT_REQUESTED',
          comparison_status: 'NOT_RUN',
        },
        subagent_failure_guard: trippedGuard,
      }))
      expect(res.valid).toBe(false)
      if (!res.valid) {
        expect(res.reason).toContain('SUBAGENT_FAILURE_HALT_OUTCOME_FORBIDDEN')
      }
    }
    const badImplStatus = validateManifestTransition(makeManifest({
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      status: {
        implementation_status: 'HUMAN_DECISION_REQUIRED',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      subagent_failure_guard: trippedGuard,
    }))
    expect(badImplStatus.valid).toBe(false)
    if (!badImplStatus.valid) {
      expect(badImplStatus.reason).toContain('SUBAGENT_FAILURE_HALT_OUTCOME_FORBIDDEN')
    }

    // T1: halted_at_stage passed=true is forbidden
    const haltedPassed = validateManifestTransition(makeManifest({
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      subagent_failure_guard: trippedGuard,
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
    }))
    expect(haltedPassed.valid).toBe(false)
    if (!haltedPassed.valid) {
      expect(haltedPassed.reason).toContain('SUBAGENT_FAILURE_HALT_STAGE_SKIP_FORBIDDEN')
    }

    // Active early return: compliant active run with IN_PROGRESS passes without triggering finalized resolveFinalOutcome/T3
    const activeOk = validateManifestTransition(makeManifest({
      lifecycle_state: 'active',
      final_outcome: 'BLOCKED',
      selected_candidate: 'PENDING',
      selected_attempt_id: null,
      status: {
        implementation_status: 'IN_PROGRESS',
        runtime_verification: 'NOT_REQUESTED',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      subagent_failure_guard: trippedGuard,
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
    }))
    expect(activeOk).toEqual({ valid: true, final_outcome: 'BLOCKED', reports: [] })

    // T2: stage_5_rework passed=false followed by stage_6_finalize is blocked for PASS and LOCAL_PASS_ONLY
    const reworkFailedGates = [
      { stage: 'stage_0' as const, passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_1_milestone_a' as const, passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_2_milestone_b' as const, passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_3_pre_pass' as const, passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_4_compare' as const, passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_5_rework' as const, passed: false, checked_at: '2026-12-13T10:05:00Z', required_artifacts: [], dual_review_ids: [] },
      { stage: 'stage_6_finalize' as const, passed: true, checked_at: '2026-12-13T10:06:00Z', required_artifacts: [], dual_review_ids: [] },
    ]
    const passAfterFailedRework = validateManifestTransition(makeManifest({
      stage_gates: reworkFailedGates,
    }))
    expect(passAfterFailedRework.valid).toBe(false)
    if (!passAfterFailedRework.valid) {
      expect(passAfterFailedRework.reason).toContain('STAGE_GATE_PROGRESSED_AFTER_FAILURE')
    }

    const localAfterFailedStage4 = validateManifestTransition(makeManifest({
      final_outcome: 'LOCAL_PASS_ONLY',
      status: {
        implementation_status: 'LOCAL_PASS',
        runtime_verification: 'PENDING',
        ci_verification: 'NOT_REQUESTED',
        comparison_status: 'NOT_RUN',
      },
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_4_compare', passed: false, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-13T10:06:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
    }))
    expect(localAfterFailedStage4.valid).toBe(false)
    if (!localAfterFailedStage4.valid) {
      expect(localAfterFailedStage4.reason).toContain('STAGE_GATE_PROGRESSED_AFTER_FAILURE')
    }

    // Duplicate stage does NOT mask downstream T2/T3 errors; surfaces STAGE_GATE_DUPLICATE_STAGE when otherwise clean
    const dupWithFailureProgression = validateManifestTransition(makeManifest({
      lifecycle_state: 'active',
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:01Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: false, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
    }))
    expect(dupWithFailureProgression.valid).toBe(false)
    if (!dupWithFailureProgression.valid) {
      expect(dupWithFailureProgression.reason).toContain('STAGE_GATE_PROGRESSED_AFTER_FAILURE')
    }

    const dupOnly = validateManifestTransition(makeManifest({
      lifecycle_state: 'active',
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:01Z', required_artifacts: [], dual_review_ids: [] },
      ],
    }))
    expect(dupOnly.valid).toBe(false)
    if (!dupOnly.valid) {
      expect(dupOnly.reason).toContain('STAGE_GATE_DUPLICATE_STAGE')
    }

    // T3: FUSION_C_PASS without candidate C attempt and selected_attempt_id mismatch
    const fusionMissingC = validateManifestTransition(makeManifest({
      final_outcome: 'FUSION_C_PASS',
      selected_candidate: 'C',
      selected_attempt_id: null,
      comparisons: [
        {
          comparison_id: 'cmp-1',
          a_attempt_id: 'att-a1',
          b_attempt_id: 'att-b1',
          status: 'VALID',
          root_cause_verifiability: 'VERIFIED',
          evidence_gap: false,
          verdict: 'FUSE_BASE_A',
          report_path: '04_compare_team_vs_degraded.md',
        },
      ],
      attempts: [
        { attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: SAMPLE_HASH, pre_pass_report: null, changes: [] },
      ],
    }))
    expect(fusionMissingC.valid).toBe(false)
    if (!fusionMissingC.valid) {
      expect(fusionMissingC.reason).toContain('MANIFEST_FUSION_C_ATTEMPT_MISSING')
    }

    const selectedMismatch = validateManifestTransition(makeManifest({
      selected_candidate: 'A',
      selected_attempt_id: 'att-b1',
      attempts: [
        { attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: SAMPLE_HASH, pre_pass_report: null, changes: [] },
        { attempt_id: 'att-b1', candidate: 'B', parent_attempt_id: null, tree_sha256: SAMPLE_HASH, pre_pass_report: null, changes: [] },
      ],
    }))
    expect(selectedMismatch.valid).toBe(false)
    if (!selectedMismatch.valid) {
      expect(selectedMismatch.reason).toContain('MANIFEST_SELECTED_ATTEMPT_MISMATCH')
    }

    // T2 (finalized + PASS): empty stage_gates[], omitted stage_6_finalize, and stage_6_finalize passed=false are all rejected
    const finalizedEmptyStageGates = validateManifestTransition(makeManifest({
      lifecycle_state: 'finalized',
      final_outcome: 'PASS',
      stage_gates: [],
      attempts: [
        { attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: SAMPLE_HASH, pre_pass_report: null, changes: [] },
      ],
    }))
    expect(finalizedEmptyStageGates.valid).toBe(false)
    if (!finalizedEmptyStageGates.valid) {
      expect(finalizedEmptyStageGates.reason).toContain('STAGE_GATE_SEQUENCE_GAP')
    }

    const finalizedMissingStage6 = validateManifestTransition(makeManifest({
      lifecycle_state: 'finalized',
      final_outcome: 'PASS',
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
      attempts: [
        { attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: SAMPLE_HASH, pre_pass_report: null, changes: [] },
      ],
    }))
    expect(finalizedMissingStage6.valid).toBe(false)
    if (!finalizedMissingStage6.valid) {
      expect(finalizedMissingStage6.reason).toContain('STAGE_GATE_SEQUENCE_INVALID')
    }

    const finalizedFailedStage6 = validateManifestTransition(makeManifest({
      lifecycle_state: 'finalized',
      final_outcome: 'PASS',
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_6_finalize', passed: false, checked_at: '2026-12-13T10:06:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
      attempts: [
        { attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: SAMPLE_HASH, pre_pass_report: null, changes: [] },
      ],
    }))
    expect(finalizedFailedStage6.valid).toBe(false)
    if (!finalizedFailedStage6.valid) {
      expect(finalizedFailedStage6.reason).toContain('STAGE_GATE_PROGRESSED_AFTER_FAILURE')
    }

    // Omitted lifecycle_state (undefined) with empty stage_gates[] must not bypass T2
    const { lifecycle_state: _omittedLifecycle, ...withoutLifecycle } = makeManifest({
      final_outcome: 'PASS',
      stage_gates: [],
      attempts: [
        { attempt_id: 'att-a1', candidate: 'A', parent_attempt_id: null, tree_sha256: SAMPLE_HASH, pre_pass_report: null, changes: [] },
      ],
    })
    const omittedLifecycleRes = validateManifestTransition(withoutLifecycle)
    expect(omittedLifecycleRes.valid).toBe(false)
    if (!omittedLifecycleRes.valid) {
      expect(omittedLifecycleRes.reason).toContain('STAGE_GATE_SEQUENCE_GAP')
    }

    // lifecycle_state="active" cannot coexist with stage_6_finalize passed=true
    const activeWithPassedStage6 = validateManifestTransition(makeManifest({
      lifecycle_state: 'active',
      final_outcome: 'PASS',
      stage_gates: [
        { stage: 'stage_0', passed: true, checked_at: '2026-12-13T10:00:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_1_milestone_a', passed: true, checked_at: '2026-12-13T10:01:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_2_milestone_b', passed: true, checked_at: '2026-12-13T10:02:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_3_pre_pass', passed: true, checked_at: '2026-12-13T10:03:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_4_compare', passed: true, checked_at: '2026-12-13T10:04:00Z', required_artifacts: [], dual_review_ids: [] },
        { stage: 'stage_6_finalize', passed: true, checked_at: '2026-12-13T10:06:00Z', required_artifacts: [], dual_review_ids: [] },
      ],
    }))
    expect(activeWithPassedStage6.valid).toBe(false)
    if (!activeWithPassedStage6.valid) {
      expect(activeWithPassedStage6.reason).toContain('STAGE_GATE_ACTIVE_FINALIZE_CONFLICT')
    }
  })
})

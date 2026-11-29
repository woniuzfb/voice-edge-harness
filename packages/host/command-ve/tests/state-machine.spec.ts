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
})

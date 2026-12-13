/**
 * Deterministic state-machine transition validator and static JSON Schema loader
 * covering all 10 reachable terminal states in `manifest.json`.
 *
 * @module @deepseek-ai/dsh-command-ve/state-machine
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { resolvePackageRoot } from './asset-root.ts'
import { isPlainRecord } from './schemas.ts'
import type {
  ComparisonVerdict,
  FinalOutcome,
  ManifestStageGateRecord,
  ManifestTransitionInput,
  StateMachineInput,
  StateMachineResult,
  WorkflowStageId,
} from './types.ts'

import {
  COMPARISON_STATUSES,
  CONCRETE_CANDIDATE_KINDS,
  formatAllowedValues,
  TERMINAL_IMPLEMENTATION_STATUSES,
  WORKFLOW_STAGE_IDS,
} from './validation-hints.ts'

const BASE_MISMATCH_FORBIDDEN_VERDICTS: ReadonlySet<ComparisonVerdict> = new Set([
  'ADOPT_B',
  'FUSE_BASE_A',
  'FUSE_BASE_B',
])

const BASE_MISMATCH_ALLOWED_VERDICTS = ['ADOPT_A', 'REWORK_REQUIRED', 'SKIPPED'] as const
const BASE_MISMATCH_ALLOWED_CANDIDATES = ['A', "A'", "B'"] as const
const NON_NOT_RUN_COMPARISON_STATUSES = COMPARISON_STATUSES.filter(s => s !== 'NOT_RUN')

const DEGRADED_ERROR_STATUSES: ReadonlySet<string> = new Set([
  'DEGRADED_FAILED',
  'DEGRADED_PROTOCOL_VIOLATION',
])

const STAGE_INDEX_MAP: ReadonlyMap<WorkflowStageId, number> = new Map(
  WORKFLOW_STAGE_IDS.map((stage, idx) => [stage, idx]),
)

const PRE_FINALIZE_STAGES: readonly WorkflowStageId[] = [
  'stage_0',
  'stage_1_milestone_a',
  'stage_2_milestone_b',
  'stage_3_pre_pass',
  'stage_4_compare',
  'stage_5_rework',
] as const

const PASS_FAMILY_OUTCOMES: ReadonlySet<FinalOutcome> = new Set([
  'PASS',
  'FUSION_C_PASS',
  'PASS_WITH_BASE_MISMATCH',
  'PASS_WITHOUT_DEGRADED',
  'PASS_WITH_EVIDENCE_WAIVER',
  'FUSION_C_PASS_WITH_EVIDENCE_WAIVER',
])

const FUSION_C_OUTCOMES: ReadonlySet<FinalOutcome> = new Set([
  'FUSION_C_PASS',
  'FUSION_C_PASS_WITH_EVIDENCE_WAIVER',
])

/**
 * Load the bundled static JSON Schema v2 for `manifest.json`.
 *
 * @param startUrl - Optional module URL for locating the package root.
 * @returns Parsed `manifest.schema.json` object.
 */
export function loadManifestSchema(startUrl?: string): Record<string, unknown> {
  const pkgRoot = resolvePackageRoot(startUrl)
  return JSON.parse(readFileSync(join(pkgRoot, 'src/schemas/manifest.schema.json'), 'utf8')) as Record<string, unknown>
}

/**
 * Load the bundled static JSON Schema v2 for foreman `state.json`.
 *
 * @param startUrl - Optional module URL for locating the package root.
 * @returns Parsed `draft-state.schema.json` object.
 */
export function loadDraftStateSchema(startUrl?: string): Record<string, unknown> {
  const pkgRoot = resolvePackageRoot(startUrl)
  return JSON.parse(readFileSync(join(pkgRoot, 'src/schemas/draft-state.schema.json'), 'utf8')) as Record<string, unknown>
}

/**
 * Deterministically resolve a set of orthogonal status dimensions to one of the
 * 10 valid terminal `final_outcome` values and its Stage 6B report set.
 *
 * Rejects tripped subagent failure guards, non-terminal states, illegal
 * verdict/status combinations (such as `BASE_MISMATCH` with
 * `ADOPT_B`/`FUSE_BASE_A`/`FUSE_BASE_B` or `DEGRADED_FAILED` with `ADOPT_A`),
 * failed verifications under `LOCAL_PASS`, and unwaived `evidence_gap`.
 *
 * @param input - Orthogonal status dimensions, candidate selection, and optional verdict/waiver flags.
 * @returns Validated final outcome and required 6B report filenames, or a rejection reason.
 */
export function resolveFinalOutcome(input: StateMachineInput): StateMachineResult {
  if (input.subagent_failure_tripped === true) {
    return {
      valid: false,
      reason: 'SUBAGENT_FAILURE_HALT_FINALIZE_FORBIDDEN: subagent_failure_guard is tripped; finalizing the run is forbidden. Keep lifecycle_state="active", set final_outcome="BLOCKED", and report progress and consecutive errors to the user.',
    }
  }

  if (input.implementation_status === 'IN_PROGRESS') {
    return {
      valid: false,
      reason: `IN_PROGRESS is not a terminal state; keep lifecycle_state="active" or transition implementation_status to a terminal state. ${formatAllowedValues(TERMINAL_IMPLEMENTATION_STATUSES)}`,
    }
  }

  if (input.verdict !== undefined) {
    if (input.comparison_status === 'BASE_MISMATCH' && BASE_MISMATCH_FORBIDDEN_VERDICTS.has(input.verdict)) {
      return {
        valid: false,
        reason: `Verdict ${input.verdict} is forbidden under BASE_MISMATCH; change comparison_status or set comparisons[].verdict to an allowed verdict. ${formatAllowedValues(BASE_MISMATCH_ALLOWED_VERDICTS)}`,
      }
    }
    if (DEGRADED_ERROR_STATUSES.has(input.comparison_status) && input.verdict !== 'SKIPPED') {
      return {
        valid: false,
        reason: `Comparison status ${input.comparison_status} requires verdict SKIPPED, got ${input.verdict}; set comparisons[].verdict to "SKIPPED" or update comparison_status.`,
      }
    }
  }

  if (input.implementation_status === 'TEAM_MODE_REQUIRED') {
    if (input.comparison_status !== 'NOT_RUN' || input.selected_candidate !== 'PENDING') {
      return {
        valid: false,
        reason: `TEAM_MODE_REQUIRED requires comparison_status="NOT_RUN" and selected_candidate="PENDING" (got comparison_status="${input.comparison_status}", selected_candidate="${input.selected_candidate}"); set both fields accordingly or change implementation_status.`,
      }
    }
    return { valid: true, final_outcome: 'TEAM_MODE_REQUIRED', reports: [] }
  }

  if (input.implementation_status === 'BLOCKED') {
    return { valid: true, final_outcome: 'BLOCKED', reports: ['06_finalize.md'] }
  }

  if (input.implementation_status === 'HUMAN_DECISION_REQUIRED') {
    return { valid: true, final_outcome: 'HUMAN_DECISION_REQUIRED', reports: ['06_finalize.md'] }
  }

  // implementation_status === 'LOCAL_PASS'
  if (input.runtime_verification === 'FAIL' || input.ci_verification === 'FAIL') {
    return {
      valid: false,
      reason: 'Failed runtime or CI verification cannot finalize as LOCAL_PASS; fix and re-verify until PASS/NOT_REQUESTED, or transition implementation_status to BLOCKED | HUMAN_DECISION_REQUIRED.',
    }
  }

  if (input.runtime_verification === 'PENDING' || input.ci_verification === 'PENDING') {
    return { valid: true, final_outcome: 'LOCAL_PASS_ONLY', reports: ['06_finalize.md'] }
  }

  if (input.selected_candidate === 'PENDING') {
    return {
      valid: false,
      reason: `Finalizing with satisfied verifications requires a concrete selected_candidate (not "PENDING"), or keep runtime/ci_verification="PENDING" for LOCAL_PASS_ONLY. ${formatAllowedValues(CONCRETE_CANDIDATE_KINDS)}`,
    }
  }

  if (input.comparison_status === 'NOT_RUN') {
    return {
      valid: false,
      reason: `LOCAL_PASS with satisfied verifications cannot have comparison_status="NOT_RUN"; complete Stage 4 comparison or set comparison_status to a completed status. ${formatAllowedValues(NON_NOT_RUN_COMPARISON_STATUSES)}`,
    }
  }

  if (input.comparison_status === 'BASE_MISMATCH') {
    if (input.selected_candidate === 'B' || input.selected_candidate === 'C') {
      return {
        valid: false,
        reason: `Candidate ${input.selected_candidate} is forbidden under BASE_MISMATCH; choose a non-B/C candidate or fix base alignment. ${formatAllowedValues(BASE_MISMATCH_ALLOWED_CANDIDATES)}`,
      }
    }
    return {
      valid: true,
      final_outcome: 'PASS_WITH_BASE_MISMATCH',
      reports: ['06_finalize.md', '03_team_final_pass.md'],
    }
  }

  if (DEGRADED_ERROR_STATUSES.has(input.comparison_status)) {
    if (input.selected_candidate !== 'A') {
      return {
        valid: false,
        reason: `${input.comparison_status} only permits selected_candidate="A" (got "${input.selected_candidate}"); set selected_candidate="A" or update comparison_status.`,
      }
    }
    return {
      valid: true,
      final_outcome: 'PASS_WITHOUT_DEGRADED',
      reports: ['06_finalize.md', '03_team_final_pass.md'],
    }
  }

  if (input.comparison_status === 'EVIDENCE_UNAVAILABLE' && input.evidence_gap === true) {
    if (input.evidence_waiver_signed !== true) {
      return {
        valid: false,
        reason: 'EVIDENCE_UNAVAILABLE with evidence_gap=true requires explicit evidence_waiver_signed=true (after human sign-off) or transitioning implementation_status to HUMAN_DECISION_REQUIRED.',
      }
    }
    if (input.selected_candidate === 'C') {
      return {
        valid: true,
        final_outcome: 'FUSION_C_PASS_WITH_EVIDENCE_WAIVER',
        reports: ['06_finalize.md', '05_fusion_c_pass.md'],
      }
    }
    return {
      valid: true,
      final_outcome: 'PASS_WITH_EVIDENCE_WAIVER',
      reports: ['06_finalize.md', '03_team_final_pass.md'],
    }
  }

  // VALID or (EVIDENCE_UNAVAILABLE with evidence_gap !== true)
  if (input.selected_candidate === 'C') {
    return {
      valid: true,
      final_outcome: 'FUSION_C_PASS',
      reports: ['06_finalize.md', '05_fusion_c_pass.md'],
    }
  }
  return {
    valid: true,
    final_outcome: 'PASS',
    reports: ['06_finalize.md', '03_team_final_pass.md'],
  }
}

/**
 * Validate a complete `RunManifest` or structurally compatible `ManifestTransitionInput`
 * against the dynamic state machine, enforcing T1 (subagent failure halt guards),
 * T2 (contiguous `PRE_FINALIZE_STAGES` progression and `stage_6_finalize` prerequisites),
 * `active` early return, and `finalized` `resolveFinalOutcome` + T3 attempt consistency.
 *
 * @param manifest - Run manifest record (or compatible transition subset) to validate.
 * @returns State machine validation result.
 */
export function validateManifestTransition(manifest: ManifestTransitionInput): StateMachineResult {
  const raw: unknown = manifest
  if (!isPlainRecord(raw) || !isPlainRecord(raw.status) || !Array.isArray(raw.comparisons)) {
    return {
      valid: false,
      reason: 'Malformed RunManifest: expected a JSON object with a nested status object ({implementation_status, runtime_verification, ci_verification, comparison_status}) and a comparisons array.',
    }
  }

  // Step 1 — T1: consecutive subagent failure halt guard
  const guard = manifest.subagent_failure_guard
  const isSubagentFailureTripped = guard !== undefined
    && (guard.tripped || guard.consecutive_failures >= guard.threshold)
  if (isSubagentFailureTripped) {
    if (manifest.lifecycle_state === 'finalized') {
      return {
        valid: false,
        reason: 'SUBAGENT_FAILURE_HALT_FINALIZE_FORBIDDEN: cannot finalize a run while subagent_failure_guard is tripped; keep lifecycle_state="active" and final_outcome="BLOCKED".',
      }
    }
    if (manifest.status.implementation_status !== 'IN_PROGRESS' && manifest.status.implementation_status !== 'BLOCKED') {
      return {
        valid: false,
        reason: `SUBAGENT_FAILURE_HALT_OUTCOME_FORBIDDEN: status.implementation_status="${manifest.status.implementation_status}" is forbidden while subagent_failure_guard is tripped; keep "IN_PROGRESS" or "BLOCKED".`,
      }
    }
    if (manifest.final_outcome !== 'BLOCKED') {
      return {
        valid: false,
        reason: `SUBAGENT_FAILURE_HALT_OUTCOME_FORBIDDEN: final_outcome="${manifest.final_outcome}" is forbidden while subagent_failure_guard is tripped; set final_outcome="BLOCKED" and keep lifecycle_state="active".`,
      }
    }
    if (guard.halted_at_stage !== null && manifest.stage_gates !== undefined) {
      const haltedIdx = STAGE_INDEX_MAP.get(guard.halted_at_stage) ?? -1
      for (const sg of manifest.stage_gates) {
        const sgIdx = STAGE_INDEX_MAP.get(sg.stage) ?? -1
        if (sgIdx > haltedIdx) {
          return {
            valid: false,
            reason: `SUBAGENT_FAILURE_HALT_STAGE_SKIP_FORBIDDEN: stage_gates contains "${sg.stage}" beyond halted_at_stage "${guard.halted_at_stage}".`,
          }
        }
        if (sg.stage === guard.halted_at_stage && sg.passed) {
          return {
            valid: false,
            reason: `SUBAGENT_FAILURE_HALT_STAGE_SKIP_FORBIDDEN: halted_at_stage "${guard.halted_at_stage}" must not be marked passed=true while subagent_failure_guard is tripped.`,
          }
        }
      }
    }
  }

  // Step 2 — T2: stage_gates uniqueness, PRE_FINALIZE_STAGES contiguous prefix & failure blocking, and stage_6_finalize prerequisites
  let duplicateStage: WorkflowStageId | undefined
  if (manifest.stage_gates !== undefined) {
    const gateByStage = new Map<WorkflowStageId, ManifestStageGateRecord>()
    for (const sg of manifest.stage_gates) {
      if (gateByStage.has(sg.stage)) {
        duplicateStage ??= sg.stage
        const existing = gateByStage.get(sg.stage)
        if (existing?.passed === true && !sg.passed) {
          gateByStage.set(sg.stage, sg)
        }
        continue
      }
      gateByStage.set(sg.stage, sg)
    }

    let maxPreIdx = -1
    let firstFailedPreIdx = -1
    let firstFailedPreStage: WorkflowStageId | undefined
    for (const [idx, stageId] of PRE_FINALIZE_STAGES.entries()) {
      const sg = gateByStage.get(stageId)
      if (sg === undefined) continue
      if (firstFailedPreIdx !== -1) {
        return {
          valid: false,
          reason: `STAGE_GATE_PROGRESSED_AFTER_FAILURE: stage "${stageId}" cannot be recorded after failed predecessor stage "${firstFailedPreStage}".`,
        }
      }
      maxPreIdx = idx
      if (!sg.passed) {
        firstFailedPreIdx = idx
        firstFailedPreStage = stageId
      }
    }

    if (maxPreIdx > 0) {
      for (let i = 0; i < maxPreIdx; i += 1) {
        const requiredStage = PRE_FINALIZE_STAGES[i]
        if (requiredStage !== undefined && !gateByStage.has(requiredStage)) {
          const reachedStage = PRE_FINALIZE_STAGES[maxPreIdx]
          return {
            valid: false,
            reason: `STAGE_GATE_SEQUENCE_GAP: stage_gates reaches "${reachedStage}" without required predecessor "${requiredStage}".`,
          }
        }
      }
    }

    if (gateByStage.has('stage_6_finalize') || manifest.lifecycle_state !== 'active') {
      if (manifest.lifecycle_state === 'active' && gateByStage.get('stage_6_finalize')?.passed === true) {
        return {
          valid: false,
          reason: 'STAGE_GATE_ACTIVE_FINALIZE_CONFLICT: lifecycle_state="active" cannot coexist with stage_6_finalize passed=true; set lifecycle_state="finalized" after completing stage_6_finalize.',
        }
      }
      const outcome = manifest.final_outcome
      const requirePassedStages = (stages: readonly WorkflowStageId[]): StateMachineResult | null => {
        for (const req of stages) {
          const sg = gateByStage.get(req)
          if (sg === undefined) {
            return {
              valid: false,
              reason: `STAGE_GATE_SEQUENCE_GAP: stage_6_finalize with final_outcome="${outcome}" requires predecessor stage "${req}" in stage_gates[].`,
            }
          }
          if (!sg.passed) {
            return {
              valid: false,
              reason: `STAGE_GATE_PROGRESSED_AFTER_FAILURE: stage_6_finalize with final_outcome="${outcome}" cannot follow failed stage "${req}".`,
            }
          }
        }
        return null
      }

      if (PASS_FAMILY_OUTCOMES.has(outcome)) {
        if (firstFailedPreIdx !== -1) {
          return {
            valid: false,
            reason: `STAGE_GATE_PROGRESSED_AFTER_FAILURE: stage_6_finalize with final_outcome="${outcome}" cannot follow failed stage "${firstFailedPreStage}".`,
          }
        }
        const err = requirePassedStages([
          'stage_0',
          'stage_1_milestone_a',
          'stage_2_milestone_b',
          'stage_3_pre_pass',
          'stage_4_compare',
        ])
        if (err !== null) return err
        const finalizeGate = gateByStage.get('stage_6_finalize')
        if (finalizeGate === undefined) {
          return {
            valid: false,
            reason: `STAGE_GATE_SEQUENCE_INVALID: finalized manifest with final_outcome="${outcome}" requires "stage_6_finalize" with passed=true in stage_gates[].`,
          }
        }
        if (!finalizeGate.passed) {
          return {
            valid: false,
            reason: `STAGE_GATE_PROGRESSED_AFTER_FAILURE: stage_6_finalize with final_outcome="${outcome}" must have passed=true.`,
          }
        }
      } else if (outcome === 'LOCAL_PASS_ONLY') {
        if (firstFailedPreIdx !== -1) {
          return {
            valid: false,
            reason: `STAGE_GATE_PROGRESSED_AFTER_FAILURE: stage_6_finalize with final_outcome="${outcome}" cannot follow failed stage "${firstFailedPreStage}".`,
          }
        }
        const required: WorkflowStageId[] = [
          'stage_0',
          'stage_1_milestone_a',
          'stage_2_milestone_b',
          'stage_3_pre_pass',
        ]
        if (manifest.status.comparison_status !== 'NOT_RUN') {
          required.push('stage_4_compare')
        }
        const err = requirePassedStages(required)
        if (err !== null) return err
        const finalizeGate = gateByStage.get('stage_6_finalize')
        if (finalizeGate !== undefined && !finalizeGate.passed) {
          return {
            valid: false,
            reason: `STAGE_GATE_PROGRESSED_AFTER_FAILURE: stage_6_finalize with final_outcome="${outcome}" must not have passed=false.`,
          }
        }
      }
      // BLOCKED / HUMAN_DECISION_REQUIRED / TEAM_MODE_REQUIRED: gapless prefix from stage_0
      // (allowing the last recorded pre-finalize stage to have passed=false) is already verified above.
    }
  }

  // Step 3 — active runs return early after T1/T2 checks pass
  if (manifest.lifecycle_state === 'active') {
    if (duplicateStage !== undefined) {
      return {
        valid: false,
        reason: `STAGE_GATE_DUPLICATE_STAGE: duplicate stage gate entry for "${duplicateStage}".`,
      }
    }
    return {
      valid: true,
      final_outcome: manifest.final_outcome,
      reports: [],
    }
  }

  // Step 4 — finalized (or omitted lifecycle_state) executes resolveFinalOutcome + T3
  const latestComparison = manifest.comparisons.at(-1)
  const resolved = resolveFinalOutcome({
    implementation_status: manifest.status.implementation_status,
    runtime_verification: manifest.status.runtime_verification,
    ci_verification: manifest.status.ci_verification,
    comparison_status: manifest.status.comparison_status,
    selected_candidate: manifest.selected_candidate,
    evidence_gap: latestComparison?.evidence_gap,
    evidence_waiver_signed: manifest.evidence_waiver_signed,
    verdict: latestComparison?.verdict,
    subagent_failure_tripped: isSubagentFailureTripped,
  })
  if (!resolved.valid) return resolved
  if (resolved.final_outcome !== manifest.final_outcome) {
    return {
      valid: false,
      reason: `Declared final_outcome "${manifest.final_outcome}" does not match resolved "${resolved.final_outcome}"; set final_outcome="${resolved.final_outcome}" or update status/comparisons/selected_candidate to match.`,
    }
  }

  // T3 — selected_attempt_id & FUSION_C_PASS* attempt cross-reference (when attempts or stage_gates present)
  const hasAttemptProtocolContext = (manifest.attempts !== undefined && manifest.attempts.length > 0)
    || manifest.stage_gates !== undefined
  if (PASS_FAMILY_OUTCOMES.has(manifest.final_outcome) && hasAttemptProtocolContext) {
    const attempts = manifest.attempts ?? []
    if (FUSION_C_OUTCOMES.has(manifest.final_outcome)) {
      const hasCandidateC = attempts.some(att => att.candidate === 'C')
      if (!hasCandidateC) {
        return {
          valid: false,
          reason: `MANIFEST_FUSION_C_ATTEMPT_MISSING: final_outcome "${manifest.final_outcome}" requires at least one candidate "C" attempt in attempts[].`,
        }
      }
    }
    const selectedAttemptId = manifest.selected_attempt_id
    const matchedAttempt = typeof selectedAttemptId === 'string' && selectedAttemptId.trim().length > 0
      ? attempts.find(att => att.attempt_id === selectedAttemptId)
      : undefined
    if (matchedAttempt === undefined || matchedAttempt.candidate !== manifest.selected_candidate) {
      return {
        valid: false,
        reason: `MANIFEST_SELECTED_ATTEMPT_MISMATCH: selected_attempt_id "${String(selectedAttemptId)}" must reference an attempt in attempts[] whose candidate matches selected_candidate "${manifest.selected_candidate}".`,
      }
    }
  }

  if (duplicateStage !== undefined) {
    return {
      valid: false,
      reason: `STAGE_GATE_DUPLICATE_STAGE: duplicate stage gate entry for "${duplicateStage}".`,
    }
  }

  return resolved
}

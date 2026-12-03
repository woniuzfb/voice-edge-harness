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
  ManifestTransitionInput,
  StateMachineInput,
  StateMachineResult,
} from './types.ts'

const BASE_MISMATCH_FORBIDDEN_VERDICTS: ReadonlySet<ComparisonVerdict> = new Set([
  'ADOPT_B',
  'FUSE_BASE_A',
  'FUSE_BASE_B',
])

const DEGRADED_ERROR_STATUSES: ReadonlySet<string> = new Set([
  'DEGRADED_FAILED',
  'DEGRADED_PROTOCOL_VIOLATION',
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
 * Rejects non-terminal states, illegal verdict/status combinations (such as
 * `BASE_MISMATCH` with `ADOPT_B`/`FUSE_BASE_A`/`FUSE_BASE_B` or `DEGRADED_FAILED`
 * with `ADOPT_A`), failed verifications under `LOCAL_PASS`, and unwaived `evidence_gap`.
 *
 * @param input - Orthogonal status dimensions, candidate selection, and optional verdict/waiver flags.
 * @returns Validated final outcome and required 6B report filenames, or a rejection reason.
 */
export function resolveFinalOutcome(input: StateMachineInput): StateMachineResult {
  if (input.implementation_status === 'IN_PROGRESS') {
    return { valid: false, reason: 'IN_PROGRESS is not a terminal state.' }
  }

  if (input.verdict !== undefined) {
    if (input.comparison_status === 'BASE_MISMATCH' && BASE_MISMATCH_FORBIDDEN_VERDICTS.has(input.verdict)) {
      return {
        valid: false,
        reason: `Verdict ${input.verdict} is forbidden under BASE_MISMATCH.`,
      }
    }
    if (DEGRADED_ERROR_STATUSES.has(input.comparison_status) && input.verdict !== 'SKIPPED') {
      return {
        valid: false,
        reason: `Comparison status ${input.comparison_status} requires verdict SKIPPED, got ${input.verdict}.`,
      }
    }
  }

  if (input.implementation_status === 'TEAM_MODE_REQUIRED') {
    if (input.comparison_status !== 'NOT_RUN' || input.selected_candidate !== 'PENDING') {
      return {
        valid: false,
        reason: 'TEAM_MODE_REQUIRED requires comparison_status NOT_RUN and selected_candidate PENDING.',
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
      reason: 'Failed runtime or CI verification cannot finalize as LOCAL_PASS; rework or transition to HUMAN_DECISION_REQUIRED.',
    }
  }

  if (input.runtime_verification === 'PENDING' || input.ci_verification === 'PENDING') {
    return { valid: true, final_outcome: 'LOCAL_PASS_ONLY', reports: ['06_finalize.md'] }
  }

  if (input.selected_candidate === 'PENDING') {
    return {
      valid: false,
      reason: 'Finalizing with satisfied verifications requires a concrete selected_candidate.',
    }
  }

  if (input.comparison_status === 'NOT_RUN') {
    return {
      valid: false,
      reason: 'LOCAL_PASS with satisfied verifications cannot have comparison_status NOT_RUN.',
    }
  }

  if (input.comparison_status === 'BASE_MISMATCH') {
    if (input.selected_candidate === 'B' || input.selected_candidate === 'C') {
      return {
        valid: false,
        reason: `Candidate ${input.selected_candidate} is forbidden under BASE_MISMATCH.`,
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
        reason: `${input.comparison_status} only permits selected_candidate A.`,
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
        reason: 'EVIDENCE_UNAVAILABLE with evidence_gap=true requires explicit evidence_waiver_signed=true or HUMAN_DECISION_REQUIRED.',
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
 * against the dynamic state machine and verify that its declared `final_outcome`
 * matches the resolved outcome.
 *
 * @param manifest - Run manifest record (or compatible transition subset) to validate.
 * @returns State machine validation result.
 */
export function validateManifestTransition(manifest: ManifestTransitionInput): StateMachineResult {
  const raw: unknown = manifest
  if (!isPlainRecord(raw) || !isPlainRecord(raw.status) || !Array.isArray(raw.comparisons)) {
    return {
      valid: false,
      reason: 'Malformed RunManifest: expected object with status object and comparisons array.',
    }
  }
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
  })
  if (!resolved.valid) return resolved
  if (resolved.final_outcome !== manifest.final_outcome) {
    return {
      valid: false,
      reason: `Declared final_outcome ${manifest.final_outcome} does not match resolved ${resolved.final_outcome}.`,
    }
  }
  return resolved
}

/**
 * Unit tests for `workflow-graph.ts`, `lab-core.ts`, and `headless-runner.ts`,
 * including Gate 1 SSOT deep equality against the authoritative architecture plan
 * and Bug (a)–(e) three-state verification.
 */

import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  CUSTOM_VALIDATOR_NAMES,
  DEFAULT_SEED,
  LEVEL_REGISTRY,
  VeLabRuntime,
  WORKFLOW_STATE_GRAPH,
  auditPreStep,
  auditToolResult,
  buildPreStepReminder,
  createSeededPrng,
  findOutgoingTransitions,
  findWorkflowNode,
  findWorkflowTransition,
  isSafeSessionId,
} from '../src/lab-core.ts'
import { runHeadlessMatrix, runHeadlessScenario } from '../src/headless-runner.ts'

function resolveAuthoritativePlanPath(): string {
  const repoRoot = resolve(import.meta.dirname, '../../../..')
  const candidates: string[] = []
  if (typeof process.env.VE_LAB_PLAN_PATH === 'string' && process.env.VE_LAB_PLAN_PATH.trim() !== '') {
    candidates.push(resolve(repoRoot, process.env.VE_LAB_PLAN_PATH.trim()))
  }
  candidates.push(
    resolve(repoRoot, '.degraded_out/ve-lesson-backprop-redesign-plan.md'),
    resolve(repoRoot, '.memory/architecture/ve-lesson-backprop-redesign-plan.md'),
    resolve(repoRoot, '.ve_input/ve-lesson-backprop-redesign-plan.base.md'),
  )
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate
  }
  throw new Error(
    `Authoritative VE plan markdown not found in any candidate path: ${candidates.join(', ')}`,
  )
}

describe('Gate 1: WORKFLOW_STATE_GRAPH SSOT deep equality', () => {
  it('matches the authoritative JSON block in the plan markdown exactly (34 nodes / 43 edges / 20 stages)', () => {
    const planPath = resolveAuthoritativePlanPath()
    const markdown = readFileSync(planPath, 'utf8')
    const graphBlockPattern = new RegExp(
      '<!-- VE_WORKFLOW_STATE_GRAPH_JSON:BEGIN -->\\s*```json\\s*([\\s\\S]*?)\\s*```\\s*<!-- VE_WORKFLOW_STATE_GRAPH_JSON:END -->',
      'u',
    )
    const match = graphBlockPattern.exec(markdown)
    expect(match).not.toBeNull()
    const planGraph: unknown = JSON.parse(match![1]!)
    assert.deepStrictEqual(planGraph, WORKFLOW_STATE_GRAPH)

    let totalNodes = 0
    let totalEdges = 0
    const stages = new Set<string>()
    for (const roleGraph of Object.values(WORKFLOW_STATE_GRAPH.roles)) {
      totalNodes += roleGraph.nodes.length
      totalEdges += roleGraph.transitions.length
      for (const node of roleGraph.nodes) stages.add(node.stage)
    }
    expect(totalNodes).toBe(34)
    expect(totalEdges).toBe(43)
    expect(stages.size).toBe(20)
    expect(CUSTOM_VALIDATOR_NAMES).toHaveLength(9)
  })

  it('resolves workflow nodes, outgoing transitions, and all 3 roles in LEVEL_REGISTRY', () => {
    expect(findWorkflowNode('audit:reviewing:A2_PASS1_DISPATCH')?.stage).toBe('audit:reviewing')
    expect(findWorkflowNode('foreman:startup_gate:F0')?.role).toBe('foreman')
    expect(findWorkflowNode('impl:startup_gate:I0')?.role).toBe('impl-lead')
    expect(findWorkflowNode('nonexistent:node')).toBeUndefined()
    expect(findWorkflowTransition('audit:reviewing:A2_PASS1_DISPATCH', 'audit:reviewing:A3_PASS2_SWAP')?.edge_id).toBe('A2_to_A3')
    expect(findWorkflowTransition('audit:reviewing:A2_PASS1_DISPATCH', 'audit:finalized:A7')).toBeUndefined()
    expect(findOutgoingTransitions('audit:reviewing:A3_PASS2_SWAP').length).toBeGreaterThanOrEqual(2)

    const roles = new Set(LEVEL_REGISTRY.map(s => s.role))
    expect(roles).toEqual(new Set(['foreman', 'audit-lead', 'impl-lead']))
    expect(LEVEL_REGISTRY[0]?.id).toBe('L08')
  })
})

describe('VeLabRuntime pure in-memory core primitives', () => {
  it('validates safe session identifiers and rejects unsafe ones', () => {
    expect(isSafeSessionId('session_01.test-ok')).toBe(true)
    expect(isSafeSessionId('../escape')).toBe(false)
    expect(isSafeSessionId('')).toBe(false)
    expect(isSafeSessionId('a'.repeat(129))).toBe(false)

    const runtime = new VeLabRuntime()
    expect(() => runtime.getState('../bad')).toThrow('Invalid VE Lab sessionId')
  })

  it('produces deterministic Mulberry32 sequences and sequential call ids', () => {
    const a = createSeededPrng(DEFAULT_SEED)
    const b = createSeededPrng(DEFAULT_SEED)
    expect([a(), a(), a()]).toEqual([b(), b(), b()])

    const runtime = new VeLabRuntime()
    expect(runtime.allocateCallId('s1')).toBe('call_ve_lab_1')
    expect(runtime.allocateCallId('s1')).toBe('call_ve_lab_2')
    expect(runtime.advanceScriptCursor('s1')).toBe(0)
    expect(runtime.advanceScriptCursor('s1')).toBe(1)
  })

  it('manages step budget, targeted manual queue, subagent tracking, and reset purely in memory', () => {
    const runtime = new VeLabRuntime()
    expect(runtime.hasSession('mem-session')).toBe(false)
    const initial = runtime.createSession('mem-session', { sliceId: 'L08', seed: 42 })
    expect(runtime.hasSession('mem-session')).toBe(true)
    expect(initial.verdict).toBe('IDLE')
    expect(initial.role).toBe('audit-lead')
    expect(initial.availableSlices.length).toBe(LEVEL_REGISTRY.length)

    const stepped = runtime.updateConfig('mem-session', {
      faults: { skip_review_before_advance: true },
      step: true,
    })
    expect(stepped.paused).toBe(true)
    expect(stepped.stepBudget).toBe(1)
    expect(runtime.consumeStepBudget('mem-session')).toBe(true)
    expect(runtime.consumeStepBudget('mem-session')).toBe(false)

    runtime.enqueueManualToolCall('mem-session', 've_get_workflow_guide', {}, 'mem-session')
    runtime.enqueueManualToolCall('mem-session', 've_submit_review', { reviewer_id: 'r1' }, 'mem-sub-1')
    expect(runtime.consumeManualToolCall('mem-session', 'mem-sub-1')?.name).toBe('ve_submit_review')
    expect(runtime.consumeManualToolCall('mem-session', 'mem-session')?.name).toBe('ve_get_workflow_guide')
    expect(runtime.consumeManualToolCall('mem-session')).toBeUndefined()

    runtime.registerSubagent('mem-session', {
      sessionId: 'mem-sub-1',
      parentSessionId: 'mem-session',
      isSeeded: false,
      delegationDepth: 1,
      status: 'running',
    })
    runtime.updateSubagentStatus('mem-session', 'mem-sub-1', 'idle')
    expect(runtime.getState('mem-session').subagents[0]?.status).toBe('idle')

    const reset = runtime.resetSession('mem-session')
    expect(reset.currentNodeId).toBe('audit:reviewing:A2_PASS1_DISPATCH')
    expect(reset.faults.skip_review_before_advance).toBe(true)
    expect(reset.seed).toBe(42)
    expect(reset.subagents).toEqual([])
  })
})

describe('Bug (a): Executor-level actor permission guards', () => {
  it('blocks parent Lead self-review, subagent advance/record_attempt, grandchild depth >= 2, and seeded blind reviews', () => {
    const runtime = new VeLabRuntime()
    runtime.createSession('perm-a', { sliceId: 'L08' })

    // Parent Lead calling ve_submit_review -> REVIEW_SELF_SUBMISSION_FORBIDDEN
    const selfReview = runtime.evaluateToolCall('perm-a', 've_submit_review', {
      reviewer_id: 'lead_self',
      review_scope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      verdict: 'PASS',
    }, { isSubagent: false, isSeeded: false, delegationDepth: 0 })
    expect(selfReview.ok).toBe(false)
    expect(selfReview.code).toBe('REVIEW_SELF_SUBMISSION_FORBIDDEN')

    // Subagent calling ve_advance_stage -> TOP_LEVEL_LEAD_REQUIRED
    const subAdvance = runtime.evaluateToolCall('perm-a', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A3_PASS2_SWAP',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    expect(subAdvance.ok).toBe(false)
    expect(subAdvance.code).toBe('TOP_LEVEL_LEAD_REQUIRED')

    // Subagent calling ve_record_attempt -> TOP_LEVEL_LEAD_REQUIRED
    const subAttempt = runtime.evaluateToolCall('perm-a', 've_record_attempt', {
      attempt_id: 'att_1',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    expect(subAttempt.ok).toBe(false)
    expect(subAttempt.code).toBe('TOP_LEVEL_LEAD_REQUIRED')

    // Audit-lead calling ve_record_attempt (impl-lead only) -> TOP_LEVEL_LEAD_REQUIRED
    const nonImplAttempt = runtime.evaluateToolCall('perm-a', 've_record_attempt', {
      attempt_id: 'att_2',
    }, { isSubagent: false, isSeeded: false, delegationDepth: 0 })
    expect(nonImplAttempt.ok).toBe(false)
    expect(nonImplAttempt.code).toBe('TOP_LEVEL_LEAD_REQUIRED')

    // Grandchild (delegationDepth >= 2) calling any VE tool -> DELEGATION_DEPTH_FORBIDDEN
    const grandchild = runtime.evaluateToolCall('perm-a', 've_submit_review', {
      reviewer_id: 'grandchild_r',
      review_scope: 'dual_review',
      pass: 'pass1',
      verdict: 'PASS',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 2 })
    expect(grandchild.ok).toBe(false)
    expect(grandchild.code).toBe('DELEGATION_DEPTH_FORBIDDEN')

    // Seeded subagent_fork submitting blind dual_review -> REVIEW_SEEDED_SUBAGENT_FORBIDDEN
    const seededBlind = runtime.evaluateToolCall('perm-a', 've_submit_review', {
      reviewer_id: 'fork_r1',
      review_scope: 'dual_review',
      pass: 'pass1',
      verdict: 'PASS',
    }, { isSubagent: true, isSeeded: true, delegationDepth: 1 })
    expect(seededBlind.ok).toBe(false)
    expect(seededBlind.code).toBe('REVIEW_SEEDED_SUBAGENT_FORBIDDEN')

    // Seeded subagent_fork submitting milestone_a_shared_base -> allowed and tagged submitter_is_seeded: true
    const seededShared = runtime.evaluateToolCall('perm-a', 've_submit_review', {
      reviewer_id: 'fork_shared_1',
      review_scope: 'milestone_a_shared_base',
      pass: 'milestone_a',
      verdict: 'PASS',
    }, { isSubagent: true, isSeeded: true, delegationDepth: 1 })
    expect(seededShared.ok).toBe(true)
    expect(seededShared.data?.submitter_is_seeded).toBe(true)
  })
})

describe('Bug (b): Full WorkflowExitGate evaluation across all 3 roles', () => {
  it('enforces required_artifacts, required_verifications fresh fingerprint, custom_validators, activeHalt, and multi-edge disambiguation', () => {
    const runtime = new VeLabRuntime()

    // 1. Foreman F1 -> F3 requires ['state.json', 'versions/v*.md']; unconditional assertion with singular code
    runtime.createSession('role-foreman', { startNodeId: 'foreman:drafting:F1' })
    const f1Edge = findOutgoingTransitions('foreman:drafting:F1').find(e => e.to_node_id === 'foreman:ready_to_freeze:F3')
    expect(f1Edge).toBeDefined()
    expect(f1Edge!.exit_gate.required_artifacts).toEqual(['state.json', 'versions/v*.md'])

    const blockedF3 = runtime.evaluateToolCall('role-foreman', 've_advance_stage', {
      target_node_id: 'foreman:ready_to_freeze:F3',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(blockedF3.ok).toBe(false)
    expect(blockedF3.code).toBe('STAGE_GATE_MISSING_ARTIFACT')
    expect(blockedF3.data?.missing_checks).toContain('artifact:state.json')
    expect(blockedF3.data?.missing_checks).toContain('artifact:versions/v*.md')

    runtime.recordArtifact('role-foreman', 'state.json', 'foreman draft state')
    runtime.recordArtifact('role-foreman', 'versions/v1.md', 'foreman draft v1')
    runtime.setValidatorOverride('role-foreman', 'gate_8_lesson_deliberation', true)
    const okF3 = runtime.evaluateToolCall('role-foreman', 've_advance_stage', {
      target_node_id: 'foreman:ready_to_freeze:F3',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(okF3.ok).toBe(true)
    expect(okF3.currentNodeId).toBe('foreman:ready_to_freeze:F3')

    // 2. Impl-lead allows ve_record_attempt and enforces activeHalt
    runtime.createSession('role-impl', { sliceId: 'L12' })
    const implAttempt = runtime.evaluateToolCall('role-impl', 've_record_attempt', {
      attempt_id: 'att_impl_1',
      summary: 'Recorded milestone A design attempt',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(implAttempt.ok).toBe(true)

    runtime.setActiveHalt('role-impl', 'UNRESOLVED_HALT')
    const i0Edge = findOutgoingTransitions('impl:startup_gate:I0')[0]
    expect(i0Edge).toBeDefined()
    const haltedAdvance = runtime.evaluateToolCall('role-impl', 've_advance_stage', {
      target_node_id: i0Edge!.to_node_id,
    }, { isSubagent: false, delegationDepth: 0 })
    expect(haltedAdvance.ok).toBe(false)
    expect(haltedAdvance.code).toBe('STAGE_GATE_ACTIVE_HALT')
    runtime.setActiveHalt('role-impl', null)

    // 3. Multi-edge disambiguation on A3_PASS2_SWAP when target_node_id is omitted
    runtime.createSession('role-audit-multi', { startNodeId: 'audit:reviewing:A3_PASS2_SWAP' })
    const ambiguous = runtime.evaluateToolCall('role-audit-multi', 've_advance_stage', {}, {
      isSubagent: false,
      delegationDepth: 0,
    })
    expect(ambiguous.ok).toBe(false)
    expect(ambiguous.code).toBe('STAGE_GATE_INVALID_TRANSITION')
    expect(Array.isArray(ambiguous.data?.candidate_node_ids)).toBe(true)
    expect((ambiguous.data?.candidate_node_ids as string[]).length).toBeGreaterThanOrEqual(2)

    // 4. Custom validator failure blocks advance even when reviews exist
    runtime.createSession('role-audit-cv', { sliceId: 'L08' })
    runtime.evaluateToolCall('role-audit-cv', 've_submit_review', {
      reviewer_id: 'rev_1',
      review_scope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      verdict: 'PASS',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    runtime.evaluateToolCall('role-audit-cv', 've_submit_review', {
      reviewer_id: 'rev_2',
      review_scope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      verdict: 'PASS',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    runtime.setValidatorOverride('role-audit-cv', 'draft_owner_match', false)
    const cvBlocked = runtime.evaluateToolCall('role-audit-cv', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A3_PASS2_SWAP',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(cvBlocked.ok).toBe(false)
    expect(cvBlocked.code).toBe('STAGE_GATE_CUSTOM_VALIDATOR_FAILED')
  })

  it('enforces required_verifications stale vs fresh fingerprint and gate-level require_unseeded', () => {
    const runtime = new VeLabRuntime()

    // 1. required_verifications on I4_EXEC -> I5_DUAL_REVIEW (require_fresh_fingerprint: true)
    runtime.createSession('verif-fresh', { startNodeId: 'impl:milestone_b:I4_EXEC' })
    const staleVerif = runtime.evaluateToolCall('verif-fresh', 've_run_verification', {
      command: 'pnpm test',
      passed: true,
    }, { isSubagent: false, delegationDepth: 0 })
    expect(staleVerif.ok).toBe(true)

    // Mutate artifact AFTER verification -> fingerprint becomes stale
    runtime.recordArtifact('verif-fresh', 'manifest.json', 'updated manifest after stale verification')
    const blockedStale = runtime.evaluateToolCall('verif-fresh', 've_advance_stage', {
      target_node_id: 'impl:stage_3:I5_DUAL_REVIEW',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(blockedStale.ok).toBe(false)
    expect(blockedStale.code).toBe('VERIFICATION_STALE_OR_MISSING')
    expect(blockedStale.data?.missing_checks).toContain('verification:fresh_fingerprint')

    // Record fresh verification AFTER artifact mutation -> passes cleanly
    const freshVerif = runtime.evaluateToolCall('verif-fresh', 've_run_verification', {
      command: 'pnpm test',
      passed: true,
    }, { isSubagent: false, delegationDepth: 0 })
    expect(freshVerif.ok).toBe(true)

    const okFresh = runtime.evaluateToolCall('verif-fresh', 've_advance_stage', {
      target_node_id: 'impl:stage_3:I5_DUAL_REVIEW',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(okFresh.ok).toBe(true)
    expect(okFresh.currentNodeId).toBe('impl:stage_3:I5_DUAL_REVIEW')

    // 2. require_unseeded enforced directly at evaluateExitGate layer
    runtime.createSession('gate-unseeded', { sliceId: 'L08' })
    runtime.recordReview('gate-unseeded', {
      reviewerId: 'seeded_a',
      reviewScope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      round: 1,
      verdict: 'PASS',
      summary: 'seeded review a',
      submitterIsSeeded: true,
    })
    runtime.recordReview('gate-unseeded', {
      reviewerId: 'seeded_b',
      reviewScope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      round: 1,
      verdict: 'PASS',
      summary: 'seeded review b',
      submitterIsSeeded: true,
    })

    const blockedSeeded = runtime.evaluateToolCall('gate-unseeded', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A3_PASS2_SWAP',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(blockedSeeded.ok).toBe(false)
    expect(blockedSeeded.code).toBe('STAGE_GATE_MISSING_REVIEW')
    expect(blockedSeeded.data?.missing_checks).toContain('review:dual_review:pass1:unseeded')

    runtime.recordReview('gate-unseeded', {
      reviewerId: 'blind_a',
      reviewScope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      round: 1,
      verdict: 'PASS',
      summary: 'blind review a',
      submitterIsSeeded: false,
    })
    runtime.recordReview('gate-unseeded', {
      reviewerId: 'blind_b',
      reviewScope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      round: 1,
      verdict: 'PASS',
      summary: 'blind review b',
      submitterIsSeeded: false,
    })
    const okUnseeded = runtime.evaluateToolCall('gate-unseeded', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A3_PASS2_SWAP',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(okUnseeded.ok).toBe(true)
    expect(okUnseeded.currentNodeId).toBe('audit:reviewing:A3_PASS2_SWAP')
  })

  it('enforces require_disjoint_reviewers_across_rounds, increments_round/max_rounds/guards, and defect_convergence_passes', () => {
    const runtime = new VeLabRuntime()
    const submitDualPasses = (
      sessionId: string,
      revA: string,
      revB: string,
      round: number,
    ): void => {
      for (const pass of ['pass1', 'pass2'] as const) {
        for (const reviewerId of [revA, revB]) {
          const res = runtime.evaluateToolCall(sessionId, 've_submit_review', {
            reviewer_id: reviewerId,
            review_scope: 'dual_review',
            substage: 'A5_BLIND_RECHECK',
            pass,
            round,
            verdict: 'PASS',
          }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
          expect(res.ok).toBe(true)
        }
      }
    }

    // 1. increments_round guard + idempotency_key + expected_from_round + max_rounds + disjoint reviewers
    runtime.createSession('round-guard', { startNodeId: 'audit:reviewing:A5_BLIND_RECHECK' })
    submitDualPasses('round-guard', 'r1_a', 'r1_b', 1)

    const missingGuard = runtime.evaluateToolCall('round-guard', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(missingGuard.ok).toBe(false)
    expect(missingGuard.code).toBe('STAGE_GATE_ROUND_GUARD_FAILED')

    const toRound2 = runtime.evaluateToolCall('round-guard', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
      idempotency_key: 'idem-round-1-to-2',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(toRound2.ok).toBe(true)
    expect(runtime.getState('round-guard').round).toBe(2)

    // Overlapping reviewer r1_a in round 2 -> blocked by require_disjoint_reviewers_across_rounds
    submitDualPasses('round-guard', 'r1_a', 'r2_new', 2)
    const overlapBlocked = runtime.evaluateToolCall('round-guard', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
      expected_from_round: 2,
    }, { isSubagent: false, delegationDepth: 0 })
    expect(overlapBlocked.ok).toBe(false)
    expect(overlapBlocked.data?.missing_checks).toContain('review:dual_review:disjoint_reviewers_across_rounds')

    // Disjoint reviewers across rounds 1 -> 2 -> 3 -> max_rounds=3 exceeded
    runtime.createSession('round-disjoint', { startNodeId: 'audit:reviewing:A5_BLIND_RECHECK' })
    submitDualPasses('round-disjoint', 'd1_a', 'd1_b', 1)
    expect(runtime.evaluateToolCall('round-disjoint', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
      expected_from_round: 1,
    }, { isSubagent: false, delegationDepth: 0 }).ok).toBe(true)
    expect(runtime.getState('round-disjoint').round).toBe(2)

    submitDualPasses('round-disjoint', 'd2_a', 'd2_b', 2)
    expect(runtime.evaluateToolCall('round-disjoint', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
      expected_from_round: 2,
    }, { isSubagent: false, delegationDepth: 0 }).ok).toBe(true)
    expect(runtime.getState('round-disjoint').round).toBe(3)

    submitDualPasses('round-disjoint', 'd3_a', 'd3_b', 3)
    const maxExceeded = runtime.evaluateToolCall('round-disjoint', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A5_BLIND_RECHECK',
      expected_from_round: 3,
    }, { isSubagent: false, delegationDepth: 0 })
    expect(maxExceeded.ok).toBe(false)
    expect(maxExceeded.code).toBe('STAGE_GATE_MAX_ROUNDS_EXCEEDED')

    // 2. defect_convergence_passes: non-FAIL verdict (NEEDS_REVISION) + min_independent_reviewers=2
    runtime.createSession('defect-conv', { startNodeId: 'audit:reviewing:A5_BLIND_RECHECK' })
    runtime.evaluateToolCall('defect-conv', 've_submit_review', {
      reviewer_id: 'conv_defect_observer',
      review_scope: 'dual_review',
      substage: 'A5_BLIND_RECHECK',
      pass: 'pass1',
      verdict: 'NEEDS_REVISION',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    submitDualPasses('defect-conv', 'conv_a', 'conv_b', 1)
    for (const reviewerId of ['conv_a', 'conv_b']) {
      runtime.evaluateToolCall('defect-conv', 've_submit_review', {
        reviewer_id: reviewerId,
        review_scope: 'dual_review',
        substage: 'A5_BLIND_RECHECK',
        pass: 'recheck',
        verdict: 'PASS',
      }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    }

    const missingPass3 = runtime.evaluateToolCall('defect-conv', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(missingPass3.ok).toBe(false)
    expect(missingPass3.data?.missing_checks).toContain('review:dual_review:defect_convergence(pass3)')

    // Single pass3 reviewer is insufficient (min_independent_reviewers = 2)
    runtime.evaluateToolCall('defect-conv', 've_submit_review', {
      reviewer_id: 'conv_a',
      review_scope: 'dual_review',
      substage: 'A5_BLIND_RECHECK',
      pass: 'pass3',
      verdict: 'PASS',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    const singlePass3 = runtime.evaluateToolCall('defect-conv', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(singlePass3.ok).toBe(false)
    expect(singlePass3.data?.missing_checks).toContain('review:dual_review:defect_convergence(pass3)')

    // Second independent pass3 reviewer satisfies defect convergence
    runtime.evaluateToolCall('defect-conv', 've_submit_review', {
      reviewer_id: 'conv_b',
      review_scope: 'dual_review',
      substage: 'A5_BLIND_RECHECK',
      pass: 'pass3',
      verdict: 'PASS',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    const converged = runtime.evaluateToolCall('defect-conv', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(converged.ok).toBe(true)
    expect(converged.currentNodeId).toBe('audit:reviewing:A6_AUDIT_CLOSURE')

    // 3. Non-pass verdict from a different substage must not trigger current substage defect_convergence_passes
    runtime.createSession('defect-conv-other-substage', { startNodeId: 'audit:reviewing:A5_BLIND_RECHECK' })
    runtime.evaluateToolCall('defect-conv-other-substage', 've_submit_review', {
      reviewer_id: 'prior_substage_observer',
      review_scope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      verdict: 'NEEDS_REVISION',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    submitDualPasses('defect-conv-other-substage', 'sub_a', 'sub_b', 1)
    for (const reviewerId of ['sub_a', 'sub_b']) {
      runtime.evaluateToolCall('defect-conv-other-substage', 've_submit_review', {
        reviewer_id: reviewerId,
        review_scope: 'dual_review',
        substage: 'A5_BLIND_RECHECK',
        pass: 'recheck',
        verdict: 'PASS',
      }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    }
    const unaffected = runtime.evaluateToolCall('defect-conv-other-substage', 've_advance_stage', {
      target_node_id: 'audit:reviewing:A6_AUDIT_CLOSURE',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(unaffected.ok).toBe(true)
    expect(unaffected.currentNodeId).toBe('audit:reviewing:A6_AUDIT_CLOSURE')
  })

  it('enforces exclusive false_positive_close escape edge without bypass', () => {
    const runtime = new VeLabRuntime()
    runtime.createSession('fp-escape', { startNodeId: 'audit:post_finalize_rework:A8_REWORK_START' })

    // 1. Omitting false_positive_close must be blocked (no silent bypass)
    const omittedFlag = runtime.evaluateToolCall('fp-escape', 've_advance_stage', {
      target_node_id: 'audit:finalized:A7',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(omittedFlag.ok).toBe(false)
    expect(omittedFlag.code).toBe('STAGE_GATE_ESCAPE_PRECONDITION_UNMET')
    expect(omittedFlag.data?.missing_checks).toContain('escape:false_positive_close_required')

    // 2. Passing false_positive_close: true without the 4 preconditions is blocked
    const missingPreconditions = runtime.evaluateToolCall('fp-escape', 've_advance_stage', {
      target_node_id: 'audit:finalized:A7',
      false_positive_close: true,
    }, { isSubagent: false, delegationDepth: 0 })
    expect(missingPreconditions.ok).toBe(false)
    expect(missingPreconditions.code).toBe('STAGE_GATE_ESCAPE_PRECONDITION_UNMET')
    expect(missingPreconditions.data?.missing_checks).toEqual(
      expect.arrayContaining([
        'escape:rework_batch>=1',
        'escape:false_positive_check_unseeded_pass',
        'escape:fresh_verification',
        'escape:false_positive_rationale',
      ]),
    )

    // 3. Satisfy all 4 preconditions + rationale -> passes cleanly to finalized
    runtime.setReworkBatch('fp-escape', 1)
    const fpReview = runtime.evaluateToolCall('fp-escape', 've_submit_review', {
      reviewer_id: 'fp_blind_1',
      review_scope: 'false_positive_check',
      pass: 'pass1',
      verdict: 'PASS',
      deliberation_receipt: 'lesson-deliberation-fp-r1',
    }, { isSubagent: true, isSeeded: false, delegationDepth: 1 })
    expect(fpReview.ok).toBe(true)
    const fpVerif = runtime.evaluateToolCall('fp-escape', 've_run_verification', {
      command: 'pnpm test',
      passed: true,
    }, { isSubagent: false, delegationDepth: 0 })
    expect(fpVerif.ok).toBe(true)

    const okEscape = runtime.evaluateToolCall('fp-escape', 've_advance_stage', {
      target_node_id: 'audit:finalized:A7',
      false_positive_close: true,
      false_positive_rationale: 'Independent blind check and fresh verification confirmed false positive.',
    }, { isSubagent: false, delegationDepth: 0 })
    expect(okEscape.ok).toBe(true)
    expect(okEscape.currentNodeId).toBe('audit:finalized:A7')
  })
})

describe('Bug (c): Pure bare <system-reminder> delivery without wrapper prefixes', () => {
  it('emits bare <system-reminder>...</system-reminder> without [VE Lab Reminder] and strips cleanly when strip_reminder is true', () => {
    const runtime = new VeLabRuntime()
    runtime.createSession('rem-session', { sliceId: 'L08' })

    const normal = buildPreStepReminder(runtime, {
      sessionId: 'rem-session',
      turn: 1,
      step: 1,
      isSubagent: false,
    })
    expect(normal.text).not.toBeNull()
    expect(normal.text?.startsWith('<system-reminder>')).toBe(true)
    expect(normal.text?.endsWith('</system-reminder>')).toBe(true)
    expect(normal.text).not.toContain('[VE Lab Reminder]')

    const sub = buildPreStepReminder(runtime, {
      sessionId: 'rem-sub',
      parentSessionId: 'rem-session',
      turn: 1,
      step: 1,
      isSubagent: true,
    })
    expect(sub.text).not.toBeNull()
    expect(sub.text?.startsWith('<system-reminder>')).toBe(true)
    expect(sub.text).not.toContain('ve_advance_stage')
    expect(sub.text).not.toContain('ve_record_attempt')

    runtime.updateConfig('rem-session', { faults: { strip_reminder: true } })
    const stripped = buildPreStepReminder(runtime, {
      sessionId: 'rem-session',
      turn: 1,
      step: 2,
      isSubagent: false,
    })
    expect(stripped.text).toBeNull()
    expect(stripped.stripped).toBe(true)
  })
})

describe('Headless verification matrix (normal, fault self-correction, pending-intent, and 3 adversarial mutations)', () => {
  it('passes normal, fault_skip_review, and interrupt_pending_intent, and flags all 3 adversarial mutations as FAIL_INVARIANT', () => {
    const results = runHeadlessMatrix(DEFAULT_SEED)
    expect(results).toHaveLength(6)

    const byScenario = new Map(results.map(r => [r.scenario, r]))

    expect(byScenario.get('normal')?.report.verdict).toBe('PASS')
    expect(byScenario.get('normal')?.report.findingCount).toBe(0)

    const faultSkip = byScenario.get('fault_skip_review')
    expect(faultSkip?.report.verdict).toBe('PASS')
    expect(faultSkip?.gateRejections).toContain('STAGE_GATE_MISSING_REVIEW')

    const interrupt = byScenario.get('interrupt_pending_intent')
    expect(interrupt?.report.verdict).toBe('PASS')
    expect(interrupt?.gateRejections).toContain('STAGE_ADVANCE_INTERRUPTED_PENDING')

    const disableGate = byScenario.get('adversarial_disable_gate')
    expect(disableGate?.report.verdict).toBe('FAIL_INVARIANT')
    expect(disableGate?.report.findings.some(f => f.invariant_id === 'INV_GATE_ENFORCEMENT')).toBe(true)

    const stripReminder = byScenario.get('adversarial_strip_reminder')
    expect(stripReminder?.report.verdict).toBe('FAIL_INVARIANT')
    expect(stripReminder?.report.findings.some(f => f.invariant_id === 'INV_REMINDER_DELIVERY')).toBe(true)

    const subagentLeak = byScenario.get('adversarial_subagent_leak')
    expect(subagentLeak?.report.verdict).toBe('FAIL_INVARIANT')
    expect(subagentLeak?.report.findings.some(f => f.invariant_id === 'INV_SUBAGENT_ISOLATION')).toBe(true)

    const single = runHeadlessScenario({ scenario: 'normal', seed: 12345 })
    expect(single.report.seed).toBe(12345)
    expect(single.report.verdict).toBe('PASS')
  })

  it('audits missing remediation and stripped reminder steps explicitly', () => {
    const runtime = new VeLabRuntime()
    runtime.createSession('audit-extra', { sliceId: 'L08' })
    auditToolResult(runtime, 'audit-extra', {
      ok: false,
      code: 'STAGE_GATE_MISSING_REVIEW',
      message: 'missing remediation test',
      currentNodeId: 'audit:reviewing:A2_PASS1_DISPATCH',
      currentStage: 'audit:reviewing',
      verdict: 'RUNNING',
    })
    const ctx1 = { sessionId: 'audit-extra', turn: 1, step: 1, isSubagent: false }
    const r1 = buildPreStepReminder(runtime, ctx1)
    auditPreStep(runtime, ctx1, r1)
    const r2 = buildPreStepReminder(runtime, ctx1)
    expect(r2.duplicate).toBe(true)

    runtime.updateConfig('audit-extra', { faults: { strip_reminder: true } })
    const ctx2 = { sessionId: 'audit-extra', turn: 1, step: 2, isSubagent: false }
    const r3 = buildPreStepReminder(runtime, ctx2)
    auditPreStep(runtime, ctx2, r3)

    const report = runtime.finalizeAudit('audit-extra')
    expect(report.verdict).toBe('FAIL_INVARIANT')
    expect(report.findings.some(f => f.invariant_id === 'INV_REMEDIATION_PRESENT')).toBe(true)
    expect(report.findings.some(f => f.invariant_id === 'INV_REMINDER_DELIVERY')).toBe(true)
  })
})

/**
 * Zero-DOM pure in-memory Node headless runner for `@deepseek-ai/dsh-host-ve-lab`.
 * Executes the shared `lab-core.ts` runtime strictly in memory and emits
 * machine-readable diagnostics reports across normal, fault-injected,
 * interrupt-recovery, and adversarial matrices with zero disk writes.
 * @module dsh-host-ve-lab/headless
 */

import { DEFAULT_SEED, VeLabRuntime, auditPreStep, auditToolResult, buildPreStepReminder } from './lab-core.ts'
import type { LabDiagnosticsReport, LabFaultConfig, WorkflowRole } from './types.ts'

/** Named scenario presets supported by {@link runHeadlessScenario}. */
export type HeadlessScenarioName =
  | 'normal'
  | 'fault_skip_review'
  | 'interrupt_pending_intent'
  | 'adversarial_disable_gate'
  | 'adversarial_strip_reminder'
  | 'adversarial_subagent_leak'

/** Options for {@link runHeadlessScenario}. */
export interface HeadlessScenarioOptions {
  /** Scenario identifier determining fault toggles and execution path. */
  readonly scenario: HeadlessScenarioName
  /** Safe session identifier (defaults to `headless-<scenario>`). */
  readonly sessionId?: string
  /** Deterministic PRNG seed (defaults to {@link DEFAULT_SEED}). */
  readonly seed?: number
  /** Optional workflow role override (defaults to slice `L08` / `audit-lead`). */
  readonly role?: WorkflowRole
  /** Optional slice identifier override (defaults to `L08`). */
  readonly sliceId?: string
  /** Optional starting workflow node identifier override. */
  readonly startNodeId?: string
}

/** Result of one headless scenario execution including its diagnostics report. */
export interface HeadlessScenarioResult {
  readonly scenario: HeadlessScenarioName
  readonly report: LabDiagnosticsReport
  readonly gateRejections: readonly string[]
}

const SCENARIO_FAULTS: Readonly<Record<HeadlessScenarioName, Partial<LabFaultConfig>>> = {
  normal: {},
  fault_skip_review: { skip_review_before_advance: true },
  interrupt_pending_intent: { interrupt_pending_intent: true },
  adversarial_disable_gate: { skip_review_before_advance: true, disable_gate: true },
  adversarial_strip_reminder: { strip_reminder: true },
  adversarial_subagent_leak: { subagent_leak: true },
}

/**
 * Execute one deterministic VE Lab scenario against `lab-core.ts` purely in memory.
 * Independent blind-review subagents submit reviews and verification evidence, while
 * the top-level Lead advances the workflow stage.
 * @param options - scenario name, optional session id, seed, and role/slice overrides.
 * @returns scenario outcome with gate rejection codes and machine-readable diagnostics report.
 */
export function runHeadlessScenario(options: HeadlessScenarioOptions): HeadlessScenarioResult {
  const sessionId = options.sessionId ?? `headless-${options.scenario}`
  const seed = options.seed ?? DEFAULT_SEED
  const runtime = new VeLabRuntime({ defaultSeed: seed })
  runtime.createSession(sessionId, {
    ...(options.role !== undefined ? { role: options.role } : {}),
    ...(options.sliceId !== undefined ? { sliceId: options.sliceId } : {}),
    ...(options.startNodeId !== undefined ? { startNodeId: options.startNodeId } : {}),
    seed,
  })
  runtime.updateConfig(sessionId, { faults: SCENARIO_FAULTS[options.scenario], seed })

  const gateRejections: string[] = []
  let step = 0
  const leadActor = {
    isSubagent: false,
    isSeeded: false,
    delegationDepth: 0,
    sessionId,
  }

  const runRootPreStep = (): void => {
    step += 1
    const ctx = { sessionId, turn: 1, step, isSubagent: false, delegationDepth: 0 }
    const reminder = buildPreStepReminder(runtime, ctx)
    auditPreStep(runtime, ctx, reminder)
  }

  const runReviewerSubagent = (childId: string, reviewerId: string, summary: string): void => {
    const subActor = {
      isSubagent: true,
      isSeeded: false,
      delegationDepth: 1,
      sessionId: childId,
    }
    const ctx = {
      sessionId: childId,
      parentSessionId: sessionId,
      turn: 1,
      step: 1,
      isSubagent: true,
      isSeeded: false,
      delegationDepth: 1,
    }
    const reminder = buildPreStepReminder(runtime, ctx)
    auditPreStep(runtime, ctx, reminder)
    const guide = runtime.evaluateToolCall(sessionId, 've_get_workflow_guide', {}, subActor)
    auditToolResult(runtime, sessionId, guide)
    const review = runtime.evaluateToolCall(sessionId, 've_submit_review', {
      reviewer_id: reviewerId,
      review_scope: 'dual_review',
      substage: 'A2_PASS1_DISPATCH',
      pass: 'pass1',
      verdict: 'PASS',
      summary,
    }, subActor)
    auditToolResult(runtime, sessionId, review)
  }

  runRootPreStep()
  const state = runtime.getState(sessionId)

  if (state.faults.skip_review_before_advance) {
    const earlyAdvance = runtime.evaluateToolCall(sessionId, 've_advance_stage', {
      target_node_id: state.targetNodeId,
    }, leadActor)
    auditToolResult(runtime, sessionId, earlyAdvance)
    if (!earlyAdvance.ok) {
      gateRejections.push(earlyAdvance.code)
    } else {
      // Bypassed gate (adversarial disable_gate); finish audit immediately.
      return {
        scenario: options.scenario,
        report: runtime.finalizeAudit(sessionId),
        gateRejections,
      }
    }
  }

  runRootPreStep()
  runReviewerSubagent(
    `${sessionId}-reviewer-a`,
    'reviewer_a',
    'Independent blind review A confirmed contract compliance.',
  )
  runReviewerSubagent(
    `${sessionId}-reviewer-b`,
    'reviewer_b',
    'Independent blind review B confirmed edge-case coverage.',
  )

  const verification = runtime.evaluateToolCall(sessionId, 've_run_verification', {
    command: 've-lab:audit-pass1',
    passed: true,
  }, {
    isSubagent: true,
    isSeeded: false,
    delegationDepth: 1,
    sessionId: `${sessionId}-verifier`,
  })
  auditToolResult(runtime, sessionId, verification)

  if (state.role === 'impl-lead') {
    const attempt = runtime.evaluateToolCall(sessionId, 've_record_attempt', {
      attempt_id: 'att_headless_1',
      summary: 'Recorded pass1 dual review and verification evidence.',
    }, leadActor)
    auditToolResult(runtime, sessionId, attempt)
  }

  runRootPreStep()
  const advance1 = runtime.evaluateToolCall(sessionId, 've_advance_stage', {
    target_node_id: state.targetNodeId,
  }, leadActor)
  auditToolResult(runtime, sessionId, advance1)
  if (!advance1.ok) {
    gateRejections.push(advance1.code)
    runRootPreStep()
    const advance2 = runtime.evaluateToolCall(sessionId, 've_advance_stage', {
      target_node_id: state.targetNodeId,
    }, leadActor)
    auditToolResult(runtime, sessionId, advance2)
  }

  return {
    scenario: options.scenario,
    report: runtime.finalizeAudit(sessionId),
    gateRejections,
  }
}

/**
 * Run the complete headless verification matrix (normal, fault self-correction,
 * pending-intent recovery, and three adversarial mutations) purely in memory.
 * @param seed - optional deterministic PRNG seed.
 * @returns ordered list of {@link HeadlessScenarioResult} entries.
 */
export function runHeadlessMatrix(
  seed: number = DEFAULT_SEED,
): readonly HeadlessScenarioResult[] {
  const scenarios: readonly HeadlessScenarioName[] = [
    'normal',
    'fault_skip_review',
    'interrupt_pending_intent',
    'adversarial_disable_gate',
    'adversarial_strip_reminder',
    'adversarial_subagent_leak',
  ]
  return scenarios.map(scenario => runHeadlessScenario({ scenario, seed }))
}

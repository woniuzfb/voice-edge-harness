/**
 * Pure TypeScript type declarations for `@deepseek-ai/dsh-host-ve-lab`.
 * Contains zero runtime code so both host and headless consumers can share
 * exact contracts without side effects.
 * @module dsh-host-ve-lab/types
 */

/** Workflow role identifier in the authoritative three-role state graph. */
export type WorkflowRole = 'foreman' | 'audit-lead' | 'impl-lead'

/** Single state node in {@link WorkflowStateGraph}. */
export interface WorkflowStateNode {
  readonly node_id: string
  readonly role: WorkflowRole
  readonly stage: string
  readonly substage: string
  readonly is_terminal: boolean
  readonly stage_sop_ref: string
  readonly allowed_review_scopes: readonly string[]
  readonly allowed_passes: readonly string[]
}

/** Review evidence requirement attached to a stage transition exit gate. */
export interface WorkflowReviewRequirement {
  readonly review_scope: string
  readonly substage: string
  readonly min_independent_reviewers: number
  readonly require_unseeded: boolean
  readonly require_pass_verdict: boolean
  readonly required_passes: readonly string[]
  readonly allow_non_pass_on?: readonly string[]
  readonly defect_convergence_passes?: readonly string[]
  readonly require_disjoint_reviewers_across_rounds?: boolean
  readonly waive_on?: readonly string[]
  readonly alternative_pass_sets?: readonly (readonly string[])[]
}

/** Verification requirement attached to a stage transition exit gate. */
export interface WorkflowVerificationRequirement {
  readonly require_fresh_fingerprint: boolean
  readonly label_rules?: readonly string[]
}

/** Exit gate conditions checked before advancing along a transition edge. */
export interface WorkflowExitGate {
  readonly required_artifacts: readonly string[]
  readonly required_reviews: readonly WorkflowReviewRequirement[]
  readonly required_verifications: WorkflowVerificationRequirement
  readonly require_no_active_halt: boolean
  readonly custom_validators: readonly string[]
  readonly allow_false_positive_close: boolean
}

/** Directed transition edge between two workflow state nodes. */
export interface WorkflowStateTransition {
  readonly edge_id: string
  readonly from_node_id: string
  readonly to_node_id: string
  readonly to_stage: string
  readonly increments_round: boolean
  readonly max_rounds: number | null
  readonly exit_gate: WorkflowExitGate
}

/** Role-scoped subgraph inside {@link WorkflowStateGraph}. */
export interface WorkflowRoleGraph {
  readonly initial_node_id: string
  readonly nodes: readonly WorkflowStateNode[]
  readonly transitions: readonly WorkflowStateTransition[]
}

/** Authoritative three-role declarative workflow state graph. */
export interface WorkflowStateGraph {
  readonly schema_version: number
  readonly roles: Readonly<Record<WorkflowRole, WorkflowRoleGraph>>
}

/** Configurable fault-injection and adversarial mutation toggles per session (locked 5-key set). */
export interface LabFaultConfig {
  /** Scripted model attempts `ve_advance_stage` before submitting required reviews. */
  readonly skip_review_before_advance: boolean
  /** Adversarial mutation: disables StageGate enforcement so bypasses slip through. */
  readonly disable_gate: boolean
  /** Adversarial mutation: strips pre-step stage reminder delivery. */
  readonly strip_reminder: boolean
  /** Fault injection: writes a PENDING advance intent and defers commit until recovery. */
  readonly interrupt_pending_intent: boolean
  /** Adversarial mutation: leaks parent-only control text into a subagent reminder. */
  readonly subagent_leak: boolean
}

/** Six real-time host-side workflow invariants audited by `lab-core.ts`. */
export type LabInvariantId =
  | 'INV_GATE_ENFORCEMENT'
  | 'INV_REMEDIATION_PRESENT'
  | 'INV_REMINDER_DELIVERY'
  | 'INV_SUBAGENT_ISOLATION'
  | 'INV_PENDING_INTENT_RECOVERY'
  | 'INV_ZERO_BYPASS_MASKING'

/** Authoritative host-computed verdict for a VE Lab session. */
export type LabVerdict = 'IDLE' | 'RUNNING' | 'PASS' | 'FAIL_INVARIANT'

/** Machine-readable diagnostic finding emitted in reports. */
export interface DiagnosticFinding {
  readonly seq: number
  readonly actor: string
  readonly invariant_id: LabInvariantId
  readonly expected: string
  readonly actual: string
  readonly plan_anchor: string
  readonly minimal_repro_events: readonly string[]
}

/** One queued manual tool call submitted via the VE Lab "act-as-model" composer. */
export interface ManualToolCallOverride {
  readonly id: string
  readonly targetSessionId: string
  readonly name: string
  readonly arguments: Record<string, unknown>
  readonly enqueuedAtSeq: number
}

/** In-memory crash-recovery intent recorded when `interrupt_pending_intent` fires. */
export interface LabPendingIntent {
  readonly intentId: string
  readonly fromNodeId: string
  readonly targetNodeId: string
  readonly targetStage: string
  readonly createdAtSeq: number
  readonly recovered: boolean
}

/** Supported review verdicts accepted by `ve_submit_review`. */
export type LabReviewVerdict =
  | 'PASS'
  | 'PASS_WITH_NOTES'
  | 'FAIL'
  | 'APPROVE'
  | 'NEEDS_REVISION'
  | 'REJECT'
  | 'NEEDS_USER_DECISION'
  | 'DEFER_LESSON'

/** One submitted independent review record tracked in pure in-memory lab state. */
export interface LabReviewSubmission {
  readonly reviewerId: string
  readonly reviewScope: string
  readonly substage?: string
  readonly pass: string
  readonly round: number
  readonly verdict: LabReviewVerdict
  readonly summary: string
  readonly findings?: readonly string[]
  readonly deliberationReceipt?: string
  readonly submitterIsSeeded: boolean
  readonly submitterSessionId?: string
  readonly seq: number
}

/** One in-memory virtual artifact tracked for `required_artifacts` evaluation. */
export interface LabArtifactRecord {
  readonly path: string
  readonly contentSummary: string
  readonly updatedBy: string
  readonly seq: number
}

/** One verification run recorded by `ve_run_verification`. */
export interface LabVerificationRecord {
  readonly command: string
  readonly mode?: string
  readonly label?: string
  readonly passed: boolean
  readonly fingerprint: string
  readonly artifactPaths?: readonly string[]
  readonly seq: number
}

/** One attempt record stored by `ve_record_attempt`. */
export interface LabAttemptRecord {
  readonly attemptId: string
  readonly stage: string
  readonly summary: string
  readonly seq: number
}

/** Summary of one subagent spawned under a VE Lab root session. */
export interface LabSubagentSummary {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly role?: string
  readonly isSeeded: boolean
  readonly delegationDepth: number
  readonly status: 'running' | 'idle' | 'disposed'
}

/** Compact slice metadata exposed to the client slice selector. */
export interface LabSliceSummary {
  readonly id: string
  readonly role: WorkflowRole
  readonly title: string
  readonly startNodeId: string
  readonly description?: string
}

/** In-memory trace event recorded during a VE Lab simulation session. */
export interface LabEventRecord {
  readonly seq: number
  readonly clock: number
  readonly kind:
    | 'session_created'
    | 'config_updated'
    | 'pre_step_reminder'
    | 'tool_call'
    | 'stage_gate_rejected'
    | 'stage_advanced'
    | 'pending_intent_written'
    | 'pending_intent_recovered'
    | 'manual_override_enqueued'
    | 'manual_override_consumed'
    | 'invariant_violation'
    | 'session_reset'
  readonly actor: string
  readonly payload: Readonly<Record<string, unknown>>
}

/** Level registry descriptor for one vertical slice in VE Lab. */
export interface LabSliceSpec {
  readonly id: string
  readonly levelCode: string
  readonly title: string
  readonly role: WorkflowRole
  readonly startNodeId: string
  readonly initialNodeId: string
  readonly targetNodeId: string
  readonly description: string
}

/** Complete host-owned pure in-memory VE Lab session state snapshot. */
export interface LabSessionState {
  readonly sessionId: string
  readonly sliceId: string
  readonly levelCode: string
  readonly levelTitle: string
  readonly role: WorkflowRole
  readonly currentNodeId: string
  readonly currentStage: string
  readonly targetNodeId: string
  readonly round: number
  readonly reworkBatch: number
  readonly activeHalt: string | null
  readonly seed: number
  readonly clock: number
  readonly seq: number
  readonly nextCallSeq: number
  readonly scriptCursor: number
  readonly paused: boolean
  readonly stepBudget: number
  readonly faults: LabFaultConfig
  readonly verdict: LabVerdict
  readonly completed: boolean
  readonly missingChecks: readonly string[]
  readonly availableSlices: readonly LabSliceSummary[]
  readonly subagents: readonly LabSubagentSummary[]
  readonly artifacts: Readonly<Record<string, LabArtifactRecord>>
  readonly reviews: readonly LabReviewSubmission[]
  readonly verifications: readonly LabVerificationRecord[]
  readonly attempts: readonly LabAttemptRecord[]
  readonly pendingIntent: LabPendingIntent | null
  readonly manualQueue: readonly ManualToolCallOverride[]
  readonly deliveredReminderSteps: readonly string[]
  readonly diagnostics: readonly DiagnosticFinding[]
  readonly recentEvents: readonly LabEventRecord[]
}

/** Input passed to `buildPreStepReminder` and `auditPreStep`. */
export interface LabPreStepContext {
  readonly sessionId: string
  readonly turn: number
  readonly step: number
  readonly isSubagent: boolean
  readonly isSeeded?: boolean
  readonly delegationDepth?: number
  readonly parentSessionId?: string | undefined
}

/** Result returned by `buildPreStepReminder`. */
export interface LabPreStepReminderResult {
  readonly stepKey: string
  readonly text: string | null
  readonly stripped: boolean
  readonly duplicate: boolean
}

/** Caller identity metadata passed into `VeLabRuntime.evaluateToolCall`. */
export interface LabToolExecutionActor {
  readonly isSubagent?: boolean
  readonly isSeeded?: boolean
  readonly delegationDepth?: number
  readonly sessionId?: string
  readonly role?: string
}

/** Result of evaluating a single VE Lab tool invocation on the host. */
export interface LabToolResult {
  readonly ok: boolean
  readonly code: string
  readonly message: string
  readonly remediation?: string
  readonly currentNodeId: string
  readonly currentStage: string
  readonly verdict: LabVerdict
  readonly data?: Readonly<Record<string, unknown>>
}

/** Structured diagnostics report emitted by `lab-core.ts` and `headless-runner.ts`. */
export interface LabDiagnosticsReport {
  readonly sessionId: string
  readonly sliceId: string
  readonly role: WorkflowRole
  readonly seed: number
  readonly verdict: LabVerdict
  readonly currentNodeId: string
  readonly currentStage: string
  readonly findingCount: number
  readonly findings: readonly DiagnosticFinding[]
  readonly events: readonly LabEventRecord[]
}

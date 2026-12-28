/**
 * Shared client-side data contracts for the standalone VE Lab page and its Host
 * HTTP control endpoints (`_ve_lab/sessions`, `_ve_lab/state`, `_ve_lab/config`,
 * `_ve_lab/manual-tool-call`, `_ve_lab/reset`).
 */
import type { SessionReference } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Workflow lead roles supported by the VE Lab state graph. */
export type VeLabWorkflowRole = 'foreman' | 'audit-lead' | 'impl-lead'

/** Embedded native conversation views selectable on the VE Lab page. */
export type VeLabViewMode = 'chat' | 'trajectory'

/** Fault toggle identifiers mirrored symmetrically with the Host VE Lab runtime. */
export type VeLabFaultKey =
  | 'skip_review_before_advance'
  | 'disable_gate'
  | 'strip_reminder'
  | 'interrupt_pending_intent'
  | 'subagent_leak'

/** Active fault toggle state mirrored from the in-memory Host lab session. */
export type VeLabFaultConfig = Readonly<Record<VeLabFaultKey, boolean>>

/** Host-evaluated invariant verdict for the active lab session. */
export type VeLabVerdict = 'PASS' | 'FAIL_INVARIANT' | 'RUNNING' | 'IDLE'

/** Machine-readable diagnostic finding emitted by Host invariant checks. */
export interface VeLabDiagnosticFinding {
  readonly seq: number
  readonly actor: string
  readonly invariant_id: string
  readonly expected: string
  readonly actual: string
  readonly plan_anchor: string
  readonly minimal_repro_events?: readonly unknown[]
}

/** One scenario slice exposed by the Host workflow graph. */
export interface VeLabSliceOption {
  readonly id: string
  readonly role: VeLabWorkflowRole
  readonly title: string
  readonly startNodeId: string
  readonly description?: string
}

/** One in-memory subagent perspective spawned under the active root lab session. */
export interface VeLabSubagentEntry {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly role?: string
  readonly isSeeded: boolean
  readonly delegationDepth: number
  readonly status: 'running' | 'idle' | 'disposed'
}

/** One queued manual act-as-model tool-call override. */
export interface VeLabManualToolCallOverride {
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly targetSessionId?: string
  readonly triggerTurn?: boolean
}

/** Request payload sent to `POST _ve_lab/sessions` to start or switch an in-memory lab session. */
export interface VeLabCreateSessionRequest {
  readonly role?: VeLabWorkflowRole
  readonly sliceId?: string
  readonly startNodeId?: string
  readonly seed?: number
}

/** Normalized Host VE Lab state for one in-memory experiment session. */
export interface VeLabStatePayload {
  readonly sessionId: string
  readonly role: VeLabWorkflowRole
  readonly sliceId: string
  readonly currentNodeId: string
  readonly currentStage: string
  readonly round: number
  readonly reworkBatch: number
  readonly activeHalt: string | null
  readonly verdict: VeLabVerdict
  readonly paused: boolean
  readonly stepBudget: number
  readonly seed: number
  readonly faults: VeLabFaultConfig
  readonly missingChecks: readonly string[]
  readonly availableSlices: readonly VeLabSliceOption[]
  readonly subagents: readonly VeLabSubagentEntry[]
  readonly manualQueue: readonly VeLabManualToolCallOverride[]
  readonly findings: readonly VeLabDiagnosticFinding[]
  readonly eventCount: number
  readonly pendingIntent: boolean
  readonly diagnosticsJson: string
}

/** Read lifecycle phase of the VE Lab standalone page snapshot. */
export type VeLabSnapshotStatus = 'idle' | 'loading' | 'ready' | 'error'

/** Observable snapshot exposed to `VeLabPage` and `VeLabPanel`. */
export interface VeLabSnapshot {
  readonly status: VeLabSnapshotStatus
  readonly rootSessionId: SessionId | undefined
  readonly activeTargetSessionId: SessionId | undefined
  /** Retained exclusively for framework `<SessionProvider session={...}>` binding. */
  readonly activeReference: SessionReference | undefined
  readonly state: VeLabStatePayload | undefined
  readonly error: string | undefined
  readonly pendingAction: boolean
}

/** Mutable configuration patch sent to `POST _ve_lab/config`. */
export interface VeLabConfigPatch {
  readonly faults?: Partial<VeLabFaultConfig>
  readonly paused?: boolean
  readonly step?: boolean
  readonly stepBudget?: number
  readonly seed?: number
}

/** Ordered workflow roles offered in the VE Lab role switcher. */
export const VE_LAB_ROLES: readonly VeLabWorkflowRole[] = [
  'foreman',
  'audit-lead',
  'impl-lead',
]

/** Built-in VE Lab tool names offered in the manual act-as-model composer. */
export const VE_LAB_MANUAL_TOOLS = [
  've_submit_review',
  've_advance_stage',
  've_run_verification',
  've_record_attempt',
  've_get_workflow_guide',
  'subagent',
  'subagent_fork',
] as const

/** Ordered fault keys displayed in the Fault Injection section. */
export const VE_LAB_FAULT_KEYS: readonly VeLabFaultKey[] = [
  'skip_review_before_advance',
  'disable_gate',
  'strip_reminder',
  'interrupt_pending_intent',
  'subagent_leak',
]

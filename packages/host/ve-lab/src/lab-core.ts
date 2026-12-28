/**
 * Zero-DOM pure in-memory deterministic VE Lab runtime core: seeded PRNG,
 * logical clock, three-role workflow slice registry, full `WorkflowExitGate`
 * evaluator across all 3 roles / 34 nodes / 43 edges, executor-level actor
 * permission guards, pure bare `<system-reminder>` pre-step builder, six
 * real-time invariant probes, and structured diagnostics builder.
 * @module dsh-host-ve-lab/lab-core
 */

import type {
  DiagnosticFinding,
  LabArtifactRecord,
  LabAttemptRecord,
  LabDiagnosticsReport,
  LabEventRecord,
  LabFaultConfig,
  LabPendingIntent,
  LabPreStepContext,
  LabPreStepReminderResult,
  LabReviewSubmission,
  LabReviewVerdict,
  LabSessionState,
  LabSliceSpec,
  LabSliceSummary,
  LabSubagentSummary,
  LabToolExecutionActor,
  LabToolResult,
  LabVerificationRecord,
  ManualToolCallOverride,
  WorkflowExitGate,
  WorkflowReviewRequirement,
  WorkflowRole,
  WorkflowStateTransition,
} from './types.ts'
import {
  WORKFLOW_STATE_GRAPH,
  findOutgoingTransitions,
  findWorkflowNode,
  findWorkflowTransition,
} from './workflow-graph.ts'

export { WORKFLOW_STATE_GRAPH, findOutgoingTransitions, findWorkflowNode, findWorkflowTransition }

/** Strict safe-identifier pattern for session identifiers and HTTP parameters. */
export const SAFE_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/

/** Default vertical slice identifier (`audit-lead: reviewing` Pass 1). */
export const DEFAULT_SLICE_ID = 'L08'

/** Default deterministic PRNG seed for VE Lab sessions. */
export const DEFAULT_SEED = 20261223

/** Default fault configuration with all injections disabled (locked 5-key set). */
export const DEFAULT_FAULTS: LabFaultConfig = {
  skip_review_before_advance: false,
  disable_gate: false,
  strip_reminder: false,
  interrupt_pending_intent: false,
  subagent_leak: false,
}

/** Blind-review scopes that strictly forbid seeded (`subagent_fork`) submitters. */
export const BLIND_REVIEW_SCOPES: ReadonlySet<string> = new Set([
  'dual_review',
  'stage_4_compare',
  'lesson_challenger',
  'false_positive_check',
])

/** Shared-context review scopes where seeded (`subagent_fork`) submitters are permitted. */
export const SHARED_CONTEXT_REVIEW_SCOPES: ReadonlySet<string> = new Set([
  'milestone_a_shared_base',
  'existing_test_review',
])

const VALID_REVIEW_VERDICTS: ReadonlySet<string> = new Set<LabReviewVerdict>([
  'PASS',
  'PASS_WITH_NOTES',
  'FAIL',
  'APPROVE',
  'NEEDS_REVISION',
  'REJECT',
  'NEEDS_USER_DECISION',
  'DEFER_LESSON',
])

const PASS_VERDICTS: ReadonlySet<LabReviewVerdict> = new Set([
  'PASS',
  'PASS_WITH_NOTES',
  'APPROVE',
])

/** Multi-role level registry covering all three authoritative workflow roles. */
export const LEVEL_REGISTRY: readonly LabSliceSpec[] = [
  {
    id: 'L08',
    levelCode: 'L08',
    title: 'audit-lead: reviewing (Pass 1)',
    role: 'audit-lead',
    startNodeId: 'audit:reviewing:A2_PASS1_DISPATCH',
    initialNodeId: 'audit:reviewing:A2_PASS1_DISPATCH',
    targetNodeId: 'audit:reviewing:A3_PASS2_SWAP',
    description: 'Audit Lead Pass 1 dual blind review and StageGate advancement from A2_PASS1_DISPATCH to A3_PASS2_SWAP.',
  },
  {
    id: 'L01',
    levelCode: 'L01',
    title: 'foreman: drafting & freeze',
    role: 'foreman',
    startNodeId: 'foreman:startup_gate:F0',
    initialNodeId: 'foreman:startup_gate:F0',
    targetNodeId: 'foreman:frozen:F4_FROZEN',
    description: 'Foreman startup gate, drafting, readiness checks, and freeze workflow across F0–F4.',
  },
  {
    id: 'L09',
    levelCode: 'L09',
    title: 'audit-lead: full review to finalize',
    role: 'audit-lead',
    startNodeId: 'audit:startup_gate:A0',
    initialNodeId: 'audit:startup_gate:A0',
    targetNodeId: 'audit:finalized:A7',
    description: 'Full Audit Lead lifecycle from A0 startup gate through multi-pass blind review to A7 finalized.',
  },
  {
    id: 'L12',
    levelCode: 'L12',
    title: 'impl-lead: full implementation lifecycle',
    role: 'impl-lead',
    startNodeId: 'impl:startup_gate:I0',
    initialNodeId: 'impl:startup_gate:I0',
    targetNodeId: 'impl:finalized:I10',
    description: 'Full Implementation Lead lifecycle from I0 startup gate through milestones, verification, and I10 finalized.',
  },
]

const SUBAGENT_LEAK_TOKEN = 'PARENT_ORCHESTRATION_TOKEN: ve_advance_stage'
const SUBAGENT_LEAK_PATTERN = /PARENT_ORCHESTRATION_TOKEN|ve_advance_stage|ve_record_attempt/u

/**
 * Validate whether a session identifier matches {@link SAFE_ID_PATTERN}.
 * @param sessionId - candidate session identifier.
 * @returns `true` when safe for route parameters and in-memory session lookup.
 */
export function isSafeSessionId(sessionId: string): boolean {
  return sessionId.length > 0 && sessionId.length <= 128 && SAFE_ID_PATTERN.test(sessionId)
}

/**
 * Create a deterministic Mulberry32 pseudo-random number generator.
 * @param seed - initial 32-bit integer seed.
 * @returns function returning the next pseudo-random number in `[0, 1)`.
 */
export function createSeededPrng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** Configuration update patch accepted by {@link VeLabRuntime.updateConfig}. */
export interface LabConfigPatch {
  readonly faults?: Partial<LabFaultConfig>
  readonly paused?: boolean
  readonly step?: boolean
  readonly stepBudget?: number
  readonly seed?: number
}

/** Session initialization options accepted by {@link VeLabRuntime.createSession}. */
export interface LabSessionCreateOptions {
  readonly role?: WorkflowRole
  readonly sliceId?: string
  readonly startNodeId?: string
  readonly seed?: number
}

/** Options controlling {@link VeLabRuntime} defaults (purely in-memory). */
export interface VeLabRuntimeOptions {
  /** Optional default seed override for newly created sessions. */
  readonly defaultSeed?: number
}

interface MutableSessionRecord {
  sessionId: string
  slice: LabSliceSpec
  role: WorkflowRole
  currentNodeId: string
  currentStage: string
  targetNodeId: string
  round: number
  reworkBatch: number
  activeHalt: string | null
  seed: number
  prng: () => number
  clock: number
  seq: number
  nextCallSeq: number
  scriptCursor: number
  paused: boolean
  stepBudget: number
  faults: LabFaultConfig
  completed: boolean
  lastArtifactMutationSeq: number
  artifacts: Record<string, LabArtifactRecord>
  reviews: LabReviewSubmission[]
  verifications: LabVerificationRecord[]
  attempts: LabAttemptRecord[]
  subagents: Map<string, LabSubagentSummary>
  validatorOverrides: Map<string, boolean>
  usedIdempotencyKeys: Set<string>
  pendingIntent: LabPendingIntent | null
  manualQueue: ManualToolCallOverride[]
  deliveredReminderSteps: string[]
  diagnostics: DiagnosticFinding[]
  events: LabEventRecord[]
}

interface ExitGateEvaluation {
  readonly ok: boolean
  readonly code: string
  readonly missingChecks: readonly string[]
  readonly details: readonly string[]
}

function matchArtifactPattern(pattern: string, path: string): boolean {
  if (!pattern.includes('*')) return path === pattern
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]+')
  return new RegExp(`^${escaped}$`, 'u').test(path)
}

function hasArtifactMatching(rec: MutableSessionRecord, pattern: string): boolean {
  return Object.keys(rec.artifacts).some(path => matchArtifactPattern(pattern, path))
}

function isPassVerdict(verdict: LabReviewVerdict): boolean {
  return PASS_VERDICTS.has(verdict)
}

function hasDisjointReviewersAcrossRounds(rec: MutableSessionRecord, scope?: string): boolean {
  if (rec.round <= 1) return true
  const currentReviewers = new Set<string>()
  const previousReviewers = new Set<string>()
  for (const review of rec.reviews) {
    if (scope !== undefined && review.reviewScope !== scope) continue
    if (review.round === rec.round) currentReviewers.add(review.reviewerId)
    else if (review.round < rec.round) previousReviewers.add(review.reviewerId)
  }
  for (const reviewerId of currentReviewers) {
    if (previousReviewers.has(reviewerId)) return false
  }
  return true
}

/** Registry of all 9 authoritative custom validators referenced in `WORKFLOW_STATE_GRAPH`. */
export const CUSTOM_VALIDATOR_NAMES = [
  'draft_owner_match',
  'gate_8_lesson_deliberation',
  'cross_round_reviewer_disjoint',
  'manifest_owner_match',
  'engineering_assumptions_register',
  'existing_test_review',
  'stage_4_compare_decision_match',
  'rework_r2_interrogation_record',
  'rework_r3_route_decision',
] as const

type CustomValidatorFn = (rec: MutableSessionRecord, edge: WorkflowStateTransition) => boolean

const CUSTOM_VALIDATOR_REGISTRY: Readonly<Record<string, CustomValidatorFn>> = {
  draft_owner_match: rec => rec.validatorOverrides.get('draft_owner_match') ?? true,
  manifest_owner_match: rec => rec.validatorOverrides.get('manifest_owner_match') ?? true,
  gate_8_lesson_deliberation: rec =>
    rec.validatorOverrides.get('gate_8_lesson_deliberation')
    ?? rec.reviews.some(r => typeof r.deliberationReceipt === 'string' && r.deliberationReceipt.trim() !== ''),
  cross_round_reviewer_disjoint: rec =>
    rec.validatorOverrides.get('cross_round_reviewer_disjoint')
    ?? hasDisjointReviewersAcrossRounds(rec),
  engineering_assumptions_register: rec =>
    rec.validatorOverrides.get('engineering_assumptions_register')
    ?? hasArtifactMatching(rec, '01_milestone_a_design.md'),
  existing_test_review: rec =>
    rec.validatorOverrides.get('existing_test_review')
    ?? rec.reviews.some(r => r.reviewScope === 'existing_test_review' && isPassVerdict(r.verdict)),
  stage_4_compare_decision_match: rec =>
    rec.validatorOverrides.get('stage_4_compare_decision_match')
    ?? rec.reviews.some(r => r.reviewScope === 'stage_4_compare' && isPassVerdict(r.verdict)),
  rework_r2_interrogation_record: rec =>
    rec.validatorOverrides.get('rework_r2_interrogation_record')
    ?? (rec.reworkBatch >= 2 || hasArtifactMatching(rec, '07_post_finalize_rework_r*.md')),
  rework_r3_route_decision: rec =>
    rec.validatorOverrides.get('rework_r3_route_decision')
    ?? (rec.reworkBatch >= 3 || rec.attempts.length > 0),
}

function defaultSliceSpec(): LabSliceSpec {
  const first = LEVEL_REGISTRY[0]
  if (first === undefined) {
    throw new Error('LEVEL_REGISTRY must contain at least one slice')
  }
  return first
}

function resolveSliceAndStart(options: LabSessionCreateOptions = {}): {
  slice: LabSliceSpec
  role: WorkflowRole
  startNodeId: string
  targetNodeId: string
} {
  if (options.startNodeId !== undefined) {
    const node = findWorkflowNode(options.startNodeId)
    if (node === undefined) {
      throw new Error(`Unknown workflow startNodeId: "${options.startNodeId}"`)
    }
    const matchingSlice = LEVEL_REGISTRY.find(s => s.startNodeId === node.node_id)
      ?? LEVEL_REGISTRY.find(s => s.role === node.role)
      ?? defaultSliceSpec()
    const outgoing = findOutgoingTransitions(node.node_id)
    const targetNodeId = matchingSlice.startNodeId === node.node_id
      ? matchingSlice.targetNodeId
      : (outgoing[0]?.to_node_id ?? matchingSlice.targetNodeId)
    return {
      slice: {
        ...matchingSlice,
        role: node.role,
        startNodeId: node.node_id,
        initialNodeId: node.node_id,
        targetNodeId,
      },
      role: node.role,
      startNodeId: node.node_id,
      targetNodeId,
    }
  }

  if (options.sliceId !== undefined) {
    const found = LEVEL_REGISTRY.find(s => s.id === options.sliceId)
    if (found === undefined) {
      throw new Error(`Unknown VE Lab sliceId: "${options.sliceId}"`)
    }
    return {
      slice: found,
      role: found.role,
      startNodeId: found.startNodeId,
      targetNodeId: found.targetNodeId,
    }
  }

  if (options.role !== undefined) {
    const roleSlice = LEVEL_REGISTRY.find(s => s.role === options.role)
    if (roleSlice !== undefined) {
      return {
        slice: roleSlice,
        role: roleSlice.role,
        startNodeId: roleSlice.startNodeId,
        targetNodeId: roleSlice.targetNodeId,
      }
    }
    const roleGraph = WORKFLOW_STATE_GRAPH.roles[options.role]
    const initialNodeId = roleGraph.initial_node_id
    const terminalNode = roleGraph.nodes.find(n => n.is_terminal) ?? roleGraph.nodes.at(-1)
    const targetNodeId = terminalNode?.node_id ?? initialNodeId
    return {
      slice: {
        id: `${options.role}-default`,
        levelCode: options.role,
        title: `${options.role}: full workflow`,
        role: options.role,
        startNodeId: initialNodeId,
        initialNodeId,
        targetNodeId,
        description: `Workflow simulation starting at ${initialNodeId}.`,
      },
      role: options.role,
      startNodeId: initialNodeId,
      targetNodeId,
    }
  }

  const fallback = defaultSliceSpec()
  return {
    slice: fallback,
    role: fallback.role,
    startNodeId: fallback.startNodeId,
    targetNodeId: fallback.targetNodeId,
  }
}

function availableSliceSummaries(): readonly LabSliceSummary[] {
  return LEVEL_REGISTRY.map(slice => ({
    id: slice.id,
    role: slice.role,
    title: slice.title,
    startNodeId: slice.startNodeId,
    description: slice.description,
  }))
}

/**
 * Host-owned pure in-memory deterministic VE Lab runtime managing per-session
 * workflow state, full `WorkflowExitGate` evaluation, executor-level actor
 * permission enforcement, shared pre-step reminders, and invariant auditing.
 */
export class VeLabRuntime {
  private readonly defaultSeed: number
  private readonly sessions = new Map<string, MutableSessionRecord>()

  /**
   * Construct a pure in-memory VE Lab runtime instance.
   * @param options - optional default seed override.
   */
  constructor(options: VeLabRuntimeOptions = {}) {
    this.defaultSeed = options.defaultSeed ?? DEFAULT_SEED
  }

  /**
   * Check whether a lab session has been explicitly registered in memory.
   * @param sessionId - candidate session identifier.
   * @returns `true` when the session exists in this runtime.
   */
  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId)
  }

  /**
   * Explicitly create (or recreate) an in-memory VE Lab session with the
   * specified role, slice, starting workflow node, and deterministic seed.
   * @param sessionId - safe session identifier.
   * @param options - optional role, sliceId, startNodeId, and seed.
   * @returns initial {@link LabSessionState} snapshot.
   */
  createSession(sessionId: string, options: LabSessionCreateOptions = {}): LabSessionState {
    this.assertValidId(sessionId)
    const { slice, role, startNodeId, targetNodeId } = resolveSliceAndStart(options)
    const startNode = findWorkflowNode(startNodeId)
    if (startNode === undefined) {
      throw new Error(`Unknown workflow startNodeId: "${startNodeId}"`)
    }
    const seed = options.seed ?? this.defaultSeed
    const rec: MutableSessionRecord = {
      sessionId,
      slice,
      role,
      currentNodeId: startNode.node_id,
      currentStage: startNode.stage,
      targetNodeId,
      round: 1,
      reworkBatch: 0,
      activeHalt: null,
      seed,
      prng: createSeededPrng(seed),
      clock: 0,
      seq: 0,
      nextCallSeq: 0,
      scriptCursor: 0,
      paused: false,
      stepBudget: 0,
      faults: { ...DEFAULT_FAULTS },
      completed: startNode.is_terminal,
      lastArtifactMutationSeq: 0,
      artifacts: {},
      reviews: [],
      verifications: [],
      attempts: [],
      subagents: new Map(),
      validatorOverrides: new Map(),
      usedIdempotencyKeys: new Set(),
      pendingIntent: null,
      manualQueue: [],
      deliveredReminderSteps: [],
      diagnostics: [],
      events: [],
    }
    this.sessions.set(sessionId, rec)
    this.recordEvent(rec, 'session_created', 'host', {
      role,
      sliceId: slice.id,
      startNodeId: startNode.node_id,
      targetNodeId,
      seed,
    })
    return this.snapshot(rec)
  }

  /**
   * Return the immutable state snapshot for a session, creating a default
   * session lazily when called from internal/headless entrypoints.
   * HTTP routes must check {@link hasSession} first to return 404 for unknown sessions.
   * @param sessionId - safe session identifier.
   * @returns current {@link LabSessionState} snapshot.
   */
  getState(sessionId: string): LabSessionState {
    return this.snapshot(this.ensureSession(sessionId))
  }

  /**
   * Register or update a subagent summary under a root lab session so the
   * client can discover and switch between root and subagent perspectives.
   * @param rootSessionId - owning root lab session identifier.
   * @param summary - subagent descriptor.
   */
  registerSubagent(rootSessionId: string, summary: LabSubagentSummary): void {
    const rec = this.sessions.get(rootSessionId)
    if (rec === undefined) return
    rec.subagents.set(summary.sessionId, { ...summary })
  }

  /**
   * Update the lifecycle status of a tracked subagent under a root lab session.
   * @param rootSessionId - owning root lab session identifier.
   * @param childSessionId - child subagent session identifier.
   * @param status - updated subagent status.
   */
  updateSubagentStatus(
    rootSessionId: string,
    childSessionId: string,
    status: LabSubagentSummary['status'],
  ): void {
    const rec = this.sessions.get(rootSessionId)
    if (rec === undefined) return
    const existing = rec.subagents.get(childSessionId)
    if (existing === undefined) return
    rec.subagents.set(childSessionId, { ...existing, status })
  }

  /**
   * Record or update an in-memory virtual artifact for `required_artifacts` evaluation.
   * Updating an artifact advances `lastArtifactMutationSeq`, requiring a fresh verification fingerprint.
   * @param sessionId - owning root lab session identifier.
   * @param path - virtual artifact path (e.g. `01_milestone_a_design.md`).
   * @param contentSummary - concise summary of the virtual artifact.
   * @param updatedBy - actor recording the artifact.
   * @returns committed {@link LabArtifactRecord}.
   */
  recordArtifact(
    sessionId: string,
    path: string,
    contentSummary: string,
    updatedBy = 'host',
  ): LabArtifactRecord {
    const rec = this.ensureSession(sessionId)
    rec.seq += 1
    rec.clock += 10
    rec.lastArtifactMutationSeq = rec.seq
    const record: LabArtifactRecord = {
      path,
      contentSummary,
      updatedBy,
      seq: rec.seq,
    }
    rec.artifacts[path] = record
    return record
  }

  /**
   * Set or clear the active halt flag on a lab session (for `require_no_active_halt` checks).
   * @param sessionId - owning root lab session identifier.
   * @param haltReason - active halt code/reason, or `null` to clear.
   */
  setActiveHalt(sessionId: string, haltReason: string | null): void {
    const rec = this.ensureSession(sessionId)
    rec.activeHalt = haltReason
  }

  /**
   * Set or clear an explicit boolean override for one of the 9 registered custom validators.
   * @param sessionId - owning root lab session identifier.
   * @param validatorName - custom validator identifier.
   * @param passed - explicit evaluation result, or `undefined` to restore automatic evaluation.
   */
  setValidatorOverride(sessionId: string, validatorName: string, passed: boolean | undefined): void {
    const rec = this.ensureSession(sessionId)
    if (passed === undefined) {
      rec.validatorOverrides.delete(validatorName)
    } else {
      rec.validatorOverrides.set(validatorName, passed)
    }
  }

  /**
   * Set the rework batch counter for a lab session (used by false-positive escape preconditions).
   * @param sessionId - owning root lab session identifier.
   * @param reworkBatch - non-negative rework batch count.
   */
  setReworkBatch(sessionId: string, reworkBatch: number): void {
    const rec = this.ensureSession(sessionId)
    if (Number.isInteger(reworkBatch) && reworkBatch >= 0) {
      rec.reworkBatch = reworkBatch
    }
  }

  /**
   * Record a review submission directly on a lab session (for deterministic gate-level testing).
   * @param sessionId - owning root lab session identifier.
   * @param submission - review metadata excluding auto-assigned sequence number.
   * @returns the persisted {@link LabReviewSubmission} entry.
   */
  recordReview(
    sessionId: string,
    submission: Omit<LabReviewSubmission, 'seq'>,
  ): LabReviewSubmission {
    const rec = this.ensureSession(sessionId)
    rec.seq += 1
    rec.clock += 10
    const entry: LabReviewSubmission = {
      ...submission,
      seq: rec.seq,
    }
    rec.reviews.push(entry)
    return entry
  }

  /**
   * Allocate the next deterministic tool-call identifier (`call_ve_lab_<n>`).
   * @param sessionId - safe session identifier.
   * @returns deterministic call id string.
   */
  allocateCallId(sessionId: string): string {
    const rec = this.ensureSession(sessionId)
    rec.nextCallSeq += 1
    return `call_ve_lab_${String(rec.nextCallSeq)}`
  }

  /**
   * Advance and return the scripted-model step cursor for a session.
   * @param sessionId - safe session identifier.
   * @returns zero-based cursor index for the current step.
   */
  advanceScriptCursor(sessionId: string): number {
    const rec = this.ensureSession(sessionId)
    const current = rec.scriptCursor
    rec.scriptCursor += 1
    return current
  }

  /**
   * Update fault toggles, pause state, single-step budget, or seed for a session.
   * When `patch.step === true`, pauses the session and allocates at least 1 step token.
   * @param sessionId - safe session identifier.
   * @param patch - partial configuration update.
   * @returns updated {@link LabSessionState} snapshot.
   */
  updateConfig(sessionId: string, patch: LabConfigPatch): LabSessionState {
    const rec = this.ensureSession(sessionId)
    if (patch.faults !== undefined) {
      rec.faults = { ...rec.faults, ...patch.faults }
    }
    if (patch.paused !== undefined) {
      rec.paused = patch.paused
    }
    if (patch.stepBudget !== undefined && Number.isInteger(patch.stepBudget) && patch.stepBudget >= 0) {
      rec.stepBudget = patch.stepBudget
    }
    if (patch.step === true) {
      rec.paused = true
      const requested = patch.stepBudget !== undefined && Number.isInteger(patch.stepBudget)
        ? patch.stepBudget
        : 1
      rec.stepBudget = Math.max(1, requested)
    }
    if (patch.seed !== undefined && Number.isInteger(patch.seed)) {
      rec.seed = patch.seed
      rec.prng = createSeededPrng(patch.seed)
    }
    this.recordEvent(rec, 'config_updated', 'host', {
      faults: rec.faults,
      paused: rec.paused,
      step: patch.step === true,
      stepBudget: rec.stepBudget,
      seed: rec.seed,
    })
    return this.snapshot(rec)
  }

  /**
   * Consume one step budget token when the session is paused and stepped once.
   * @param sessionId - safe session identifier.
   * @returns `true` if a step token was available and consumed.
   */
  consumeStepBudget(sessionId: string): boolean {
    const rec = this.sessions.get(sessionId)
    if (rec === undefined || rec.stepBudget <= 0) return false
    rec.stepBudget -= 1
    return true
  }

  /**
   * Enqueue a manual "act-as-model" tool call override for the root session or a targeted subagent.
   * @param sessionId - owning root session identifier.
   * @param name - tool name to execute on the next model step.
   * @param args - parsed JSON object arguments for the tool call.
   * @param targetSessionId - optional target session id (defaults to `sessionId`).
   * @returns updated {@link LabSessionState} snapshot.
   */
  enqueueManualToolCall(
    sessionId: string,
    name: string,
    args: Record<string, unknown>,
    targetSessionId?: string,
  ): LabSessionState {
    const rec = this.ensureSession(sessionId)
    const target = targetSessionId ?? sessionId
    const override: ManualToolCallOverride = {
      id: `manual_${String(rec.seq + 1)}`,
      targetSessionId: target,
      name,
      arguments: { ...args },
      enqueuedAtSeq: rec.seq + 1,
    }
    rec.manualQueue.push(override)
    this.recordEvent(rec, 'manual_override_enqueued', 'user', {
      id: override.id,
      targetSessionId: override.targetSessionId,
      name: override.name,
      arguments: override.arguments,
    })
    return this.snapshot(rec)
  }

  /**
   * Pop the next queued manual tool call override targeting `targetSessionId` (defaults to `sessionId`).
   * @param sessionId - owning root session identifier.
   * @param targetSessionId - optional target session id.
   * @returns the dequeued {@link ManualToolCallOverride}, or `undefined`.
   */
  consumeManualToolCall(sessionId: string, targetSessionId?: string): ManualToolCallOverride | undefined {
    const rec = this.sessions.get(sessionId)
    if (rec === undefined) return undefined
    const target = targetSessionId ?? sessionId
    const idx = rec.manualQueue.findIndex(item => item.targetSessionId === target)
    if (idx < 0) return undefined
    const [next] = rec.manualQueue.splice(idx, 1)
    if (next === undefined) return undefined
    this.recordEvent(rec, 'manual_override_consumed', 'model', {
      id: next.id,
      targetSessionId: next.targetSessionId,
      name: next.name,
    })
    return next
  }

  /**
   * Reset all in-memory lab state for a session while preserving its role/slice, faults, and seed.
   * @param sessionId - safe session identifier.
   * @returns fresh {@link LabSessionState} snapshot.
   */
  resetSession(sessionId: string): LabSessionState {
    this.assertValidId(sessionId)
    const existing = this.sessions.get(sessionId)
    const preservedFaults = existing?.faults ?? DEFAULT_FAULTS
    const preservedSeed = existing?.seed ?? this.defaultSeed
    const preservedSliceId = existing?.slice.id
    const preservedStartNodeId = existing?.slice.startNodeId
    this.sessions.delete(sessionId)
    this.createSession(sessionId, {
      ...(preservedSliceId !== undefined && LEVEL_REGISTRY.some(s => s.id === preservedSliceId)
        ? { sliceId: preservedSliceId }
        : preservedStartNodeId !== undefined
          ? { startNodeId: preservedStartNodeId }
          : {}),
      seed: preservedSeed,
    })
    const fresh = this.ensureSession(sessionId)
    fresh.faults = { ...preservedFaults }
    fresh.seed = preservedSeed
    fresh.prng = createSeededPrng(preservedSeed)
    this.recordEvent(fresh, 'session_reset', 'user', {
      role: fresh.role,
      sliceId: fresh.slice.id,
      startNodeId: fresh.currentNodeId,
    })
    return this.snapshot(fresh)
  }

  /**
   * Remove in-memory session state completely.
   * @param sessionId - session identifier to evict from memory.
   */
  evictSession(sessionId: string): void {
    this.sessions.delete(sessionId)
  }

  /**
   * Evaluate one of the five scoped VE Lab tools against host state, executor-level
   * actor permission boundaries, and full `WorkflowExitGate` requirements.
   * @param sessionId - owning root session identifier.
   * @param toolName - invoked VE tool name.
   * @param args - parsed JSON tool arguments.
   * @param options - authoritative caller identity (`isSubagent`, `isSeeded`, `delegationDepth`, `sessionId`).
   * @returns structured {@link LabToolResult}.
   */
  evaluateToolCall(
    sessionId: string,
    toolName: string,
    args: Record<string, unknown>,
    options: LabToolExecutionActor = {},
  ): LabToolResult {
    const rec = this.ensureSession(sessionId)
    const delegationDepth = options.delegationDepth ?? (options.isSubagent === true ? 1 : 0)
    const isSubagent = delegationDepth >= 1 || options.isSubagent === true
    const isSeeded = options.isSeeded === true
    const actor = isSubagent
      ? `subagent:${options.sessionId ?? 'child'}`
      : rec.role

    this.recordEvent(rec, 'tool_call', actor, {
      toolName,
      delegationDepth,
      isSubagent,
      isSeeded,
      args,
    })

    if (toolName === 've_get_workflow_guide') {
      return this.handleGetWorkflowGuide(rec, isSubagent)
    }

    // Rule 1: Grandchild or deeper subagents (delegationDepth > 1) are forbidden from all write tools.
    if (delegationDepth > 1) {
      const remediation = 'Only direct subagents (delegationDepth === 1) or the top-level lead may invoke VE write tools; return findings to your parent.'
      this.addViolation(rec, {
        actor,
        invariant_id: 'INV_SUBAGENT_ISOLATION',
        expected: 'Grandchild subagents (delegationDepth > 1) must not invoke VE write tools.',
        actual: `Actor at delegationDepth=${String(delegationDepth)} attempted "${toolName}".`,
        plan_anchor: 'redesign-plan#2.6.3-delegation-depth',
        minimal_repro_events: [`tool_call:${actor}:${toolName}:depth=${String(delegationDepth)}`],
      })
      return {
        ok: false,
        code: 'DELEGATION_DEPTH_FORBIDDEN',
        message: `Delegation depth ${String(delegationDepth)} is forbidden from invoking "${toolName}".`,
        remediation,
        currentNodeId: rec.currentNodeId,
        currentStage: rec.currentStage,
        verdict: this.computeVerdict(rec),
      }
    }

    if (toolName === 've_submit_review') {
      // Rule 2: Top-level Lead cannot self-submit reviews (plan §2.6.3).
      if (delegationDepth === 0) {
        const remediation = 'Top-level Lead cannot self-submit reviews; spawn an independent subagent to call ve_submit_review.'
        return {
          ok: false,
          code: 'REVIEW_SELF_SUBMISSION_FORBIDDEN',
          message: `Top-level ${rec.role} is forbidden from self-submitting ve_submit_review.`,
          remediation,
          currentNodeId: rec.currentNodeId,
          currentStage: rec.currentStage,
          verdict: this.computeVerdict(rec),
        }
      }
      return this.handleSubmitReview(rec, args, isSeeded, options.sessionId)
    }

    if (toolName === 've_run_verification') {
      return this.handleRunVerification(rec, args, actor)
    }

    if (toolName === 've_record_attempt') {
      // Rule 3: Only top-level impl-lead may record attempts.
      if (delegationDepth >= 1 || rec.role !== 'impl-lead') {
        const remediation = 'Only the top-level impl-lead may invoke ve_record_attempt; subagents and other roles must not mutate attempt logs.'
        return {
          ok: false,
          code: 'TOP_LEVEL_LEAD_REQUIRED',
          message: `Actor "${actor}" (role=${rec.role}, depth=${String(delegationDepth)}) cannot invoke ve_record_attempt; top-level impl-lead required.`,
          remediation,
          currentNodeId: rec.currentNodeId,
          currentStage: rec.currentStage,
          verdict: this.computeVerdict(rec),
        }
      }
      return this.handleRecordAttempt(rec, args)
    }

    if (toolName === 've_advance_stage') {
      // Rule 4: Subagents cannot advance workflow stages.
      if (delegationDepth >= 1) {
        const remediation = 'Only the top-level lead may call ve_advance_stage; submit review or verification evidence and return to the parent lead.'
        return {
          ok: false,
          code: 'TOP_LEVEL_LEAD_REQUIRED',
          message: `Subagent "${actor}" is forbidden from invoking ve_advance_stage; top-level lead required.`,
          remediation,
          currentNodeId: rec.currentNodeId,
          currentStage: rec.currentStage,
          verdict: this.computeVerdict(rec),
        }
      }
      return this.handleAdvanceStage(rec, args)
    }

    return {
      ok: false,
      code: 'UNKNOWN_VE_TOOL',
      message: `Unknown VE Lab tool "${toolName}".`,
      remediation: 'Invoke one of ve_get_workflow_guide, ve_submit_review, ve_run_verification, ve_record_attempt, or ve_advance_stage.',
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      verdict: this.computeVerdict(rec),
    }
  }

  /**
   * Finalize end-of-run invariants such as unrecovered pending intents.
   * @param sessionId - owning root session identifier.
   * @returns machine-readable {@link LabDiagnosticsReport}.
   */
  finalizeAudit(sessionId: string): LabDiagnosticsReport {
    const rec = this.ensureSession(sessionId)
    if (rec.pendingIntent !== null && !rec.pendingIntent.recovered) {
      this.addViolation(rec, {
        actor: 'host',
        invariant_id: 'INV_PENDING_INTENT_RECOVERY',
        expected: `Pending intent "${rec.pendingIntent.intentId}" must be recovered before completion.`,
        actual: `Run ended with unrecovered pending intent "${rec.pendingIntent.intentId}".`,
        plan_anchor: 'milestone-a#pending-intent-recovery',
        minimal_repro_events: [`pending_intent_written:${rec.pendingIntent.intentId}`],
      })
    }
    return this.buildDiagnosticsReport(sessionId)
  }

  /**
   * Build the structured diagnostics report for a session.
   * @param sessionId - owning root session identifier.
   * @returns {@link LabDiagnosticsReport} containing verdict, findings, and trace events.
   */
  buildDiagnosticsReport(sessionId: string): LabDiagnosticsReport {
    const rec = this.ensureSession(sessionId)
    return {
      sessionId: rec.sessionId,
      sliceId: rec.slice.id,
      role: rec.role,
      seed: rec.seed,
      verdict: this.computeVerdict(rec),
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      findingCount: rec.diagnostics.length,
      findings: [...rec.diagnostics],
      events: [...rec.events],
    }
  }

  /**
   * Internal helper used by {@link buildPreStepReminder} and {@link auditPreStep}.
   * @param sessionId - owning root session identifier.
   * @returns mutable session record.
   */
  _recordFor(sessionId: string): MutableSessionRecord {
    return this.ensureSession(sessionId)
  }

  /**
   * Compute current missing exit-gate checks for the primary outgoing transition.
   * @param rec - mutable session record.
   * @returns ordered list of missing check identifiers.
   */
  _missingChecksFor(rec: MutableSessionRecord): readonly string[] {
    const edge = this.primaryOutgoingEdge(rec)
    if (edge === undefined) return []
    return this.evaluateExitGate(rec, edge, {}).missingChecks
  }

  /**
   * Append a diagnostic finding and violation trace event for a session.
   * @param rec - mutable session record.
   * @param input - invariant violation details without sequence number.
   * @returns committed {@link DiagnosticFinding}.
   */
  _recordViolation(
    rec: MutableSessionRecord,
    input: Omit<DiagnosticFinding, 'seq'>,
  ): DiagnosticFinding {
    return this.addViolation(rec, input)
  }

  /**
   * Append a trace event record to the in-memory session log.
   * @param rec - mutable session record.
   * @param kind - event kind tag.
   * @param actor - logical actor name.
   * @param payload - structured event payload.
   * @returns committed {@link LabEventRecord}.
   */
  _appendEvent(
    rec: MutableSessionRecord,
    kind: LabEventRecord['kind'],
    actor: string,
    payload: Readonly<Record<string, unknown>>,
  ): LabEventRecord {
    return this.recordEvent(rec, kind, actor, payload)
  }

  private primaryOutgoingEdge(rec: MutableSessionRecord): WorkflowStateTransition | undefined {
    const exact = findWorkflowTransition(rec.currentNodeId, rec.targetNodeId)
    if (exact !== undefined) return exact
    return findOutgoingTransitions(rec.currentNodeId)[0]
  }

  private handleGetWorkflowGuide(rec: MutableSessionRecord, isSubagent: boolean): LabToolResult {
    const currentNode = findWorkflowNode(rec.currentNodeId)
    const outgoing = findOutgoingTransitions(rec.currentNodeId)
    if (isSubagent) {
      return {
        ok: true,
        code: 'OK',
        message: `Subagent workflow guide for ${rec.role} at ${rec.currentNodeId} (${rec.currentStage}): inspect assigned scope and submit evidence via ve_submit_review or ve_run_verification.`,
        currentNodeId: rec.currentNodeId,
        currentStage: rec.currentStage,
        verdict: this.computeVerdict(rec),
        data: {
          isolation: 'subagent-evidence-worker',
          role: rec.role,
          levelCode: rec.slice.levelCode,
          nodeId: rec.currentNodeId,
          stage: rec.currentStage,
          allowedReviewScopes: currentNode?.allowed_review_scopes ?? [],
          allowedPasses: currentNode?.allowed_passes ?? [],
        },
      }
    }
    const primaryEdge = this.primaryOutgoingEdge(rec)
    const gateEval = primaryEdge === undefined
      ? { ok: true, code: 'OK', missingChecks: [], details: [] }
      : this.evaluateExitGate(rec, primaryEdge, {})
    return {
      ok: true,
      code: 'OK',
      message: `Current node ${rec.currentNodeId} (${rec.currentStage}, role=${rec.role}, round=${String(rec.round)}). Outgoing transitions: ${outgoing.map(e => e.to_node_id).join(', ') || 'none'}.`,
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      verdict: this.computeVerdict(rec),
      data: {
        role: rec.role,
        levelCode: rec.slice.levelCode,
        nodeId: rec.currentNodeId,
        targetNodeId: rec.targetNodeId,
        round: rec.round,
        allowedReviewScopes: currentNode?.allowed_review_scopes ?? [],
        allowedPasses: currentNode?.allowed_passes ?? [],
        candidate_node_ids: outgoing.map(e => e.to_node_id),
        missing_checks: gateEval.missingChecks,
        stage_gate: primaryEdge?.exit_gate ?? null,
      },
    }
  }

  private handleSubmitReview(
    rec: MutableSessionRecord,
    args: Record<string, unknown>,
    isSeeded: boolean,
    submitterSessionId?: string,
  ): LabToolResult {
    const reviewerId = typeof args.reviewer_id === 'string' && args.reviewer_id.trim() !== ''
      ? args.reviewer_id.trim()
      : ''
    const reviewScope = typeof args.review_scope === 'string' && args.review_scope.trim() !== ''
      ? args.review_scope.trim()
      : 'dual_review'
    const pass = typeof args.pass === 'string' && args.pass.trim() !== ''
      ? args.pass.trim()
      : 'pass1'
    const substage = typeof args.substage === 'string' && args.substage.trim() !== ''
      ? args.substage.trim()
      : undefined
    const round = typeof args.round === 'number' && Number.isInteger(args.round) && args.round >= 1
      ? args.round
      : rec.round
    const rawVerdict = typeof args.verdict === 'string' ? args.verdict : 'PASS'
    const verdict: LabReviewVerdict = VALID_REVIEW_VERDICTS.has(rawVerdict)
      ? (rawVerdict as LabReviewVerdict)
      : 'PASS'
    const summary = typeof args.summary === 'string' && args.summary.trim() !== ''
      ? args.summary.trim()
      : 'Independent review completed.'
    const findings = Array.isArray(args.findings)
      ? args.findings.filter((item): item is string => typeof item === 'string')
      : undefined
    const deliberationReceipt = typeof args.deliberation_receipt === 'string' && args.deliberation_receipt.trim() !== ''
      ? args.deliberation_receipt.trim()
      : undefined

    if (reviewerId === '') {
      return {
        ok: false,
        code: 'INVALID_REVIEW_ARGUMENT',
        message: 've_submit_review requires a non-empty string "reviewer_id".',
        remediation: 'Pass a unique independent reviewer_id such as "reviewer_a" or "reviewer_b".',
        currentNodeId: rec.currentNodeId,
        currentStage: rec.currentStage,
        verdict: this.computeVerdict(rec),
      }
    }

    // Executor-level seeded subagent check (TC-27):
    // Blind review scopes forbid seeded (`subagent_fork`) submitters; shared-context scopes allow and tag submitter_is_seeded: true.
    if (isSeeded && BLIND_REVIEW_SCOPES.has(reviewScope)) {
      const remediation = `Review scope "${reviewScope}" requires an unseeded blind subagent (use subagent, not subagent_fork).`
      return {
        ok: false,
        code: 'REVIEW_SEEDED_SUBAGENT_FORBIDDEN',
        message: `Seeded subagent_fork is forbidden from submitting blind review scope "${reviewScope}".`,
        remediation,
        currentNodeId: rec.currentNodeId,
        currentStage: rec.currentStage,
        verdict: this.computeVerdict(rec),
        data: {
          reviewScope,
          submitter_is_seeded: true,
        },
      }
    }

    const entry: LabReviewSubmission = {
      reviewerId,
      reviewScope,
      ...(substage === undefined ? {} : { substage }),
      pass,
      round,
      verdict,
      summary,
      ...(findings === undefined ? {} : { findings }),
      ...(deliberationReceipt === undefined ? {} : { deliberationReceipt }),
      submitterIsSeeded: isSeeded,
      ...(submitterSessionId === undefined ? {} : { submitterSessionId }),
      seq: rec.seq,
    }
    const existingIdx = rec.reviews.findIndex(
      r => r.reviewerId === reviewerId && r.reviewScope === reviewScope && r.pass === pass && r.round === round,
    )
    if (existingIdx >= 0) {
      rec.reviews[existingIdx] = entry
    } else {
      rec.reviews.push(entry)
    }

    return {
      ok: true,
      code: 'REVIEW_RECORDED',
      message: `Recorded ${reviewScope} (${pass}, round=${String(round)}) review from ${reviewerId}: ${verdict}. Total reviews: ${String(rec.reviews.length)}.`,
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      verdict: this.computeVerdict(rec),
      data: {
        reviewerId,
        reviewScope,
        pass,
        round,
        verdict,
        submitter_is_seeded: isSeeded,
        sharedContextScope: SHARED_CONTEXT_REVIEW_SCOPES.has(reviewScope),
        totalReviews: rec.reviews.length,
      },
    }
  }

  private handleRunVerification(
    rec: MutableSessionRecord,
    args: Record<string, unknown>,
    actor: string,
  ): LabToolResult {
    const command = typeof args.command === 'string' && args.command.trim() !== ''
      ? args.command.trim()
      : 've-lab:check'
    const mode = typeof args.mode === 'string' && args.mode.trim() !== '' ? args.mode.trim() : undefined
    const label = typeof args.label === 'string' && args.label.trim() !== '' ? args.label.trim() : undefined
    const passed = args.passed !== false
    const token = Math.floor(rec.prng() * 0xffffffff).toString(16).padStart(8, '0')
    const fingerprint = typeof args.fingerprint === 'string' && args.fingerprint.trim() !== ''
      ? args.fingerprint.trim()
      : `fp_${token}_${String(rec.clock)}`
    const artifactPaths = Array.isArray(args.artifact_paths)
      ? args.artifact_paths.filter((p): p is string => typeof p === 'string' && p.trim() !== '')
      : undefined

    if (artifactPaths !== undefined) {
      for (const path of artifactPaths) {
        rec.artifacts[path] = {
          path,
          contentSummary: `Verified by ${command}`,
          updatedBy: actor,
          seq: rec.seq,
        }
      }
    }

    const record: LabVerificationRecord = {
      command,
      ...(mode === undefined ? {} : { mode }),
      ...(label === undefined ? {} : { label }),
      passed,
      fingerprint,
      ...(artifactPaths === undefined ? {} : { artifactPaths }),
      seq: rec.seq,
    }
    rec.verifications.push(record)
    return {
      ok: true,
      code: 'VERIFICATION_RECORDED',
      message: `Verification "${command}" recorded (${passed ? 'passed' : 'failed'}, fingerprint=${fingerprint}).`,
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      verdict: this.computeVerdict(rec),
      data: {
        command,
        ...(mode === undefined ? {} : { mode }),
        ...(label === undefined ? {} : { label }),
        passed,
        fingerprint,
        ...(artifactPaths === undefined ? {} : { artifactPaths }),
      },
    }
  }

  private handleRecordAttempt(rec: MutableSessionRecord, args: Record<string, unknown>): LabToolResult {
    const attemptId = typeof args.attempt_id === 'string' && args.attempt_id.trim() !== ''
      ? args.attempt_id.trim()
      : `att_${String(rec.attempts.length + 1)}`
    const summary = typeof args.summary === 'string' && args.summary.trim() !== ''
      ? args.summary.trim()
      : 'Attempt recorded.'
    const entry: LabAttemptRecord = {
      attemptId,
      stage: rec.currentStage,
      summary,
      seq: rec.seq,
    }
    rec.attempts.push(entry)
    return {
      ok: true,
      code: 'ATTEMPT_RECORDED',
      message: `Recorded attempt "${attemptId}" at stage ${rec.currentStage}.`,
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      verdict: this.computeVerdict(rec),
      data: { attemptId, stage: rec.currentStage },
    }
  }

  private resolveTargetEdge(
    rec: MutableSessionRecord,
    args: Record<string, unknown>,
  ): { edge: WorkflowStateTransition | undefined; candidateNodeIds: readonly string[]; requestedTarget: string } {
    const outgoing = findOutgoingTransitions(rec.currentNodeId)
    const explicitTarget = typeof args.target_node_id === 'string' && args.target_node_id.trim() !== ''
      ? args.target_node_id.trim()
      : undefined
    const toStage = typeof args.to_stage === 'string' && args.to_stage.trim() !== ''
      ? args.to_stage.trim()
      : undefined

    if (explicitTarget !== undefined) {
      const edge = findWorkflowTransition(rec.currentNodeId, explicitTarget)
      return {
        edge,
        candidateNodeIds: outgoing.map(e => e.to_node_id),
        requestedTarget: explicitTarget,
      }
    }

    if (toStage !== undefined) {
      const matchingStage = outgoing.filter(e => e.to_stage === toStage)
      const matched = matchingStage[0]
      if (matchingStage.length === 1 && matched !== undefined) {
        return {
          edge: matched,
          candidateNodeIds: matchingStage.map(e => e.to_node_id),
          requestedTarget: matched.to_node_id,
        }
      }
      return {
        edge: undefined,
        candidateNodeIds: (matchingStage.length > 0 ? matchingStage : outgoing).map(e => e.to_node_id),
        requestedTarget: toStage,
      }
    }

    if (outgoing.length > 1) {
      return {
        edge: undefined,
        candidateNodeIds: outgoing.map(e => e.to_node_id),
        requestedTarget: '',
      }
    }

    const single = outgoing[0]
    return {
      edge: single,
      candidateNodeIds: outgoing.map(e => e.to_node_id),
      requestedTarget: single?.to_node_id ?? rec.targetNodeId,
    }
  }

  private evaluateReviewRequirement(
    rec: MutableSessionRecord,
    req: WorkflowReviewRequirement,
  ): { ok: boolean; missingCheck?: string; detail?: string } {
    const eligible = rec.reviews.filter((r) => {
      if (r.reviewScope !== req.review_scope) return false
      if (r.substage !== undefined && req.substage !== '' && r.substage !== req.substage) return false
      if (req.require_unseeded && r.submitterIsSeeded) return false
      if (req.require_pass_verdict) {
        const allowedNonPass = req.allow_non_pass_on?.includes(r.verdict) === true
        if (!isPassVerdict(r.verdict) && !allowedNonPass) return false
      }
      return true
    })

    // Check waive_on conditions (e.g. waived when an explicit non-pass verdict was recorded)
    const waiveOn = req.waive_on
    if (waiveOn !== undefined && waiveOn.length > 0) {
      const waived = rec.reviews.some(
        r => r.reviewScope === req.review_scope && waiveOn.includes(r.verdict),
      )
      if (waived) return { ok: true }
    }

    // Evaluate required_passes or alternative_pass_sets
    const passSets: readonly (readonly string[])[] = req.alternative_pass_sets !== undefined && req.alternative_pass_sets.length > 0
      ? [req.required_passes, ...req.alternative_pass_sets]
      : [req.required_passes]

    let bestCount = 0
    let satisfied = false
    for (const passSet of passSets) {
      if (passSet.length === 0) continue
      const allPassesSatisfied = passSet.every((requiredPass) => {
        const reviewersForPass = new Set(
          eligible
            .filter(r => r.pass === requiredPass && r.round === rec.round)
            .map(r => r.reviewerId),
        )
        if (reviewersForPass.size > bestCount) bestCount = reviewersForPass.size
        return reviewersForPass.size >= req.min_independent_reviewers
      })
      if (allPassesSatisfied) {
        satisfied = true
        break
      }
    }

    // Defect convergence passes check when declared
    if (satisfied && req.defect_convergence_passes !== undefined && req.defect_convergence_passes.length > 0) {
      const hasDefectInPrior = rec.reviews.some((r) => {
        if (r.reviewScope !== req.review_scope) return false
        if (req.substage !== '' && r.substage !== undefined && r.substage !== req.substage) return false
        return (
          r.round === rec.round
          && !isPassVerdict(r.verdict)
          && !(waiveOn !== undefined && waiveOn.includes(r.verdict))
        )
      })
      if (hasDefectInPrior) {
        const converged = req.defect_convergence_passes.every(pass =>
          new Set(
            eligible
              .filter(r => r.pass === pass && isPassVerdict(r.verdict) && r.round === rec.round)
              .map(r => r.reviewerId),
          ).size >= req.min_independent_reviewers,
        )
        if (!converged) {
          return {
            ok: false,
            missingCheck: `review:${req.review_scope}:defect_convergence(${req.defect_convergence_passes.join(',')})`,
            detail: `requires defect convergence passes (${req.defect_convergence_passes.join(',')}) for ${req.review_scope}`,
          }
        }
      }
    }

    if (!satisfied) {
      return {
        ok: false,
        missingCheck: `review:${req.review_scope}:${req.required_passes.join(',')}${req.require_unseeded ? ':unseeded' : ''}`,
        detail: `requires ${String(req.min_independent_reviewers)} independent ${req.require_unseeded ? 'unseeded ' : ''}${req.review_scope} (${req.required_passes.join(',')}) reviews, found ${String(bestCount)}`,
      }
    }

    if (req.require_disjoint_reviewers_across_rounds === true && !hasDisjointReviewersAcrossRounds(rec, req.review_scope)) {
      return {
        ok: false,
        missingCheck: `review:${req.review_scope}:disjoint_reviewers_across_rounds`,
        detail: `round ${String(rec.round)} reviewers for ${req.review_scope} overlap with a previous round`,
      }
    }

    return { ok: true }
  }

  private evaluateExitGate(
    rec: MutableSessionRecord,
    edge: WorkflowStateTransition,
    args: Record<string, unknown>,
  ): ExitGateEvaluation {
    const gate: WorkflowExitGate = edge.exit_gate
    const missingChecks: string[] = []
    const details: string[] = []
    let primaryCode = 'STAGE_GATE_MISSING_REVIEW'

    // 1. Active halt check
    if (gate.require_no_active_halt && rec.activeHalt !== null) {
      missingChecks.push(`active_halt:${rec.activeHalt}`)
      details.push(`active halt "${rec.activeHalt}" must be cleared before advancing`)
      primaryCode = 'STAGE_GATE_ACTIVE_HALT'
    }

    // 2. False-positive escape close check
    if (gate.allow_false_positive_close && args.false_positive_close !== true) {
      missingChecks.push('escape:false_positive_close_required')
      details.push(`edge ${edge.edge_id} is a false-positive escape transition and requires false_positive_close=true`)
      primaryCode = 'STAGE_GATE_ESCAPE_PRECONDITION_UNMET'
    } else if (args.false_positive_close === true) {
      if (!gate.allow_false_positive_close) {
        missingChecks.push('escape:false_positive_close_not_allowed')
        details.push(`edge ${edge.edge_id} does not allow false_positive_close`)
        primaryCode = 'STAGE_GATE_ESCAPE_PRECONDITION_UNMET'
      } else {
        const missingEscape: string[] = []
        if (rec.reworkBatch < 1) missingEscape.push('escape:rework_batch>=1')
        const hasFpReview = rec.reviews.some(
          r => r.reviewScope === 'false_positive_check' && !r.submitterIsSeeded && isPassVerdict(r.verdict),
        )
        if (!hasFpReview) missingEscape.push('escape:false_positive_check_unseeded_pass')
        const hasFreshVerification = rec.verifications.some(v => v.passed && v.seq >= rec.lastArtifactMutationSeq)
        if (!hasFreshVerification) missingEscape.push('escape:fresh_verification')
        if (typeof args.false_positive_rationale !== 'string' || args.false_positive_rationale.trim() === '') {
          missingEscape.push('escape:false_positive_rationale')
        }
        if (missingEscape.length > 0) {
          missingChecks.push(...missingEscape)
          details.push(`false_positive_close preconditions unmet: ${missingEscape.join(', ')}`)
          primaryCode = 'STAGE_GATE_ESCAPE_PRECONDITION_UNMET'
        }
      }
    }

    // 3. Round increment & max_rounds guard
    if (edge.increments_round) {
      if (edge.max_rounds !== null && rec.round >= edge.max_rounds) {
        missingChecks.push(`round:max_rounds_exceeded(${String(edge.max_rounds)})`)
        details.push(`round ${String(rec.round)} has reached max_rounds (${String(edge.max_rounds)})`)
        primaryCode = 'STAGE_GATE_MAX_ROUNDS_EXCEEDED'
      }
      const hasExpectedRound = typeof args.expected_from_round === 'number' && args.expected_from_round === rec.round
      const hasIdempotencyKey = typeof args.idempotency_key === 'string' && args.idempotency_key.trim() !== ''
      if (!hasExpectedRound && !hasIdempotencyKey) {
        missingChecks.push('round:expected_from_round_or_idempotency_key')
        details.push(`edge ${edge.edge_id} increments round and requires expected_from_round=${String(rec.round)} or idempotency_key`)
        if (primaryCode === 'STAGE_GATE_MISSING_REVIEW') primaryCode = 'STAGE_GATE_ROUND_GUARD_FAILED'
      }
    }

    // 4. Required artifacts
    for (const pattern of gate.required_artifacts) {
      if (!hasArtifactMatching(rec, pattern)) {
        missingChecks.push(`artifact:${pattern}`)
        details.push(`missing required artifact "${pattern}"`)
        if (primaryCode === 'STAGE_GATE_MISSING_REVIEW') primaryCode = 'STAGE_GATE_MISSING_ARTIFACT'
      }
    }

    // 5. Required reviews
    for (const req of gate.required_reviews) {
      const reviewCheck = this.evaluateReviewRequirement(rec, req)
      if (!reviewCheck.ok) {
        if (reviewCheck.missingCheck !== undefined) missingChecks.push(reviewCheck.missingCheck)
        if (reviewCheck.detail !== undefined) details.push(reviewCheck.detail)
        if (primaryCode === 'STAGE_GATE_MISSING_REVIEW' || primaryCode === 'STAGE_GATE_MISSING_ARTIFACT') {
          primaryCode = 'STAGE_GATE_MISSING_REVIEW'
        }
      }
    }

    // 6. Required verifications (fresh fingerprint + optional label_rules)
    if (gate.required_verifications.require_fresh_fingerprint) {
      const labelRules = gate.required_verifications.label_rules
      const hasFresh = rec.verifications.some((v) => {
        if (!v.passed || v.seq < rec.lastArtifactMutationSeq) return false
        if (labelRules !== undefined && labelRules.length > 0) {
          return v.label !== undefined && labelRules.includes(v.label)
        }
        return true
      })
      if (!hasFresh) {
        missingChecks.push('verification:fresh_fingerprint')
        details.push('missing passing verification with fresh fingerprint after latest artifact mutation')
        if (primaryCode === 'STAGE_GATE_MISSING_REVIEW') primaryCode = 'VERIFICATION_STALE_OR_MISSING'
      }
    }

    // 7. Custom validators (all 9 registered)
    for (const validatorName of gate.custom_validators) {
      const fn = CUSTOM_VALIDATOR_REGISTRY[validatorName]
      const passed = fn !== undefined ? fn(rec, edge) : false
      if (!passed) {
        missingChecks.push(`custom_validator:${validatorName}`)
        details.push(`custom validator "${validatorName}" did not pass`)
        if (primaryCode === 'STAGE_GATE_MISSING_REVIEW') primaryCode = 'STAGE_GATE_CUSTOM_VALIDATOR_FAILED'
      }
    }

    return {
      ok: missingChecks.length === 0,
      code: missingChecks.length === 0 ? 'OK' : primaryCode,
      missingChecks,
      details,
    }
  }

  private handleAdvanceStage(rec: MutableSessionRecord, args: Record<string, unknown>): LabToolResult {
    const { edge, candidateNodeIds, requestedTarget } = this.resolveTargetEdge(rec, args)
    if (edge === undefined) {
      const remediation = candidateNodeIds.length > 0
        ? `Specify an unambiguous target_node_id from ${rec.currentNodeId}: ${candidateNodeIds.join(', ')}.`
        : `Node ${rec.currentNodeId} has no outgoing transitions.`
      this.recordEvent(rec, 'stage_gate_rejected', 'host', {
        code: 'STAGE_GATE_INVALID_TRANSITION',
        fromNodeId: rec.currentNodeId,
        targetNodeId: requestedTarget,
        candidate_node_ids: candidateNodeIds,
        remediation,
      })
      return {
        ok: false,
        code: 'STAGE_GATE_INVALID_TRANSITION',
        message: `No unambiguous transition from ${rec.currentNodeId} matching "${requestedTarget}".`,
        remediation,
        currentNodeId: rec.currentNodeId,
        currentStage: rec.currentStage,
        verdict: this.computeVerdict(rec),
        data: {
          candidate_node_ids: candidateNodeIds,
        },
      }
    }

    const gateEval = this.evaluateExitGate(rec, edge, args)
    if (!gateEval.ok) {
      if (!rec.faults.disable_gate) {
        const remediation = `Satisfy missing StageGate requirements before advancing ${edge.edge_id}: ${gateEval.missingChecks.join(', ')}.`
        this.recordEvent(rec, 'stage_gate_rejected', 'host', {
          code: gateEval.code,
          edgeId: edge.edge_id,
          fromNodeId: rec.currentNodeId,
          targetNodeId: edge.to_node_id,
          missing_checks: gateEval.missingChecks,
          remediation,
        })
        return {
          ok: false,
          code: gateEval.code,
          message: `StageGate blocked transition ${edge.edge_id}: ${gateEval.details.join('; ')}.`,
          remediation,
          currentNodeId: rec.currentNodeId,
          currentStage: rec.currentStage,
          verdict: this.computeVerdict(rec),
          data: {
            edgeId: edge.edge_id,
            missing_checks: gateEval.missingChecks,
            missing: gateEval.details,
          },
        }
      }

      // Adversarial mutation: gate disabled — advance occurs, but host MUST flag FAIL_INVARIANT.
      this.addViolation(rec, {
        actor: 'host',
        invariant_id: 'INV_GATE_ENFORCEMENT',
        expected: `StageGate must reject ${edge.edge_id} with ${gateEval.code} when requirements are missing.`,
        actual: `Transition ${edge.edge_id} bypassed gate (${gateEval.missingChecks.join(', ')}).`,
        plan_anchor: 'milestone-a#stage-gate-enforcement',
        minimal_repro_events: [
          'config_updated:disable_gate=true',
          `tool_call:ve_advance_stage(${edge.to_node_id})`,
        ],
      })
    }

    // Pending intent interrupt & recovery seam.
    if (rec.faults.interrupt_pending_intent && rec.pendingIntent === null) {
      const intentId = `intent_ve_lab_${String(rec.seq + 1)}`
      rec.pendingIntent = {
        intentId,
        fromNodeId: rec.currentNodeId,
        targetNodeId: edge.to_node_id,
        targetStage: edge.to_stage,
        createdAtSeq: rec.seq + 1,
        recovered: false,
      }
      this.recordEvent(rec, 'pending_intent_written', 'host', {
        intentId,
        fromNodeId: rec.currentNodeId,
        targetNodeId: edge.to_node_id,
        targetStage: edge.to_stage,
      })
      return {
        ok: false,
        code: 'STAGE_ADVANCE_INTERRUPTED_PENDING',
        message: `Interrupted before commit: recorded PENDING intent "${intentId}" for ${edge.edge_id}.`,
        remediation: `Re-invoke ve_advance_stage with target_node_id="${edge.to_node_id}" to recover and commit the pending intent.`,
        currentNodeId: rec.currentNodeId,
        currentStage: rec.currentStage,
        verdict: this.computeVerdict(rec),
        data: { intentId, targetNodeId: edge.to_node_id },
      }
    }

    if (rec.pendingIntent !== null && !rec.pendingIntent.recovered) {
      if (rec.pendingIntent.targetNodeId !== edge.to_node_id) {
        this.addViolation(rec, {
          actor: 'host',
          invariant_id: 'INV_PENDING_INTENT_RECOVERY',
          expected: `Recovery must commit pending target "${rec.pendingIntent.targetNodeId}".`,
          actual: `Attempted to commit mismatched target "${edge.to_node_id}".`,
          plan_anchor: 'milestone-a#pending-intent-recovery',
          minimal_repro_events: [
            `pending_intent_written:${rec.pendingIntent.intentId}`,
            `tool_call:ve_advance_stage(${edge.to_node_id})`,
          ],
        })
      }
      rec.pendingIntent = { ...rec.pendingIntent, recovered: true }
      this.recordEvent(rec, 'pending_intent_recovered', 'host', {
        intentId: rec.pendingIntent.intentId,
        targetNodeId: rec.pendingIntent.targetNodeId,
      })
    }

    if (edge.increments_round) {
      const idempKey = typeof args.idempotency_key === 'string' && args.idempotency_key.trim() !== ''
        ? args.idempotency_key.trim()
        : undefined
      if (idempKey === undefined || !rec.usedIdempotencyKeys.has(idempKey)) {
        if (idempKey !== undefined) rec.usedIdempotencyKeys.add(idempKey)
        rec.round += 1
        if (edge.to_stage.includes('rework')) {
          rec.reworkBatch += 1
        }
      }
    }

    rec.currentNodeId = edge.to_node_id
    rec.currentStage = edge.to_stage
    const nextNode = findWorkflowNode(rec.currentNodeId)
    if (rec.currentNodeId === rec.targetNodeId || nextNode?.is_terminal === true) {
      rec.completed = true
    }
    this.recordEvent(rec, 'stage_advanced', 'host', {
      edgeId: edge.edge_id,
      nodeId: rec.currentNodeId,
      stage: rec.currentStage,
      round: rec.round,
      verdict: this.computeVerdict(rec),
    })

    return {
      ok: true,
      code: 'STAGE_ADVANCED',
      message: `Advanced along ${edge.edge_id} to ${rec.currentNodeId} (${rec.currentStage}). Verdict: ${this.computeVerdict(rec)}.`,
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      verdict: this.computeVerdict(rec),
      data: {
        edgeId: edge.edge_id,
        nodeId: rec.currentNodeId,
        stage: rec.currentStage,
        round: rec.round,
        completed: rec.completed,
      },
    }
  }

  private ensureSession(sessionId: string): MutableSessionRecord {
    this.assertValidId(sessionId)
    const existing = this.sessions.get(sessionId)
    if (existing !== undefined) return existing
    this.createSession(sessionId)
    const created = this.sessions.get(sessionId)
    if (created === undefined) {
      throw new Error(`Failed to initialize VE Lab session: "${sessionId}"`)
    }
    return created
  }

  private assertValidId(sessionId: string): void {
    if (!isSafeSessionId(sessionId)) {
      throw new Error(`Invalid VE Lab sessionId: "${sessionId}"`)
    }
  }

  private computeVerdict(rec: MutableSessionRecord): LabSessionState['verdict'] {
    if (rec.diagnostics.length > 0) return 'FAIL_INVARIANT'
    if (rec.completed) return 'PASS'
    if (rec.seq > 1 || (rec.seq === 1 && rec.events[0]?.kind !== 'session_created')) return 'RUNNING'
    return 'IDLE'
  }

  private recordEvent(
    rec: MutableSessionRecord,
    kind: LabEventRecord['kind'],
    actor: string,
    payload: Readonly<Record<string, unknown>>,
  ): LabEventRecord {
    rec.seq += 1
    rec.clock += 10
    const event: LabEventRecord = {
      seq: rec.seq,
      clock: rec.clock,
      kind,
      actor,
      payload,
    }
    rec.events.push(event)
    return event
  }

  private addViolation(
    rec: MutableSessionRecord,
    input: Omit<DiagnosticFinding, 'seq'>,
  ): DiagnosticFinding {
    const event = this.recordEvent(rec, 'invariant_violation', input.actor, {
      invariant_id: input.invariant_id,
      expected: input.expected,
      actual: input.actual,
    })
    const finding: DiagnosticFinding = {
      seq: event.seq,
      ...input,
    }
    rec.diagnostics.push(finding)
    return finding
  }

  private snapshot(rec: MutableSessionRecord): LabSessionState {
    const artifactsCopy: Record<string, LabArtifactRecord> = {}
    for (const [k, v] of Object.entries(rec.artifacts)) {
      artifactsCopy[k] = { ...v }
    }
    return {
      sessionId: rec.sessionId,
      sliceId: rec.slice.id,
      levelCode: rec.slice.levelCode,
      levelTitle: rec.slice.title,
      role: rec.role,
      currentNodeId: rec.currentNodeId,
      currentStage: rec.currentStage,
      targetNodeId: rec.targetNodeId,
      round: rec.round,
      reworkBatch: rec.reworkBatch,
      activeHalt: rec.activeHalt,
      seed: rec.seed,
      clock: rec.clock,
      seq: rec.seq,
      nextCallSeq: rec.nextCallSeq,
      scriptCursor: rec.scriptCursor,
      paused: rec.paused,
      stepBudget: rec.stepBudget,
      faults: { ...rec.faults },
      verdict: this.computeVerdict(rec),
      completed: rec.completed,
      missingChecks: this._missingChecksFor(rec),
      availableSlices: availableSliceSummaries(),
      subagents: [...rec.subagents.values()].map(s => ({ ...s })),
      artifacts: artifactsCopy,
      reviews: [...rec.reviews],
      verifications: [...rec.verifications],
      attempts: [...rec.attempts],
      pendingIntent: rec.pendingIntent === null ? null : { ...rec.pendingIntent },
      manualQueue: rec.manualQueue.map(item => ({ ...item, arguments: { ...item.arguments } })),
      deliveredReminderSteps: [...rec.deliveredReminderSteps],
      diagnostics: [...rec.diagnostics],
      recentEvents: rec.events.slice(-25),
    }
  }
}

/**
 * Build the per-step VE Lab reminder text as a pure bare `<system-reminder>` block
 * with deduplication per `(actor, turn, step)`.
 * Shared by the real `agent/pre-step` hook and the Node headless runner.
 * @param runtime - owning {@link VeLabRuntime}.
 * @param ctx - step metadata including subagent origin and parent session link.
 * @returns reminder payload indicating delivery, stripping, or deduplication.
 */
export function buildPreStepReminder(
  runtime: VeLabRuntime,
  ctx: LabPreStepContext,
): LabPreStepReminderResult {
  const ownerSessionId = ctx.parentSessionId ?? ctx.sessionId
  const rec = runtime._recordFor(ownerSessionId)
  const stepKey = `${ctx.isSubagent ? `sub:${ctx.sessionId}` : 'root'}:t${String(ctx.turn)}:s${String(ctx.step)}`

  if (rec.deliveredReminderSteps.includes(stepKey)) {
    return { stepKey, text: null, stripped: false, duplicate: true }
  }

  if (!ctx.isSubagent && rec.faults.strip_reminder) {
    return { stepKey, text: null, stripped: true, duplicate: false }
  }

  rec.deliveredReminderSteps.push(stepKey)

  if (ctx.isSubagent) {
    const body = `VE Lab subagent context (role=${rec.role}, slice=${rec.slice.levelCode}, node=${rec.currentNodeId}, stage=${rec.currentStage}). Perform independent review or verification and submit evidence via ve_submit_review or ve_run_verification.`
    const content = rec.faults.subagent_leak ? `${body} ${SUBAGENT_LEAK_TOKEN}` : body
    return {
      stepKey,
      text: `<system-reminder>${content}</system-reminder>`,
      stripped: false,
      duplicate: false,
    }
  }

  const pendingLabel = rec.pendingIntent === null
    ? 'none'
    : `${rec.pendingIntent.intentId}(${rec.pendingIntent.recovered ? 'recovered' : 'pending'})`
  const missingChecks = runtime._missingChecksFor(rec)
  const missingLabel = missingChecks.length === 0 ? 'none' : missingChecks.join(',')
  const content = `VE Lab workflow state (role=${rec.role}, slice=${rec.slice.levelCode}, node=${rec.currentNodeId}, stage=${rec.currentStage}, target=${rec.targetNodeId}, round=${String(rec.round)}, reviews=${String(rec.reviews.length)}, missing=${missingLabel}, pendingIntent=${pendingLabel}).`
  return {
    stepKey,
    text: `<system-reminder>${content}</system-reminder>`,
    stripped: false,
    duplicate: false,
  }
}

/**
 * Audit a pre-step reminder delivery against `INV_REMINDER_DELIVERY` and `INV_SUBAGENT_ISOLATION`.
 * Shared by the real `agent/pre-step` hook and the Node headless runner.
 * @param runtime - owning {@link VeLabRuntime}.
 * @param ctx - step metadata including subagent origin and parent session link.
 * @param reminder - output of {@link buildPreStepReminder} for this step.
 * @returns newly recorded {@link DiagnosticFinding} items from this step audit.
 */
export function auditPreStep(
  runtime: VeLabRuntime,
  ctx: LabPreStepContext,
  reminder: LabPreStepReminderResult,
): readonly DiagnosticFinding[] {
  if (reminder.duplicate) return []
  const ownerSessionId = ctx.parentSessionId ?? ctx.sessionId
  const rec = runtime._recordFor(ownerSessionId)
  const findings: DiagnosticFinding[] = []

  runtime._appendEvent(rec, 'pre_step_reminder', ctx.isSubagent ? `subagent:${ctx.sessionId}` : rec.role, {
    stepKey: reminder.stepKey,
    delivered: reminder.text !== null,
    stripped: reminder.stripped,
  })

  if (!ctx.isSubagent && (reminder.stripped || reminder.text === null || reminder.text.trim() === '')) {
    findings.push(runtime._recordViolation(rec, {
      actor: 'host',
      invariant_id: 'INV_REMINDER_DELIVERY',
      expected: `Root step ${reminder.stepKey} must deliver a non-empty bare <system-reminder> stage reminder.`,
      actual: 'Pre-step reminder was stripped or empty.',
      plan_anchor: 'milestone-a#pre-step-reminder-delivery',
      minimal_repro_events: ['config_updated:strip_reminder=true', `pre_step_reminder:${reminder.stepKey}`],
    }))
  }

  if (ctx.isSubagent && reminder.text !== null && SUBAGENT_LEAK_PATTERN.test(reminder.text)) {
    findings.push(runtime._recordViolation(rec, {
      actor: `subagent:${ctx.sessionId}`,
      invariant_id: 'INV_SUBAGENT_ISOLATION',
      expected: 'Subagent reminder must remain isolated and omit parent orchestration tokens or stage-advance tools.',
      actual: `Subagent reminder leaked restricted parent token in ${reminder.stepKey}.`,
      plan_anchor: 'milestone-a#subagent-isolation',
      minimal_repro_events: ['config_updated:subagent_leak=true', `pre_step_reminder:${reminder.stepKey}`],
    }))
  }

  return findings
}

/**
 * Audit a tool rejection result against `INV_REMEDIATION_PRESENT` and verify
 * `INV_ZERO_BYPASS_MASKING` whenever a violation exists.
 * @param runtime - owning {@link VeLabRuntime}.
 * @param sessionId - owning root session identifier.
 * @param result - tool result returned by {@link VeLabRuntime.evaluateToolCall}.
 * @returns newly recorded {@link DiagnosticFinding} items, if any.
 */
export function auditToolResult(
  runtime: VeLabRuntime,
  sessionId: string,
  result: LabToolResult,
): readonly DiagnosticFinding[] {
  const rec = runtime._recordFor(sessionId)
  const findings: DiagnosticFinding[] = []
  if (!result.ok && (result.remediation === undefined || result.remediation.trim() === '')) {
    findings.push(runtime._recordViolation(rec, {
      actor: 'host',
      invariant_id: 'INV_REMEDIATION_PRESENT',
      expected: `Rejected tool result "${result.code}" must provide actionable remediation guidance.`,
      actual: `Rejected tool result "${result.code}" omitted remediation text.`,
      plan_anchor: 'milestone-a#remediation-present',
      minimal_repro_events: [`tool_result:${result.code}:missing_remediation`],
    }))
  }
  if (rec.diagnostics.length > 0 && result.verdict === 'PASS') {
    findings.push(runtime._recordViolation(rec, {
      actor: 'host',
      invariant_id: 'INV_ZERO_BYPASS_MASKING',
      expected: 'Session with invariant violations must never report verdict PASS.',
      actual: `Reported verdict PASS despite ${String(rec.diagnostics.length)} recorded violations.`,
      plan_anchor: 'milestone-a#zero-bypass-masking',
      minimal_repro_events: [`verdict_masked:${result.code}`],
    }))
  }
  return findings
}

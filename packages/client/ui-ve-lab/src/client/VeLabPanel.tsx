/**
 * VE Lab side control and diagnostics rail.
 *
 * Pure presentation component: receives the latest `VeLabSnapshot` and plain
 * action callbacks from `VeLabPage`. Zero `ctx` access, zero `useEffect`
 * subscriptions, zero `window.confirm` or `window.alert`.
 */
import { useId, useState, type ReactNode } from 'react'
import {
  Button,
  IconCheckOutlineRegular,
  IconChevronDownOutlineRegular,
  IconCopyOutlineRegular,
  IconRefreshOutlineRegular,
  Menu,
  Switch,
  Tag,
  writeClipboard,
  type TagTone,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { TranslateNS } from '@deepseek-ai/dsh-client-ui-slots'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import {
  VE_LAB_FAULT_KEYS,
  VE_LAB_MANUAL_TOOLS,
  VE_LAB_ROLES,
  type VeLabConfigPatch,
  type VeLabCreateSessionRequest,
  type VeLabFaultKey,
  type VeLabManualToolCallOverride,
  type VeLabSnapshot,
  type VeLabVerdict,
  type VeLabWorkflowRole,
} from './types.ts'
import type { NS, VeLabKey } from './locales.ts'
import css from './VeLabPanel.module.css'

/** Props for the side control and diagnostics rail {@link VeLabPanel}. */
export interface VeLabPanelProps {
  readonly snapshot: VeLabSnapshot
  readonly onCreateSession: (request?: VeLabCreateSessionRequest) => Promise<void>
  readonly onSelectPerspective: (targetSessionId: SessionId) => void
  readonly onRefresh: () => Promise<void>
  readonly onUpdateConfig: (patch: VeLabConfigPatch) => Promise<void>
  readonly onEnqueueManualToolCall: (override: VeLabManualToolCallOverride) => Promise<void>
  readonly onResetSession: () => Promise<void>
  readonly t: TranslateNS<typeof NS>
}

const FAULT_LABEL_KEY: Readonly<Record<VeLabFaultKey, VeLabKey>> = {
  skip_review_before_advance: 'faults.skip_review_before_advance',
  disable_gate: 'faults.disable_gate',
  strip_reminder: 'faults.strip_reminder',
  interrupt_pending_intent: 'faults.interrupt_pending_intent',
  subagent_leak: 'faults.subagent_leak',
}

const FAULT_DESC_KEY: Readonly<Record<VeLabFaultKey, VeLabKey>> = {
  skip_review_before_advance: 'faults.skip_review_before_advance.desc',
  disable_gate: 'faults.disable_gate.desc',
  strip_reminder: 'faults.strip_reminder.desc',
  interrupt_pending_intent: 'faults.interrupt_pending_intent.desc',
  subagent_leak: 'faults.subagent_leak.desc',
}

const ROLE_LABEL_KEY: Readonly<Record<VeLabWorkflowRole, VeLabKey>> = {
  foreman: 'role.foreman',
  'audit-lead': 'role.audit-lead',
  'impl-lead': 'role.impl-lead',
}

const VERDICT_LABEL_KEY: Readonly<Record<VeLabVerdict, VeLabKey>> = {
  PASS: 'verdict.PASS',
  FAIL_INVARIANT: 'verdict.FAIL_INVARIANT',
  RUNNING: 'verdict.RUNNING',
  IDLE: 'verdict.IDLE',
}

function verdictTone(verdict: VeLabVerdict): TagTone {
  switch (verdict) {
    case 'PASS':
      return 'success'
    case 'FAIL_INVARIANT':
      return 'danger'
    case 'RUNNING':
      return 'info'
    case 'IDLE':
      return 'neutral'
  }
}

function parseJsonObject(input: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(input)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return undefined
    }
    return parsed as Record<string, unknown>
  } catch (_error: unknown) {
    // Malformed JSON is reported inline beneath the manual arguments field.
    return undefined
  }
}

type CopyState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'copied'; readonly forJson: string }
  | { readonly kind: 'failed'; readonly forJson: string }

/**
 * Render the VE Lab control and live diagnostics rail.
 * @param props - current snapshot, pure action callbacks, and locale translator.
 * @returns the interactive control and diagnostics rail.
 */
export function VeLabPanel({
  snapshot,
  onCreateSession,
  onSelectPerspective,
  onRefresh,
  onUpdateConfig,
  onEnqueueManualToolCall,
  onResetSession,
  t,
}: VeLabPanelProps): ReactNode {
  const sliceSelectId = useId()
  const toolSelectId = useId()
  const argsTextareaId = useId()
  const [selectedTool, setSelectedTool] = useState<string>(VE_LAB_MANUAL_TOOLS[0])
  const [argsText, setArgsText] = useState<string>('{}')
  const [triggerTurn, setTriggerTurn] = useState<boolean>(true)
  const [argsError, setArgsError] = useState<boolean>(false)
  const [sliceMenuOpen, setSliceMenuOpen] = useState<boolean>(false)
  const [toolMenuOpen, setToolMenuOpen] = useState<boolean>(false)
  const [confirmingReset, setConfirmingReset] = useState<boolean>(false)
  const [copyState, setCopyState] = useState<CopyState>({ kind: 'idle' })

  const { status, state, error, pendingAction, activeTargetSessionId } = snapshot

  if (state === undefined) {
    if (status === 'error') {
      return (
        <div className={css.panel} data-ve-lab-panel="">
          <div className={css.centeredState} role="alert">
            <span>{t('status.error')}</span>
            <Button
              variant="outline"
              size="sm"
              disabled={pendingAction}
              onClick={() => { void onCreateSession() }}
            >
              {t('status.retry')}
            </Button>
          </div>
        </div>
      )
    }
    return (
      <div className={css.panel} data-ve-lab-panel="">
        <div className={css.centeredState} role="status">
          <span>{t('status.loading')}</span>
        </div>
      </div>
    )
  }

  const copyStatus: 'idle' | 'copied' | 'failed' =
    copyState.kind !== 'idle' && copyState.forJson === state.diagnosticsJson
      ? copyState.kind
      : 'idle'

  const handleEnqueue = (): void => {
    const parsed = parseJsonObject(argsText)
    if (parsed === undefined) {
      setArgsError(true)
      return
    }
    setArgsError(false)
    void onEnqueueManualToolCall({
      toolName: selectedTool,
      args: parsed,
      ...(activeTargetSessionId !== undefined ? { targetSessionId: activeTargetSessionId } : {}),
      triggerTurn,
    })
  }

  const handleCopyDiagnostics = async (): Promise<void> => {
    const targetJson = state.diagnosticsJson
    const copied = await writeClipboard(targetJson)
    setCopyState({ kind: copied ? 'copied' : 'failed', forJson: targetJson })
  }

  const handleConfirmReset = (): void => {
    setConfirmingReset(false)
    setCopyState({ kind: 'idle' })
    void onResetSession()
  }

  const activeSliceLabel = state.availableSlices.find(slice => slice.id === state.sliceId)?.title ?? state.sliceId

  return (
    <div className={css.panel} data-ve-lab-panel="">
      <div className={css.headerRow}>
        <div className={css.badgeGroup}>
          <Tag tone="info">{`${state.sliceId} · ${state.currentNodeId}`}</Tag>
          <Tag tone={verdictTone(state.verdict)}>{t(VERDICT_LABEL_KEY[state.verdict])}</Tag>
        </div>
        <Button
          variant="ghost"
          size="sm"
          icon={<IconRefreshOutlineRegular size={14} />}
          disabled={pendingAction}
          aria-label={t('header.refresh')}
          onClick={() => { void onRefresh() }}
        >
          {t(pendingAction ? 'header.refreshing' : 'header.refresh')}
        </Button>
      </div>

      <div className={css.metaRow}>
        <span>{t('meta.events', { count: state.eventCount })}</span>
        <span>{t('meta.round', { round: state.round, rework: state.reworkBatch })}</span>
        <Tag tone={state.paused ? 'warning' : 'neutral'}>
          {t(state.paused ? 'execution.statePaused' : 'execution.stateRunning')}
        </Tag>
      </div>

      {state.activeHalt !== null && (
        <div className={css.pendingIntentNotice} role="status">
          {t('meta.activeHalt', { halt: state.activeHalt })}
        </div>
      )}

      {state.pendingIntent && (
        <div className={css.pendingIntentNotice} role="status">
          {t('meta.pendingIntent')}
        </div>
      )}

      {error !== undefined && (
        <div className={css.errorBanner} role="alert">
          <span>{t('status.actionError', { message: error })}</span>
          <Button variant="outline" size="sm" onClick={() => { void onRefresh() }}>
            {t('status.retry')}
          </Button>
        </div>
      )}

      <section className={css.section}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('scenario.heading')}</h3>
          <Tag tone="neutral">{t(ROLE_LABEL_KEY[state.role])}</Tag>
        </div>
        <div className={css.controlRow}>
          {VE_LAB_ROLES.map(role => (
            <Button
              key={role}
              variant={state.role === role ? 'primary' : 'outline'}
              size="sm"
              disabled={pendingAction}
              aria-pressed={state.role === role}
              onClick={() => { void onCreateSession({ role }) }}
            >
              {t(ROLE_LABEL_KEY[role])}
            </Button>
          ))}
        </div>
        {state.availableSlices.length > 0 && (
          <div className={css.fieldGroup}>
            <label className={css.fieldLabel} htmlFor={sliceSelectId}>
              {t('scenario.sliceLabel')}
            </label>
            <Menu
              className={css.toolMenu}
              open={sliceMenuOpen}
              autoFocus
              portal
              align="start"
              dense
              minWidthFromAnchor
              onClose={() => { setSliceMenuOpen(false) }}
              anchor={(
                <Button
                  id={sliceSelectId}
                  variant="outline"
                  size="sm"
                  className={css.toolSelectButton}
                  disabled={pendingAction}
                  aria-haspopup="menu"
                  aria-expanded={sliceMenuOpen}
                  onClick={() => { setSliceMenuOpen(open => !open) }}
                >
                  <span className={css.toolSelectLabel}>{`${state.sliceId} · ${activeSliceLabel}`}</span>
                  <IconChevronDownOutlineRegular size={12} />
                </Button>
              )}
              items={state.availableSlices.map(slice => ({
                id: slice.id,
                label: `${slice.id} (${slice.role}) · ${slice.title}`,
              }))}
              selectedId={state.sliceId}
              onSelect={(sliceId) => {
                setSliceMenuOpen(false)
                const match = state.availableSlices.find(slice => slice.id === sliceId)
                /* v8 ignore next -- Menu items derive from state.availableSlices */
                const extra = match !== undefined ? { role: match.role, startNodeId: match.startNodeId } : {}
                void onCreateSession({ sliceId, ...extra })
              }}
            />
          </div>
        )}
      </section>

      <section className={css.section}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('perspective.heading')}</h3>
        </div>
        <ul className={css.perspectiveList}>
          <li>
            <button
              type="button"
              className={css.perspectiveButton}
              data-ve-lab-perspective={state.sessionId}
              aria-pressed={activeTargetSessionId === state.sessionId}
              onClick={() => { onSelectPerspective(state.sessionId as SessionId) }}
            >
              <span>{t('perspective.root', { role: t(ROLE_LABEL_KEY[state.role]) })}</span>
              <Tag tone="info">{state.currentStage}</Tag>
            </button>
          </li>
          {state.subagents.map((subagent) => {
            const label = subagent.role ?? subagent.sessionId
            return (
              <li key={subagent.sessionId}>
                <button
                  type="button"
                  className={css.perspectiveButton}
                  data-ve-lab-perspective={subagent.sessionId}
                  aria-pressed={activeTargetSessionId === subagent.sessionId}
                  onClick={() => { onSelectPerspective(subagent.sessionId as SessionId) }}
                >
                  <span>{t('perspective.subagent', { label })}</span>
                  <span className={css.badgeGroup}>
                    <Tag tone={subagent.isSeeded ? 'warning' : 'success'}>
                      {t(subagent.isSeeded ? 'perspective.seeded' : 'perspective.unseeded')}
                    </Tag>
                    <Tag tone="neutral">{t('perspective.depth', { depth: subagent.delegationDepth })}</Tag>
                  </span>
                </button>
              </li>
            )
          })}
        </ul>
      </section>

      {state.missingChecks.length > 0 && (
        <section className={css.section}>
          <div className={css.sectionHeader}>
            <h3 className={css.sectionTitle}>{t('missingChecks.heading')}</h3>
            <Tag tone="warning">{String(state.missingChecks.length)}</Tag>
          </div>
          <ul className={css.missingChecksList}>
            {state.missingChecks.map(check => (
              <li key={check}>{check}</li>
            ))}
          </ul>
        </section>
      )}

      <section className={css.section}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('execution.heading')}</h3>
        </div>
        <div className={css.controlRow}>
          {state.paused
            ? (
              <Button
                variant="primary"
                size="sm"
                disabled={pendingAction}
                onClick={() => { void onUpdateConfig({ paused: false }) }}
              >
                {t('execution.resume')}
              </Button>
            )
            : (
              <Button
                variant="outline"
                size="sm"
                disabled={pendingAction}
                onClick={() => { void onUpdateConfig({ paused: true }) }}
              >
                {t('execution.pause')}
              </Button>
            )}
          <Button
            variant="outline"
            size="sm"
            disabled={pendingAction}
            onClick={() => { void onUpdateConfig({ paused: true, step: true, stepBudget: 1 }) }}
          >
            {t('execution.step')}
          </Button>
        </div>
      </section>

      <section className={css.section}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('faults.heading')}</h3>
        </div>
        <ul className={css.faultList}>
          {VE_LAB_FAULT_KEYS.map((key) => {
            const label = t(FAULT_LABEL_KEY[key])
            return (
              <li key={key} className={css.faultItem}>
                <div className={css.faultText}>
                  <span className={css.faultName}>{label}</span>
                  <span className={css.faultDesc}>{t(FAULT_DESC_KEY[key])}</span>
                </div>
                <Switch
                  checked={state.faults[key]}
                  disabled={pendingAction}
                  label={label}
                  onChange={(next) => { void onUpdateConfig({ faults: { [key]: next } }) }}
                />
              </li>
            )
          })}
        </ul>
      </section>

      <section className={css.section}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('manual.heading')}</h3>
          <Tag tone={state.manualQueue.length > 0 ? 'warning' : 'neutral'}>
            {t('manual.queuedCount', { count: state.manualQueue.length })}
          </Tag>
        </div>
        <div className={css.fieldGroup}>
          <label className={css.fieldLabel} htmlFor={toolSelectId}>
            {t('manual.toolLabel')}
          </label>
          <Menu
            className={css.toolMenu}
            open={toolMenuOpen}
            autoFocus
            portal
            align="start"
            dense
            minWidthFromAnchor
            onClose={() => { setToolMenuOpen(false) }}
            anchor={(
              <Button
                id={toolSelectId}
                variant="outline"
                size="sm"
                className={css.toolSelectButton}
                disabled={pendingAction}
                aria-haspopup="menu"
                aria-expanded={toolMenuOpen}
                onClick={() => { setToolMenuOpen(open => !open) }}
              >
                <span className={css.toolSelectLabel}>{selectedTool}</span>
                <IconChevronDownOutlineRegular size={12} />
              </Button>
            )}
            items={VE_LAB_MANUAL_TOOLS.map(tool => ({ id: tool, label: tool }))}
            selectedId={selectedTool}
            onSelect={(tool) => {
              setSelectedTool(tool)
              setToolMenuOpen(false)
            }}
          />
        </div>
        <div className={css.fieldGroup}>
          <label className={css.fieldLabel} htmlFor={argsTextareaId}>
            {t('manual.argsLabel')}
          </label>
          <textarea
            id={argsTextareaId}
            className={css.argsTextarea}
            value={argsText}
            disabled={pendingAction}
            placeholder={t('manual.argsPlaceholder')}
            onChange={(event) => {
              setArgsText(event.target.value)
              if (argsError) setArgsError(false)
            }}
          />
          {argsError && (
            <span className={css.inlineError} role="alert">{t('manual.invalidJson')}</span>
          )}
        </div>
        <div className={css.faultItem}>
          <span className={css.fieldLabel}>{t('manual.triggerTurn')}</span>
          <Switch
            checked={triggerTurn}
            disabled={pendingAction}
            label={t('manual.triggerTurn')}
            onChange={setTriggerTurn}
          />
        </div>
        <div className={css.controlRow}>
          <Button
            variant="primary"
            size="sm"
            disabled={pendingAction}
            onClick={handleEnqueue}
          >
            {t('manual.enqueue')}
          </Button>
        </div>
        <p className={css.hintText}>
          {t(state.paused ? 'manual.hintPaused' : 'manual.hintIdle')}
        </p>
      </section>

      <section className={css.section}>
        <div className={css.sectionHeader}>
          <h3 className={css.sectionTitle}>{t('diagnostics.heading')}</h3>
          <Tag tone={state.findings.length > 0 ? 'danger' : 'success'}>
            {t('diagnostics.count', { count: state.findings.length })}
          </Tag>
        </div>
        {state.findings.length === 0
          ? <div className={css.emptyDiagnostics}>{t('diagnostics.empty')}</div>
          : (
            <ul className={css.findingsList}>
              {state.findings.map(finding => (
                <li
                  key={`${String(finding.seq)}-${finding.invariant_id}-${finding.actor}`}
                  className={css.findingCard}
                >
                  <div className={css.findingTop}>
                    <span className={css.findingId}>{finding.invariant_id}</span>
                    <span className={css.findingMeta}>
                      {t('diagnostics.meta', { seq: finding.seq, actor: finding.actor })}
                    </span>
                  </div>
                  <p className={css.findingDetail}>
                    <span className={css.findingKey}>{`${t('diagnostics.expected')}: `}</span>
                    {finding.expected}
                  </p>
                  <p className={css.findingDetail}>
                    <span className={css.findingKey}>{`${t('diagnostics.actual')}: `}</span>
                    {finding.actual}
                  </p>
                  <p className={css.findingDetail}>
                    <span className={css.findingKey}>{`${t('diagnostics.anchor')}: `}</span>
                    {finding.plan_anchor}
                  </p>
                </li>
              ))}
            </ul>
          )}

        <div className={css.footerActions}>
          <div className={css.controlRow}>
            <Button
              variant="outline"
              size="sm"
              icon={copyStatus === 'copied'
                ? <IconCheckOutlineRegular size={14} />
                : <IconCopyOutlineRegular size={14} />}
              onClick={() => { void handleCopyDiagnostics() }}
            >
              {t(copyStatus === 'copied'
                ? 'diagnostics.copied'
                : copyStatus === 'failed'
                  ? 'diagnostics.copyFailed'
                  : 'diagnostics.copy')}
            </Button>
            {!confirmingReset && (
              <Button
                variant="outline"
                size="sm"
                disabled={pendingAction}
                onClick={() => { setConfirmingReset(true) }}
              >
                {t('reset.button')}
              </Button>
            )}
          </div>

          {confirmingReset && (
            <div className={css.confirmBox} role="region" aria-label={t('reset.button')}>
              <p className={css.confirmText}>{t('reset.confirmPrompt')}</p>
              <div className={css.controlRow}>
                <Button
                  variant="primary"
                  size="sm"
                  disabled={pendingAction}
                  onClick={handleConfirmReset}
                >
                  {t('reset.confirmAction')}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => { setConfirmingReset(false) }}
                >
                  {t('reset.cancelAction')}
                </Button>
              </div>
            </div>
          )}
        </div>
      </section>
    </div>
  )
}

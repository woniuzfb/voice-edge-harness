// @vitest-environment jsdom
import { contextMenuHook } from '@deepseek-ai/dsh-client-test-runtime'
/**
 * The shipped Session row actions rendered directly with hand-built props:
 * the menu rows, hover buttons, dialogs, and global notices. Every action
 * reads its own injected hooks and calls its own injected callbacks;
 * what those callbacks do is apply.client.spec's
 * subject. The browser and the slot machinery stay out; the assembled
 * chain lives in rename-assembly.client.spec.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { SessionListState, SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'
import type { WorkspaceId, WorkspaceSnapshot } from '@deepseek-ai/dsh-api-workspace-controller/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { GlobalStandardProps, PropsLocale, PropsRenderSlots, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots'
import { allowAllAccess, bindSnapshotSelector, makeTranslate, SlotTestRuntime } from '@deepseek-ai/dsh-client-test-runtime'
import { LocaleRuntime } from '@deepseek-ai/dsh-client-locale/client'
import { registerToasts } from '../src/client/toast/register.ts'
import { ArchiveToastEntry } from '../src/client/toast/Toast.tsx'
import type { ArchiveToastEntryProps } from '../src/client/contract/toast.ts'
import { en as commonEn } from '@deepseek-ai/dsh-client-locale/src/locales/en.ts'
import { zh as commonZh } from '@deepseek-ai/dsh-client-locale/src/locales/zh.ts'
import type {
  RowToast, RowToastState, SessionArchiveConfirmInjected, SessionArchiveConfirmRequest,
  SessionDeleteDialogInjected, SessionDeleteTarget, SessionPreviewOverlayInjected, SessionPreviewTarget,
  SessionRenameDialogInjected, SessionRenameTarget,
} from '../src/client/contract/slots.ts'
import {
  ArchiveSessionRowButton, SessionArchiveConfirmDialog,
} from '../src/client/session-actions/ArchiveSession.tsx'
import { SessionDeleteConfirmDialog } from '../src/client/session-actions/DeleteSession.tsx'
import {
  PREVIEW_HISTORY_PAGE_OPTIONS, PREVIEW_JUMP_PAGE_OPTIONS, SessionPreviewOverlay,
} from '../src/client/session-actions/SessionPreviewOverlay.tsx'
import { PinSessionRowButton } from '../src/client/session-actions/PinSession.tsx'
import { SessionRenameDialog } from '../src/client/session-actions/RenameSession.tsx'
import { RowActionToast } from '../src/client/session-actions/RowActionToast.tsx'
import { createWorkspaceViewStore } from '../src/client/stores.ts'
import { en, zh } from '../src/client/locales.ts'

afterEach(cleanup)

// The seat's key domain is workspace ∪ common; the stub mirrors the real
// lookup chain (namespace, then common vocabulary, then the key).
const t: PropsLocale<'workspace'>['t'] = makeTranslate(zh, commonZh)
const tEn: PropsLocale<'workspace'>['t'] = makeTranslate(en, commonEn)

const sid = (id: string) => id as SessionId
/** Selector hook over one fixed snapshot: how the renderer binds a standard or injected `hooks` source. */
function hook<T>(snapshot: T) {
  return function select<S>(selector: (state: T) => S): S { return selector(snapshot) }
}
/** The Set an injected membership hook selects from. */
const idSet = (...ids: string[]): ReadonlySet<SessionId> => new Set(ids.map(sid))

/** The row every action is rendered for: its owner share as the browser passes it. */
const ROW = { sessionId: sid('one'), displayTitle: 'Session title' }
const one: SessionSummary = {
  id: ROW.sessionId, displayTitle: ROW.displayTitle, running: false, blank: false, updatedAt: 1, retainedBy: {},
}
const sessions: SessionListState = {
  ids: [one.id], byId: { [one.id]: one }, phase: 'ready', projectionsBySession: {},
}
// The Workspace snapshot lists no pins or archives: an action's membership
// arrives through its injected Set hooks, never through this seat.
const workspaces: WorkspaceSnapshot = {
  items: [{
    workspaceId: 'alpha' as WorkspaceId, path: '/projects/alpha', title: 'alpha', sessionIds: [one.id],
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  }],
  archivedSessionIds: [], pinnedSessionIds: [], state: 'idle', phase: 'ready', error: null,
}
const noStatus: SessionStatusSnapshot = new Map()
// Every fixture carries the resource hook the resources plugin merges into GlobalStandardProps.
const useResource = (() => ({ status: 'none' as const, value: undefined, failure: undefined, reload: () => {} })) as GlobalStandardProps['useResource']
const usePanelInfo: GlobalStandardProps['usePanelInfo'] = selector => selector({ activePanelId: null })

/** The global standard seat every root-scope entry receives. */
const standard: GlobalStandardProps = {
  useSessions: hook(sessions),
  useSessionStatus: hook(noStatus),
  useSessionRetainInfo: () => undefined,
  usePanelInfo,
  useContextMenu: contextMenuHook(), useResource,
  useWorkspaces: hook(workspaces),
  ...allowAllAccess,
}

type ActionRowProps = PropsRuntime<'sidebar.workspaces.session.row.action'> & PropsLocale<'workspace'>
type OverlayProps = PropsRuntime<'shell.overlay'> & PropsLocale<'workspace'>

/** Owner share, standard seat, and locale seat of one hover button. */
const actionRow: ActionRowProps = { ...ROW, t, ...standard }

/** Standard and locale seats of a `shell.overlay` entry (no owner share). */
const overlay: OverlayProps = { t, ...standard }

/** Position of a mock's `nth` call in the global call sequence (a call that never happened sorts last). */
function callOrder(fn: { mock: { invocationCallOrder: readonly number[] } }, nth = 0): number {
  return fn.mock.invocationCallOrder[nth] ?? Number.POSITIVE_INFINITY
}

describe('pin action', () => {
  /** The pin share over fixed membership: the bound Set hooks and the two callbacks the entries call. */
  const pinShare = (pinned: readonly string[] = [], archived: readonly string[] = []) => ({
    usePinned: hook(idSet(...pinned)),
    useArchived: hook(idSet(...archived)),
    pinSession: vi.fn(),
    unpinSession: vi.fn(),
  })

  it('row button toggles the pin', () => {
    const pin = pinShare()
    const view = render(<PinSessionRowButton {...actionRow} {...pin} />)
    fireEvent.click(screen.getByRole('button', { name: '置顶会话' }))
    expect(pin.pinSession).toHaveBeenCalledWith(sid('one'))
    expect(pin.unpinSession).not.toHaveBeenCalled()

    view.rerender(<PinSessionRowButton {...actionRow} {...pin} usePinned={hook(idSet('one'))} />)
    fireEvent.click(screen.getByRole('button', { name: '取消置顶' }))
    expect(pin.unpinSession).toHaveBeenCalledWith(sid('one'))
    expect(pin.pinSession).toHaveBeenCalledOnce()
  })

  it('offers neither toggle while the access snapshot excludes it for this Session', () => {
    const useSessionAccess = vi.fn((_id: SessionId, endpoint: string) => endpoint !== 'workspace/pinSession')
    const button = render(<PinSessionRowButton {...actionRow} {...pinShare()} useSessionAccess={useSessionAccess} />)
    expect(button.container.innerHTML).toBe('')
    button.unmount()
    // A pinned row asks for its unpin endpoint instead.
    const pinned = render(<PinSessionRowButton {...actionRow} {...pinShare(['one'])} useSessionAccess={useSessionAccess} />)
    expect(useSessionAccess).toHaveBeenLastCalledWith(sid('one'), 'workspace/unpinSession')
    expect(pinned.getByRole('button', { name: '取消置顶' })).toBeTruthy()
  })

  it('offers nothing on an archived Session', () => {
    const pin = pinShare(['one'], ['one'])
    const button = render(<PinSessionRowButton {...actionRow} {...pin} />)
    expect(button.container.innerHTML).toBe('')
  })
})

describe('archive action', () => {
  const archiveShare = (archived: readonly string[] = []) => ({
    useArchived: hook(idSet(...archived)), archiveSession: vi.fn(), unarchiveSession: vi.fn(),
  })

  it('offers no archive button without access but checks restore separately', () => {
    const useSessionAccess = vi.fn((_id: SessionId, endpoint: string) => endpoint !== 'workspace/archiveSession')
    const button = render(<ArchiveSessionRowButton {...actionRow} {...archiveShare()} useSessionAccess={useSessionAccess} />)
    expect(button.container.innerHTML).toBe('')
    button.unmount()
    const archived = render(<ArchiveSessionRowButton {...actionRow} {...archiveShare(['one'])} useSessionAccess={useSessionAccess} />)
    expect(useSessionAccess).toHaveBeenLastCalledWith(sid('one'), 'workspace/unarchiveSession')
    expect(archived.getByRole('button')).toBeTruthy()
  })

  it('row button archives and restores', () => {
    const archive = archiveShare()
    const view = render(<ArchiveSessionRowButton {...actionRow} {...archive} />)
    fireEvent.click(screen.getByRole('button', { name: '归档会话' }))
    expect(archive.archiveSession).toHaveBeenCalledWith(sid('one'))
    view.rerender(<ArchiveSessionRowButton {...actionRow} {...archive} useArchived={hook(idSet('one'))} />)
    fireEvent.click(screen.getByRole('button', { name: '取消归档' }))
    expect(archive.unarchiveSession).toHaveBeenCalledWith(sid('one'))
    expect(archive.archiveSession).toHaveBeenCalledOnce()
  })
})

describe('SessionRenameDialog', () => {
  /** The dialog over a test-owned request source; settling clears the request the way apply does. */
  function renameDialog(renameSession: SessionRenameDialogInjected['renameSession']) {
    const request = createSnapshotStore<SessionRenameTarget | null>(null)
    const settleSessionRename = vi.fn(() => { request.set(null) })
    render(
      <SessionRenameDialog
        {...overlay}
        useRenameRequest={bindSnapshotSelector(request)}
        settleSessionRename={settleSessionRename}
        renameSession={renameSession}
      />,
    )
    const ask = (sessionId: string, currentTitle: string): void => {
      act(() => { request.set({ sessionId: sid(sessionId), currentTitle }) })
    }
    return { settleSessionRename, ask }
  }

  it('renders nothing until a rename is requested', () => {
    renameDialog(vi.fn(async () => {}))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.textContent).toBe('')
  })

  it('restores composer focus and selection after cancelling and accepting a rename', async () => {
    const renameSession = vi.fn(async () => {})
    const { ask } = renameDialog(renameSession)
    render(<textarea aria-label="Composer" defaultValue="Keep this draft" />)
    const composer = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Composer' })
    composer.focus()
    composer.setSelectionRange(5, 9)

    ask('one', 'Session title')
    const firstInput = screen.getByLabelText<HTMLInputElement>('会话名称')
    expect(document.activeElement).toBe(firstInput)
    expect([firstInput.selectionStart, firstInput.selectionEnd]).toEqual([0, 'Session title'.length])
    fireEvent.keyDown(firstInput, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(composer)
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([5, 9])
    expect(renameSession).not.toHaveBeenCalled()

    ask('one', 'Session title')
    const secondInput = screen.getByLabelText<HTMLInputElement>('会话名称')
    expect(document.activeElement).toBe(secondInput)
    fireEvent.change(secondInput, { target: { value: 'Renamed session' } })
    await act(async () => { fireEvent.keyDown(secondInput, { key: 'Enter' }) })
    expect(renameSession).toHaveBeenCalledWith(sid('one'), 'Renamed session')
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement).toBe(composer)
    expect(composer.value).toBe('Keep this draft')
    expect([composer.selectionStart, composer.selectionEnd]).toEqual([5, 9])
  })

  it('seeds the draft from the request, renames with the trimmed title, and settles on acceptance', async () => {
    const pending = Promise.withResolvers<undefined>()
    const renameSession = vi.fn(() => pending.promise)
    const { settleSessionRename, ask } = renameDialog(renameSession)
    ask('one', '旧标题')
    expect(screen.getByRole('dialog', { name: '重命名会话' })).toBeTruthy()
    const input = screen.getByLabelText<HTMLInputElement>('会话名称')
    expect(input.value).toBe('旧标题')
    // Confirming the current title is allowed (that gesture pins an automatic
    // title); a blank draft is not, by button or by Enter.
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(false)
    fireEvent.change(input, { target: { value: '   ' } })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '重命名' }).disabled).toBe(true)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameSession).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: '  新标题  ' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    expect(renameSession).toHaveBeenCalledWith(sid('one'), '新标题')
    // While the Host call is pending the input locks and closing is blocked.
    expect(input.disabled).toBe(true)
    fireEvent.keyDown(document, { key: 'Escape' })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionRename).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(undefined) })
    expect(settleSessionRename).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('Enter confirms only outside an IME composition', () => {
    const renameSession = vi.fn(async () => {})
    const { ask } = renameDialog(renameSession)
    ask('one', 'Old')
    const input = screen.getByLabelText<HTMLInputElement>('会话名称')
    fireEvent.change(input, { target: { value: 'New' } })
    // Enter that commits a composition must not submit.
    fireEvent.compositionStart(input)
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameSession).not.toHaveBeenCalled()
    fireEvent.compositionEnd(input)
    fireEvent.keyDown(input, { key: 'a' })
    fireEvent.keyDown(input, { key: 'Enter' })
    expect(renameSession).toHaveBeenCalledWith(sid('one'), 'New')
  })

  it('keeps the dialog open with the rejection surfaced, clears it on edit, and reports a non-Error reason as text', async () => {
    const renameSession = vi.fn<SessionRenameDialogInjected['renameSession']>()
      .mockRejectedValueOnce(new Error('title write failed'))
      .mockRejectedValueOnce('denied')
    const { settleSessionRename, ask } = renameDialog(renameSession)
    ask('one', 'Old')
    const input = screen.getByLabelText<HTMLInputElement>('会话名称')
    fireEvent.change(input, { target: { value: 'New' } })
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('title write failed') })
    expect(input.disabled).toBe(false)
    expect(settleSessionRename).not.toHaveBeenCalled()
    fireEvent.change(input, { target: { value: 'Newer' } })
    expect(screen.queryByRole('alert')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重命名' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('denied') })
    expect(screen.getByRole('dialog', { name: '重命名会话' })).toBeTruthy()
  })

  it('Cancel, Escape, and Close settle without renaming; a request for another Session starts a fresh draft', () => {
    const renameSession = vi.fn(async () => {})
    const { settleSessionRename, ask } = renameDialog(renameSession)
    ask('one', 'Old')
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: 'Draft' } })
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionRename).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
    ask('one', 'Old')
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(settleSessionRename).toHaveBeenCalledTimes(2)
    ask('one', 'Old')
    fireEvent.click(screen.getByRole('button', { name: '关闭' }))
    expect(settleSessionRename).toHaveBeenCalledTimes(3)
    expect(renameSession).not.toHaveBeenCalled()

    ask('one', 'First')
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: 'Edited' } })
    ask('two', 'Second')
    expect(screen.getByLabelText<HTMLInputElement>('会话名称').value).toBe('Second')
  })
})

describe('SessionArchiveConfirmDialog', () => {
  /** The dialog over a test-owned request source; settling clears the request the way apply does. */
  function archiveDialog(stopAndArchiveSession: SessionArchiveConfirmInjected['stopAndArchiveSession'], translate = t) {
    const request = createSnapshotStore<SessionArchiveConfirmRequest | null>(null)
    const settleSessionArchive = vi.fn(() => { request.set(null) })
    render(
      <SessionArchiveConfirmDialog
        {...overlay}
        t={translate}
        useArchiveRequest={bindSnapshotSelector(request)}
        settleSessionArchive={settleSessionArchive}
        stopAndArchiveSession={stopAndArchiveSession}
      />,
    )
    const ask = (activity: SessionArchiveConfirmRequest['activity']): void => {
      act(() => { request.set({ sessionId: sid('one'), displayTitle: 'Busy session', activity }) })
    }
    return { settleSessionArchive, ask }
  }

  it('renders nothing until a confirmation is requested', () => {
    archiveDialog(vi.fn(async () => {}))
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('names the session and lists every reported family with its items, then stops and archives on confirm', async () => {
    const pending = Promise.withResolvers<undefined>()
    const stopAndArchiveSession = vi.fn(() => pending.promise)
    const { settleSessionArchive, ask } = archiveDialog(stopAndArchiveSession)
    ask([
      { kind: 'turn' },
      { kind: 'subagent', items: [{ id: 'child-1', label: 'reviewer' }, { id: 'child-2' }] },
      { kind: 'job', items: [{ id: 'bash-1', label: 'pnpm run build' }] },
      { kind: 'schedule', items: [{ id: 'schedule-1', label: 'check the build' }] },
    ])
    const dialog = screen.getByRole('dialog', { name: '停止并归档此会话？' })
    expect(dialog.textContent).toContain('“Busy session”仍有正在进行的工作')
    const lines = [...screen.getByRole('list', { name: '将被停止的工作' }).querySelectorAll('li')].map(li => li.textContent)
    expect(lines).toEqual([
      '进行中的回合',
      '2 个运行中的子智能体：reviewer、child-2',
      '1 个后台任务：pnpm run build',
      '1 条定时提醒：check the build',
    ])
    fireEvent.click(screen.getByRole('button', { name: '停止并归档' }))
    expect(stopAndArchiveSession).toHaveBeenCalledWith(sid('one'))
    // While the Host call is pending, closing is blocked and the status shows.
    expect(screen.getByRole('status').textContent).toBe('正在停止并归档…')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionArchive).not.toHaveBeenCalled()
    await act(async () => { pending.resolve(undefined) })
    expect(settleSessionArchive).toHaveBeenCalledOnce()
    expect(screen.queryByRole('dialog')).toBeNull()
  })

  it('keeps the dialog open with a rejection surfaced, and Cancel settles without archiving', async () => {
    const stopAndArchiveSession = vi.fn<SessionArchiveConfirmInjected['stopAndArchiveSession']>()
      .mockRejectedValueOnce(new Error('stop exploded'))
    const { settleSessionArchive, ask } = archiveDialog(stopAndArchiveSession)
    ask([{ kind: 'turn' }])
    fireEvent.click(screen.getByRole('button', { name: '停止并归档' }))
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('stop exploded') })
    expect(settleSessionArchive).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionArchive).toHaveBeenCalledOnce()
    expect(stopAndArchiveSession).toHaveBeenCalledOnce()
  })

  it('ignores Escape while the Host call is pending and reports a non-Error reason as text', async () => {
    const pending = Promise.withResolvers<undefined>()
    const stopAndArchiveSession = vi.fn<SessionArchiveConfirmInjected['stopAndArchiveSession']>()
      .mockReturnValueOnce(pending.promise)
    const { settleSessionArchive, ask } = archiveDialog(stopAndArchiveSession)
    ask([{ kind: 'turn' }])
    fireEvent.click(screen.getByRole('button', { name: '停止并归档' }))
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(settleSessionArchive).not.toHaveBeenCalled()
    await act(async () => { pending.reject('plain failure') })
    await waitFor(() => { expect(screen.getByRole('alert').textContent).toBe('plain failure') })
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(settleSessionArchive).toHaveBeenCalledOnce()
  })

  it('describes a family merged by another provider with the generic line', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}))
    ask([{ kind: 'probe', items: [{ id: 'probe-1' }] }])
    const lines = [...screen.getByRole('list', { name: '将被停止的工作' }).querySelectorAll('li')].map(li => li.textContent)
    expect(lines).toEqual(['1 项其他工作（probe）'])
  })

  it('selects the singular or plural English line by item count', () => {
    const { ask } = archiveDialog(vi.fn(async () => {}), tEn)
    ask([
      { kind: 'subagent', items: [{ id: 'child-1', label: 'reviewer' }] },
      { kind: 'job', items: [{ id: 'bash-1' }, { id: 'bash-2' }] },
      { kind: 'schedule', items: [{ id: 'schedule-1', label: 'check the build' }, { id: 'schedule-2', label: 'stand-up' }] },
      { kind: 'probe', items: [{ id: 'probe-1' }] },
    ])
    const lines = [...screen.getByRole('list', { name: 'Work that will be stopped' }).querySelectorAll('li')].map(li => li.textContent)
    expect(lines).toEqual([
      '1 running subagent: reviewer',
      '2 background jobs: bash-1, bash-2',
      '2 scheduled reminders: check the build, stand-up',
      '1 other item of work (probe)',
    ])
  })
})

// A provider outside this package may merge its own family into the kind map;
// the dialog must describe it without knowing its copy.
declare module '@deepseek-ai/dsh-workspace/types' {
  interface SessionActivityKindMap {
    probe: true
  }
}

function ToastFrame({ renderSlot }: PropsRenderSlots<'shell.overlay'>) {
  return renderSlot('shell.overlay', {})
}

describe('RowActionToast', () => {
  it('adds the archive filter action when the display mapping supplies no actions', () => {
    const instance = createWorkspaceViewStore().create()
    const dismissToast = vi.fn()
    const showArchived = vi.fn()
    const filter = { label: 'Show archived', onClick: showArchived }
    const renderFactorySlot = vi.fn<ArchiveToastEntryProps['renderFactorySlot']>(() => null)
    render(<ArchiveToastEntry {...standard} kind="archived" sessionId={ROW.sessionId} seq={1}
      t={t} useStore={bindSnapshotSelector(instance.store)} actions={instance.actions}
      dismissToast={dismissToast} renderFactorySlot={renderFactorySlot}
      display={() => ({ text: 'Archived', tone: 'success' })} filterAction={() => filter} />)
    expect(renderFactorySlot).toHaveBeenCalledWith('workspace.toast.content', {
      text: 'Archived', tone: 'success', actions: [filter], seq: 1, onDone: dismissToast,
    })
  })

  /** The notice surface over a test-owned notice source; dismissal clears the notice the way apply does. */
  async function toastSurface(
    viewState: { archivedFilter?: 'default' | 'show' | 'only' } = { archivedFilter: 'default' },
    translate = t,
  ) {
    const toast = createSnapshotStore<RowToastState | null>(null)
    const instance = createWorkspaceViewStore().create()
    // A v5 snapshot hydrates without the filter key; mirror it by dropping the
    // fresh store's default rather than writing an explicit undefined.
    const state = { ...instance.store.getSnapshot() }
    if (viewState.archivedFilter === undefined) delete state.archivedFilter
    else state.archivedFilter = viewState.archivedFilter
    const view = createSnapshotStore(state)
    const dismissToast = vi.fn(() => { toast.set(null) })
    const undoArchive = vi.fn()
    const showArchived = vi.fn()
    const openForkSource = vi.fn()
    const runtime = await SlotTestRuntime.create()
    onTestFinished(() => runtime.dispose())
    const locale = new LocaleRuntime(runtime.ctx)
    locale.setLocale(translate === tEn ? 'en' : 'zh')
    locale.register('workspace', { en, zh })
    runtime.ctx.provide('locale', locale)
    runtime.slots.installLocale(locale)
    await runtime.root.declare({ 'shell.overlay': { kind: 'list', scope: 'root' } }, ToastFrame)
    registerToasts(runtime.ctx, {
      ...createWorkspaceViewStore(),
      create: () => ({
        ...instance, store: view,
        getSnapshot: () => view.getSnapshot(),
        subscribe: listener => view.subscribe(listener),
      }),
    }, {
      undoArchive, showArchived, openForkSource,
    })
    runtime.slots.register({
      name: 'shell.overlay', id: 'workspace.row-toast',
      children: { 'workspace.toast': { kind: 'keyed', scope: 'root' } },
      inject: () => ({ hooks: { toast }, dismissToast }),
    }, RowActionToast)
    runtime.renderRoot()
    let seq = 0
    const notify = (notice: RowToast): void => {
      act(() => { toast.set({ ...notice, seq: ++seq }) })
    }
    return { dismissToast, undoArchive, showArchived, openForkSource, notify, locale, view }
  }

  it('updates locale and archive actions without restarting the same notice', async () => {
    const { notify, locale, view, dismissToast } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind: 'archived', sessionId: sid('one') })
      const alert = screen.getByRole('alert')
      act(() => { vi.advanceTimersByTime(3000) })
      act(() => { locale.setLocale('en'); view.set({ ...view.getSnapshot(), archivedFilter: 'show' }) })
      expect(screen.getByRole('alert')).toBe(alert)
      expect(alert.textContent).toContain('Session archived')
      expect(screen.queryByRole('button', { name: 'filter archived sessions' })).toBeNull()
      act(() => { vi.advanceTimersByTime(3999) })
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(dismissToast).toHaveBeenCalledOnce()
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders nothing without a notice', async () => {
    await toastSurface()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.body.textContent).toBe('')
  })

  it.each([
    ['zh', t, '请先打开原会话完成迁移，再创建分支', '打开原会话'],
    ['en', tEn, 'Open the original session to complete migration before creating a branch.', 'Open original session'],
  ] as const)('keeps the %s fork notice after menu unmount and opens only on its action', async (_locale, translate, message, action) => {
    const { dismissToast, openForkSource, notify } = await toastSurface(undefined, translate)
    const forkSession = vi.fn((sessionId: SessionId) => { notify({ kind: 'forkRequiresOpen', sessionId }) })
    forkSession(ROW.sessionId)

    expect(screen.queryByRole('menuitem')).toBeNull()
    expect(screen.getByRole('alert').textContent).toContain(message)
    expect(openForkSource).not.toHaveBeenCalled()
    expect(forkSession).toHaveBeenCalledOnce()
    fireEvent.click(screen.getByRole('button', { name: action }))
    expect(dismissToast).toHaveBeenCalledOnce()
    expect(openForkSource).toHaveBeenCalledExactlyOnceWith(sid('one'))
    expect(callOrder(dismissToast)).toBeLessThan(callOrder(openForkSource))
    expect(forkSession).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it.each([t, tEn])('reports clipboard success and failure through the global toast', async (translate) => {
    const { notify } = await toastSurface(undefined, translate)
    notify({ kind: 'sessionIdCopied' })
    expect(screen.getByRole('alert').textContent).toBe(translate('toast.sessionIdCopied'))
    notify({ kind: 'sessionIdCopyFailed' })
    expect(screen.getByRole('alert').textContent).toBe(translate('toast.sessionIdCopyFailed'))
  })

  it.each([t, tEn])('replaces other notices with plain shortcut fork failures and only keeps the latest', async (translate) => {
    const { dismissToast, notify } = await toastSurface(undefined, translate)
    vi.useFakeTimers()
    try {
      notify({ kind: 'archived', sessionId: sid('one') })
      act(() => { vi.advanceTimersByTime(1000) })
      notify({ kind: 'shortcutForkFailed', reason: 'unavailable' })
      const first = screen.getByRole('alert')
      expect(first.textContent).toBe(translate('shortcut.noCompletedTurn'))
      expect(first.querySelector('svg')).toBeNull()
      expect(first.querySelector('button')).toBeNull()
      act(() => { vi.advanceTimersByTime(3000) })
      expect(screen.getByRole('alert')).toBe(first)
      notify({ kind: 'shortcutForkFailed', reason: 'failed' })
      const retry = screen.getByRole('alert')
      expect(retry).not.toBe(first)
      expect(retry.textContent).toBe(translate('shortcut.forkFailed'))
      expect(retry.querySelector('svg')).toBeNull()
      act(() => { vi.advanceTimersByTime(3999) })
      expect(screen.getAllByRole('alert')).toEqual([retry])
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()

      notify({ kind: 'shortcutForkFailed', reason: 'failed' })
      act(() => { vi.advanceTimersByTime(1000) })
      notify({ kind: 'sessionIdCopied' })
      const latest = screen.getByRole('alert')
      expect(latest.textContent).toBe(translate('toast.sessionIdCopied'))
      act(() => { vi.advanceTimersByTime(3000) })
      expect(screen.getAllByRole('alert')).toEqual([latest])
      expect(dismissToast).toHaveBeenCalledOnce()
      act(() => { vi.advanceTimersByTime(1000) })
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the stopped-and-archived notice offers the same undo and filter actions under its own wording', async () => {
    const { dismissToast, undoArchive, showArchived, notify } = await toastSurface()
    notify({ kind: 'stoppedAndArchived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('已停止并归档，可撤销或筛选已归档会话')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(undoArchive).toHaveBeenCalledWith(sid('one'))
    expect(callOrder(dismissToast)).toBeLessThan(callOrder(undoArchive))

    notify({ kind: 'stoppedAndArchived', sessionId: sid('two') })
    fireEvent.click(screen.getByRole('button', { name: '筛选已归档会话' }))
    expect(dismissToast).toHaveBeenCalledTimes(2)
    expect(showArchived).toHaveBeenCalledOnce()
    expect(callOrder(dismissToast, 1)).toBeLessThan(callOrder(showArchived))
    expect(undoArchive).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
  })


  it.each(['archived', 'stoppedAndArchived'] as const)('renders a %s follow-up in the same toast with undo', async (kind) => {
    const { notify, undoArchive } = await toastSurface()
    notify({ kind, sessionId: sid('one'), message: '已归档，工作树将被清理', tone: 'success' })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    expect(screen.getByRole('alert').textContent).toContain('已归档，工作树将被清理')
    notify({ kind, sessionId: sid('one'), message: '已归档，工作树清理失败', tone: 'warning' })
    expect(screen.getAllByRole('alert')).toHaveLength(1)
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(undoArchive).toHaveBeenCalledWith(sid('one'))
  })

  it('the archived notice takes itself down, then undoes the archive or shows the archived rows', async () => {
    const { dismissToast, undoArchive, showArchived, notify } = await toastSurface()
    notify({ kind: 'archived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('会话已归档，可撤销或筛选已归档会话')
    fireEvent.click(screen.getByRole('button', { name: '撤销' }))
    expect(dismissToast).toHaveBeenCalledOnce()
    expect(undoArchive).toHaveBeenCalledWith(sid('one'))
    expect(callOrder(dismissToast)).toBeLessThan(callOrder(undoArchive))
    expect(showArchived).not.toHaveBeenCalled()
    expect(screen.queryByRole('alert')).toBeNull()

    notify({ kind: 'archived', sessionId: sid('two') })
    fireEvent.click(screen.getByRole('button', { name: '筛选已归档会话' }))
    expect(dismissToast).toHaveBeenCalledTimes(2)
    expect(showArchived).toHaveBeenCalledOnce()
    expect(callOrder(dismissToast, 1)).toBeLessThan(callOrder(showArchived))
    expect(undoArchive).toHaveBeenCalledOnce()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('treats a view without a persisted filter as the hidden default and keeps the filter action', async () => {
    const { notify } = await toastSurface({})
    notify({ kind: 'archived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('会话已归档，可撤销或筛选已归档会话')
  })

  it.each(['show', 'only'] as const)('omits the filter action while the %s filter already shows archived rows', async (archivedFilter) => {
    const { notify } = await toastSurface({ archivedFilter })
    notify({ kind: 'archived', sessionId: sid('one') })
    expect(screen.getByRole('alert').textContent).toBe('会话已归档，可撤销')
    expect(screen.queryByRole('button', { name: '筛选已归档会话' })).toBeNull()
    expect(screen.getByRole('button', { name: '撤销' })).toBeTruthy()
  })

  it.each([
    ['pinFailed', '置顶失败，请稍后重试'],
    ['unpinFailed', '取消置顶失败，请稍后重试'],
    ['archivedNotOpenable', '已归档对话暂时无法查看，请取消归档后查看'],
    ['defaultWorkspaceFailed', '无法创建默认工作区，请通过“选择工作区”选择文件夹'],
  ] as const)('shows the %s warning and takes it down when its hold ends', async (kind, text) => {
    const { dismissToast, notify } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind })
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toBe(text)
      expect(alert.querySelector('button')).toBeNull()
      act(() => { vi.advanceTimersByTime(4000) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a refused creation with the Host reason and holds it as long as the archived notice', async () => {
    const { dismissToast, notify } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind: 'createFailed', message: 'agent-preset/invalid: agent-presets: preset "broken" failed to mount' })
      const alert = screen.getByRole('alert')
      expect(alert.textContent).toBe('新建会话失败：agent-preset/invalid: agent-presets: preset "broken" failed to mount')
      expect(alert.querySelector('button')).toBeNull()
      act(() => { vi.advanceTimersByTime(4000) })
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(3000) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('the archived notice holds longer than a plain notice, and a repeat restarts its hold', async () => {
    const { dismissToast, notify } = await toastSurface()
    vi.useFakeTimers()
    try {
      notify({ kind: 'archived', sessionId: sid('one') })
      act(() => { vi.advanceTimersByTime(4000) })
      expect(screen.getByRole('alert')).toBeTruthy()
      notify({ kind: 'archived', sessionId: sid('two') })
      act(() => { vi.advanceTimersByTime(6999) })
      expect(dismissToast).not.toHaveBeenCalled()
      act(() => { vi.advanceTimersByTime(1) })
      expect(dismissToast).toHaveBeenCalledOnce()
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('SessionDeleteConfirmDialog', () => {
  function deleteDialog(deleteSession: SessionDeleteDialogInjected['deleteSession']) {
    const request = createSnapshotStore<SessionDeleteTarget | null>(null)
    const settleSessionDelete = vi.fn(() => { request.set(null) })
    render(
      <SessionDeleteConfirmDialog
        {...overlay}
        useDeleteRequest={bindSnapshotSelector(request)}
        settleSessionDelete={settleSessionDelete}
        deleteSession={deleteSession}
      />,
    )
    const ask = (sessionId: string, displayTitle: string): void => {
      act(() => { request.set({ sessionId: sid(sessionId), displayTitle }) })
    }
    return { settleSessionDelete, ask }
  }

  it('renders nothing until a delete is requested', () => {
    deleteDialog(vi.fn(async () => {}))
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.body.textContent).toBe('')
  })

  it('renders confirmation modal and settles when cancelled', () => {
    const deleteSession = vi.fn(async () => {})
    const { settleSessionDelete, ask } = deleteDialog(deleteSession)
    ask('del-1', 'Target session')
    expect(screen.getByRole('dialog', { name: '删除会话' })).toBeTruthy()
    expect(screen.getByText('将永久删除“Target session”的会话记录，不可恢复。')).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(settleSessionDelete).toHaveBeenCalledOnce()
    expect(deleteSession).not.toHaveBeenCalled()
  })

  it('executes delete, shows pending status, and settles on success', async () => {
    const pending = Promise.withResolvers<undefined>()
    const deleteSession = vi.fn(() => pending.promise)
    const { settleSessionDelete, ask } = deleteDialog(deleteSession)
    ask('del-1', 'Target session')
    const confirmButton = screen.getByRole('button', { name: '删除会话' })
    fireEvent.click(confirmButton)
    expect(deleteSession).toHaveBeenCalledWith(sid('del-1'))
    expect(screen.getByRole('status').textContent).toBe('正在删除会话…')
    await act(async () => {
      pending.resolve(undefined)
    })
    expect(settleSessionDelete).toHaveBeenCalledOnce()
  })

  it('displays the error message when deletion fails', async () => {
    const deleteSession = vi.fn(async () => { throw new Error('disk failure') })
    const { settleSessionDelete, ask } = deleteDialog(deleteSession)
    ask('del-1', 'Target session')
    const confirmButton = screen.getByRole('button', { name: '删除会话' })
    await act(async () => {
      fireEvent.click(confirmButton)
    })
    expect(deleteSession).toHaveBeenCalledWith(sid('del-1'))
    expect(screen.getByRole('alert').textContent).toBe('disk failure')
    expect(settleSessionDelete).not.toHaveBeenCalled()
  })

  it('shows linked subagent cascade count, running-work block, and partial failure retry list', async () => {
    const childOne: SessionSummary = {
      id: sid('child-1'), displayTitle: 'Child 1', running: false, blank: false,
      updatedAt: 2, parentId: sid('root-1'), origin: 'subagent', retainedBy: {},
    }
    const rootRunning: SessionSummary = {
      id: sid('root-1'), displayTitle: 'Root', running: true, blank: false,
      updatedAt: 3, retainedBy: {},
    }
    const runningList: SessionListState = {
      ids: [rootRunning.id, childOne.id],
      byId: { [rootRunning.id]: rootRunning, [childOne.id]: childOne },
      phase: 'ready',
      projectionsBySession: {},
    }
    const request = createSnapshotStore<SessionDeleteTarget | null>({
      sessionId: sid('root-1'), displayTitle: 'Root',
    })
    const deleteSession = vi.fn(async () => ({
      deleted: false,
      deletedIds: [sid('child-1')],
      partial: true,
      failed: { sessionId: sid('root-1'), code: 'workspace/session-live', message: 'root locked' },
      remainingIds: [sid('root-1')],
    }))
    const settleSessionDelete = vi.fn(() => { request.set(null) })

    const view = render(
      <SessionDeleteConfirmDialog
        {...overlay}
        useSessions={hook(runningList)}
        useDeleteRequest={bindSnapshotSelector(request)}
        settleSessionDelete={settleSessionDelete}
        deleteSession={deleteSession}
      />,
    )
    expect(screen.getByText('将同时永久删除 1 个关联子智能体会话。')).toBeTruthy()
    expect(screen.getByText('会话仍有运行中的工作，请先停止后再删除。')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '删除会话' }).disabled).toBe(true)

    // Once idle, partial failure keeps the dialog open with a retryable list.
    const idleList: SessionListState = {
      ...runningList,
      byId: { ...runningList.byId, [rootRunning.id]: { ...rootRunning, running: false } },
    }
    view.rerender(
      <SessionDeleteConfirmDialog
        {...overlay}
        useSessions={hook(idleList)}
        useDeleteRequest={bindSnapshotSelector(request)}
        settleSessionDelete={settleSessionDelete}
        deleteSession={deleteSession}
      />,
    )
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '删除会话' }))
    })
    expect(settleSessionDelete).not.toHaveBeenCalled()
    expect(screen.getByText('部分子会话已删除，但以下会话删除失败，可重试：')).toBeTruthy()
    expect(screen.getByText('root locked')).toBeTruthy()
    expect(screen.getByRole('button', { name: '重试删除' })).toBeTruthy()
  })
})

describe('SessionPreviewOverlay', () => {
  const makeRecord = (seq: number, text: string, type = 'assistant/message') => ({
    type: 'event' as const,
    event: { seq, type, time: seq * 1000, data: { content: text } },
  })

  it('aligns native pagination constants, loops with JUMP_PAGE_OPTIONS for focusSeq, and hands off focus on open', async () => {
    expect(PREVIEW_HISTORY_PAGE_OPTIONS).toEqual({
      maxMessages: 500,
      turnWindow: { minMessages: 50, minTurns: 2 },
    })
    expect(PREVIEW_JUMP_PAGE_OPTIONS).toEqual({
      maxMessages: 500,
      turnWindow: { minMessages: 200, minTurns: 2 },
    })

    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 12,
      highlightQuery: 'needle',
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const previewSession = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async (req) => {
      if (req.beforeSeq === undefined) {
        return {
          sessionId: one.id,
          isArchived: false,
          sourceKind: 'standard',
          cursor: 50,
          hasMore: true,
          records: [makeRecord(40, 'later message'), makeRecord(50, 'latest message')],
        }
      }
      return {
        sessionId: one.id,
        isArchived: false,
        sourceKind: 'standard',
        cursor: 39,
        hasMore: false,
        records: [makeRecord(12, 'found needle here'), makeRecord(25, 'middle message')],
        matchRanges: { 12: [{ start: 6, end: 12 }] },
      }
    })
    const searchSessionEvents: NonNullable<SessionPreviewOverlayInjected['searchSessionEvents']> = vi.fn(async () => ({
      items: [{ seq: 12, eventType: 'assistant/message', time: 12_000, snippet: 'found needle here', matchRanges: [{ start: 6, end: 12 }] }],
      hasMore: false,
    }))
    const closePreview = vi.fn(() => { targetStore.set(null) })
    const openSession = vi.fn()

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={closePreview}
        previewSession={previewSession}
        searchSessionEvents={searchSessionEvents}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={openSession}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('needle')).toBeTruthy()
    })
    expect(previewSession).toHaveBeenCalledTimes(2)
    expect(previewSession).toHaveBeenNthCalledWith(1, {
      sessionId: one.id,
      ...PREVIEW_JUMP_PAGE_OPTIONS,
      query: 'needle',
    }, expect.any(AbortSignal))
    expect(previewSession).toHaveBeenNthCalledWith(2, {
      sessionId: one.id,
      beforeSeq: 40,
      ...PREVIEW_JUMP_PAGE_OPTIONS,
      query: 'needle',
    }, expect.any(AbortSignal))
    expect(searchSessionEvents).toHaveBeenCalledWith(
      { sessionId: one.id, query: 'needle', queryMode: 'terms', limit: 50 },
      expect.any(AbortSignal),
    )

    // Click another message to update currentFocusSeq, then click Open.
    fireEvent.click(screen.getByText('middle message'))
    fireEvent.click(screen.getByRole('button', { name: '打开' }))
    expect(closePreview).toHaveBeenCalledOnce()
    expect(openSession).toHaveBeenCalledExactlyOnceWith(one.id, { focusSeq: 25, highlightQuery: 'needle' })
  })

  it('handles three-state transitions and blocks openSession when concurrent archiveRequestSeq keeps session archived', async () => {
    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 5,
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set([one.id]))
    const sessionsStore = createSnapshotStore<SessionListState>(sessions)
    let stillArchived = true
    const unarchiveSession = vi.fn(async () => {})
    const closePreview = vi.fn(() => { targetStore.set(null) })
    const openSession = vi.fn()
    const previewSession: SessionPreviewOverlayInjected['previewSession'] = vi.fn(async () => ({
      sessionId: one.id,
      isArchived: true,
      sourceKind: 'voice-edge',
      cursor: 5,
      hasMore: false,
      records: [makeRecord(5, 'archived mirror content', 'voice-edge/sync')],
    }))

    render(
      <SessionPreviewOverlay
        {...overlay}
        useSessions={bindSnapshotSelector(sessionsStore)}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={closePreview}
        previewSession={previewSession}
        unarchiveSession={unarchiveSession}
        isSessionArchived={() => stillArchived}
        openSession={openSession}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('archived mirror content')).toBeTruthy()
    })
    const mirrorBadge = screen.getByText('Mirror')
    const readOnlyBadge = screen.getByText('只读预览')
    const primaryBtn = screen.getByRole('button', { name: '取消归档并打开' })
    expect(mirrorBadge.closest('[class*="footerBadges"]')).toBe(readOnlyBadge.closest('[class*="footerBadges"]'))
    expect(mirrorBadge.closest('[class*="footerBar"]')).toBe(primaryBtn.closest('[class*="footerBar"]'))

    // Concurrent re-archive race: isSessionArchived still true -> must NOT call openSession.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '取消归档并打开' }))
    })
    expect(unarchiveSession).toHaveBeenCalledOnce()
    expect(openSession).not.toHaveBeenCalled()
    expect(closePreview).not.toHaveBeenCalled()
    expect(screen.getByRole('alert').textContent).toBe('会话仍处于归档状态，请重试取消归档后再打开。')

    // Reactive archive flip while reading switches button in place without dropping content.
    act(() => {
      stillArchived = false
      archivedStore.set(new Set())
    })
    expect(screen.getByRole('button', { name: '打开' })).toBeTruthy()
    expect(screen.getByText('archived mirror content')).toBeTruthy()

    // External deletion disables the primary button and displays deleted status.
    act(() => {
      sessionsStore.set({ ids: [], byId: {}, phase: 'ready', projectionsBySession: {} })
    })
    expect(screen.getByText('该会话已删除')).toBeTruthy()
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '打开' }).disabled).toBe(true)
  })

  it('extracts and highlights text from voice-edge/sync records carrying data.messages arrays', async () => {
    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      highlightQuery: 'needle',
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const syncRecord = {
      type: 'event' as const,
      event: {
        seq: 7,
        type: 'voice-edge/sync',
        time: 7_000,
        data: {
          messages: [
            { text: '  first sync line  ' },
            { text: '   ' },
            { ignored: true },
            { text: 'second needle line' },
          ],
        },
      },
    }
    const previewSession: SessionPreviewOverlayInjected['previewSession'] = vi.fn(async () => ({
      sessionId: one.id,
      isArchived: false,
      sourceKind: 'voice-edge',
      cursor: 7,
      hasMore: false,
      records: [syncRecord],
      // 'first sync line\nsecond '.length === 23, 'needle'.length === 6
      matchRanges: { 7: [{ start: 23, end: 29 }] },
    }))

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('needle')).toBeTruthy()
    })
    const row = document.querySelector<HTMLElement>('[data-preview-seq="7"]')
    expect(row).not.toBeNull()
    const body = row?.querySelector('p')
    expect(body?.textContent).toBe('first sync line\nsecond needle line')
    const mark = row?.querySelector('mark')
    expect(mark?.textContent).toBe('needle')
  })

  it('scrolls after commit on initial focusSeq, cross-page jumpToMatch, and 120-entry search hits', async () => {
    const scrolled: Array<{ tag: string; seq: string | undefined; arg: ScrollIntoViewOptions | boolean | undefined }> = []
    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement, arg?: ScrollIntoViewOptions | boolean) {
        scrolled.push({
          tag: this.tagName,
          seq: this.closest<HTMLElement>('[data-preview-seq]')?.dataset.previewSeq,
          arg,
        })
      }),
    })
    onTestFinished(() => {
      if (originalDescriptor === undefined) {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      } else {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalDescriptor)
      }
    })

    // Part 1: initial focusSeq + cross-page jumpToMatch (prefers scrolling the <mark> highlight to center).
    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 50,
      highlightQuery: 'needle',
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const previewSession = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async (req) => {
      if (req.beforeSeq === undefined) {
        return {
          sessionId: one.id,
          isArchived: false,
          sourceKind: 'standard',
          cursor: 50,
          hasMore: true,
          records: [makeRecord(40, 'older context'), makeRecord(50, 'later needle match')],
          matchRanges: { 50: [{ start: 6, end: 12 }] },
        }
      }
      return {
        sessionId: one.id,
        isArchived: false,
        sourceKind: 'standard',
        cursor: 39,
        hasMore: false,
        records: [makeRecord(10, 'early needle match')],
        matchRanges: { 10: [{ start: 6, end: 12 }] },
      }
    })
    const searchSessionEvents: NonNullable<SessionPreviewOverlayInjected['searchSessionEvents']> = vi.fn(async () => ({
      items: [
        { seq: 10, eventType: 'assistant/message', time: 10_000, snippet: 'early needle match', matchRanges: [{ start: 6, end: 12 }] },
        { seq: 50, eventType: 'assistant/message', time: 50_000, snippet: 'later needle match', matchRanges: [{ start: 6, end: 12 }] },
      ],
      hasMore: false,
    }))

    const view = render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        searchSessionEvents={searchSessionEvents}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(scrolled).toContainEqual({ tag: 'MARK', seq: '50', arg: { block: 'center' } })
    })
    const readOnlyBadge = screen.getByText('只读预览')
    const openBtn = screen.getByRole('button', { name: '打开' })
    expect(readOnlyBadge.closest('[class*="footerBar"]')).toBe(openBtn.closest('[class*="footerBar"]'))
    await waitFor(() => {
      expect(screen.getByText('命中 2/2')).toBeTruthy()
    })

    fireEvent.click(screen.getByRole('button', { name: '上一处命中' }))

    await waitFor(() => {
      expect(scrolled).toContainEqual({ tag: 'MARK', seq: '10', arg: { block: 'center' } })
    })
    expect(previewSession).toHaveBeenCalledTimes(2)
    view.unmount()

    // Part 2: 120-entry session scrolls directly to the 100th entry's <mark> in one shot
    // without unmounting it, pulling to top, or triggering loadOlder.
    scrolled.length = 0
    const largeRecords = Array.from({ length: 120 }, (_, i) => (
      i + 1 === 100
        ? makeRecord(100, 'target needle hit at row 100')
        : makeRecord(i + 1, `conversation row ${String(i + 1)}`)
    ))
    const largeTarget = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 100,
      highlightQuery: 'needle',
    })
    const largePreview = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async () => ({
      sessionId: one.id,
      isArchived: false,
      sourceKind: 'standard',
      cursor: 120,
      hasMore: true,
      records: largeRecords,
      matchRanges: { 100: [{ start: 7, end: 13 }] },
    }))
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement, arg?: ScrollIntoViewOptions | boolean) {
        scrolled.push({
          tag: this.tagName,
          seq: this.closest<HTMLElement>('[data-preview-seq]')?.dataset.previewSeq,
          arg,
        })
        const viewport = this.closest<HTMLElement>('[data-testid="session-preview-viewport"]')
        if (viewport !== null) {
          viewport.scrollTop = 6400
          viewport.dispatchEvent(new Event('scroll'))
        }
      }),
    })

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(largeTarget)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={largePreview}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(scrolled).toEqual([{ tag: 'MARK', seq: '100', arg: { block: 'center' } }])
    })
    const viewport = screen.getByTestId('session-preview-viewport')
    expect(viewport.scrollTop).toBe(6400)
    const targetRow = document.querySelector<HTMLElement>('[data-preview-seq="100"]')
    expect(targetRow).not.toBeNull()
    expect(targetRow?.querySelector('mark')?.textContent).toBe('needle')
    expect(viewport.querySelectorAll('[aria-hidden="true"]')).toHaveLength(0)
    fireEvent.scroll(viewport)
    expect(viewport.scrollTop).toBe(6400)
    expect(largePreview).toHaveBeenCalledTimes(1)
  })

  it('renders assistant/message data.message.content blocks, filters system-injected user records and internal events, and syncs match navigation', async () => {
    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 2,
      highlightQuery: 'needle',
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const previewSession: SessionPreviewOverlayInjected['previewSession'] = vi.fn(async () => ({
      sessionId: one.id,
      isArchived: false,
      sourceKind: 'standard',
      cursor: 9,
      hasMore: false,
      records: [
        // System-injected user/message records must be excluded.
        {
          type: 'event' as const,
          event: {
            seq: 1,
            type: 'user/message',
            time: 1_000,
            data: { content: 'Time sampled while preparing turn 1 needle', source: { kind: 'time-context' } },
          },
        },
        {
          type: 'event' as const,
          event: {
            seq: 2,
            type: 'user/message',
            time: 2_000,
            data: { content: 'real user needle question', source: { kind: 'user' } },
          },
        },
        {
          type: 'event' as const,
          event: {
            seq: 3,
            type: 'user/message',
            time: 3_000,
            data: { content: '<system-reminder>agent instructions needle</system-reminder>', source: { kind: 'agent-instructions' } },
          },
        },
        {
          type: 'event' as const,
          event: {
            seq: 4,
            type: 'tool/call',
            time: 4_000,
            data: { text: 'internal tool call needle' },
          },
        },
        {
          type: 'event' as const,
          event: {
            seq: 5,
            type: 'assistant/message',
            time: 5_000,
            data: {
              message: {
                role: 'assistant',
                content: [
                  { type: 'reasoning', text: 'hidden chain of thought' },
                  { type: 'tool-call', text: 'hidden tool call' },
                  { type: 'text', text: 'assistant block needle answer' },
                ],
              },
            },
          },
        },
        {
          type: 'event' as const,
          event: {
            seq: 6,
            type: 'assistant/message',
            time: 6_000,
            data: {
              message: {
                role: 'assistant',
                content: 'assistant string needle reply',
              },
            },
          },
        },
      ],
      matchRanges: {
        1: [{ start: 36, end: 42 }],
        2: [{ start: 10, end: 16 }],
        3: [{ start: 36, end: 42 }],
        5: [{ start: 16, end: 22 }],
        6: [{ start: 17, end: 23 }],
      },
    }))
    const searchSessionEvents: NonNullable<SessionPreviewOverlayInjected['searchSessionEvents']> = vi.fn(async () => ({
      items: [
        { seq: 1, eventType: 'user/message', time: 1_000, snippet: 'time-context needle', matchRanges: [{ start: 13, end: 19 }] },
        { seq: 2, eventType: 'user/message', time: 2_000, snippet: 'real user needle question', matchRanges: [{ start: 10, end: 16 }] },
        { seq: 4, eventType: 'tool/call', time: 4_000, snippet: 'internal tool call needle', matchRanges: [{ start: 19, end: 25 }] },
        { seq: 5, eventType: 'assistant/message', time: 5_000, snippet: 'assistant block needle answer', matchRanges: [{ start: 16, end: 22 }] },
        { seq: 6, eventType: 'assistant/message', time: 6_000, snippet: 'assistant string needle reply', matchRanges: [{ start: 17, end: 23 }] },
      ],
      hasMore: false,
    }))

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        searchSessionEvents={searchSessionEvents}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('命中 1/3')).toBeTruthy()
    })

    // Real user message and both assistant/message variants are rendered; reasoning/tool-call/system-injected are excluded.
    expect(document.querySelector('[data-preview-seq="1"]')).toBeNull()
    const userRow = document.querySelector<HTMLElement>('[data-preview-seq="2"]')
    expect(userRow?.dataset.previewRole).toBe('user')
    expect(userRow?.getAttribute('aria-label')).toBe('用户 #2')
    expect(userRow?.textContent).toBe('real user needle question')
    expect(userRow?.querySelector('[class*="bubble"]')).not.toBeNull()
    expect(document.querySelector('[data-preview-seq="3"]')).toBeNull()
    expect(document.querySelector('[data-preview-seq="4"]')).toBeNull()
    const assistantBlockRow = document.querySelector<HTMLElement>('[data-preview-seq="5"]')
    expect(assistantBlockRow?.dataset.previewRole).toBe('assistant')
    expect(assistantBlockRow?.getAttribute('aria-label')).toBe('助手 #5')
    expect(assistantBlockRow?.textContent).toBe('assistant block needle answer')
    expect(assistantBlockRow?.querySelector('[class*="bubble"]')).toBeNull()
    expect(assistantBlockRow?.textContent).not.toContain('hidden chain of thought')
    const assistantStringRow = document.querySelector<HTMLElement>('[data-preview-seq="6"]')
    expect(assistantStringRow?.dataset.previewRole).toBe('assistant')
    expect(assistantStringRow?.textContent).toBe('assistant string needle reply')

    // Multi-match navigation buttons are enabled and advance through 1/3 -> 2/3 -> 3/3.
    const prevButton = screen.getByRole<HTMLButtonElement>('button', { name: '上一处命中' })
    const nextButton = screen.getByRole<HTMLButtonElement>('button', { name: '下一处命中' })
    expect(prevButton.disabled).toBe(false)
    expect(nextButton.disabled).toBe(false)
    fireEvent.click(nextButton)
    expect(screen.getByText('命中 2/3')).toBeTruthy()
    fireEvent.click(nextButton)
    expect(screen.getByText('命中 3/3')).toBeTruthy()
  })

  it('disables match prev/next buttons for a single match and warns on non-abort searchSessionEvents errors', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warnSpy.mockRestore() })

    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 5,
      highlightQuery: 'needle',
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const previewSession: SessionPreviewOverlayInjected['previewSession'] = vi.fn(async () => ({
      sessionId: one.id,
      isArchived: false,
      sourceKind: 'standard',
      cursor: 5,
      hasMore: false,
      records: [makeRecord(5, 'only needle match')],
      matchRanges: { 5: [{ start: 5, end: 11 }] },
    }))
    const searchSessionEvents: NonNullable<SessionPreviewOverlayInjected['searchSessionEvents']> = vi.fn(async () => {
      throw new TypeError('search failed')
    })

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        searchSessionEvents={searchSessionEvents}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('命中 1/1')).toBeTruthy()
    })
    await waitFor(() => {
      expect(warnSpy).toHaveBeenCalled()
    })
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '上一处命中' }).disabled).toBe(true)
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '下一处命中' }).disabled).toBe(true)
  })

  it('surfaces loadError and preserves active match index when cross-page jumpToMatch rejects', async () => {
    const unhandledRejections: unknown[] = []
    const onUnhandled = (reason: unknown): void => { unhandledRejections.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    onTestFinished(() => { process.off('unhandledRejection', onUnhandled) })

    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 10,
      highlightQuery: 'needle',
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    let failJumpPage = true
    const previewSession = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async (req) => {
      if (req.beforeSeq === undefined) {
        return {
          sessionId: one.id,
          isArchived: false,
          sourceKind: 'standard',
          cursor: 10,
          hasMore: true,
          records: [makeRecord(10, 'latest needle match')],
          matchRanges: { 10: [{ start: 7, end: 13 }] },
        }
      }
      if (failJumpPage) {
        throw new Error('jump page failed')
      }
      return {
        sessionId: one.id,
        isArchived: false,
        sourceKind: 'standard',
        cursor: 2,
        hasMore: false,
        records: [makeRecord(2, 'older needle match')],
        matchRanges: { 2: [{ start: 6, end: 12 }] },
      }
    })
    const searchSessionEvents: NonNullable<SessionPreviewOverlayInjected['searchSessionEvents']> = vi.fn(async () => ({
      items: [
        { seq: 2, eventType: 'user/message', time: 2_000, snippet: 'older needle match', matchRanges: [{ start: 6, end: 12 }] },
        { seq: 10, eventType: 'user/message', time: 10_000, snippet: 'latest needle match', matchRanges: [{ start: 7, end: 13 }] },
      ],
      hasMore: false,
    }))

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        searchSessionEvents={searchSessionEvents}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('命中 2/2')).toBeTruthy()
    })

    const prevButton = screen.getByRole<HTMLButtonElement>('button', { name: '上一处命中' })
    fireEvent.click(prevButton)

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('jump page failed')
    })
    expect(screen.getByText('命中 2/2')).toBeTruthy()
    expect(unhandledRejections).toEqual([])

    // Retrying clears the stale error and advances to the earlier match once the page loads.
    failJumpPage = false
    fireEvent.click(prevButton)

    await waitFor(() => {
      expect(screen.getByText('命中 1/2')).toBeTruthy()
    })
    expect(screen.queryByRole('alert')).toBeNull()
    expect(unhandledRejections).toEqual([])
  })

  it('does not trigger loadOlder when initial or programmatic positioning lands near top without upward scroll', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })

    const originalDescriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement) {
        const viewport = this.closest<HTMLElement>('[data-testid="session-preview-viewport"]')
        if (viewport !== null) {
          viewport.scrollTop = 12
          viewport.dispatchEvent(new Event('scroll'))
        }
      }),
    })
    onTestFinished(() => {
      if (originalDescriptor === undefined) {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      } else {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalDescriptor)
      }
    })

    // Case 1: programmatic focusSeq lands near top (scrollTop = 12 <= 40).
    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 40,
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const previewSession = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async () => ({
      sessionId: one.id,
      isArchived: false,
      sourceKind: 'standard',
      cursor: 50,
      hasMore: true,
      records: [makeRecord(40, 'near top message'), makeRecord(50, 'later message')],
    }))

    const view = render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('near top message')).toBeTruthy()

    const viewport = screen.getByTestId('session-preview-viewport')
    expect(viewport.scrollTop).toBe(12)
    fireEvent.scroll(viewport)
    // Even after the 150ms programmatic scroll guard expires, stationary or downward scroll near top must not loadOlder.
    act(() => { vi.advanceTimersByTime(200) })
    fireEvent.scroll(viewport)
    viewport.scrollTop = 28
    fireEvent.scroll(viewport)
    expect(previewSession).toHaveBeenCalledTimes(1)
    view.unmount()

    // Case 2: initial load without focusSeq starts at scrollTop = 0; non-upward scroll near top must not loadOlder.
    const initialTargetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
    })
    const initialPreview = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async () => ({
      sessionId: one.id,
      isArchived: false,
      sourceKind: 'standard',
      cursor: 50,
      hasMore: true,
      records: [makeRecord(40, 'initial top message'), makeRecord(50, 'initial bottom message')],
    }))

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(initialTargetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={initialPreview}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('initial top message')).toBeTruthy()
    const initialViewport = screen.getByTestId('session-preview-viewport')
    initialViewport.scrollTop = 0
    fireEvent.scroll(initialViewport)
    initialViewport.scrollTop = 20
    fireEvent.scroll(initialViewport)
    expect(initialPreview).toHaveBeenCalledTimes(1)
  })

  it('triggers loadOlder only on manual upward scroll and compensates viewport scrollTop by real scrollHeight delta without chaining', async () => {
    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const initialRecords = Array.from({ length: 90 }, (_, i) => makeRecord(i + 21, `existing message ${String(i + 21)}`))
    const olderRecords = Array.from({ length: 20 }, (_, i) => makeRecord(i + 1, `older prepended message ${String(i + 1)}`))
    const previewSession = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async (req) => {
      if (req.beforeSeq === undefined) {
        return {
          sessionId: one.id,
          isArchived: false,
          sourceKind: 'standard',
          cursor: 110,
          hasMore: true,
          records: initialRecords,
        }
      }
      return {
        sessionId: one.id,
        isArchived: false,
        sourceKind: 'standard',
        cursor: 20,
        hasMore: true,
        records: olderRecords,
      }
    })

    render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await waitFor(() => {
      expect(screen.getByText('existing message 21')).toBeTruthy()
    })

    const viewport = screen.getByTestId('session-preview-viewport')
    Object.defineProperty(viewport, 'scrollHeight', {
      configurable: true,
      get: () => (viewport.querySelector('[data-preview-seq="1"]') !== null ? 9200 : 6000),
    })

    // Scrolling downward to 200 establishes previous scroll position without loading older messages.
    viewport.scrollTop = 200
    fireEvent.scroll(viewport)
    expect(previewSession).toHaveBeenCalledTimes(1)

    // Manual upward scroll from 200 to 20 (<= 40) triggers loadOlder.
    viewport.scrollTop = 20
    fireEvent.scroll(viewport)

    await waitFor(() => {
      expect(screen.getByText('older prepended message 1')).toBeTruthy()
    })

    // Compensates by real scrollHeight delta: 20 + (9200 - 6000) = 3220.
    expect(viewport.scrollTop).toBe(3220)
    expect(document.querySelector('[data-preview-seq="21"]')).not.toBeNull()
    fireEvent.scroll(viewport)
    expect(previewSession).toHaveBeenCalledTimes(2)
  })

  it('clears the programmatic scroll guard early on scrollend and removes the listener on unmount when onscrollend is supported', async () => {
    vi.useFakeTimers()
    onTestFinished(() => { vi.useRealTimers() })

    const originalOnScrollEnd = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onscrollend')
    Object.defineProperty(HTMLElement.prototype, 'onscrollend', {
      configurable: true,
      writable: true,
      value: null,
    })
    onTestFinished(() => {
      if (originalOnScrollEnd === undefined) {
        Reflect.deleteProperty(HTMLElement.prototype, 'onscrollend')
      } else {
        Object.defineProperty(HTMLElement.prototype, 'onscrollend', originalOnScrollEnd)
      }
    })

    const originalScrollIntoView = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollIntoView')
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
      configurable: true,
      writable: true,
      value: vi.fn(function (this: HTMLElement) {
        const viewport = this.closest<HTMLElement>('[data-testid="session-preview-viewport"]')
        if (viewport !== null) {
          viewport.scrollTop = 200
          viewport.dispatchEvent(new Event('scroll'))
        }
      }),
    })
    onTestFinished(() => {
      if (originalScrollIntoView === undefined) {
        Reflect.deleteProperty(HTMLElement.prototype, 'scrollIntoView')
      } else {
        Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', originalScrollIntoView)
      }
    })

    const addListenerSpy = vi.spyOn(HTMLElement.prototype, 'addEventListener')
    const removeListenerSpy = vi.spyOn(HTMLElement.prototype, 'removeEventListener')
    onTestFinished(() => {
      addListenerSpy.mockRestore()
      removeListenerSpy.mockRestore()
    })

    // Part 1: scrollend releases the programmatic scroll guard before the 150ms fallback timer elapses.
    const targetStore = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 50,
    })
    const archivedStore = createSnapshotStore<ReadonlySet<SessionId>>(new Set())
    const previewSession = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async (req) => {
      if (req.beforeSeq === undefined) {
        return {
          sessionId: one.id,
          isArchived: false,
          sourceKind: 'standard',
          cursor: 50,
          hasMore: true,
          records: [makeRecord(40, 'older context'), makeRecord(50, 'focused message')],
        }
      }
      return {
        sessionId: one.id,
        isArchived: false,
        sourceKind: 'standard',
        cursor: 39,
        hasMore: false,
        records: [makeRecord(30, 'loaded older message')],
      }
    })

    const firstView = render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(targetStore)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={previewSession}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('focused message')).toBeTruthy()
    const viewport = screen.getByTestId('session-preview-viewport')
    expect(viewport.scrollTop).toBe(200)

    // While the guard is active and before scrollend fires, upward scroll near top is ignored.
    viewport.scrollTop = 10
    fireEvent.scroll(viewport)
    expect(previewSession).toHaveBeenCalledTimes(1)

    // Restore scrollTop to 200, then fire scrollend without advancing the 150ms timer.
    viewport.scrollTop = 200
    fireEvent.scroll(viewport)
    act(() => {
      viewport.dispatchEvent(new Event('scrollend'))
    })

    // Now an immediate upward scroll near top must trigger loadOlder even though 0ms has elapsed.
    viewport.scrollTop = 10
    fireEvent.scroll(viewport)
    await act(async () => { await Promise.resolve() })
    expect(previewSession).toHaveBeenCalledTimes(2)
    expect(screen.getByText('loaded older message')).toBeTruthy()
    firstView.unmount()

    // Part 2: unmounting while the programmatic scroll guard is still active removes the scrollend listener.
    addListenerSpy.mockClear()
    removeListenerSpy.mockClear()
    const secondTarget = createSnapshotStore<SessionPreviewTarget | null>({
      sessionId: one.id,
      focusSeq: 50,
    })
    const secondPreview = vi.fn<SessionPreviewOverlayInjected['previewSession']>(async () => ({
      sessionId: one.id,
      isArchived: false,
      sourceKind: 'standard',
      cursor: 50,
      hasMore: true,
      records: [makeRecord(40, 'second older context'), makeRecord(50, 'second focused message')],
    }))

    const secondView = render(
      <SessionPreviewOverlay
        {...overlay}
        usePreviewTarget={bindSnapshotSelector(secondTarget)}
        useArchived={bindSnapshotSelector(archivedStore)}
        closePreview={vi.fn()}
        previewSession={secondPreview}
        unarchiveSession={vi.fn(async () => {})}
        isSessionArchived={() => false}
        openSession={vi.fn()}
      />,
    )

    await act(async () => { await Promise.resolve() })
    expect(screen.getByText('second focused message')).toBeTruthy()

    const scrollEndAddCall = addListenerSpy.mock.calls.find(([eventName]) => eventName === 'scrollend')
    expect(scrollEndAddCall).toBeDefined()
    const scrollEndHandler = scrollEndAddCall?.[1]
    expect(scrollEndAddCall?.[2]).toEqual({ once: true })

    secondView.unmount()

    expect(removeListenerSpy).toHaveBeenCalledWith('scrollend', scrollEndHandler)
    act(() => { vi.advanceTimersByTime(200) })
  })
})

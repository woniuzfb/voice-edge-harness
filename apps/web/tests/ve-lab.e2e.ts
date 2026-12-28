/**
 * Standalone VE Lab Web E2E verification (Rework Batch 2):
 * 1. Left-sidebar VE Lab entry auto-starts an in-memory lab session (zero launcher card, zero model selector,
 *    `openState="open"`, zero history error) without polling on ordinary home (step 1).
 * 2. Continuous slow char-by-char typing (English single-line, multiline wrap, real Chromium CDP Chinese IME,
 *    and narrow `840x900` viewport layout) keeps editor focus, DOM identity, and geometry stable (step 2).
 * 3. Pressing Enter clears the draft and lands the user message + assistant turn with zero history error (step 3).
 * 4. Switching across all 3 roles (Foreman -> Impl lead -> Audit lead), spawning a real subagent, waiting for
 *    ephemeral subagent disposal (`sessions.get === undefined` & `_ve_lab/state` `disposed`), then switching to
 *    Subagent perspective renders its history cleanly with zero history error and switches back to Root (step 4).
 * 5. Returning to an ordinary workspace session positively shows the ordinary model selector (`>= 1`), excludes
 *    `ve-lab` models in Host & UI, issues 0 `_ve_lab/state` requests, and hides lab sessions from the sidebar (step 5).
 */
import type {} from '@deepseek-ai/dsh-llm'
import { chromium, type Browser, type Page } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { launchWebScaffold, watchConsole, type WebScaffold } from './scaffold.ts'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

const SHOT_STEP1_READY_NO_MODEL = '/tmp/ve-lab-r2-step1-ready-no-model.png'
const SHOT_STEP2_CONTINUOUS_TYPING = '/tmp/ve-lab-r2-step2-continuous-typing.png'
const SHOT_STEP3_SENT_CONVERSATION = '/tmp/ve-lab-r2-step3-sent-conversation.png'
const SHOT_STEP4_ROLES_AND_SUBAGENT = '/tmp/ve-lab-r2-step4-roles-and-subagent.png'
const SHOT_STEP5_NORMAL_ISOLATION = '/tmp/ve-lab-r2-step5-normal-isolation.png'

const HISTORY_ERROR_PATTERN = /Failed to load history|历史加载失败|subagent\/not-found|session\/not-found/i

interface TypingSample {
  readonly activeIsEditor: boolean
  readonly sameNode: boolean
  readonly focusoutCount: number
  readonly compositionStartCount: number
  readonly compositionEndCount: number
  readonly text: string
  readonly cardY: number
  readonly cardHeight: number
  readonly cardBottom: number
  readonly convScrollTop: number
  readonly inputScrollTop: number
}

declare global {
  interface Window {
    __veLabTypingProbe?: {
      editor: HTMLElement
      focusoutCount: number
      compositionStartCount: number
      compositionEndCount: number
      cleanup: () => void
    }
  }
}

async function assertNoHistoryError(page: Page, scope: 've-lab' | 'page' = 've-lab'): Promise<void> {
  expect(await page.getByText(HISTORY_ERROR_PATTERN).count()).toBe(0)
  if (scope === 've-lab') {
    expect(await page.locator('[data-ve-lab-conversation] [role="alert"]').count()).toBe(0)
    return
  }
  expect(await page.locator('[role="alert"]:visible').count()).toBe(0)
}

async function installTypingProbe(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__veLabTypingProbe?.cleanup()
    const editor = document.querySelector<HTMLElement>(
      '[data-ve-lab-conversation] [data-composer-input][contenteditable="true"]',
    )
    if (editor === null) {
      throw new Error('VE Lab composer editor not found')
    }
    const probe = {
      editor,
      focusoutCount: 0,
      compositionStartCount: 0,
      compositionEndCount: 0,
      cleanup: () => {
        editor.removeEventListener('focusout', onFocusout)
        editor.removeEventListener('compositionstart', onCompositionStart)
        editor.removeEventListener('compositionend', onCompositionEnd)
      },
    }
    const onFocusout = (): void => { probe.focusoutCount += 1 }
    const onCompositionStart = (): void => { probe.compositionStartCount += 1 }
    const onCompositionEnd = (): void => { probe.compositionEndCount += 1 }
    editor.addEventListener('focusout', onFocusout)
    editor.addEventListener('compositionstart', onCompositionStart)
    editor.addEventListener('compositionend', onCompositionEnd)
    window.__veLabTypingProbe = probe
  })
}

async function sampleTypingState(page: Page): Promise<TypingSample> {
  return page.evaluate(() => {
    const probe = window.__veLabTypingProbe
    if (probe === undefined) {
      throw new Error('VE Lab typing probe not installed')
    }
    const editor = document.querySelector<HTMLElement>(
      '[data-ve-lab-conversation] [data-composer-input][contenteditable="true"]',
    )
    const card = document.querySelector<HTMLElement>('[data-ve-lab-conversation] [data-composer-card]')
    const convScroll = document.querySelector<HTMLElement>('[data-ve-lab-conversation] [data-conversation-scroll]')
    const inputScroll = document.querySelector<HTMLElement>('[data-ve-lab-conversation] [data-input-scroll]')
    if (editor === null || card === null || convScroll === null || inputScroll === null) {
      throw new Error('VE Lab conversation DOM nodes missing during typing probe')
    }
    const rect = card.getBoundingClientRect()
    return {
      activeIsEditor: document.activeElement === editor,
      sameNode: probe.editor === editor,
      focusoutCount: probe.focusoutCount,
      compositionStartCount: probe.compositionStartCount,
      compositionEndCount: probe.compositionEndCount,
      text: editor.textContent ?? '',
      cardY: rect.y,
      cardHeight: rect.height,
      cardBottom: rect.y + rect.height,
      convScrollTop: convScroll.scrollTop,
      inputScrollTop: inputScroll.scrollTop,
    }
  })
}

describe('web e2e: standalone VE Lab auto-start, composer stability, ephemeral subagent history, and isolation', () => {
  let scaffold: WebScaffold
  let browser: Browser
  let page: Page
  let tripwire: ReturnType<typeof watchConsole>
  const veLabStateRequests: string[] = []
  let createdLabSessionId: string | undefined

  beforeAll(async () => {
    scaffold = await launchWebScaffold({})
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    page.on('request', (request) => {
      const url = request.url()
      if (url.includes('_ve_lab/state')) {
        veLabStateRequests.push(url)
      }
    })
    page.on('response', async (response) => {
      if (response.url().includes('_ve_lab/sessions') && response.request().method() === 'POST' && response.ok()) {
        try {
          const body = (await response.json()) as { sessionId?: string }
          if (typeof body.sessionId === 'string' && body.sessionId.length > 0) {
            createdLabSessionId = body.sessionId
          }
        } catch (_ignored) {
          // Ignore non-JSON responses.
        }
      }
    })
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
  })

  it('opens VE Lab directly into a ready in-memory session with zero launcher card and zero model selector', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-lab-r2-step1-ready'))
    // Before opening VE Lab, ordinary home must have zero _ve_lab/state requests and no legacy header trigger.
    expect(veLabStateRequests).toEqual([])
    expect(await page.locator('[data-ve-lab-trigger]').count()).toBe(0)

    const veLabNav = page.getByRole('button', { name: 'VE Lab', exact: true })
    await veLabNav.waitFor({ timeout: 15_000 })
    await veLabNav.click()

    await page.locator('[data-ve-lab-page]').waitFor({ timeout: 15_000 })
    expect(await page.locator('[data-ve-lab-launcher]').count()).toBe(0)

    // Anti-false-green: wait for open session, active phase, editable composer, and fixed toolbar controls first.
    await page.locator('[data-ve-lab-conversation] [data-ve-lab-open-state="open"]').waitFor({ timeout: 20_000 })
    const activeContent = page.locator('[data-ve-lab-conversation] [data-conversation-content][data-content-phase="active"]')
    await activeContent.waitFor({ timeout: 20_000 })
    const labEditor = page.locator('[data-ve-lab-conversation] [data-composer-input][contenteditable="true"]')
    await labEditor.waitFor({ timeout: 15_000 })
    const sendButton = page.locator('[data-ve-lab-conversation] [data-composer-card] button[aria-label="Send message"]')
    await sendButton.waitFor({ timeout: 15_000 })
    await expect.poll(() => createdLabSessionId, { timeout: 10_000 }).toBeTruthy()

    // Assert zero model selector slot and zero model trigger copy inside VE Lab conversation.
    expect(await page.locator('[data-ve-lab-conversation] [data-slot="conversation.input.model"]').count()).toBe(0)
    const modelButtons = page.locator('[data-ve-lab-conversation]').getByRole('button', {
      name: /^(Select model|Loading models…|请选择模型|正在加载模型…)/i,
    })
    expect(await modelButtons.count()).toBe(0)

    // Verify all 5 fault toggles including subagent_leak are rendered.
    await page.getByRole('switch', { name: 'Subagent orchestration leak' }).waitFor({ timeout: 10_000 })

    // Toggle Chat <-> Trajectory on the embedded native conversation.
    const trajectoryBtn = page.getByRole('button', { name: 'Trajectory', exact: true })
    await trajectoryBtn.click()
    expect(await trajectoryBtn.getAttribute('aria-pressed')).toBe('true')
    const chatBtn = page.getByRole('button', { name: 'Chat', exact: true })
    await chatBtn.click()
    expect(await chatBtn.getAttribute('aria-pressed')).toBe('true')
    await labEditor.waitFor({ timeout: 15_000 })

    await assertNoHistoryError(page)
    await page.screenshot({ path: SHOT_STEP1_READY_NO_MODEL, fullPage: true })
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('keeps focus, DOM identity, and geometry stable across slow typing, multiline wrap, real CDP IME, narrow viewport, and sending', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-lab-r2-step2-3-typing'))
    const labEditor = page.locator('[data-ve-lab-conversation] [data-composer-input][contenteditable="true"]')
    await labEditor.waitFor({ timeout: 15_000 })
    await labEditor.click()
    await installTypingProbe(page)

    const initial = await sampleTypingState(page)
    expect(initial.activeIsEditor).toBe(true)
    expect(initial.sameNode).toBe(true)
    expect(initial.focusoutCount).toBe(0)
    expect(initial.inputScrollTop).toBe(0)

    // Phase A: single-line English slow char-by-char typing.
    const singleLine = 'Audit lead check'
    let expected = ''
    let prev = initial
    for (const ch of singleLine) {
      await page.keyboard.type(ch, { delay: 20 })
      expected += ch
      const cur = await sampleTypingState(page)
      expect(cur.activeIsEditor).toBe(true)
      expect(cur.sameNode).toBe(true)
      expect(cur.focusoutCount).toBe(0)
      expect(cur.text).toBe(expected)
      expect(Math.abs(cur.cardY - prev.cardY)).toBeLessThanOrEqual(1)
      expect(Math.abs(cur.cardHeight - prev.cardHeight)).toBeLessThanOrEqual(1)
      expect(cur.convScrollTop).toBe(initial.convScrollTop)
      expect(cur.inputScrollTop).toBe(0)
      prev = cur
    }

    // Phase B: long multiline wrap — bottom anchor stays stable while height grows upward.
    const wrapTail = ' — verifying continuous multi-line wrapping inside the embedded VE Lab composer stays anchored at the bottom without losing focus or jumping upward in any frame.'
    for (const ch of wrapTail) {
      await page.keyboard.type(ch, { delay: 12 })
      expected += ch
      const cur = await sampleTypingState(page)
      expect(cur.activeIsEditor).toBe(true)
      expect(cur.sameNode).toBe(true)
      expect(cur.focusoutCount).toBe(0)
      expect(cur.text).toBe(expected)
      expect(Math.abs(cur.cardBottom - prev.cardBottom)).toBeLessThanOrEqual(1)
      if (cur.cardHeight > prev.cardHeight + 0.5) {
        expect(cur.cardY).toBeLessThanOrEqual(prev.cardY + 1)
        expect(Math.abs((cur.cardY - prev.cardY) + (cur.cardHeight - prev.cardHeight))).toBeLessThanOrEqual(1)
      }
      expect(cur.convScrollTop).toBe(initial.convScrollTop)
      expect(cur.inputScrollTop).toBe(0)
      prev = cur
    }
    expect(prev.cardHeight).toBeGreaterThan(initial.cardHeight)

    // Phase C: real Chinese IME composition via Chromium CDP Input.imeSetComposition + Input.insertText.
    const cdp = await page.context().newCDPSession(page)
    try {
      await cdp.send('Input.imeSetComposition', { text: 'nihao', selectionStart: 5, selectionEnd: 5 })
      await cdp.send('Input.imeSetComposition', { text: '你好', selectionStart: 2, selectionEnd: 2 })
      await cdp.send('Input.insertText', { text: ' 你好稳定性测试' })
    } finally {
      await cdp.detach()
    }
    const afterIme = await sampleTypingState(page)
    expect(afterIme.compositionStartCount).toBeGreaterThanOrEqual(1)
    expect(afterIme.compositionEndCount).toBeGreaterThanOrEqual(1)
    expect(afterIme.activeIsEditor).toBe(true)
    expect(afterIme.sameNode).toBe(true)
    expect(afterIme.focusoutCount).toBe(0)
    expect(afterIme.text).toContain('你好稳定性测试')
    expect(Math.abs(afterIme.cardBottom - prev.cardBottom)).toBeLessThanOrEqual(1)
    expect(afterIme.inputScrollTop).toBe(0)

    // Step 2 screenshot: full continuous + IME draft visible before pressing Enter.
    await assertNoHistoryError(page)
    await page.screenshot({ path: SHOT_STEP2_CONTINUOUS_TYPING, fullPage: true })

    // Narrow viewport (840x900) layout & typing check under guaranteed viewport restore.
    const originalViewport = page.viewportSize() ?? { width: 1680, height: 1000 }
    try {
      await page.setViewportSize({ width: 840, height: 900 })
      const narrowLayout = await page.evaluate(() => {
        const convBody = document.querySelector<HTMLElement>('[data-ve-lab-conversation]')
        const convCol = convBody?.parentElement ?? document.querySelector<HTMLElement>('[data-ve-lab-page] > :first-child')
        const sideRail = document.querySelector<HTMLElement>('[data-ve-lab-page] > :last-child')
        const card = document.querySelector<HTMLElement>('[data-ve-lab-conversation] [data-composer-card]')
        if (convCol === null || sideRail === null || card === null) {
          throw new Error('Narrow VE Lab layout nodes missing')
        }
        const colStyle = getComputedStyle(convCol)
        const colRect = convCol.getBoundingClientRect()
        const railRect = sideRail.getBoundingClientRect()
        const cardRect = card.getBoundingClientRect()
        return {
          borderRightWidth: colStyle.borderRightWidth,
          borderBottomWidth: colStyle.borderBottomWidth,
          stackedVertically: railRect.top >= colRect.bottom - 1,
          cardLeft: cardRect.left,
          cardRight: cardRect.right,
          cardBottom: cardRect.bottom,
        }
      })
      expect(narrowLayout.borderRightWidth).toBe('0px')
      expect(narrowLayout.borderBottomWidth).toBe('1px')
      expect(narrowLayout.stackedVertically).toBe(true)
      expect(narrowLayout.cardLeft).toBeGreaterThanOrEqual(0)
      expect(narrowLayout.cardRight).toBeLessThanOrEqual(841)
      expect(narrowLayout.cardBottom).toBeLessThanOrEqual(901)

      let narrowPrev = await sampleTypingState(page)
      for (const ch of ' [840]') {
        await page.keyboard.type(ch, { delay: 20 })
        const cur = await sampleTypingState(page)
        expect(cur.activeIsEditor).toBe(true)
        expect(cur.sameNode).toBe(true)
        expect(cur.focusoutCount).toBe(0)
        expect(Math.abs(cur.cardBottom - narrowPrev.cardBottom)).toBeLessThanOrEqual(1)
        narrowPrev = cur
      }
    } finally {
      await page.setViewportSize(originalViewport)
    }

    // Press Enter to submit the draft and wait for draft clear + sent turn landing in conversation.
    await page.keyboard.press('Enter')
    await expect.poll(async () => (await labEditor.textContent())?.trim() ?? '', { timeout: 15_000 }).toBe('')
    const conversationArea = page.locator('[data-ve-lab-conversation]')
    await conversationArea.getByText('Audit lead check', { exact: false }).first().waitFor({ timeout: 20_000 })
    await expect.poll(async () => await conversationArea.innerText(), { timeout: 20_000 }).toMatch(/\b[1-9]\d*\s+turns\b/i)

    await assertNoHistoryError(page)
    await page.screenshot({ path: SHOT_STEP3_SENT_CONVERSATION, fullPage: true })
    await page.evaluate(() => { window.__veLabTypingProbe?.cleanup() })
    expect(tripwire.pageErrors).toEqual([])
  }, 150_000)

  it('switches across all 3 roles, spawns a settled ephemeral subagent, renders its history cleanly, and returns to Root', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-lab-r2-step4-roles-subagent'))
    const panel = page.locator('[data-ve-lab-panel]')
    const conversationArea = page.locator('[data-ve-lab-conversation]')
    const openHost = conversationArea.locator('[data-ve-lab-open-state="open"]')
    const embeddedConversation = conversationArea.locator('[data-conversation-content][data-content-phase="active"]')

    // Switch Foreman -> Impl lead -> Audit lead, tracking the new Audit lead session id before spawning.
    for (const roleLabel of ['Foreman', 'Impl lead'] as const) {
      const roleBtn = panel.getByRole('button', { name: roleLabel, exact: true })
      await roleBtn.click()
      await expect.poll(() => roleBtn.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true')
      await openHost.waitFor({ timeout: 15_000 })
      await embeddedConversation.waitFor({ timeout: 15_000 })
      expect(await conversationArea.locator('[data-slot="conversation.input.model"]').count()).toBe(0)
    }

    const prevSessionId = createdLabSessionId
    const auditBtn = panel.getByRole('button', { name: 'Audit lead', exact: true })
    await auditBtn.click()
    await expect.poll(() => auditBtn.getAttribute('aria-pressed'), { timeout: 15_000 }).toBe('true')
    await expect.poll(
      () => createdLabSessionId !== undefined && createdLabSessionId !== prevSessionId,
      { timeout: 15_000 },
    ).toBe(true)
    await openHost.waitFor({ timeout: 15_000 })
    await embeddedConversation.waitFor({ timeout: 15_000 })

    const activeRootSessionId = createdLabSessionId!
    await expect.poll(
      () => scaffold.ctx.agents.list().find(a => String(a.session.id) === activeRootSessionId),
      { timeout: 15_000 },
    ).toBeDefined()
    const liveAgent = scaffold.ctx.agents.list().find(a => String(a.session.id) === activeRootSessionId)!

    // Spawn a real blind-review subagent under the active VE Lab root agent.
    const activation = await scaffold.ctx.subagents.startActivation({
      delivery: 'parent',
      provider: 'spawn',
      label: 'Blind Reviewer A (L08 pass1)',
      signal: new AbortController().signal,
      prompt: [{ type: 'text', text: 'Perform independent blind review A and submit via ve_submit_review.' }],
      parent: liveAgent,
    })

    // Confirm the ephemeral subagent has settled and been detached from live SessionStore AND marked disposed in _ve_lab/state.
    await expect.poll(() => scaffold.ctx.sessions.get(activation.childId), { timeout: 20_000 }).toBeUndefined()
    await expect.poll(async () => {
      const payload = await page.evaluate(async (rootId) => {
        const res = await fetch(`_ve_lab/state?sessionId=${encodeURIComponent(rootId)}`)
        if (!res.ok) return undefined
        return (await res.json()) as { state?: { subagents?: Array<{ sessionId: string; status: string }> } }
      }, activeRootSessionId)
      return payload?.state?.subagents?.find(entry => entry.sessionId === String(activation.childId))?.status
    }, { timeout: 20_000, interval: 250 }).toBe('disposed')

    // Refresh the VE Lab panel until the disposed subagent perspective appears.
    const refreshBtn = panel.getByRole('button', { name: 'Refresh', exact: true })
    const subagentPerspective = panel.locator(`[data-ve-lab-perspective="${String(activation.childId)}"]`)
    await expect.poll(async () => {
      if (await refreshBtn.isEnabled()) {
        await refreshBtn.click()
      }
      return subagentPerspective.count()
    }, { timeout: 20_000, interval: 300 }).toBe(1)

    const rootPerspective = panel.locator(`[data-ve-lab-perspective="${activeRootSessionId}"]`)

    // Switch to the disposed ephemeral subagent perspective and verify its full history renders cleanly.
    await subagentPerspective.click()
    await expect.poll(() => subagentPerspective.getAttribute('aria-pressed'), { timeout: 10_000 }).toBe('true')
    await openHost.waitFor({ timeout: 15_000 })
    await embeddedConversation.waitFor({ timeout: 15_000 })
    await conversationArea.getByText('Perform independent blind review A', { exact: false }).first().waitFor({ timeout: 20_000 })
    await conversationArea.getByText('independent review completed.', { exact: false }).first().waitFor({ timeout: 20_000 })
    expect(await conversationArea.locator('[data-slot="conversation.input.model"]').count()).toBe(0)

    // Step 4 screenshot: captured while disposed Subagent perspective is active and showing full history with zero error.
    await assertNoHistoryError(page)
    await page.screenshot({ path: SHOT_STEP4_ROLES_AND_SUBAGENT, fullPage: true })

    // Switch back to Root perspective and verify clean recovery.
    await rootPerspective.click()
    await expect.poll(() => rootPerspective.getAttribute('aria-pressed'), { timeout: 10_000 }).toBe('true')
    await openHost.waitFor({ timeout: 15_000 })
    await embeddedConversation.waitFor({ timeout: 15_000 })
    await assertNoHistoryError(page)
    expect(tripwire.pageErrors).toEqual([])
  }, 120_000)

  it('isolates ordinary sessions: restores ordinary model selector, excludes ve-lab models, 0 _ve_lab/state requests, and clean sidebar', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-lab-r2-step5-normal-isolation'))
    // Connect an ordinary workspace & blank session via sidebar, exiting VE Lab back to ordinary chat.
    await connectFreshWorkspace(page, scaffold.workspaceCwd, 've-lab-normal-ws')
    await page.locator('[data-ve-lab-page]').waitFor({ state: 'detached', timeout: 15_000 })

    // Clear recorded _ve_lab/state requests and verify zero requests fire during ordinary session usage.
    veLabStateRequests.length = 0
    await page.waitForTimeout(500)
    expect(veLabStateRequests).toEqual([])

    // Verify ordinary sidebar session list does not contain the VE Lab session.
    const sidebarText = await page.locator('aside').allInnerTexts()
    if (createdLabSessionId !== undefined) {
      expect(sidebarText.join('\n')).not.toContain(createdLabSessionId)
    }

    // Verify ordinary model catalog excludes the hidden ve-lab provider on the Host.
    const providers = scaffold.ctx.llm.listProviders()
    expect(providers.some(provider => provider.id === 've-lab')).toBe(false)

    // Positive control: ordinary session renders the model selector slot (`>= 1`) and opens cleanly without ve-lab models.
    await expect.poll(() => page.locator('[data-slot="conversation.input.model"]').count(), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(1)
    const modelTrigger = page.getByRole('button', { name: /^Select model/ })
    await modelTrigger.waitFor({ timeout: 15_000 })
    await modelTrigger.click()
    await page.waitForTimeout(300)
    expect(await page.locator('[data-provider-id="ve-lab"]').count()).toBe(0)
    const modelMenuText = await page.locator('[role="menu"], [role="listbox"], [role="status"]').allInnerTexts()
    expect(modelMenuText.join('\n').toLowerCase()).not.toContain('ve-lab')

    await assertNoHistoryError(page, 'page')
    await page.screenshot({ path: SHOT_STEP5_NORMAL_ISOLATION, fullPage: true })
    await page.keyboard.press('Escape')
    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)
})

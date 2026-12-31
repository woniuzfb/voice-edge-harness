// Keyless assembled-browser coverage for the /ve command over the shipped Web
// bundles and the real host wire. The command plane settles without a model
// turn: `/ve status` syncs unmodified global `$VEH_HOME/ve` seeds at entry,
// leaves repo `.memory/` and `workspaces.json` untouched on disk, and renders
// its status report as a persistent command row.
import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Browser, Page } from 'playwright'
import { chromium } from 'playwright'
import { afterAll, beforeAll, describe, expect, it, onTestFailed } from 'vitest'
import { connectFreshWorkspace, newEnglishPage, saveFailureShot } from './support.ts'

type WebSnapshotMode = 'replay' | 'refresh' | 'record'

interface WebScaffoldHandle {
  readonly authenticatedUrl: string
  readonly harnessHome: string
  readonly workspaceCwd: string
  whenTurnSettled: () => Promise<string>
  close: () => Promise<void>
}

interface ConsoleTripwire {
  readonly pageErrors: readonly string[]
  readonly warnings: readonly string[]
}

interface ScaffoldModule {
  assertFixtureInventory: (dir: string, expectedFiles: readonly string[]) => Promise<void>
  captureStableAria: (
    page: Page,
    selector: string,
    workspaceCwd: string,
    options?: {
      normalizeAge?: boolean
      replacements?: readonly (readonly [value: string, token: string])[]
      runningJobs?: 'settle' | 'keep'
    },
  ) => Promise<string>
  compareOrRefreshGolden: (
    expectedPath: string,
    actual: string,
    mode: WebSnapshotMode,
  ) => Promise<void>
  fixtureUserPrompts: (content: string) => string[]
  launchWebScaffold: (options?: {
    compareReplaySession?: boolean
    replayFixture?: string
    paceMs?: number
  }) => Promise<WebScaffoldHandle>
  recordFixture: (scaffold: WebScaffoldHandle, sessionId: string, fixturePath: string) => Promise<void>
  watchConsole: (page: Page) => ConsoleTripwire
  webSnapshotMode: () => WebSnapshotMode
}

const SCAFFOLD_SPECIFIER = ['./scaffold', 'ts'].join('.')
const scaffoldModule = (await import(/* @vite-ignore */ SCAFFOLD_SPECIFIER)) as ScaffoldModule
const {
  assertFixtureInventory,
  captureStableAria,
  compareOrRefreshGolden,
  fixtureUserPrompts,
  launchWebScaffold,
  recordFixture,
  watchConsole,
  webSnapshotMode,
} = scaffoldModule

const SNAPSHOT_DIR = fileURLToPath(new URL('../../../snapshots/web/ve-command', import.meta.url))
const FIXTURE = join(SNAPSHOT_DIR, 'session.v3.jsonl')
const VE_STATUS_EXPECTED = join(SNAPSHOT_DIR, 've-status.expected.md')
const MODE = webSnapshotMode()

const PROMPT = 'Reply with the single word LIGHTHOUSE and stop.'

describe('web e2e: /ve command status', () => {
  let scaffold: WebScaffoldHandle
  let browser: Browser
  let page: Page
  let tripwire: ConsoleTripwire
  let isolatedRoot: string
  let vehHomeDir: string
  let realVehHomeDir: string
  let previousVehHome: string | undefined
  let previousGitCeiling: string | undefined

  beforeAll(async () => {
    isolatedRoot = mkdtempSync(join(tmpdir(), 've-command-e2e-'))
    vehHomeDir = join(isolatedRoot, 'veh-home')
    realVehHomeDir = join(realpathSync(isolatedRoot), 'veh-home')
    previousVehHome = process.env.VEH_HOME
    previousGitCeiling = process.env.GIT_CEILING_DIRECTORIES
    process.env.VEH_HOME = vehHomeDir
    const ceilings = [
      tmpdir(),
      realpathSync(tmpdir()),
      isolatedRoot,
      realpathSync(isolatedRoot),
      previousGitCeiling,
    ].filter((value): value is string => Boolean(value))
    process.env.GIT_CEILING_DIRECTORIES = [...new Set(ceilings)].join(delimiter)

    scaffold = await launchWebScaffold({
      compareReplaySession: true,
      ...(MODE === 'record' ? {} : { replayFixture: FIXTURE, paceMs: 5 }),
    })
    vehHomeDir = join(scaffold.harnessHome, 'veh-home')
    realVehHomeDir = join(realpathSync(scaffold.harnessHome), 'veh-home')
    process.env.VEH_HOME = vehHomeDir
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    if (previousVehHome === undefined) {
      delete process.env.VEH_HOME
    } else {
      process.env.VEH_HOME = previousVehHome
    }
    if (previousGitCeiling === undefined) {
      delete process.env.GIT_CEILING_DIRECTORIES
    } else {
      process.env.GIT_CEILING_DIRECTORIES = previousGitCeiling
    }
    if (isolatedRoot) {
      rmSync(isolatedRoot, { recursive: true, force: true })
    }
  })

  it('drives the recorded prompt to a settled turn (all modes)', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-drive'))
    if (MODE !== 'record') {
      expect(fixtureUserPrompts(await readFile(FIXTURE, 'utf8'))).toEqual([PROMPT])
    }
    const input = page.locator('[data-composer-input]').first()
    await input.waitFor({ timeout: 10_000 })
    const settled = scaffold.whenTurnSettled()
    await input.fill(PROMPT)
    await input.press('Enter')
    const sessionId = await settled
    if (MODE === 'record') {
      await recordFixture(scaffold, sessionId, FIXTURE)
    }
  }, 60_000)

  it.skipIf(MODE === 'record')('executes /ve status read-only and renders the status report', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-status'))
    await page.getByText('LIGHTHOUSE', { exact: true }).waitFor({ timeout: 15_000 })
    const input = page.locator('[data-composer-input]').first()
    await input.fill('/ve status')
    await input.press('Enter')
    await page.getByText(/VE Status \(read-only\)/).waitFor({ timeout: 10_000 })
    await page.getByText(/Seed Version: \d+\.\d+\.\d+/).waitFor({ timeout: 10_000 })
    expect(existsSync(join(vehHomeDir, 've', 'meta.json'))).toBe(true)
    expect(existsSync(join(vehHomeDir, 've', 'workspaces.json'))).toBe(false)
    expect(existsSync(join(scaffold.workspaceCwd, '.memory'))).toBe(false)
    await expect.poll(() => input.textContent(), { timeout: 10_000 }).toBe('')
    await expect.poll(() => page.getByRole('button', { name: 'Add files or run commands' }).isEnabled(), { timeout: 10_000 }).toBe(true)

    const realWorkspaceCwd = realpathSync(scaffold.workspaceCwd)
    const snapshot = await captureStableAria(page, '[class*="centerCol"]', scaffold.workspaceCwd, {
      replacements: [
        [realVehHomeDir, '<veh-home>'],
        [vehHomeDir, '<veh-home>'],
        [realWorkspaceCwd, '<workspace>'],
      ],
    })
    await compareOrRefreshGolden(VE_STATUS_EXPECTED, snapshot, MODE)

    expect(tripwire.pageErrors).toEqual([])
    expect(tripwire.warnings).toEqual([])
  }, 60_000)

  it.skipIf(MODE === 'record')('keeps the fixture inventory closed', async () => {
    await assertFixtureInventory(SNAPSHOT_DIR, [
      'session.v3.jsonl', 've-status.expected.md',
    ])
  })
})

describe.skipIf(MODE === 'record')('web e2e: /ve commands on blank sessions', () => {
  let scaffold: WebScaffoldHandle
  let browser: Browser
  let page: Page
  let tripwire: ConsoleTripwire
  let isolatedRoot: string
  let vehHomeDir: string
  let previousVehHome: string | undefined
  let previousGitCeiling: string | undefined

  beforeAll(async () => {
    isolatedRoot = mkdtempSync(join(tmpdir(), 've-command-blank-e2e-'))
    vehHomeDir = join(isolatedRoot, 'veh-home')
    previousVehHome = process.env.VEH_HOME
    previousGitCeiling = process.env.GIT_CEILING_DIRECTORIES
    process.env.VEH_HOME = vehHomeDir
    const ceilings = [
      tmpdir(),
      realpathSync(tmpdir()),
      isolatedRoot,
      realpathSync(isolatedRoot),
      previousGitCeiling,
    ].filter((value): value is string => Boolean(value))
    process.env.GIT_CEILING_DIRECTORIES = [...new Set(ceilings)].join(delimiter)

    scaffold = await launchWebScaffold({
      compareReplaySession: false,
      replayFixture: FIXTURE,
      paceMs: 5,
    })
    vehHomeDir = join(scaffold.harnessHome, 'veh-home')
    process.env.VEH_HOME = vehHomeDir
    browser = await chromium.launch()
    page = await newEnglishPage(browser)
    tripwire = watchConsole(page)
    await page.goto(scaffold.authenticatedUrl, { waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await connectFreshWorkspace(page, scaffold.workspaceCwd)
  }, 120_000)

  afterAll(async () => {
    await browser?.close()
    await scaffold?.close()
    if (previousVehHome === undefined) {
      delete process.env.VEH_HOME
    } else {
      process.env.VEH_HOME = previousVehHome
    }
    if (previousGitCeiling === undefined) {
      delete process.env.GIT_CEILING_DIRECTORIES
    } else {
      process.env.GIT_CEILING_DIRECTORIES = previousGitCeiling
    }
    if (isolatedRoot) {
      rmSync(isolatedRoot, { recursive: true, force: true })
    }
  })

  it('renders /ve status on a blank session, survives reload, stays read-only, and continues into a normal turn', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-blank-status'))
    await page.locator('[data-phase="hero"]').first().waitFor({ timeout: 10_000 })

    const input = page.locator('[data-composer-input]').first()
    await input.waitFor({ timeout: 10_000 })
    await input.fill('/ve status')
    await input.press('Enter')

    await page.locator('[data-phase="active"]').first().waitFor({ timeout: 10_000 })
    await page.getByText(/VE Status \(read-only\)/).waitFor({ timeout: 10_000 })
    await page.getByText(/Seed Version:/).waitFor({ timeout: 10_000 })
    expect(existsSync(join(vehHomeDir, 've', 'workspaces.json'))).toBe(false)
    expect(existsSync(join(scaffold.workspaceCwd, '.memory'))).toBe(false)

    await page.reload({ waitUntil: 'load' })
    await page.waitForSelector('[class*="frame"]', { timeout: 30_000 })
    await page.locator('[data-phase="active"]').first().waitFor({ timeout: 10_000 })
    await page.getByText(/VE Status \(read-only\)/).waitFor({ timeout: 10_000 })
    await page.getByText(/Seed Version:/).waitFor({ timeout: 10_000 })

    const reloadedInput = page.locator('[data-composer-input]').first()
    await reloadedInput.waitFor({ timeout: 10_000 })
    const settled = scaffold.whenTurnSettled()
    await reloadedInput.fill(PROMPT)
    await reloadedInput.press('Enter')
    await settled
    await page.getByText('LIGHTHOUSE', { exact: true }).waitFor({ timeout: 15_000 })

    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)

  it('renders bare /ve help and /ve bogus error on blank sessions', async () => {
    onTestFailed(() => saveFailureShot(page, 'web-e2e-ve-blank-help-error'))
    await page.getByRole('button', { name: 'New session', exact: true }).last().click()
    await page.locator('[data-phase="hero"]').first().waitFor({ timeout: 10_000 })

    const helpInput = page.locator('[data-composer-input]').first()
    await helpInput.waitFor({ timeout: 10_000 })
    await helpInput.fill('/ve')
    await helpInput.press('Escape')
    await helpInput.press('Enter')
    await page.locator('[data-phase="active"]').first().waitFor({ timeout: 10_000 })
    await page.getByText(/\/ve status/).first().waitFor({ timeout: 10_000 })

    const secondWorkspace = mkdtempSync(join(isolatedRoot, 'blank-error-ws-'))
    await connectFreshWorkspace(page, secondWorkspace)
    await page.locator('[data-phase="hero"]').first().waitFor({ timeout: 10_000 })

    const errorInput = page.locator('[data-composer-input]').first()
    await errorInput.waitFor({ timeout: 10_000 })
    await errorInput.fill('/ve bogus')
    await errorInput.press('Enter')
    await page.locator('[data-phase="active"]').first().waitFor({ timeout: 10_000 })
    const errorCard = page.locator('[data-state="error"]').first()
    await errorCard.waitFor({ timeout: 10_000 })
    await expect.poll(() => errorCard.textContent(), { timeout: 10_000 }).toMatch(/Unknown \/ve subcommand "bogus"/)

    expect(tripwire.pageErrors).toEqual([])
  }, 60_000)
})

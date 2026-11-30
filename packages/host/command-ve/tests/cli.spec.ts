import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePackageRoot } from '../src/asset-root.ts'
import { DEFAULT_AUDIT_LOOP_MAX_ROUNDS, isSafeDraftId, parseVeCommand, VE_USAGE } from '../src/cli.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    await rm(dir, { recursive: true, force: true })
  }
})

describe('asset-root resolver', () => {
  it('resolves package root from default import.meta.url, file URL, and directory path', () => {
    const defaultRoot = resolvePackageRoot()
    expect(defaultRoot.endsWith('packages/host/command-ve')).toBe(true)
    expect(resolvePackageRoot(pathToFileURL(join(defaultRoot, 'src/cli.ts')).href)).toBe(defaultRoot)
    expect(resolvePackageRoot(join(defaultRoot, 'src'))).toBe(defaultRoot)
  })

  it('skips malformed unrelated package.json and throws when package root is unreachable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 've-asset-root-'))
    tempDirs.push(dir)
    const nested = join(dir, 'nested')
    await mkdir(nested, { recursive: true })
    await writeFile(join(nested, 'package.json'), '{not-json')
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'other-pkg' }))
    expect(() => resolvePackageRoot(nested)).toThrow(/Unable to locate package root/)
  })
})

describe('CLI parser & attachment gate (Oracle 1)', () => {
  it('parses bare /ve and rejects attachments on bare /ve', () => {
    expect(parseVeCommand('')).toEqual({ ok: true, command: { kind: 'bare' } })
    expect(parseVeCommand('   ')).toEqual({ ok: true, command: { kind: 'bare' } })
    const withAtt = parseVeCommand('', true)
    expect(withAtt.ok).toBe(false)
    expect(VE_USAGE).toContain('/ve status')
  })

  it('protects reserved words under /ve task, allows bare /ve task standby, and permits attachments', () => {
    const res = parseVeCommand('task review auth middleware', true)
    expect(res).toEqual({
      ok: true,
      command: { kind: 'task', requirement: 'review auth middleware' },
    })
    expect(parseVeCommand('task')).toEqual({
      ok: true,
      command: { kind: 'task' },
    })
    expect(parseVeCommand('task', true)).toEqual({
      ok: true,
      command: { kind: 'task' },
    })
  })

  it('parses resume and revise with and without attachments and validates missing args', () => {
    expect(parseVeCommand('resume d-1', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1' },
    })
    expect(parseVeCommand('resume d-1 continue with tests', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1', note: 'continue with tests' },
    })
    expect(parseVeCommand('resume').ok).toBe(false)

    expect(parseVeCommand('revise d-1 reviews/rev-1.json', true)).toEqual({
      ok: true,
      command: { kind: 'revise', draftId: 'd-1', target: 'reviews/rev-1.json' },
    })
    expect(parseVeCommand('revise').ok).toBe(false)
    expect(parseVeCommand('revise d-1').ok).toBe(false)
  })

  it('parses /ve audit single-round and --loop [--max-rounds N] and rejects invalid args or attachments', () => {
    expect(parseVeCommand('audit d-1')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', loop: false, maxRounds: DEFAULT_AUDIT_LOOP_MAX_ROUNDS },
    })
    expect(parseVeCommand('audit d-1 --loop')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', loop: true, maxRounds: 5 },
    })
    expect(parseVeCommand('audit d-1 --loop --max-rounds 3')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', loop: true, maxRounds: 3 },
    })

    expect(parseVeCommand('audit').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --max-rounds 3').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --loop --max-rounds 0').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --loop --max-rounds -2').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --loop --max-rounds 2.5').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --loop --max-rounds abc').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --loop --max-rounds').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --unknown').ok).toBe(false)
    expect(parseVeCommand('audit d-1', true).ok).toBe(false)
    expect(parseVeCommand('audit d-1 --loop --max-rounds 3', true).ok).toBe(false)
  })

  it('parses freeze, review, decide, and status and blocks attachments on all 6 restricted entries', () => {
    expect(parseVeCommand('check d-1')).toEqual({ ok: true, command: { kind: 'check', draftId: 'd-1' } })
    expect(parseVeCommand('check').ok).toBe(false)
    expect(parseVeCommand('check d-1 extra').ok).toBe(false)
    expect(parseVeCommand('check d-1', true).ok).toBe(false)
    expect(VE_USAGE).toContain('/ve check <draft_id>')

    expect(parseVeCommand('freeze d-1')).toEqual({ ok: true, command: { kind: 'freeze', draftId: 'd-1' } })
    expect(parseVeCommand('freeze').ok).toBe(false)
    expect(parseVeCommand('freeze d-1 extra').ok).toBe(false)
    expect(parseVeCommand('freeze d-1', true).ok).toBe(false)

    expect(parseVeCommand('review')).toEqual({ ok: true, command: { kind: 'review', includeDeferred: false } })
    expect(parseVeCommand('review --include-deferred')).toEqual({ ok: true, command: { kind: 'review', includeDeferred: true } })
    expect(parseVeCommand('review --bad').ok).toBe(false)
    expect(parseVeCommand('review', true).ok).toBe(false)

    expect(parseVeCommand('decide PROP-01 merged_global approved by user')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'merged_global', note: 'approved by user' },
    })
    expect(parseVeCommand('decide PROP-01 deferred --next-review-at 2026-12-01T00:00:00Z revisit later')).toEqual({
      ok: true,
      command: {
        kind: 'decide',
        propId: 'PROP-01',
        decision: 'deferred',
        nextReviewAt: '2026-12-01T00:00:00Z',
        note: 'revisit later',
      },
    })
    expect(parseVeCommand('decide').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01 invalid_choice').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01 deferred').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01 deferred --next-review-at').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01 deferred --next-review-at not-a-date').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01 deferred --next-review-at 2026-99-99T00:00:00Z').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01 local_only --next-review-at 2026-12-01T00:00:00Z').ok).toBe(false)
    expect(parseVeCommand('decide PROP-01 local_only --next-review-at-foo keep as note')).toEqual({
      ok: true,
      command: {
        kind: 'decide',
        propId: 'PROP-01',
        decision: 'local_only',
        note: '--next-review-at-foo keep as note',
      },
    })
    expect(parseVeCommand('decide PROP-01 rejected', true).ok).toBe(false)

    expect(parseVeCommand('status')).toEqual({ ok: true, command: { kind: 'status' } })
    expect(parseVeCommand('status extra').ok).toBe(false)
    expect(parseVeCommand('status', true).ok).toBe(false)

    expect(parseVeCommand('unknown-cmd').ok).toBe(false)
  })

  it('validates draft_id safety across resume, revise, audit, check, and freeze', () => {
    expect(isSafeDraftId('2026-11-28_1200_auth_fix')).toBe(true)
    expect(isSafeDraftId('draft_v1.2')).toBe(true)
    expect(isSafeDraftId('')).toBe(false)
    expect(isSafeDraftId('.')).toBe(false)
    expect(isSafeDraftId('..')).toBe(false)
    expect(isSafeDraftId('a..b')).toBe(false)
    expect(isSafeDraftId('../escape')).toBe(false)
    expect(isSafeDraftId('a/b')).toBe(false)
    expect(isSafeDraftId('a\\b')).toBe(false)
    expect(isSafeDraftId('bad\0id')).toBe(false)

    const badIds = ['../escape', 'a/b', 'a\\b', '..', 'a..b', 'bad\0id']
    for (const badId of badIds) {
      for (const cmd of [
        `resume ${badId}`,
        `revise ${badId} update note`,
        `audit ${badId}`,
        `audit ${badId} --loop --max-rounds 2`,
        `check ${badId}`,
        `freeze ${badId}`,
      ]) {
        const res = parseVeCommand(cmd)
        expect(res.ok).toBe(false)
        if (!res.ok) {
          expect(res.error).toContain('Invalid draft_id:')
        }
      }
    }
  })
})

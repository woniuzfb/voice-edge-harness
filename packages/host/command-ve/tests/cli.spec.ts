import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { resolvePackageRoot } from '../src/asset-root.ts'
import { DEFAULT_AUDIT_MAX_ROUNDS, isSafeDraftId, parseVeCommand, resolveUniquePrefix, VE_USAGE } from '../src/cli.ts'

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

describe('CLI parser & attachment gate (Oracle 1, 12, 13)', () => {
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

  it('parses resume with optional instruction/attachments and rejects removed revise subcommand', () => {
    expect(parseVeCommand('resume d-1', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1' },
    })
    expect(parseVeCommand('resume d-1 continue with tests', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1', instruction: 'continue with tests' },
    })
    expect(parseVeCommand('resume d-1 reviews/rev-1.json', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1', instruction: 'reviews/rev-1.json' },
    })
    expect(parseVeCommand('resume').ok).toBe(false)

    const removedRevise = parseVeCommand('revise d-1 fix it')
    expect(removedRevise.ok).toBe(false)
    if (!removedRevise.ok) {
      expect(removedRevise.error).toContain('Unknown /ve subcommand "revise".')
      expect(removedRevise.error).toContain(VE_USAGE)
      expect(removedRevise.error).not.toContain('/ve revise')
    }
    expect(parseVeCommand('revise').ok).toBe(false)
  })

  it('BUG_REPRO (Oracle 5): defaults DEFAULT_AUDIT_MAX_ROUNDS to 3 for /ve audit and /ve run audit while keeping --max-rounds and --read-only orthogonal', () => {
    expect(DEFAULT_AUDIT_MAX_ROUNDS).toBe(3)
    expect(parseVeCommand('audit d-1')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: false, maxRounds: 3 },
    })
    expect(parseVeCommand('run audit d-1')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'audit', draftId: 'd-1', readOnly: false, maxRounds: 3 },
    })
    expect(parseVeCommand('run audit d-1 --read-only')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'audit', draftId: 'd-1', readOnly: true, maxRounds: 3 },
    })
    expect(parseVeCommand('run audit d-1 --max-rounds 5 --read-only')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'audit', draftId: 'd-1', readOnly: true, maxRounds: 5 },
    })
    expect(parseVeCommand('audit d-1 --loop').ok).toBe(false)
    expect(parseVeCommand('run audit d-1 --loop').ok).toBe(false)
  })

  it('BUG_REPRO (Oracle 12): parses /ve audit [--max-rounds N] [--read-only] orthogonally, rejects removed --loop, and blocks attachments', () => {
    expect(parseVeCommand('audit d-1')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: false, maxRounds: DEFAULT_AUDIT_MAX_ROUNDS },
    })
    expect(parseVeCommand('audit d-1 --max-rounds 1')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: false, maxRounds: 1 },
    })
    expect(parseVeCommand('audit d-1 --read-only')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: true, maxRounds: DEFAULT_AUDIT_MAX_ROUNDS },
    })
    // Orthogonal in both orders
    expect(parseVeCommand('audit d-1 --read-only --max-rounds 3')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: true, maxRounds: 3 },
    })
    expect(parseVeCommand('audit d-1 --max-rounds 3 --read-only')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: true, maxRounds: 3 },
    })

    // Removed --loop is deterministically rejected
    const loopErr = parseVeCommand('audit d-1 --loop')
    expect(loopErr.ok).toBe(false)
    if (!loopErr.ok) {
      expect(loopErr.error).toContain('--loop')
    }
    expect(parseVeCommand('audit d-1 --loop --max-rounds 3').ok).toBe(false)

    expect(parseVeCommand('audit').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --max-rounds 0').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --max-rounds -2').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --max-rounds 2.5').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --max-rounds abc').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --max-rounds').ok).toBe(false)
    expect(parseVeCommand('audit d-1 --unknown').ok).toBe(false)
    expect(parseVeCommand('audit d-1', true).ok).toBe(false)
    expect(parseVeCommand('audit d-1 --read-only --max-rounds 3', true).ok).toBe(false)
  })

  it('parses freeze, review, decide, and status and blocks attachments on all restricted entries', () => {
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

  it('validates draft_id safety across resume, audit, check, freeze, and run impl|audit', () => {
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
        `resume ${badId} update note`,
        `audit ${badId}`,
        `audit ${badId} --max-rounds 2 --read-only`,
        `check ${badId}`,
        `freeze ${badId}`,
        `run impl ${badId}`,
        `run audit ${badId}`,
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

describe('unambiguous prefix shorthand resolution', () => {
  it('BUG_REPRO: resolveUniquePrefix handles empty input, exact-match precedence, unique prefixes, ambiguity, and misses', () => {
    expect(resolveUniquePrefix('', ['check', 'check_all'])).toEqual({ kind: 'none' })
    expect(resolveUniquePrefix('check', ['check', 'check_all'])).toEqual({ kind: 'match', value: 'check' })
    expect(resolveUniquePrefix('CHECK', ['check', 'check_all'])).toEqual({ kind: 'match', value: 'check' })
    expect(resolveUniquePrefix('DE', ['decide', 'status'])).toEqual({ kind: 'match', value: 'decide' })
    expect(resolveUniquePrefix('re', ['resume', 'review'])).toEqual({
      kind: 'ambiguous',
      matches: ['resume', 'review'],
    })
    expect(resolveUniquePrefix('xyz', ['task', 'status'])).toEqual({ kind: 'none' })
  })

  it('BUG_REPRO (Oracle 1): resolves unambiguous level-1 subcommand prefixes case-insensitively including rev/revi -> review and res -> resume', () => {
    expect(parseVeCommand('d PROP-01 merged_global')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'merged_global' },
    })
    expect(parseVeCommand('de PROP-01 merged_global')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'merged_global' },
    })
    expect(parseVeCommand('DE PROP-01 merged_global')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'merged_global' },
    })
    expect(parseVeCommand('t fix login')).toEqual({
      ok: true,
      command: { kind: 'task', requirement: 'fix login' },
    })
    expect(parseVeCommand('t')).toEqual({
      ok: true,
      command: { kind: 'task' },
    })
    expect(parseVeCommand('a d-1')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: false, maxRounds: DEFAULT_AUDIT_MAX_ROUNDS },
    })
    expect(parseVeCommand('a d-1 --read-only --max-rounds 2')).toEqual({
      ok: true,
      command: { kind: 'audit', draftId: 'd-1', readOnly: true, maxRounds: 2 },
    })
    expect(parseVeCommand('ch d-1')).toEqual({ ok: true, command: { kind: 'check', draftId: 'd-1' } })
    expect(parseVeCommand('cl d-1')).toEqual({ ok: true, command: { kind: 'close', draftId: 'd-1' } })
    expect(parseVeCommand('close d-1')).toEqual({ ok: true, command: { kind: 'close', draftId: 'd-1' } })
    expect(parseVeCommand('f d-1')).toEqual({ ok: true, command: { kind: 'freeze', draftId: 'd-1' } })
    expect(parseVeCommand('s')).toEqual({ ok: true, command: { kind: 'status' } })
    expect(parseVeCommand('res d-1')).toEqual({ ok: true, command: { kind: 'resume', draftId: 'd-1' } })
    expect(parseVeCommand('res d-1 note')).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1', instruction: 'note' },
    })
    expect(parseVeCommand('rev')).toEqual({
      ok: true,
      command: { kind: 'review', includeDeferred: false },
    })
    expect(parseVeCommand('revi')).toEqual({
      ok: true,
      command: { kind: 'review', includeDeferred: false },
    })
    expect(parseVeCommand('revie')).toEqual({
      ok: true,
      command: { kind: 'review', includeDeferred: false },
    })
    expect(parseVeCommand('rev --include-deferred')).toEqual({
      ok: true,
      command: { kind: 'review', includeDeferred: true },
    })
  })

  it('BUG_REPRO (Oracle 1): fails closed on ambiguous level-1 subcommand prefixes (c -> check, close; r -> resume, review, run; re -> resume, review) and rejects removed revise', () => {
    for (const [input, expected] of [
      ['c d-1', 'Ambiguous /ve subcommand "c": matches check, close.'],
      ['C d-1', 'Ambiguous /ve subcommand "C": matches check, close.'],
      ['r', 'Ambiguous /ve subcommand "r": matches resume, review, run.'],
      ['re', 'Ambiguous /ve subcommand "re": matches resume, review.'],
      ['RE', 'Ambiguous /ve subcommand "RE": matches resume, review.'],
    ] as const) {
      expect(parseVeCommand(input)).toEqual({ ok: false, error: expected })
    }

    const reviseErr = parseVeCommand('revise d-1 fix it')
    expect(reviseErr.ok).toBe(false)
    if (!reviseErr.ok) {
      expect(reviseErr.error).toContain('Unknown /ve subcommand "revise".')
      expect(reviseErr.error).toContain(VE_USAGE)
      expect(reviseErr.error).not.toContain('/ve revise')
    }
  })

  it('BUG_REPRO: resolves unambiguous level-2 decision enum prefixes case-insensitively including combined shorthands', () => {
    const expectedMerged = {
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'merged_global', note: 'approved' },
    }
    expect(parseVeCommand('decide PROP-01 me approved')).toEqual(expectedMerged)
    expect(parseVeCommand('decide PROP-01 merge approved')).toEqual(expectedMerged)
    expect(parseVeCommand('d PROP-01 m approved')).toEqual(expectedMerged)
    expect(parseVeCommand('de PROP-01 ME approved')).toEqual(expectedMerged)
    expect(parseVeCommand('de PROP-01 Me approved')).toEqual(expectedMerged)

    expect(parseVeCommand('d PROP-01 l')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'local_only' },
    })
    expect(parseVeCommand('d PROP-01 lo')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'local_only' },
    })
    expect(parseVeCommand('d PROP-01 r')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'rejected' },
    })
    expect(parseVeCommand('d PROP-01 rej')).toEqual({
      ok: true,
      command: { kind: 'decide', propId: 'PROP-01', decision: 'rejected' },
    })
    expect(parseVeCommand('d PROP-01 d --next-review-at 2026-12-10T00:00:00Z later')).toEqual({
      ok: true,
      command: {
        kind: 'decide',
        propId: 'PROP-01',
        decision: 'deferred',
        nextReviewAt: '2026-12-10T00:00:00Z',
        note: 'later',
      },
    })
    expect(parseVeCommand('d PROP-01 def --next-review-at 2026-12-10T00:00:00Z')).toEqual({
      ok: true,
      command: {
        kind: 'decide',
        propId: 'PROP-01',
        decision: 'deferred',
        nextReviewAt: '2026-12-10T00:00:00Z',
      },
    })
    expect(parseVeCommand('d PROP-01 xyz')).toEqual({
      ok: false,
      error: 'Invalid decision "xyz": expected merged_global, local_only, rejected, or deferred.',
    })
  })

  it('BUG_REPRO (Oracle 2): enforces attachment gate using canonical subcommand names (only /ve task and /ve resume) and rejects ambiguous/unknown commands with attachments', () => {
    expect(parseVeCommand('t review auth middleware', true)).toEqual({
      ok: true,
      command: { kind: 'task', requirement: 'review auth middleware' },
    })
    expect(parseVeCommand('res d-1', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1' },
    })
    expect(parseVeCommand('res d-1 note', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1', instruction: 'note' },
    })

    expect(parseVeCommand('', true)).toEqual({
      ok: false,
      error: 'Attachments are only allowed for /ve task and /ve resume.',
    })

    for (const [input, canonical] of [
      ['d PROP-01 me', 'decide'],
      ['s', 'status'],
      ['f d-1', 'freeze'],
      ['ch d-1', 'check'],
      ['cl d-1', 'close'],
      ['close d-1', 'close'],
      ['a d-1', 'audit'],
      ['rev', 'review'],
      ['revie', 'review'],
    ] as const) {
      const res = parseVeCommand(input, true)
      expect(res).toEqual({
        ok: false,
        error: `Attachments are not allowed for /ve ${canonical}. Only /ve task and /ve resume accept attachments.`,
      })
      if (!res.ok) {
        expect(res.error).not.toContain('/ve revise')
      }
    }

    expect(parseVeCommand('c d-1', true)).toEqual({
      ok: false,
      error: 'Ambiguous /ve subcommand "c": matches check, close.',
    })
    expect(parseVeCommand('r d-1', true)).toEqual({
      ok: false,
      error: 'Ambiguous /ve subcommand "r": matches resume, review, run.',
    })
    expect(parseVeCommand('re d-1', true)).toEqual({
      ok: false,
      error: 'Ambiguous /ve subcommand "re": matches resume, review.',
    })
    expect(parseVeCommand('run impl d-1', true)).toEqual({
      ok: false,
      error: 'Attachments are not allowed for /ve run. Only /ve task and /ve resume accept attachments.',
    })
    expect(parseVeCommand('ru a d-1', true)).toEqual({
      ok: false,
      error: 'Attachments are not allowed for /ve run. Only /ve task and /ve resume accept attachments.',
    })
    const unknownWithAtt = parseVeCommand('unknown-cmd', true)
    expect(unknownWithAtt.ok).toBe(false)
    if (!unknownWithAtt.ok) {
      expect(unknownWithAtt.error).toContain('Unknown /ve subcommand "unknown-cmd".')
    }
    const reviseWithAtt = parseVeCommand('revise d-1 note', true)
    expect(reviseWithAtt.ok).toBe(false)
    if (!reviseWithAtt.ok) {
      expect(reviseWithAtt.error).toContain('Unknown /ve subcommand "revise".')
    }
  })

  it('PRESERVATION: rejects unsafe draft_id and keeps exact --flag matching under shorthand subcommands', () => {
    for (const cmd of [
      'res ../escape',
      'res ../escape note',
      'a ../escape',
      'ch ../escape',
      'cl ../escape',
      'close ../escape',
      'f ../escape',
      'ru i ../escape',
      'ru a ../escape',
    ]) {
      const res = parseVeCommand(cmd)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toContain('Invalid draft_id:')
      }
    }

    expect(parseVeCommand('d PROP-01 lo --next-review-at-foo keep as note')).toEqual({
      ok: true,
      command: {
        kind: 'decide',
        propId: 'PROP-01',
        decision: 'local_only',
        note: '--next-review-at-foo keep as note',
      },
    })
    expect(parseVeCommand('a d-1 --read').ok).toBe(false)
    expect(parseVeCommand('revie --inc').ok).toBe(false)
  })
})

describe('/ve audit, /ve resume & /ve run impl|audit user CLI boundary (Oracle 12 & 13)', () => {
  it('BUG_REPRO: VE_USAGE exposes /ve audit [--max-rounds N] [--read-only] and /ve run impl|audit without --loop or /ve revise', () => {
    expect(VE_USAGE).toContain('/ve resume <draft_id> [instruction]')
    expect(VE_USAGE).toContain('/ve audit <draft_id> [--max-rounds N] [--read-only]')
    expect(VE_USAGE).toContain('/ve run impl <draft_id>')
    expect(VE_USAGE).toContain('/ve run audit <draft_id> [--max-rounds N] [--read-only]')
    expect(VE_USAGE).not.toContain('--loop')
    expect(VE_USAGE).not.toContain('/ve revise')
    expect(VE_USAGE).not.toContain('review_json_path')
    expect(VE_USAGE).not.toContain('instruction_or_review_path')
    expect(VE_USAGE).not.toContain('--import')
  })

  it('BUG_REPRO & PRESERVATION: rejects --import, --loop, and positional .json tokens on /ve audit while accepting empty, natural language, or arbitrary local review file paths on /ve resume', () => {
    for (const badAudit of [
      'audit d-1 --import reviews/rev-1.json',
      'audit d-1 reviews/rev-1.json',
      'a d-1 --import reviews/rev-1.json',
      'a d-1 reviews/rev-1.json',
      'audit d-1 --import',
      'audit d-1 --loop',
      'audit d-1 foo.txt',
      'audit d-1 --unknown',
    ]) {
      const res = parseVeCommand(badAudit)
      expect(res.ok).toBe(false)
      if (!res.ok) {
        expect(res.error).toContain('Unknown argument for /ve audit:')
      }
    }

    expect(parseVeCommand('resume d-1')).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1' },
    })
    expect(parseVeCommand('res d-1')).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1' },
    })
    expect(parseVeCommand('resume d-1 notes/review.md', true)).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1', instruction: 'notes/review.md' },
    })
    expect(parseVeCommand('resume d-1 请按 notes/review.md 中的意见补充回滚边界')).toEqual({
      ok: true,
      command: { kind: 'resume', draftId: 'd-1', instruction: '请按 notes/review.md 中的意见补充回滚边界' },
    })
  })

  it('BUG_REPRO (Oracle 12 & 13): parses /ve run impl and /ve run audit (with unique level-2 prefixes i/a), rejects bare /ve run <draft_id> and --loop', () => {
    expect(parseVeCommand('run impl 2026-12-08_demo')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'impl', draftId: '2026-12-08_demo' },
    })
    expect(parseVeCommand('ru i 2026-12-08_demo')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'impl', draftId: '2026-12-08_demo' },
    })
    expect(parseVeCommand('run audit 2026-12-08_demo')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'audit', draftId: '2026-12-08_demo', readOnly: false, maxRounds: DEFAULT_AUDIT_MAX_ROUNDS },
    })
    expect(parseVeCommand('ru a 2026-12-08_demo --read-only --max-rounds 2')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'audit', draftId: '2026-12-08_demo', readOnly: true, maxRounds: 2 },
    })
    expect(parseVeCommand('run audit 2026-12-08_demo --max-rounds 4 --read-only')).toEqual({
      ok: true,
      command: { kind: 'run', mode: 'audit', draftId: '2026-12-08_demo', readOnly: true, maxRounds: 4 },
    })

    // Omitting level-2 target or passing unknown target is rejected
    expect(parseVeCommand('run').ok).toBe(false)
    expect(parseVeCommand('run 2026-12-08_demo').ok).toBe(false)
    expect(parseVeCommand('run unknown 2026-12-08_demo').ok).toBe(false)
    expect(parseVeCommand('run impl').ok).toBe(false)
    expect(parseVeCommand('run impl d-1 extra').ok).toBe(false)
    expect(parseVeCommand('run audit').ok).toBe(false)
    expect(parseVeCommand('run audit d-1 --loop').ok).toBe(false)
    expect(parseVeCommand('run impl ../escape')).toEqual({
      ok: false,
      error: 'Invalid draft_id: ../escape',
    })
    expect(parseVeCommand('run impl 2026-12-08_demo', true)).toEqual({
      ok: false,
      error: 'Attachments are not allowed for /ve run. Only /ve task and /ve resume accept attachments.',
    })
    expect(parseVeCommand('run audit 2026-12-08_demo', true)).toEqual({
      ok: false,
      error: 'Attachments are not allowed for /ve run. Only /ve task and /ve resume accept attachments.',
    })
  })

  it('parses /ve close <draft_id>, enforces exact arity and safe draft_id, and lists it in VE_USAGE', () => {
    expect(VE_USAGE).toContain('  /ve close <draft_id>')
    expect(parseVeCommand('close d-1')).toEqual({ ok: true, command: { kind: 'close', draftId: 'd-1' } })
    expect(parseVeCommand('cl d-1')).toEqual({ ok: true, command: { kind: 'close', draftId: 'd-1' } })
    expect(parseVeCommand('close')).toEqual({
      ok: false,
      error: 'Expected exactly one <draft_id> for /ve close. Usage: /ve close <draft_id>',
    })
    expect(parseVeCommand('close d-1 extra')).toEqual({
      ok: false,
      error: 'Expected exactly one <draft_id> for /ve close. Usage: /ve close <draft_id>',
    })
    expect(parseVeCommand('close ../escape')).toEqual({
      ok: false,
      error: 'Invalid draft_id: ../escape. Expected a single safe identifier (alphanumeric start; letters, digits, ".", "_", "-"; no ".." or path separators).',
    })
  })
})

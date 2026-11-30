import { describe, expect, it, vi } from 'vitest'
import { deleteReleaseAndTags, parseTagArgs } from './release-tag.ts'

describe('parseTagArgs', () => {
  it('parses positional tag argument', () => {
    expect(parseTagArgs(['v0.2.0'])).toEqual({
      tag: 'v0.2.0',
      allowDirty: false,
      dryRun: false,
      clean: false,
      deleteOnly: false,
    })
  })

  it('parses --tag=value argument', () => {
    expect(parseTagArgs(['--tag=v0.2.0-rc.2'])).toEqual({
      tag: 'v0.2.0-rc.2',
      allowDirty: false,
      dryRun: false,
      clean: false,
      deleteOnly: false,
    })
  })

  it('parses --tag value argument', () => {
    expect(parseTagArgs(['--tag', 'desktop-v1.0.0'])).toEqual({
      tag: 'desktop-v1.0.0',
      allowDirty: false,
      dryRun: false,
      clean: false,
      deleteOnly: false,
    })
  })

  it('parses -t value argument', () => {
    expect(parseTagArgs(['-t', 'v1.0.0'])).toEqual({
      tag: 'v1.0.0',
      allowDirty: false,
      dryRun: false,
      clean: false,
      deleteOnly: false,
    })
  })

  it('parses boolean flags', () => {
    expect(parseTagArgs(['--tag=v1.0.0', '--allow-dirty', '--dry-run', '--clean'])).toEqual({
      tag: 'v1.0.0',
      allowDirty: true,
      dryRun: true,
      clean: true,
      deleteOnly: false,
    })
  })

  it('parses delete flag', () => {
    expect(parseTagArgs(['v1.0.0', '--delete'])).toEqual({
      tag: 'v1.0.0',
      allowDirty: false,
      dryRun: false,
      clean: false,
      deleteOnly: true,
    })

    expect(parseTagArgs(['v1.0.0', '-d'])).toEqual({
      tag: 'v1.0.0',
      allowDirty: false,
      dryRun: false,
      clean: false,
      deleteOnly: true,
    })
  })

  it('parses clean flag aliases', () => {
    expect(parseTagArgs(['v1.0.0', '--force']).clean).toBe(true)
    expect(parseTagArgs(['v1.0.0', '-f']).clean).toBe(true)
    expect(parseTagArgs(['v1.0.0', '--recreate']).clean).toBe(true)
  })

  it('returns null tag when no arguments provided and env is empty', () => {
    const originalTag = process.env.TAG
    try {
      delete process.env.TAG
      expect(parseTagArgs([])).toEqual({
        tag: null,
        allowDirty: false,
        dryRun: false,
        clean: false,
        deleteOnly: false,
      })
    } finally {
      if (originalTag !== undefined) {
        process.env.TAG = originalTag
      }
    }
  })
})

describe('deleteReleaseAndTags', () => {
  it('deletes an orphan remote tag via git push --delete when gh release delete reports release not found', () => {
    const execGh = vi.fn(() => {
      throw new Error('release not found')
    })
    const gitCalls: string[][] = []
    const git = vi.fn((args: string[]) => {
      gitCalls.push(args)
      if (args[0] === 'ls-remote') return 'deadbeef\trefs/tags/v0.2.2-rc.5'
      if (args[0] === 'rev-parse') return 'deadbeef'
      return ''
    })

    deleteReleaseAndTags('v0.2.2-rc.5', 'owner/repo', false, {
      hasGhCli: () => true,
      execGh,
      git,
    })

    expect(execGh).toHaveBeenCalledWith(['release', 'delete', 'v0.2.2-rc.5', '-y', '--cleanup-tag', '-R', 'owner/repo'])
    expect(gitCalls).toEqual([
      ['ls-remote', '--tags', 'origin', 'refs/tags/v0.2.2-rc.5'],
      ['push', 'origin', '--delete', 'v0.2.2-rc.5'],
      ['rev-parse', '-q', '--verify', 'refs/tags/v0.2.2-rc.5'],
      ['tag', '-d', 'v0.2.2-rc.5'],
    ])
  })

  it('skips git push --delete when gh release delete already cleaned up the remote tag', () => {
    const execGh = vi.fn()
    const gitCalls: string[][] = []
    const git = vi.fn((args: string[]) => {
      gitCalls.push(args)
      if (args[0] === 'ls-remote') return ''
      if (args[0] === 'rev-parse') throw new Error('missing local tag')
      return ''
    })

    deleteReleaseAndTags('v0.2.2-rc.5', 'owner/repo', false, {
      hasGhCli: () => true,
      execGh,
      git,
    })

    expect(execGh).toHaveBeenCalledTimes(1)
    expect(gitCalls).toEqual([
      ['ls-remote', '--tags', 'origin', 'refs/tags/v0.2.2-rc.5'],
      ['rev-parse', '-q', '--verify', 'refs/tags/v0.2.2-rc.5'],
    ])
  })

  it('falls back to deleting remote tag when gh is not installed', () => {
    const execGh = vi.fn()
    const gitCalls: string[][] = []
    const git = vi.fn((args: string[]) => {
      gitCalls.push(args)
      if (args[0] === 'ls-remote') return 'deadbeef\trefs/tags/v0.2.2-rc.5'
      if (args[0] === 'rev-parse') return 'deadbeef'
      return ''
    })

    deleteReleaseAndTags('v0.2.2-rc.5', null, false, {
      hasGhCli: () => false,
      execGh,
      git,
    })

    expect(execGh).not.toHaveBeenCalled()
    expect(gitCalls).toEqual([
      ['ls-remote', '--tags', 'origin', 'refs/tags/v0.2.2-rc.5'],
      ['push', 'origin', '--delete', 'v0.2.2-rc.5'],
      ['rev-parse', '-q', '--verify', 'refs/tags/v0.2.2-rc.5'],
      ['tag', '-d', 'v0.2.2-rc.5'],
    ])
  })

  it('does not mutate remote or local tags in dry-run mode', () => {
    const execGh = vi.fn()
    const gitCalls: string[][] = []
    const git = vi.fn((args: string[]) => {
      gitCalls.push(args)
      if (args[0] === 'ls-remote') return 'deadbeef\trefs/tags/v0.2.2-rc.5'
      if (args[0] === 'rev-parse') return 'deadbeef'
      return ''
    })

    deleteReleaseAndTags('v0.2.2-rc.5', 'owner/repo', true, {
      hasGhCli: () => true,
      execGh,
      git,
    })

    expect(execGh).not.toHaveBeenCalled()
    expect(gitCalls).toEqual([
      ['ls-remote', '--tags', 'origin', 'refs/tags/v0.2.2-rc.5'],
      ['rev-parse', '-q', '--verify', 'refs/tags/v0.2.2-rc.5'],
    ])
  })
})

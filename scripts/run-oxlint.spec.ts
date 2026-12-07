import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { resolveOxlintInvocation } from './run-oxlint.ts'

const rootOxlintConfig = fileURLToPath(new URL('../.oxlintrc.json', import.meta.url))

describe('Oxlint invocation', () => {
  it('keeps Oxlint\'s own worker default in CI', () => {
    expect(resolveOxlintInvocation(['.'], { CI: 'true', PATH: '/bin' }, 256)).toEqual({
      args: ['--config', rootOxlintConfig, '--format=default', '.'],
      env: { CI: 'true', PATH: '/bin' },
    })
  })

  it('bounds local invocations by the local worker budget', () => {
    expect(resolveOxlintInvocation(['.'], { PATH: '/bin' }, 256)).toEqual({
      args: ['--config', rootOxlintConfig, '--threads=12', '.'],
      env: { PATH: '/bin', GOMAXPROCS: '12' },
    })
    expect(resolveOxlintInvocation(['.'], {}, 4).args).toEqual(['--config', rootOxlintConfig, '--threads=4', '.'])
  })

  it('passes a caller\'s own worker bound through without the environment setting', () => {
    expect(resolveOxlintInvocation(['.', '--threads=2'], { PATH: '/bin' }, 256)).toEqual({
      args: ['--config', rootOxlintConfig, '.', '--threads=2'],
      env: { PATH: '/bin' },
    })
  })

  it('bounds both worker pools from one setting', () => {
    expect(resolveOxlintInvocation(['.', '--fix'], { DSH_OXLINT_THREADS: '4', GOMAXPROCS: '12' })).toEqual({
      args: ['--config', rootOxlintConfig, '--threads=4', '.', '--fix'],
      env: { DSH_OXLINT_THREADS: '4', GOMAXPROCS: '4' },
    })
  })

  it('uses location-preserving diagnostics in CI', () => {
    expect(resolveOxlintInvocation(['.'], { CI: 'true', DSH_OXLINT_THREADS: '4' })).toEqual({
      args: ['--config', rootOxlintConfig, '--format=default', '--threads=4', '.'],
      env: { CI: 'true', DSH_OXLINT_THREADS: '4', GOMAXPROCS: '4' },
    })
  })

  it('preserves an explicitly selected CI formatter', () => {
    expect(resolveOxlintInvocation(['.', '--format', 'github'], { CI: 'true' }).args)
      .toEqual(['--config', rootOxlintConfig, '.', '--format', 'github'])
  })

  it('prepends all injected options before a -- positional separator', () => {
    expect(resolveOxlintInvocation(['--', '-weird-file.ts'], { CI: 'true', DSH_OXLINT_THREADS: '4' }).args)
      .toEqual(['--config', rootOxlintConfig, '--format=default', '--threads=4', '--', '-weird-file.ts'])
  })

  it('ignores flag-like filenames after -- when checking options', () => {
    expect(resolveOxlintInvocation(['--', '-h'], {}, 4).args)
      .toEqual(['--config', rootOxlintConfig, '--threads=4', '--', '-h'])
    expect(resolveOxlintInvocation(['--', '-c'], {}, 4).args)
      .toEqual(['--config', rootOxlintConfig, '--threads=4', '--', '-c'])
    expect(resolveOxlintInvocation(['--', '--format=github', '--threads=2'], { CI: 'true', DSH_OXLINT_THREADS: '4' }).args)
      .toEqual(['--config', rootOxlintConfig, '--format=default', '--threads=4', '--', '--format=github', '--threads=2'])
  })

  it('does not inject the default config when --config or -c is explicitly provided', () => {
    expect(resolveOxlintInvocation(['.', '--config', '.oxlintrc.staged.json'], {}, 4).args)
      .toEqual(['--threads=4', '.', '--config', '.oxlintrc.staged.json'])
    expect(resolveOxlintInvocation(['--config=.oxlintrc.staged.json', '.'], {}, 4).args)
      .toEqual(['--threads=4', '--config=.oxlintrc.staged.json', '.'])
    expect(resolveOxlintInvocation(['.', '-c', 'custom.json'], {}, 4).args)
      .toEqual(['--threads=4', '.', '-c', 'custom.json'])
    expect(resolveOxlintInvocation(['-c=custom.json', '.'], {}, 4).args)
      .toEqual(['--threads=4', '-c=custom.json', '.'])
  })

  it.each(['--help', '-h', '--version', '-V', '--init'])('does not inject the default config for meta flag %s', (flag) => {
    expect(resolveOxlintInvocation([flag], {}, 4).args).toEqual(['--threads=4', flag])
  })

  it.each(['0', '-1', '1.5', 'auto'])('rejects invalid worker bound %s', (value) => {
    expect(() => resolveOxlintInvocation(['.'], { DSH_OXLINT_THREADS: value }))
      .toThrow('DSH_OXLINT_THREADS must be a positive integer')
  })

  it('rejects a competing direct worker bound', () => {
    expect(() => resolveOxlintInvocation(['.', '--threads=2'], { DSH_OXLINT_THREADS: '4' }))
      .toThrow('use DSH_OXLINT_THREADS instead')
  })
})

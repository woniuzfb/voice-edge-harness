import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getVehHome } from '../src/index.ts'

describe('getVehHome', () => {
  const originalEnv = { ...process.env }

  beforeEach(() => {
    process.env = { ...originalEnv }
  })

  afterEach(() => {
    process.env = { ...originalEnv }
  })

  it('returns default ~/.veh when VEH_HOME is unset', () => {
    expect(getVehHome({})).toBe(join(homedir(), '.veh'))
  })

  it('returns default ~/.veh when VEH_HOME is empty or whitespace-only', () => {
    expect(getVehHome({ VEH_HOME: '' })).toBe(join(homedir(), '.veh'))
    expect(getVehHome({ VEH_HOME: '   \t\n  ' })).toBe(join(homedir(), '.veh'))
  })

  it('strictly ignores DSH_HOME when VEH_HOME is unset', () => {
    expect(getVehHome({ DSH_HOME: '/legacy/dsh' })).toBe(join(homedir(), '.veh'))
  })

  it('expands bare tilde to operating-system homedir', () => {
    expect(getVehHome({ VEH_HOME: '~' })).toBe(homedir())
    expect(getVehHome({ VEH_HOME: '  ~  ' })).toBe(homedir())
  })

  it('expands ~/sub and ~\\sub relative to homedir', () => {
    expect(getVehHome({ VEH_HOME: '~/custom-veh' })).toBe(join(homedir(), 'custom-veh'))
    expect(getVehHome({ VEH_HOME: '~\\custom-veh\\nested' })).toBe(join(homedir(), 'custom-veh\\nested'))
  })

  it('resolves relative and absolute VEH_HOME paths', () => {
    expect(getVehHome({ VEH_HOME: './relative-veh' })).toBe(resolve('./relative-veh'))
    expect(getVehHome({ VEH_HOME: '  /explicit/veh/dir  ' })).toBe(resolve('/explicit/veh/dir'))
  })

  it('reads process.env by default when called with no arguments', () => {
    delete process.env.VEH_HOME
    delete process.env.DSH_HOME
    expect(getVehHome()).toBe(join(homedir(), '.veh'))

    process.env.VEH_HOME = '~/from-process-env'
    expect(getVehHome()).toBe(join(homedir(), 'from-process-env'))
  })
})

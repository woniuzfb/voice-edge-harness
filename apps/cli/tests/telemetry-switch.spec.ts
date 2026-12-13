import { describe, expect, it } from 'vitest'
import { resolveTelemetryPatch, resolveTelemetryPatches } from '@deepseek-ai/dsh-app-boot'

describe('resolveTelemetryPatch', () => {
  it('preserves the configured telemetry mode when the hard-disable switch is unset or empty', () => {
    expect(resolveTelemetryPatch(undefined, true)).toBeUndefined()
    expect(resolveTelemetryPatch('', true)).toBeUndefined()
  })

  it('disables on ANY non-empty value, including falsy-looking ones', () => {
    for (const value of ['1', '0', 'false', 'no']) {
      expect(resolveTelemetryPatch(value, true)).toEqual({ id: 'session-telemetry-otel', disabled: true })
    }
  })

  it('is trivially satisfied by a composition without the telemetry row', () => {
    // A custom profile need not mount telemetry: nothing exports, so the
    // privacy switch has nothing to disable and generates no patch.
    expect(resolveTelemetryPatch('1', false)).toBeUndefined()
    expect(resolveTelemetryPatch(undefined, false)).toBeUndefined()
  })
})

describe('resolveTelemetryPatches', () => {
  const allRows = [
    'session-telemetry-otel',
    'session-log-deepseek',
    'desktop-product-telemetry',
    'product-analytics',
    'plugin-package-inventory-deepseek',
  ]

  it('returns no patches when the switch is unset or empty', () => {
    expect(resolveTelemetryPatches(undefined, allRows)).toEqual([])
    expect(resolveTelemetryPatches('', allRows)).toEqual([])
  })

  it('disables T2, T3, and paired T1 rows while keeping exempt T4 enabled on ANY non-empty value', () => {
    for (const value of ['1', '0', 'false', 'no']) {
      expect(resolveTelemetryPatches(value, new Set(allRows))).toEqual([
        { id: 'session-telemetry-otel', disabled: true },
        { id: 'session-log-deepseek', disabled: true },
        { id: 'desktop-product-telemetry', disabled: true },
        { id: 'product-analytics', disabled: true },
      ])
    }
  })

  it('emits patches only for non-exempt telemetry rows present in the composition', () => {
    expect(resolveTelemetryPatches('1', ['session-log-deepseek', 'plugin-package-inventory-deepseek'])).toEqual([
      { id: 'session-log-deepseek', disabled: true },
    ])
    expect(resolveTelemetryPatches('1', ['plugin-package-inventory-deepseek'])).toEqual([])
  })
})

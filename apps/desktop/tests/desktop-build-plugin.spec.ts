/** Unit and integration tests for desktop build plugin resolution, packaging config, and isolation boundaries. */

import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const execFileSyncMock = vi.hoisted(() => vi.fn())
const verifyMacOSDiskImageMock = vi.hoisted(() => vi.fn())
const verifyMacOSNotarizedApplicationMock = vi.hoisted(() => vi.fn())
const readInstalledUpdateRunMock = vi.hoisted(() => vi.fn())
const verifyInstalledUpdateApplicationMock = vi.hoisted(() => vi.fn())
const verifyDesktopRuntimeMock = vi.hoisted(() => vi.fn())

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  return {
    ...actual,
    execFileSync: execFileSyncMock,
  }
})

vi.mock('../scripts/verify-macos-signature.mjs', () => ({
  verifyMacOSDiskImage: verifyMacOSDiskImageMock,
  verifyMacOSNotarizedApplication: verifyMacOSNotarizedApplicationMock,
}))

vi.mock('../scripts/installed-update-qualification.ts', () => ({
  readInstalledUpdateRun: readInstalledUpdateRunMock,
}))

vi.mock('../scripts/prepare-installed-update-application.ts', () => ({
  verifyInstalledUpdateApplication: verifyInstalledUpdateApplicationMock,
}))

vi.mock('../src/runtime-tree.ts', () => ({
  verifyDesktopRuntime: verifyDesktopRuntimeMock,
}))

vi.mock('../scripts/windows-sign.mjs', () => ({
  createWindowsTokenSigner: () => () => { throw new Error('test must not invoke hardware signing') },
  installWindowsNsisBootstrapSigner: () => undefined,
  resolveWindowsUpdatePublisher: () => 'CN=Fixture,O=Fixture,C=CN',
  scrubWindowsSigningEnvironment: (environment: NodeJS.ProcessEnv) => environment,
}))

import {
  pickDesktopBuildPluginEnv,
  resolveDesktopAppIdDefault,
  resolveDesktopArtifactBaseName,
  resolveDesktopArtifactNameTemplate,
  resolveDesktopArtifactPrefix,
  resolveDesktopBuildPlugin,
  resolveDesktopProductName,
  resolveDesktopProtocols,
  resolveDesktopRuntimeDirName,
} from '../scripts/desktop-build-plugin.mjs'
import { localMacOSPackageEnvironment } from '../scripts/desktop-package-environment.mjs'
import { createElectronBuilderConfig } from '../scripts/electron-builder-config.mjs'
import { createInstalledUpdateBuilderConfig } from '../scripts/installed-update-builder.ts'
import { verifyRetainedDesktopSignatures } from '../scripts/verify-retained-desktop.ts'

const temporaryDirectories: string[] = []

async function withTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'desktop-build-plugin-'))
  temporaryDirectories.push(dir)
  return dir
}

afterEach(async () => {
  vi.clearAllMocks()
  await Promise.all(temporaryDirectories.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('desktop build plugin resolution (P1-P6)', () => {
  it('P1/P2/P3: explicit plugin switches override DSH_DESKTOP_APP_ID=com.deepseek.harness', () => {
    const cases: NodeJS.ProcessEnv[] = [
      { DSH_DESKTOP_BUILD_PLUGIN: 'veh', DSH_DESKTOP_APP_ID: 'com.deepseek.harness' },
      { DSH_DESKTOP_BUILD_PLUGIN: 'veh-build-plugin', DSH_DESKTOP_APP_ID: 'com.deepseek.harness' },
      { VEH_BUILD_PLUGIN: 'veh', DSH_DESKTOP_APP_ID: 'com.deepseek.harness' },
      { VEH_BUILD: '1', DSH_DESKTOP_APP_ID: 'com.deepseek.harness' },
      { VEH_DESKTOP_APP_ID: 'com.voiceedge.custom', DSH_DESKTOP_APP_ID: 'com.deepseek.harness' },
    ]
    for (const env of cases) {
      const snapshot = { ...env }
      const plugin = resolveDesktopBuildPlugin(env)
      expect(plugin?.name).toBe('veh-build-plugin')
      expect(env).toEqual(snapshot)
    }
  })

  it('P1: disables plugin and blocks lower priorities for none/default/false or unknown plugin names', () => {
    const lowerPriority: NodeJS.ProcessEnv = {
      VEH_BUILD_PLUGIN: 'veh',
      VEH_BUILD: '1',
      VEH_DESKTOP_APP_ID: 'com.voiceedge.harness',
      DSH_DESKTOP_APP_ID: 'com.voiceedge.harness',
    }
    for (const value of ['none', 'NONE', 'default', 'false', 'unknown-plugin']) {
      expect(resolveDesktopBuildPlugin({ ...lowerPriority, DSH_DESKTOP_BUILD_PLUGIN: value })).toBeUndefined()
    }
  })

  it('P2/P3: VEH_BUILD_PLUGIN unknown/disabled and VEH_BUILD=0 short-circuit lower priorities', () => {
    expect(resolveDesktopBuildPlugin({
      VEH_BUILD_PLUGIN: 'none',
      VEH_BUILD: '1',
      VEH_DESKTOP_APP_ID: 'com.voiceedge.harness',
      DSH_DESKTOP_APP_ID: 'com.voiceedge.harness',
    })).toBeUndefined()

    expect(resolveDesktopBuildPlugin({
      VEH_BUILD_PLUGIN: 'nonexistent-plugin',
      VEH_BUILD: '1',
      DSH_DESKTOP_APP_ID: 'com.voiceedge.harness',
    })).toBeUndefined()

    expect(resolveDesktopBuildPlugin({
      VEH_BUILD: '0',
      VEH_DESKTOP_APP_ID: 'com.voiceedge.harness',
      DSH_DESKTOP_APP_ID: 'com.voiceedge.harness',
    })).toBeUndefined()
  })

  it('P5: DSH_DESKTOP_APP_ID activates VEH only when containing voiceedge and blocks P6 otherwise', async () => {
    const appRoot = await withTempDir()
    await writeFile(join(appRoot, '.env.macos'), 'DSH_DESKTOP_APP_ID=com.voiceedge.harness\n')

    expect(resolveDesktopBuildPlugin({ DSH_DESKTOP_APP_ID: 'com.VoiceEdge.harness' }, { appRoot })?.name)
      .toBe('veh-build-plugin')
    expect(resolveDesktopBuildPlugin({ DSH_DESKTOP_APP_ID: 'com.deepseek.harness' }, { appRoot }))
      .toBeUndefined()
  })

  it('P6: reads injected appRoot .env.macos while ignoring comments and respecting negative values', async () => {
    const activeRoot = await withTempDir()
    await writeFile(join(activeRoot, '.env.macos'), '# comment\nDSH_DESKTOP_APP_ID=com.voiceedge.harness\n')
    expect(resolveDesktopBuildPlugin({}, { appRoot: activeRoot })?.name).toBe('veh-build-plugin')
    expect(resolveDesktopBuildPlugin({}, { appRoot: activeRoot, readDotenv: false })).toBeUndefined()

    const commentOnlyRoot = await withTempDir()
    await writeFile(join(commentOnlyRoot, '.env.macos'), '# DSH_DESKTOP_APP_ID=com.voiceedge.harness\n# VEH_BUILD=1\n')
    expect(resolveDesktopBuildPlugin({}, { appRoot: commentOnlyRoot })).toBeUndefined()

    const disabledRoot = await withTempDir()
    await writeFile(join(disabledRoot, '.env.macos'), 'VEH_BUILD=0\nDSH_DESKTOP_APP_ID=com.voiceedge.harness\n')
    expect(resolveDesktopBuildPlugin({}, { appRoot: disabledRoot })).toBeUndefined()

    const noneRoot = await withTempDir()
    await writeFile(join(noneRoot, '.env.windows'), 'DSH_DESKTOP_BUILD_PLUGIN=none\nVEH_BUILD=1\n')
    expect(resolveDesktopBuildPlugin({}, { appRoot: noneRoot })).toBeUndefined()
  })

  it('P6: isolates Vitest runs from repository dotenv files when appRoot is omitted', () => {
    expect(process.env.VITEST).toBe('true')
    expect(resolveDesktopBuildPlugin({})).toBeUndefined()
  })

  it('resolves all metadata helpers for VEH and upstream default modes', () => {
    const vehEnv: NodeJS.ProcessEnv = { DSH_DESKTOP_BUILD_PLUGIN: 'veh' }
    const defaultEnv: NodeJS.ProcessEnv = {}

    expect(resolveDesktopProductName(vehEnv)).toBe('VoiceEdge Harness')
    expect(resolveDesktopAppIdDefault(vehEnv)).toBe('com.voiceedge.harness')
    expect(resolveDesktopArtifactPrefix(vehEnv)).toBe('veh')
    expect(resolveDesktopArtifactNameTemplate('-unsigned', vehEnv)).toBe('veh-${version}-${os}-${arch}-unsigned.${ext}')
    expect(resolveDesktopArtifactBaseName('0.2.2-rc.5', 'mac-arm64', vehEnv)).toBe('veh-0.2.2-rc.5-mac-arm64')
    expect(resolveDesktopProtocols(vehEnv)).toEqual([{ name: 'VoiceEdge Harness', schemes: ['veh', 'dsh'] }])
    expect(resolveDesktopRuntimeDirName(vehEnv)).toBe('dsh')

    expect(resolveDesktopProductName(defaultEnv)).toBe('DeepSeek Harness')
    expect(resolveDesktopAppIdDefault(defaultEnv)).toBe('com.deepseek.harness')
    expect(resolveDesktopArtifactPrefix(defaultEnv)).toBe('deepseek-harness')
    expect(resolveDesktopArtifactNameTemplate('-unsigned', defaultEnv)).toBe('deepseek-harness-${version}-${os}-${arch}-unsigned.${ext}')
    expect(resolveDesktopArtifactBaseName('0.2.2-rc.5', 'mac-arm64', defaultEnv)).toBe('deepseek-harness-0.2.2-rc.5-mac-arm64')
    expect(resolveDesktopProtocols(defaultEnv)).toEqual([{ name: 'DeepSeek Harness', schemes: ['dsh'] }])
    expect(resolveDesktopRuntimeDirName(defaultEnv)).toBe('dsh')
  })

  it('pickDesktopBuildPluginEnv forwards only plugin keys without leaking credentials', () => {
    expect(pickDesktopBuildPluginEnv({
      DSH_DESKTOP_BUILD_PLUGIN: 'veh',
      VEH_BUILD: '1',
      CSC_LINK: '/secret/cert.p12',
      APPLE_API_KEY: '/secret/key.p8',
      DOWNLOAD_PROD_COS_SECRET_KEY: 'top-secret',
    })).toEqual({
      DSH_DESKTOP_BUILD_PLUGIN: 'veh',
      VEH_BUILD: '1',
    })
  })
})

describe('electron-builder config integration with build plugin', () => {
  const policyEnv: NodeJS.ProcessEnv = {
    DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
    DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
  }
  const macReleaseBase: NodeJS.ProcessEnv = {
    ...policyEnv,
    DSH_DESKTOP_MACOS_SIGNING_IDENTITY: 'Example Company (TEAMID1234)',
    DSH_DESKTOP_MACOS_TEAM_ID: 'TEAMID1234',
    APPLE_KEYCHAIN_PROFILE: 'fixture-profile',
    DOWNLOAD_TEST_ORIGIN: 'https://updates.example.com',
    DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
  }

  it('produces veh-*-unsigned.${ext} end-to-end via localMacOSPackageEnvironment + createElectronBuilderConfig', () => {
    const localEnv = localMacOSPackageEnvironment({
      PATH: '/usr/bin',
      DSH_DESKTOP_BUILD_PLUGIN: 'veh',
      DSH_DESKTOP_APP_ID: 'com.deepseek.harness',
      CSC_LINK: '/secret/cert.p12',
    })
    const config = createElectronBuilderConfig(localEnv, 'darwin', 'arm64', '/tmp/runtime', '0.2.2-rc.5')
    expect(config.appId).toBe('com.voiceedge.harness')
    expect(config.productName).toBe('VoiceEdge Harness')
    expect(config.artifactName).toBe('veh-${version}-${os}-${arch}-unsigned.${ext}')
    expect(config.mac.extendInfo.NSMicrophoneUsageDescription).toContain('VoiceEdge Harness')
    expect(config.protocols).toEqual([{ name: 'VoiceEdge Harness', schemes: ['veh', 'dsh'] }])
  })

  it('prevents VEH_DESKTOP_APP_ID from hijacking appId when DSH_DESKTOP_BUILD_PLUGIN=none', () => {
    const config = createElectronBuilderConfig({
      DSH_DESKTOP_BUILD_PLUGIN: 'none',
      DSH_DESKTOP_APP_ID: 'com.deepseek.harness',
      VEH_DESKTOP_APP_ID: 'com.voiceedge.harness',
      DSH_DESKTOP_UNSIGNED: '1',
    }, 'darwin', 'arm64', '/tmp/runtime', '0.2.2-rc.5')
    expect(config.appId).toBe('com.deepseek.harness')
    expect(config.productName).toBe('DeepSeek Harness')
    expect(config.artifactName).toBe('deepseek-harness-${version}-${os}-${arch}-unsigned.${ext}')
  })

  it('preserves signed/unnotarized macOS and signed/unsigned Windows suffixes for both VEH and upstream defaults', () => {
    const macVehSigned = createElectronBuilderConfig(
      { ...macReleaseBase, DSH_DESKTOP_BUILD_PLUGIN: 'veh' },
      'darwin', 'arm64', '/tmp/runtime', '0.2.2-rc.5',
    )
    expect(macVehSigned.artifactName).toBe('veh-${version}-${os}-${arch}.${ext}')

    const macVehUnnotarized = createElectronBuilderConfig(
      { ...macReleaseBase, DSH_DESKTOP_BUILD_PLUGIN: 'veh', DSH_DESKTOP_MACOS_SKIP_NOTARIZATION: '1' },
      'darwin', 'arm64', '/tmp/runtime', '0.2.2-rc.5',
    )
    expect(macVehUnnotarized.artifactName).toBe('veh-${version}-${os}-${arch}-unnotarized.${ext}')

    const winVehSigned = createElectronBuilderConfig(
      {
        ...policyEnv,
        DSH_DESKTOP_BUILD_PLUGIN: 'veh',
        DOWNLOAD_TEST_ORIGIN: 'https://updates.example.com',
        DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
      },
      'win32', 'x64', '/tmp/runtime', '0.2.2-rc.5',
    )
    expect(winVehSigned.artifactName).toBe('veh-${version}-${os}-${arch}.${ext}')

    const winVehUnsigned = createElectronBuilderConfig(
      { ...policyEnv, DSH_DESKTOP_BUILD_PLUGIN: 'veh', DSH_DESKTOP_UNSIGNED: '1' },
      'win32', 'x64', '/tmp/runtime', '0.2.2-rc.5',
    )
    expect(winVehUnsigned.artifactName).toBe('veh-${version}-${os}-${arch}-unsigned.${ext}')

    const winDefaultUnsigned = createElectronBuilderConfig(
      { ...policyEnv, DSH_DESKTOP_APP_ID: 'com.deepseek.harness', DSH_DESKTOP_UNSIGNED: '1' },
      'win32', 'x64', '/tmp/runtime', '0.2.2-rc.5',
    )
    expect(winDefaultUnsigned.appId).toBe('com.deepseek.harness')
    expect(winDefaultUnsigned.productName).toBe('DeepSeek Harness')
    expect(winDefaultUnsigned.artifactName).toBe('deepseek-harness-${version}-${os}-${arch}-unsigned.${ext}')
  })
})

describe('installed-update-builder isolation', () => {
  it('forces DSH_DESKTOP_BUILD_PLUGIN=none so host VEH variables cannot leak into qualification builds', async () => {
    readInstalledUpdateRunMock.mockResolvedValue({
      id: 'q1234',
      root: '/tmp/qualification-run',
      appId: 'com.deepseek.dsh.qualification.q1234',
      productName: 'DeepSeek Harness Qualification',
      origin: 'https://download-test.deepseek.com',
      bucket: 'test-bucket',
      feedKey: 'dsh-desk/feeds/qualification/q1234/win-x64/nightly.yml',
      versions: ['0.2.2-nightly.20261201.1'],
    })
    verifyInstalledUpdateApplicationMock.mockResolvedValue('/tmp/qualification-run/app')
    verifyDesktopRuntimeMock.mockResolvedValue(undefined)

    const config = await createInstalledUpdateBuilderConfig(
      '/tmp/qualification-run/run.json',
      '0.2.2-nightly.20261201.1',
      {
        DSH_DESKTOP_BUILD_PLUGIN: 'veh',
        VEH_BUILD: '1',
        VEH_DESKTOP_APP_ID: 'com.voiceedge.harness',
        DSH_DESKTOP_AUTO_UPDATE_ENV: 'test',
        DSH_DESKTOP_MANDATORY_UPDATE_TEST_ORIGIN: 'https://policy.example.com',
        DSH_DESKTOP_MANDATORY_UPDATE_CONFIG: JSON.stringify({ allowedAuthOrigins: ['https://login.example.com'] }),
        DOWNLOAD_TEST_ORIGIN: 'https://download-test.deepseek.com',
        DOWNLOAD_TEST_COS_BUCKET: 'test-bucket',
        DOWNLOAD_TEST_RELEASE_ID: '0123456789abcdef0123456789abcdef',
      },
    )
    expect(config.appId).toBe('com.deepseek.dsh.qualification.q1234')
    expect(config.productName).toBe('DeepSeek Harness Qualification')
    expect(config.artifactName).toBe('deepseek-harness-${version}-${os}-${arch}.${ext}')
  })
})

describe('verify-retained-desktop macOS .app discovery', () => {
  const manifest = {
    schemaVersion: 1 as const,
    source: {
      repository: 'owner/repo',
      runId: '1',
      attempt: '1',
      commit: 'a'.repeat(40),
      workflowCommit: 'b'.repeat(40),
      sourceRef: 'master',
      runnerName: 'mini',
      target: 'mac-arm64' as const,
      preset: 'production' as const,
      channel: 'nightly' as const,
      productVersion: '0.2.2',
      version: '0.2.2-rc.5',
      testReleaseId: null,
      qualification: 'notarized' as const,
    },
    files: [
      { name: 'veh-0.2.2-rc.5-mac-arm64.dmg', size: 1, sha512: 'a' },
      { name: 'veh-0.2.2-rc.5-mac-arm64.zip', size: 1, sha512: 'b' },
    ],
  }
  const config = {
    preset: 'production' as const,
    bucket: 'bucket-123',
    origin: 'https://download.deepseek.com',
    credentialsFile: '/tmp/creds.json',
    macOS: {
      signingIdentity: 'Developer ID Application: VoiceEdge (TEAM123456)',
      teamId: 'TEAM123456',
      appId: 'com.voiceedge.harness',
    },
  }

  it.runIf(process.platform === 'darwin')('verifies VoiceEdge Harness.app when listed as the unique top-level .app bundle', async () => {
    execFileSyncMock.mockImplementation((command: string) => {
      if (command === '/usr/bin/unzip') {
        return 'VoiceEdge Harness.app/\nVoiceEdge Harness.app/Contents/Info.plist\n'
      }
      return ''
    })
    await verifyRetainedDesktopSignatures('/tmp/retained', manifest, config)
    expect(verifyMacOSDiskImageMock).toHaveBeenCalledWith(join('/tmp/retained', 'veh-0.2.2-rc.5-mac-arm64.dmg'), config.macOS)
    expect(verifyMacOSNotarizedApplicationMock).toHaveBeenCalledTimes(1)
    const verifiedAppPath = verifyMacOSNotarizedApplicationMock.mock.calls[0]?.[0] as string
    expect(verifiedAppPath.endsWith('VoiceEdge Harness.app')).toBe(true)
  })

  it.runIf(process.platform === 'darwin')('fails closed when a ZIP archive contains multiple top-level .app bundles', async () => {
    execFileSyncMock.mockImplementation((command: string) => {
      if (command === '/usr/bin/unzip') {
        return 'VoiceEdge Harness.app/\nDeepSeek Harness.app/\n'
      }
      return ''
    })
    await expect(verifyRetainedDesktopSignatures('/tmp/retained', manifest, config))
      .rejects.toThrow('expected a single top-level .app bundle in ZIP')
    expect(verifyMacOSNotarizedApplicationMock).not.toHaveBeenCalled()
  })
})

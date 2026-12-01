/** Cold-start launcher preserves workspace paths without evaluating shell syntax. */
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { developmentLauncher, prepareDevelopmentApp } from '../scripts/development-app.ts'

it.skipIf(process.platform === 'win32')('passes literal workspace paths and cold-start settings to Electron', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-development-app-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const bundle = join(root, "Harness ' $(false).app")
  const binary = join(bundle, 'Contents', 'MacOS', 'Electron')
  mkdirSync(join(bundle, 'Contents', 'MacOS'), { recursive: true })
  writeFileSync(binary, '#!/bin/sh\nprintf "%s\\n" "$DSH_HOME" "$DSH_DESKTOP_DEV_APP" "$DSH_DESKTOP_OPEN_DEVTOOLS" "$@"\n', { mode: 0o755 })
  const launcher = join(root, 'launcher')
  const home = join(root, "home ' $(false)")
  writeFileSync(launcher, developmentLauncher({ electron: binary, appRoot: root, directory: root,
    home, userData: join(root, 'browser data'), mainPort: 9229, rendererPort: 9222, hostPort: 9230, openDevtools: '0' }, bundle))
  const result = execFileSync('/bin/sh', [launcher, '--test-launch-argument'], { encoding: 'utf8' })
  expect(result.trimEnd().split('\n')).toEqual([home, '1', '0', '--inspect=127.0.0.1:9229',
    '--remote-debugging-port=9222', `--user-data-dir=${join(root, 'browser data')}`, root, '--test-launch-argument'])
})

it.runIf(process.platform === 'darwin')('writes dynamic bundle identifier and protocols for VEH and default modes', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-development-app-plist-'))
  onTestFinished(() => { rmSync(root, { recursive: true, force: true }) })
  const sourceApp = join(root, 'Electron.app')
  const sourceBinary = join(sourceApp, 'Contents', 'MacOS', 'Electron')
  mkdirSync(join(sourceApp, 'Contents', 'MacOS'), { recursive: true })
  mkdirSync(join(sourceApp, 'Contents', 'Resources'), { recursive: true })
  writeFileSync(sourceBinary, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  writeFileSync(
    join(sourceApp, 'Contents', 'Info.plist'),
    '<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.example.electron</string></dict></plist>\n',
  )
  const options = {
    electron: sourceBinary,
    appRoot: join(root, 'app'),
    directory: join(root, 'out'),
    home: join(root, 'home'),
    userData: join(root, 'user-data'),
    mainPort: 9229,
    rendererPort: 9222,
    hostPort: 9230,
    openDevtools: '0',
  }
  const previous = process.env.DSH_DESKTOP_BUILD_PLUGIN
  try {
    process.env.DSH_DESKTOP_BUILD_PLUGIN = 'veh'
    prepareDevelopmentApp(options)
    const vehPlist = JSON.parse(execFileSync(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', join(options.directory, 'Harness Dev.app', 'Contents', 'Info.plist')],
      { encoding: 'utf8' },
    )) as { CFBundleIdentifier: string; CFBundleURLTypes: Array<{ CFBundleURLName: string; CFBundleURLSchemes: string[] }> }
    expect(vehPlist.CFBundleIdentifier).toMatch(/^com\.voiceedge\.harness\.dev\.[a-f0-9]{12}$/u)
    expect(vehPlist.CFBundleURLTypes).toEqual([
      { CFBundleURLName: 'VoiceEdge Harness', CFBundleURLSchemes: ['veh', 'dsh'], CFBundleTypeRole: 'Viewer' },
    ])

    process.env.DSH_DESKTOP_BUILD_PLUGIN = 'none'
    prepareDevelopmentApp(options)
    const defaultPlist = JSON.parse(execFileSync(
      '/usr/bin/plutil',
      ['-convert', 'json', '-o', '-', join(options.directory, 'Harness Dev.app', 'Contents', 'Info.plist')],
      { encoding: 'utf8' },
    )) as { CFBundleIdentifier: string; CFBundleURLTypes: Array<{ CFBundleURLName: string; CFBundleURLSchemes: string[] }> }
    expect(defaultPlist.CFBundleIdentifier).toMatch(/^com\.deepseek\.harness\.dev\.[a-f0-9]{12}$/u)
    expect(defaultPlist.CFBundleURLTypes).toEqual([
      { CFBundleURLName: 'DeepSeek Harness', CFBundleURLSchemes: ['dsh'], CFBundleTypeRole: 'Viewer' },
    ])
  } finally {
    if (previous === undefined) delete process.env.DSH_DESKTOP_BUILD_PLUGIN
    else process.env.DSH_DESKTOP_BUILD_PLUGIN = previous
  }
})

/** Desktop build plugin interface and loader. */

import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseEnv } from 'node:util'
import { vehBuildPlugin } from './plugins/veh-build-plugin.mjs'

/**
 * @typedef {Object} DesktopBuildPluginResolveOptions
 * @property {string} [appRoot] - Desktop application directory used for dotenv detection.
 * @property {boolean} [readDotenv] - Whether to inspect `.env.macos` / `.env.windows` as fallback.
 */

/**
 * @typedef {Object} DesktopBuildProtocol
 * @property {string} name - Protocol display name.
 * @property {readonly string[]} schemes - Registered URL schemes.
 */

/**
 * @typedef {Object} DesktopBuildPlugin
 * @property {string} name - Plugin name.
 * @property {string} [productName] - Custom product name (e.g. 'VoiceEdge Harness').
 * @property {string} [appId] - Custom reverse-DNS application identifier.
 * @property {string} [artifactName] - Custom artifactName pattern.
 * @property {string} [runtimeDirName] - Runtime directory name inside ASAR and unpacked folder (defaults to 'dsh').
 * @property {readonly DesktopBuildProtocol[]} [protocols] - Custom protocols.
 * @property {(config: any, env: NodeJS.ProcessEnv) => void | Promise<void>} [modifyConfig] - Config hook.
 * @property {(context: any) => void | Promise<void>} [beforePack]
 * @property {(context: any) => void | Promise<void>} [afterPack]
 * @property {(context: any) => void | Promise<void>} [afterSign]
 */

const DEFAULT_PRODUCT_NAME = 'DeepSeek Harness'
const DEFAULT_APP_ID = 'com.deepseek.harness'
const DEFAULT_ARTIFACT_PREFIX = 'deepseek-harness'
const DEFAULT_RUNTIME_DIR_NAME = 'dsh'
/** @type {readonly DesktopBuildProtocol[]} */
const DEFAULT_PROTOCOLS = [{ name: 'DeepSeek Harness', schemes: ['dsh'] }]

const DISABLED_PLUGIN_VALUES = new Set(['none', 'default', 'false'])
const PLUGIN_ENV_KEYS = [
  'DSH_DESKTOP_BUILD_PLUGIN',
  'VEH_BUILD_PLUGIN',
  'VEH_BUILD',
  'VEH_DESKTOP_APP_ID',
  'DSH_DESKTOP_APP_ID',
]

/** @type {Record<string, DesktopBuildPlugin>} */
const BUILTIN_PLUGINS = {
  veh: vehBuildPlugin,
  'veh-build-plugin': vehBuildPlugin,
}

/**
 * Resolve plugin selection from explicit environment variables (P1-P5).
 * @param {NodeJS.ProcessEnv} env - Environment key-value map.
 * @returns {{ decided: boolean, plugin: DesktopBuildPlugin | undefined }} Resolution outcome.
 */
function resolvePluginFromEnv(env) {
  const dshPlugin = env.DSH_DESKTOP_BUILD_PLUGIN?.trim()
  if (dshPlugin) {
    const normalized = dshPlugin.toLowerCase()
    if (DISABLED_PLUGIN_VALUES.has(normalized)) return { decided: true, plugin: undefined }
    if (Object.hasOwn(BUILTIN_PLUGINS, normalized)) return { decided: true, plugin: BUILTIN_PLUGINS[normalized] }
    return { decided: true, plugin: undefined }
  }

  const vehPlugin = env.VEH_BUILD_PLUGIN?.trim()
  if (vehPlugin) {
    const normalized = vehPlugin.toLowerCase()
    if (DISABLED_PLUGIN_VALUES.has(normalized)) return { decided: true, plugin: undefined }
    if (Object.hasOwn(BUILTIN_PLUGINS, normalized)) return { decided: true, plugin: BUILTIN_PLUGINS[normalized] }
    return { decided: true, plugin: undefined }
  }

  const vehBuild = env.VEH_BUILD?.trim()
  if (vehBuild) {
    if (vehBuild === '1') return { decided: true, plugin: vehBuildPlugin }
    if (vehBuild === '0') return { decided: true, plugin: undefined }
  }

  if (env.VEH_DESKTOP_APP_ID?.trim()) {
    return { decided: true, plugin: vehBuildPlugin }
  }

  const dshAppId = env.DSH_DESKTOP_APP_ID?.trim()
  if (dshAppId) {
    return {
      decided: true,
      plugin: dshAppId.toLowerCase().includes('voiceedge') ? vehBuildPlugin : undefined,
    }
  }

  return { decided: false, plugin: undefined }
}

/**
 * Resolve the active desktop packaging plugin from environment or dotenv fallback.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment (never mutated).
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {DesktopBuildPlugin | undefined} Loaded build plugin, or undefined for default build.
 */
export function resolveDesktopBuildPlugin(env = process.env, options = {}) {
  const direct = resolvePluginFromEnv(env)
  if (direct.decided) return direct.plugin

  if (options.readDotenv !== false && (options.appRoot !== undefined || process.env.VITEST !== 'true')) {
    const desktopDir = options.appRoot ?? resolve(import.meta.dirname, '..')
    for (const file of ['.env.macos', '.env.windows']) {
      try {
        const filePath = join(desktopDir, file)
        if (!existsSync(filePath)) continue
        const parsed = parseEnv(readFileSync(filePath, 'utf8'))
        const fromDotenv = resolvePluginFromEnv(parsed)
        if (fromDotenv.decided && fromDotenv.plugin !== undefined) {
          return fromDotenv.plugin
        }
      } catch {}
    }
  }

  return undefined
}

/**
 * Resolve the Desktop product name for the active build plugin.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment.
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {string} Product display name.
 */
export function resolveDesktopProductName(env = process.env, options = {}) {
  return resolveDesktopBuildPlugin(env, options)?.productName ?? DEFAULT_PRODUCT_NAME
}

/**
 * Resolve the default Desktop application ID for the active build plugin.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment.
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {string} Default reverse-DNS application ID.
 */
export function resolveDesktopAppIdDefault(env = process.env, options = {}) {
  return resolveDesktopBuildPlugin(env, options)?.appId ?? DEFAULT_APP_ID
}

/**
 * Resolve the artifact filename prefix for the active build plugin.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment.
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {string} Artifact filename prefix (e.g. 'deepseek-harness' or 'veh').
 */
export function resolveDesktopArtifactPrefix(env = process.env, options = {}) {
  const template = resolveDesktopBuildPlugin(env, options)?.artifactName
  if (template) {
    const marker = '-${version}'
    const index = template.indexOf(marker)
    if (index > 0) return template.slice(0, index)
  }
  return DEFAULT_ARTIFACT_PREFIX
}

/**
 * Resolve the electron-builder artifactName template with an optional mode suffix.
 * @param {string} [outputSuffix] - Mode suffix such as '' / '-unsigned' / '-unnotarized'.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment.
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {string} electron-builder artifactName template string.
 */
export function resolveDesktopArtifactNameTemplate(outputSuffix = '', env = process.env, options = {}) {
  const plugin = resolveDesktopBuildPlugin(env, options)
  if (plugin?.artifactName) {
    const cleaned = plugin.artifactName.replace(/\$\{unsigned[^}]*\}/g, '')
    return cleaned.replace(/(?:-unsigned|-unnotarized)?(?=\.\$\{ext\}$)/, outputSuffix)
  }
  return `${DEFAULT_ARTIFACT_PREFIX}-\${version}-\${os}-\${arch}${outputSuffix}.\${ext}`
}

/**
 * Resolve the base filename (without suffix or extension) for a Desktop artifact.
 * @param {string} version - Published or build version.
 * @param {string} target - Artifact platform/arch target (e.g. 'mac-arm64', 'win-x64').
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment.
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {string} Artifact base name.
 */
export function resolveDesktopArtifactBaseName(version, target, env = process.env, options = {}) {
  return `${resolveDesktopArtifactPrefix(env, options)}-${version}-${target}`
}

/**
 * Resolve the registered custom URL protocols for the active build plugin.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment.
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {readonly DesktopBuildProtocol[]} Registered protocols.
 */
export function resolveDesktopProtocols(env = process.env, options = {}) {
  return resolveDesktopBuildPlugin(env, options)?.protocols ?? DEFAULT_PROTOCOLS
}

/**
 * Resolve the bundled runtime directory name inside ASAR and unpacked resources.
 * @param {NodeJS.ProcessEnv} [env] - Packaging environment.
 * @param {DesktopBuildPluginResolveOptions} [options] - Optional dotenv lookup controls.
 * @returns {string} Runtime directory name.
 */
export function resolveDesktopRuntimeDirName(env = process.env, options = {}) {
  return resolveDesktopBuildPlugin(env, options)?.runtimeDirName ?? DEFAULT_RUNTIME_DIR_NAME
}

/**
 * Extract only build-plugin-related environment variables without leaking credentials.
 * @param {NodeJS.ProcessEnv} [env] - Source environment.
 * @returns {NodeJS.ProcessEnv} Copy containing only defined plugin selector variables.
 */
export function pickDesktopBuildPluginEnv(env = process.env) {
  /** @type {NodeJS.ProcessEnv} */
  const picked = {}
  for (const key of PLUGIN_ENV_KEYS) {
    if (env[key] !== undefined) picked[key] = env[key]
  }
  return picked
}

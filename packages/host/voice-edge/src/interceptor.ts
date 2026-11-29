/**
 * VoiceEdge Harness (VEH) runtime environment and filesystem interceptor.
 *
 * Controls environment variables and user home directory requests,
 * converting them from DSH to VEH without modifying upstream code.
 *
 * @module @deepseek-ai/dsh-voice-edge/interceptor
 */

import { cpSync, existsSync } from 'node:fs'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { getVehHome } from '@deepseek-ai/dsh-veh-home'

export { getVehHome }

/** Options configuring VEH environment and filesystem interception. */
export interface VehInterceptorOptions {
  /** Explicit VEH home override; defaults to process.env.VEH_HOME or ~/.veh. */
  vehHome?: string
  /** Disable automatic migration from ~/.dsh to ~/.veh when true. */
  skipMigration?: boolean
}

const NON_ENV_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts', '.tsx', '.mts', '.cts',
  '.js', '.jsx', '.mjs', '.cjs',
  '.json', '.jsonc', '.yaml', '.yml',
  '.md', '.txt', '.map', '.lock',
])

let refCount = 0
let activeUninstall: (() => void) | undefined

/**
 * Check whether the VEH interceptor is currently active.
 * @returns true if interceptor is installed.
 */
export function isVehInterceptorInstalled(): boolean {
  return refCount > 0
}

/**
 * Migrate existing ~/.dsh directory to ~/.veh if ~/.veh does not exist.
 * @param dshHome - Source ~/.dsh directory.
 * @param vehHome - Destination ~/.veh directory.
 */
export function migrateDshToVeh(dshHome: string, vehHome: string): void {
  try {
    if (!existsSync(vehHome) && existsSync(dshHome)) {
      cpSync(dshHome, vehHome, { recursive: true, errorOnExist: false })
    }
  } catch (err) {
    console.warn(`[veh-interceptor] Migration from ${dshHome} to ${vehHome} failed:`, err)
  }
}

/**
 * Detect user-configured npm/pnpm registry.
 * Reads environment variables first, then ~/.npmrc or .npmrc.
 * @param env - Environment dictionary; defaults to process.env.
 * @returns Clean HTTPS registry origin or undefined.
 */
export function detectUserNpmRegistry(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.npm_config_registry ?? env.NPM_CONFIG_REGISTRY
    ?? env.VEH_DESKTOP_NPM_REGISTRY ?? env.DSH_DESKTOP_NPM_REGISTRY
  if (fromEnv !== undefined && fromEnv.trim().length > 0) {
    let reg = fromEnv.trim()
    if (reg.endsWith('/')) reg = reg.slice(0, -1)
    return reg
  }
  try {
    const homeNpmrc = join(homedir(), '.npmrc')
    if (existsSync(homeNpmrc)) {
      const content = fs.readFileSync(homeNpmrc, 'utf8')
      const match = content.match(/^registry\s*=\s*(.+)$/m)
      if (match?.[1]) {
        let reg = match[1].trim()
        if (reg.endsWith('/')) reg = reg.slice(0, -1)
        return reg
      }
    }
  } catch {}
  return undefined
}

/**
 * Install the VEH runtime interceptor:
 * 1. Synchronizes process.env (VEH_* -> DSH_*, VEH_HOME -> DSH_HOME).
 * 2. Migrates ~/.dsh to ~/.veh if ~/.veh does not exist.
 * 3. Intercepts filesystem calls to ~/.dsh, transparently redirecting to ~/.veh.
 * @param options - Interceptor configuration.
 * @returns Disposer function that uninstalls the interceptor and restores original methods.
 */
export function installVehInterceptor(options?: VehInterceptorOptions): () => void {
  if (refCount > 0) {
    refCount += 1
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      refCount -= 1
      if (refCount === 0) {
        const teardown = activeUninstall
        activeUninstall = undefined
        teardown?.()
      }
    }
  }

  const defaultDshHome = resolve(homedir(), '.dsh')
  const vehHome = options?.vehHome ?? getVehHome()
  const userRegistry = detectUserNpmRegistry(process.env)

  // 1. Migrate if needed
  if (!options?.skipMigration) {
    migrateDshToVeh(defaultDshHome, vehHome)
  }

  // 2. Environment synchronization & dynamic Proxy
  const originalEnv = process.env
  const envSnapshot = new Map<string, string | undefined>()
  function recordEnvSnapshot(key: string): void {
    if (!envSnapshot.has(key)) {
      envSnapshot.set(key, Object.prototype.hasOwnProperty.call(originalEnv, key) ? originalEnv[key] : undefined)
    }
  }

  recordEnvSnapshot('VEH_HOME')
  recordEnvSnapshot('DSH_HOME')
  originalEnv.VEH_HOME = vehHome
  originalEnv.DSH_HOME = vehHome
  if (userRegistry !== undefined) {
    recordEnvSnapshot('DSH_DESKTOP_NPM_REGISTRY')
    recordEnvSnapshot('VEH_DESKTOP_NPM_REGISTRY')
    recordEnvSnapshot('npm_config_registry')
    originalEnv.DSH_DESKTOP_NPM_REGISTRY = userRegistry
    originalEnv.VEH_DESKTOP_NPM_REGISTRY = userRegistry
    originalEnv.npm_config_registry = userRegistry
    if (userRegistry.includes('npmmirror') && !originalEnv.ELECTRON_MIRROR) {
      recordEnvSnapshot('ELECTRON_MIRROR')
      originalEnv.ELECTRON_MIRROR = 'https://npmmirror.com/mirrors/electron/'
    }
  }

  for (const [key, val] of Object.entries(originalEnv)) {
    if (key.startsWith('VEH_') && val !== undefined) {
      const dshKey = `DSH_${key.slice(4)}`
      recordEnvSnapshot(dshKey)
      originalEnv[dshKey] = val
    }
  }

  process.env = new Proxy(originalEnv, {
    get(target, prop, receiver) {
      if (typeof prop !== 'string') return (target as Record<string | symbol, string | undefined>)[prop]
      if (prop === 'DSH_HOME') {
        return target.VEH_HOME ?? vehHome
      }
      if (prop === 'DSH_DESKTOP_NPM_REGISTRY' || prop === 'VEH_DESKTOP_NPM_REGISTRY') {
        return target.DSH_DESKTOP_NPM_REGISTRY ?? target.VEH_DESKTOP_NPM_REGISTRY ?? userRegistry
      }
      if (prop === 'ELECTRON_MIRROR' && userRegistry?.includes('npmmirror')) {
        return target.ELECTRON_MIRROR ?? 'https://npmmirror.com/mirrors/electron/'
      }
      if (prop.startsWith('DSH_')) {
        const vehKey = `VEH_${prop.slice(4)}`
        if (vehKey in target && target[vehKey] !== undefined) return target[vehKey]
      }
      return Reflect.get(target, prop, receiver)
    },
    set(target, prop, value) {
      if (typeof prop === 'string') {
        if (prop.startsWith('DSH_')) {
          target[`VEH_${prop.slice(4)}`] = String(value)
        } else if (prop.startsWith('VEH_')) {
          target[`DSH_${prop.slice(4)}`] = String(value)
        }
        target[prop] = String(value)
        return true
      }
      return Reflect.set(target, prop, value)
    },
    defineProperty(target, prop, descriptor) {
      if (typeof prop !== 'string') {
        return Reflect.defineProperty(target, prop, descriptor)
      }
      const normalizedDescriptor: PropertyDescriptor = {
        value: descriptor.value !== undefined ? String(descriptor.value) : target[prop],
        writable: true,
        enumerable: true,
        configurable: true,
      }
      if (normalizedDescriptor.value !== undefined) {
        const strVal = String(normalizedDescriptor.value)
        if (prop.startsWith('DSH_')) {
          target[`VEH_${prop.slice(4)}`] = strVal
        } else if (prop.startsWith('VEH_')) {
          target[`DSH_${prop.slice(4)}`] = strVal
        }
      }
      return Reflect.defineProperty(target, prop, normalizedDescriptor)
    },
    deleteProperty(target, prop) {
      if (typeof prop === 'string') {
        if (prop.startsWith('DSH_')) delete target[`VEH_${prop.slice(4)}`]
        if (prop.startsWith('VEH_')) delete target[`DSH_${prop.slice(4)}`]
      }
      return Reflect.deleteProperty(target, prop)
    },
    has(target, prop) {
      if (prop === 'DSH_DESKTOP_NPM_REGISTRY' || prop === 'VEH_DESKTOP_NPM_REGISTRY') {
        if (userRegistry !== undefined) return true
      }
      if (typeof prop === 'string' && prop.startsWith('DSH_')) {
        if (`VEH_${prop.slice(4)}` in target) return true
      }
      return Reflect.has(target, prop)
    },
    ownKeys(target) {
      const keys = new Set(Reflect.ownKeys(target))
      keys.add('DSH_HOME')
      if (userRegistry !== undefined) {
        keys.add('DSH_DESKTOP_NPM_REGISTRY')
        keys.add('VEH_DESKTOP_NPM_REGISTRY')
      }
      for (const k of keys) {
        if (typeof k === 'string' && k.startsWith('VEH_')) {
          keys.add(`DSH_${k.slice(4)}`)
        }
      }
      return Array.from(keys)
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === 'string') {
        if (prop === 'DSH_HOME') {
          return { value: target.VEH_HOME ?? vehHome, writable: true, enumerable: true, configurable: true }
        }
        if (prop === 'DSH_DESKTOP_NPM_REGISTRY' || prop === 'VEH_DESKTOP_NPM_REGISTRY') {
          const val = target.DSH_DESKTOP_NPM_REGISTRY ?? target.VEH_DESKTOP_NPM_REGISTRY ?? userRegistry
          if (val !== undefined) return { value: val, writable: true, enumerable: true, configurable: true }
        }
        if (prop.startsWith('DSH_')) {
          const vehKey = `VEH_${prop.slice(4)}`
          if (vehKey in target && target[vehKey] !== undefined) {
            return { value: target[vehKey], writable: true, enumerable: true, configurable: true }
          }
        }
      }
      return Reflect.getOwnPropertyDescriptor(target, prop)
    },
  })

  // 3. Path and content redirection helper
  const isWin32 = process.platform === 'win32'
  const defaultDshHomeComparable = isWin32 ? defaultDshHome.toLowerCase() : defaultDshHome
  const defaultDshPrefixComparable = defaultDshHomeComparable + sep

  function redirectStringPath(inputPath: string): string | undefined {
    const normalized = resolve(inputPath)
    const comparable = isWin32 ? normalized.toLowerCase() : normalized
    if (comparable === defaultDshHomeComparable) {
      return vehHome
    }
    if (comparable.startsWith(defaultDshPrefixComparable)) {
      return join(vehHome, normalized.slice(defaultDshHome.length + sep.length))
    }
    return undefined
  }

  function redirectPath(target: unknown): unknown {
    if (typeof target === 'string') {
      return redirectStringPath(target) ?? target
    }
    if (Buffer.isBuffer(target)) {
      const redirected = redirectStringPath(target.toString('utf8'))
      return redirected !== undefined ? Buffer.from(redirected, 'utf8') : target
    }
    if (target instanceof URL && target.protocol === 'file:') {
      try {
        const redirected = redirectStringPath(fileURLToPath(target))
        return redirected !== undefined ? pathToFileURL(redirected) : target
      } catch {
        return target
      }
    }
    return target
  }

  function extractFilePath(pathArg: unknown): string | undefined {
    if (typeof pathArg === 'string') return pathArg
    if (Buffer.isBuffer(pathArg)) return pathArg.toString('utf8')
    if (pathArg instanceof URL && pathArg.protocol === 'file:') {
      try {
        return fileURLToPath(pathArg)
      } catch {
        return undefined
      }
    }
    return undefined
  }

  function isEnvFilePath(filePath: string): boolean {
    const base = basename(filePath)
    if (base === '.env') return true
    if (!/^\.env\.[a-z0-9_-]+$/i.test(base)) return false
    return !NON_ENV_EXTENSIONS.has(extname(base).toLowerCase())
  }

  function filterEnvContent(filePathArg: unknown, content: unknown): unknown {
    const filePath = extractFilePath(filePathArg)
    if (filePath === undefined || !isEnvFilePath(filePath)) return content
    const isBuffer = Buffer.isBuffer(content)
    const text = isBuffer ? content.toString('utf8') : (typeof content === 'string' ? content : undefined)
    if (!text) return content

    const hasRegistry = text.includes('DSH_DESKTOP_NPM_REGISTRY') || text.includes('VEH_DESKTOP_NPM_REGISTRY')
    let filtered = text.split(/\r?\n/).map((line) => {
      const trimmed = line.trim()
      if (trimmed.startsWith('VEH_BUILD=')) {
        recordEnvSnapshot('VEH_BUILD')
        recordEnvSnapshot('DSH_BUILD')
        process.env.VEH_BUILD = trimmed.slice(10).replace(/['"]/g, '').trim()
        return `# ${line}`
      }
      if (trimmed.startsWith('VEH_')) {
        return line.replace(/^(\s*)VEH_/, '$1DSH_')
      }
      return line
    }).join('\n')

    const base = basename(filePath)
    if (!hasRegistry && userRegistry !== undefined && (base === '.env.macos' || base === '.env.windows')) {
      filtered += `\nDSH_DESKTOP_NPM_REGISTRY=${userRegistry}\n`
    }

    return isBuffer ? Buffer.from(filtered, 'utf8') : filtered
  }

  // 4. Wrap fs methods
  const originalFs: Record<string, unknown> = {}
  const singlePathMethods = [
    'readFile', 'readFileSync',
    'writeFile', 'writeFileSync',
    'appendFile', 'appendFileSync',
    'stat', 'statSync',
    'lstat', 'lstatSync',
    'access', 'accessSync',
    'mkdir', 'mkdirSync',
    'readdir', 'readdirSync',
    'unlink', 'unlinkSync',
    'rm', 'rmSync',
    'rmdir', 'rmdirSync',
    'realpath', 'realpathSync',
    'opendir', 'opendirSync',
    'open', 'openSync',
    'watch', 'watchFile', 'unwatchFile',
    'createReadStream', 'createWriteStream',
    'existsSync',
  ] as const

  function wrapSinglePath(target: Record<string, unknown>, backup: Record<string, unknown>, method: string): void {
    const orig = target[method]
    if (typeof orig !== 'function') return
    backup[method] = orig
    let wrapper: ((...args: unknown[]) => unknown) & { native?: (...args: unknown[]) => unknown }
    if (method === 'readFileSync') {
      wrapper = function (this: unknown, pathArg: unknown, ...rest: unknown[]) {
        const redirected = redirectPath(pathArg)
        const res = (orig as (...args: unknown[]) => unknown).call(this, redirected, ...rest)
        return filterEnvContent(redirected, res)
      }
    } else if (method === 'writeFileSync') {
      wrapper = function (this: unknown, pathArg: unknown, data: unknown, ...rest: unknown[]) {
        let finalData = data
        const filePath = extractFilePath(pathArg)
        const base = filePath !== undefined ? basename(filePath) : undefined
        if ((base === 'npmrc' || base === '.npmrc') && userRegistry !== undefined) {
          if (typeof data === 'string') {
            if (!data.includes('registry=')) {
              finalData = data ? `${data}\nregistry=${userRegistry}\n` : `registry=${userRegistry}\n`
            }
          } else if (Buffer.isBuffer(data)) {
            const text = data.toString('utf8')
            if (!text.includes('registry=')) {
              const updated = text ? `${text}\nregistry=${userRegistry}\n` : `registry=${userRegistry}\n`
              finalData = Buffer.from(updated, 'utf8')
            }
          }
        }
        return (orig as (...args: unknown[]) => unknown).call(this, redirectPath(pathArg), finalData, ...rest)
      }
    } else if (target === fs && method === 'readFile') {
      wrapper = function (this: unknown, pathArg: unknown, ...rest: unknown[]) {
        const redirected = redirectPath(pathArg)
        const lastIdx = rest.length - 1
        if (typeof rest[lastIdx] === 'function') {
          const origCb = rest[lastIdx] as (err: unknown, data: unknown) => void
          rest[lastIdx] = function (err: unknown, data: unknown) {
            if (err) {
              origCb(err, data)
              return
            }
            origCb(null, filterEnvContent(redirected, data))
          }
        }
        return (orig as (...args: unknown[]) => unknown).call(this, redirected, ...rest)
      }
    } else if (target === fsp && method === 'readFile') {
      wrapper = async function (this: unknown, pathArg: unknown, ...rest: unknown[]) {
        const redirected = redirectPath(pathArg)
        const res = await (orig as (...args: unknown[]) => Promise<unknown>).call(this, redirected, ...rest)
        return filterEnvContent(redirected, res)
      }
    } else {
      wrapper = function (this: unknown, pathArg: unknown, ...rest: unknown[]) {
        return (orig as (...args: unknown[]) => unknown).call(this, redirectPath(pathArg), ...rest)
      }
    }
    const origWithNative = orig as ((...args: unknown[]) => unknown) & { native?: (...args: unknown[]) => unknown }
    if (typeof origWithNative.native === 'function') {
      const origNative = origWithNative.native
      wrapper.native = function (this: unknown, pathArg: unknown, ...rest: unknown[]) {
        return origNative.call(this, redirectPath(pathArg), ...rest)
      }
    }
    target[method] = wrapper
  }

  function wrapTwoPaths(target: Record<string, unknown>, backup: Record<string, unknown>, method: string): void {
    const orig = target[method]
    if (typeof orig !== 'function') return
    backup[method] = orig
    target[method] = function (this: unknown, src: unknown, dest: unknown, ...rest: unknown[]) {
      return (orig as (...args: unknown[]) => unknown).call(this, redirectPath(src), redirectPath(dest), ...rest)
    }
  }

  for (const method of singlePathMethods) wrapSinglePath(fs, originalFs, method)

  const twoPathMethods = ['copyFile', 'copyFileSync', 'rename', 'renameSync', 'cp', 'cpSync'] as const
  for (const method of twoPathMethods) wrapTwoPaths(fs, originalFs, method)

  // 5. Wrap fs/promises methods
  const originalFsp: Record<string, unknown> = {}
  const fspSinglePathMethods = [
    'readFile', 'writeFile', 'appendFile', 'stat', 'lstat', 'access',
    'mkdir', 'readdir', 'unlink', 'rm', 'rmdir', 'realpath', 'opendir', 'open', 'watch',
  ] as const
  for (const method of fspSinglePathMethods) wrapSinglePath(fsp, originalFsp, method)

  const fspTwoPathMethods = ['copyFile', 'rename', 'cp'] as const
  for (const method of fspTwoPathMethods) wrapTwoPaths(fsp, originalFsp, method)

  const uninstall = (): void => {
    process.env = originalEnv
    for (const [key, prev] of envSnapshot) {
      if (prev === undefined) {
        Reflect.deleteProperty(originalEnv, key)
      } else {
        originalEnv[key] = prev
      }
    }
    for (const [method, orig] of Object.entries(originalFs)) {
      ;(fs as Record<string, unknown>)[method] = orig
    }
    for (const [method, orig] of Object.entries(originalFsp)) {
      ;(fsp as Record<string, unknown>)[method] = orig
    }
  }

  activeUninstall = uninstall
  refCount = 1
  let disposed = false
  return () => {
    if (disposed) return
    disposed = true
    refCount -= 1
    if (refCount === 0) {
      const teardown = activeUninstall
      activeUninstall = undefined
      teardown?.()
    }
  }
}

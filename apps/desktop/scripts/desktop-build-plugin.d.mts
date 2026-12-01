import type { Configuration, BeforePackContext, AfterPackContext } from 'app-builder-lib'

export interface DesktopBuildPluginResolveOptions {
  readonly appRoot?: string
  readonly readDotenv?: boolean
}

export interface DesktopBuildProtocol {
  readonly name: string
  readonly schemes: readonly string[]
}

export interface DesktopBuildPlugin {
  readonly name: string
  readonly productName?: string
  readonly appId?: string
  readonly artifactName?: string
  readonly runtimeDirName?: string
  readonly protocols?: readonly DesktopBuildProtocol[]
  readonly modifyConfig?: (config: Configuration, env: NodeJS.ProcessEnv) => void | Promise<void>
  readonly beforePack?: (context: BeforePackContext) => void | Promise<void>
  readonly afterPack?: (context: AfterPackContext) => void | Promise<void>
  readonly afterSign?: (context: AfterPackContext) => void | Promise<void>
}

export function resolveDesktopBuildPlugin(
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): DesktopBuildPlugin | undefined

export function resolveDesktopProductName(
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): string

export function resolveDesktopAppIdDefault(
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): string

export function resolveDesktopArtifactPrefix(
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): string

export function resolveDesktopArtifactNameTemplate(
  outputSuffix?: string,
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): string

export function resolveDesktopArtifactBaseName(
  version: string,
  target: string,
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): string

export function resolveDesktopProtocols(
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): readonly DesktopBuildProtocol[]

export function resolveDesktopRuntimeDirName(
  env?: NodeJS.ProcessEnv,
  options?: DesktopBuildPluginResolveOptions,
): string

export function pickDesktopBuildPluginEnv(
  env?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv

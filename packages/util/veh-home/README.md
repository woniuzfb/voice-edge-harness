---
description: "Shared VoiceEdge Harness home directory resolver reading VEH_HOME with strict isolation from DSH_HOME."
kind: "package-reference"
---

# @deepseek-ai/dsh-veh-home

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-veh-home` provides `getVehHome` to resolve the VoiceEdge Harness (VEH) home directory across packages. It reads only `VEH_HOME` and never falls back to `DSH_HOME`, keeping VEH user state isolated from DeepSeek Harness state. Blank or whitespace-only `VEH_HOME` values fall back to `~/.veh` under the operating-system home directory. Use it as a direct library dependency, not through `cordis.yml`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Call `getVehHome` whenever a package needs the VoiceEdge Harness data root.

```ts
import { getVehHome } from '@deepseek-ai/dsh-veh-home'

const home = getVehHome()                  // $VEH_HOME if non-empty, else ~/.veh
const custom = getVehHome({ VEH_HOME: '~/custom-veh' })
```

Resolution rules:

- Reads `env.VEH_HOME` (defaulting `env` to `process.env`) and ignores `DSH_HOME`.
- Treats an unset, empty, or whitespace-only `VEH_HOME` as unset and returns `join(homedir(), '.veh')`.
- Trims leading and trailing whitespace before expanding `~`, `~/...`, or `~\...` against `os.homedir()`.
- Resolves any other non-empty relative or absolute path through `path.resolve` against the current working directory.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`getVehHome` is a pure path-resolution helper with no filesystem side effects and no Cordis plugin registration.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `getVehHome` resolution, tilde expansion, and strict `DSH_HOME` isolation |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Home paths](../home-paths/README.md) — shared resolver for the DeepSeek Harness `$DSH_HOME` and `$DSH_AGENTS_HOME` roots.
- [VE slash command](../../host/command-ve/README.md) — primary consumer that resolves global VE weights under `getVehHome()`.

-----

<a id="model-experience"></a>
## Model Experience

### Host-side path resolution via `getVehHome`

#### What the model sees

`getVehHome` registers no prompt sections, tools, or session events; the model never receives its output directly unless a consuming package includes the resolved path in its own prompt or command output.

#### Token effect

Calling `getVehHome` adds zero tokens to model requests because the helper runs purely in host-side TypeScript code.

#### KV Cache effect

This library does not modify prompts, tool definitions, or session history, so it has no effect on KV cache prefixes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Tilde expansion is limited to the current user** — only bare `~`, `~/...`, and `~\...` expand against `os.homedir()`; named-user forms such as `~alice/...`, shell variables, and globs are passed through to `path.resolve` unchanged.
- **No filesystem mutations or validation** — `getVehHome` returns a normalized absolute path without creating directories, resolving symlinks, or verifying write permissions.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

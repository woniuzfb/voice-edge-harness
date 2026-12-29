---
description: "Standalone VE Lab workflow simulator page with embedded native conversation, multi-role perspectives, fault injection, and live invariant diagnostics."
kind: "package-reference"
---

# @deepseek-ai/dsh-client-ui-ve-lab

English | [中文](README.zh.md)

## Summary

The VE Lab client plugin registers an independent `ve-lab` entry in `sidebar.panellist` and a standalone `main` panel (`key: 've-lab'`) aligned with `ui-schedule`. Inside the standalone page, it natively embeds VEH's `conversation.content` factory (`Chat` and `Trajectory` views) alongside a control and diagnostics rail covering all three lead roles (`foreman`, `audit-lead`, `impl-lead`), spawned subagent perspectives, all five fault toggles (including `subagent_leak`), pause/step/resume execution, manual act-as-model tool calls, and live invariant diagnostics. Ordinary sessions never trigger `_ve_lab/state` requests, and experiment sessions stay isolated in memory with zero disk writes.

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

Mount this plugin in the Web composition alongside `@deepseek-ai/dsh-host-ve-lab`. Click **VE Lab** in the left navigation rail to open the standalone simulator page, which automatically starts a default in-memory experiment session via `POST _ve_lab/sessions` on first mount (keeping ordinary sessions at zero `_ve_lab/*` requests until VE Lab is opened). Switch roles or scenario slices at any time, inspect the live conversation in **Chat** or **Trajectory** mode, switch between the root lead and spawned subagent perspectives, toggle any of the five fault flags, pause/step/resume execution, queue manual act-as-model tool calls (including `subagent_fork`), copy `diagnostics.json`, or reset the in-memory lab state inline.

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation details — click to expand</summary>

`src/client/ve-lab-source.ts` is a React-free data source and `SessionReference` lifecycle manager. It never subscribes to `ctx.sessions.list`, ensuring ordinary sessions issue zero `_ve_lab/state` requests while the VE Lab page is unmounted. On first subscription in `idle` state, it automatically initiates a default `POST _ve_lab/sessions` (deduplicated across React StrictMode remounts via `inFlightCreate`), retains the active root or subagent target with `{ source: 'veLab', allowUnlisted: true }`, and symmetrically releases the previous `SessionReference` on slice switch, perspective switch, page unmount, or HMR `dispose()`. `VeLabPage` (`scope: 'root'`) reads the active `chat`/`trajectory` view from its root-scoped `createVeLabStore()` handle and forwards `{ view }` through `renderSlot('ve-lab.conversation', { view })` inside `<SessionProvider>` to `VeLabConversationHost` (`scope: 'session'`), which wraps `renderFactorySlot('conversation.content', { variant: 'embedded', phase, hero: false, hideModelSelector: true }, view === 'chat' ? CHAT_FACTORY_OPTIONS : TRAJECTORY_FACTORY_OPTIONS)` in a full-height flex host carrying `data-ve-lab-open-state={openState}` with module-level stable `options` constants and `ChatOnlyView` / `TrajectoryOnlyView` adapters.

</details>

<a id="further-exploration"></a>
## Further Exploration

- [Slots](../../../docs/subsystems/slots.md) defines framework readers, slot ownership, `one handle, one scope`, and five-share props.
- [Web styling](../../../docs/web-styling.md) defines the `--dsw-alias-*` semantic tokens used by CSS Modules.

<a id="model-experience"></a>
## Model Experience

### Standalone simulator page

#### What the model sees

None directly from this browser package. The page only renders Host in-memory lab state and dispatches control requests to `@deepseek-ai/dsh-host-ve-lab`; queued manual tool calls and fault flags reach the model solely through the Host adapter and `agent/pre-step` hooks.

#### Token effect

None. Page controls, localized copy, and diagnostic lists remain in the browser and never enter model prompts.

#### KV Cache effect

None. This browser package neither assembles nor modifies provider requests.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Experiment sessions run strictly in memory and are cleared when the Host restarts or when the plugin disposes.
- Manual act-as-model overrides wait in the Host queue until the next agent step runs unless `triggerTurn` is enabled.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintenance context — click to expand</summary>

None.

</details>

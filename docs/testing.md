# Testing policy

English | [中文](testing.zh.md)

How this repo tests, tier by tier, and the rules that keep a green suite meaningful. Commands live in root [AGENTS.md](../AGENTS.md); linked Agent Notes carry rationale.

## Tiers

- **Unit** (`pnpm run test`): vitest over package and example `tests/**` specs plus `scripts/**/*.spec.ts`; specs stay beside the code they exercise. Every registry gets an HMR-safety test (dispose the contributing fiber, assert cleanup). Prefer edge cases, error paths, event ordering, concurrency races, and permanent contract-regression tests (`packages/core/agent-loop/tests/contract-regressions.spec.ts`).
- **Coverage gate** (`pnpm run test:coverage`): per-file 100% gate on `packages/*/*/src`. An uncovered line is often dead code to delete, not a test to bolt on. Line coverage is necessary, never sufficient — it proves lines ran, not shipped behavior. `packages/shell/pwsh-local/src` needs a real `pwsh`: without one its executor suites self-skip and `vitest.config.ts` exempts it locally, while CI ships `pwsh` and enforces the full bar.
- **Real-API e2e** (`pnpm run test:e2e`): with-key tests against live provider APIs — DeepSeek plus provider-specific smokes gated on their own keys; each suite self-skips without its key so keyless CI stays green ([real-API e2e Agent Note](../.agents/notes/implemented/testing/2026-06-19-real-api-e2e-ci.md)).
- **Owner-local expected output** (`pnpm run test:expected`): keyless assembled CLI/process expectations without a recorded-session round trip. Drivers use `*.expected.e2e.ts` beside `tests/expected/`; CI runs built exports. Package/script expectations use `test`; browser expectations use `test:web`.
- **Performance benchmarks** (`pnpm run test:bench`; required Linux PR gate `node 24 / benchmarks`): `benchmarks/` groups user-path gates. It builds libraries and workers; timed code runs under plain Node, never TSX. Synthetic inputs enforce time, heap, and scaling budgets; package-local `.perf.ts` stays diagnostic ([rules](../.agents/notes/implemented/testing/2026-09-04-session-open-performance-gate.md)).
- **Snapshot** (`pnpm run test:snapshot`): each top-level scenario's highest recorded parent generation supplies input and model replay, then serves as the expected persisted result. Parent files are `session[.vN].jsonl`, child roles `session.<ordinal>[.vN].jsonl` (v0 omits `.v0`, positive versions use lowercase `.vN`), matching their headers. Process scenarios launch through `dsh`: headless owns one-shot behavior, SDK owns persistent control, ACP owns automation protocol, and Web keeps browser/ARIA evidence beside the same Session. `snapshot.yml` declares profile, composition/header class, recording policy, exceptional metadata, and workspace facts. Typed tokens preserve parent/child relationships; only header pins own prompt/schema sidecars. Mutating scenarios independently compare `workspace.expected/`, which record/refresh never rewrite. Use `test:snapshot:record` when transcripts change and `test:snapshot:refresh` when replay input stays valid; review every diff.
- **Web browser snapshot** (`pnpm run test:web`; required Linux PR gate): builds plugin CSS, then compares session-driven `snapshots/web/` and UI-only `apps/web/tests/expected/` output in Chromium (model/reasoning picker also runs in WebKit). CI enforces read-only `DSH_SNAPSHOT=replay`; record/refresh stay local, with every diff reviewed ([web lane](../.agents/notes/implemented/testing/2026-07-24-web-gui-browser-e2e-lane.md), [CI reference](../scripts/run-web-snapshots.ts)).

Session fixtures retain headers and payloads but omit body sequence/time envelopes; replay synthesizes them. Replay, record, and refresh select each role's highest generation. Current fixtures use the [writer format](session-format-status.md), one row per event, and embedded compact Assistant streams. Historical fixtures keep their released representation; explicit `sessionFormat` owners preserve migration coverage. Follow the [format-version cookbook](cookbook/adding-a-session-format-version.md#snapshot-successors) to add successors without changing predecessors.

## How specs execute

Forked workers run specs concurrently, the coverage gate splits into [concurrent partitions](../scripts/coverage-partitions.ts) beside sibling gates, and self-hosted runners share one host and volume. Only processes are isolated — ports, predictable paths, external namespaces, and inherited children are not. Own each resource through teardown. A spec passing only alone is a test defect, not an unstable runner. [dsh-ci-test-reliability](../.agents/skills/dsh-ci-test-reliability/SKILL.md) owns allocation, restoration, synchronization, timeout-budget, platform, and teardown rules; its [flake diagnosis workflow](../.agents/skills/dsh-ci-test-reliability/references/ci-flake-diagnosis.md) classifies probabilistic failures. [Unexpected fork exits](../scripts/coverage-fork-diagnostics.ts) report PID, file, code, and signal.

## The with-key policy: inference is cheap here

We are DeepSeek — do not ration real-API tests. A no-key test proves plumbing; only a with-key run proves the agent works against a real model. Cover file-writing prompts, multi-turn conversations, tool use, and mid-stream cancellation. Highest-value are **smoke tests** that boot a shipped `dsh` profile, send one prompt, and check the world — catching "green unit tests, broken product" failures mocks miss ([postmortem 0001](postmortem/0001-acp-default-export-drops-inject.md)). Self-skip keeps secretless CI and keyless contributors unblocked; it is not a cost signal. Profile integration tests live under `apps/cli/tests/profiles/`; package compositions stay with package tests.

## Prefer the real implementation over a mock

Mock only the expensive or non-deterministic boundary (LLM adapter, network, clock); keep everything downstream real. A hand-rolled stand-in proves the bridge moves bytes, not that the shipping tool behaves as asserted. Bridge tool-call tests keep the real tool registry and pipeline behind a scripted mock model: `makeBridgeHarness()` mounts the loop, session store, tool registry, and JSONL persistence with `MockAdapter` as the only mock (`packages/acp/acp/tests/harness.ts`).

Recovery tests separate pre/post-chunk failures by step and prove failed chunks derive no message or tool side effect. Cover exhaustion, cancellation, policy composition, persistence, status, wire counts, transport-closing idle timeouts, and shipping Loader composition.

## Verify the world, not the self-report

An e2e assertion re-runs the command or re-reads the file externally; a keyword probe on the agent's own output lets a cheating agent pass. Assert untouched files are byte-identical. e2e tests own their resources: create in the test, dispose in `afterEach` (even on failure/retry/timeout); shared fixtures live in `tests/harness.ts`, never another `*.e2e.ts` (importing a spec re-registers its `describe` and duplicates real API calls).

## Test the real entry path

- Product-visible plugins require a non-unit REAL-composition test. Hand-built `ctx.plugin(...)` suites are insufficient: boot test-only `cordis.yml` through Loader and app/process, mock only external services or nondeterministic inputs, and assert model-visible request/log, durable state, or user-visible output. Keep opt-ins out of shipped defaults.
- A guard only guards if the regression fails it. For plugins without `inject` (bundle/composition plugins), a Loader smoke stays green when a default export replaces named exports — add `expect('default' in mod).toBe(false)` plus an `unwrapExports` round-trip assertion, and prove it: introduce the regression, watch red, revert.
- "Real entry path" means the published artifact: a package `bin` runs built `lib/bin.js` under plain `node`, exposing failures tsx masks (settle races, module resolution, swallowed load failures). The same applies to non-index runtime entries (`lib/process.js`) and shared bundle singletons (`packages/sdk/server/tests/built-scope-carrier.e2e.ts`). Keep built-artifact smokes green (`packages/examples/*/tests/built-bin.e2e.ts`, `packages/ptc-runtime/ptc-runtime-node/tests/built-lib.e2e.ts`), and assert a genuinely-missing config exits non-zero.

## Test resolution: source plane only

- Every vitest config enables Vite's `resolve.tsconfigPaths: true`, walking upward to the nearest `tsconfig.json` and inheriting `tsconfig.base.json` source `paths`; `vitest.snapshot.config.ts` and `vitest.web.config.ts` also mirror those `paths` into `resolve.alias` for snapshot suites under root `tsconfig.json` (`files: []`) and excluded Web E2E suites. Bare workspace imports therefore resolve to `src` ([layout](development.md#typescript-project-layout)), never built `lib/` — stale artifacts there load duplicate singletons. Built artifacts are consumed only explicitly: `lib`-mode subprocesses and built smokes.

## Test subprocess launch modes

- CI and build-having test lanes run every profile or Cordis-config subprocess from built `lib/` through the shared dual-mode launcher. Do not hand-write `--import tsx` for these subprocesses.
- Protocol and operating-system fixtures that do not load Cordis run erasable `.ts` directly with Node, without tsx or the root paths map.
- Only a test whose subject is source-path resolution may select `src`; state that contract in the test.

## When a snapshot test is required

Every non-trivial model-, protocol-, or human-visible change adds or updates a keyless recorded-session scenario in the same PR; package, e2e, mock-only, and rationale evidence do not replace the assembled transcript. Headless, SDK, ACP, and Web recordings live under `snapshots/session/`, `snapshots/sdk/`, `snapshots/acp/`, and `snapshots/web/`; Web renderings may borrow another scenario's canonical session. Non-session expected output stays with its owning app, package, or script under `tests/expected/` without `*.snapshot.ts`. [`dsh-session-snapshot`](../packages/test-support/session-snapshot/README.md) owns storage rules and profile adapters. Agent-loop, session-lifecycle, and `SessionEventMap` changes update both SDK projections: `snapshots/sdk/` owns TypeScript, while [Python-runtime CI](../.github/workflows/ci-master.yml) owns `scripts/snapshots/python-sdk-single-exe/`. New capability seams and lifecycle or transcript variants name every required tier at plan time.

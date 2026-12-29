---
description: "Built-in VE Lab workflow simulation host: scripted and manual LLM provider, scoped VE tools, pre-step reminder hook, invariant auditor, sidecar log, and authenticated control routes."
kind: "package-reference"
---

# @deepseek-ai/dsh-host-ve-lab

English | [中文](README.zh.md)

## Summary

Use `dsh-host-ve-lab` with its browser companion `dsh-client-ui-ve-lab` to run deterministic VoiceEdge workflow simulations inside the real VoiceEdge Harness agent loop. It registers the `ve-lab` LLM provider (`ve-lab-scripted`), five scoped VE tools, an `agent/pre-step` reminder and invariant-audit hook, a JSONL sidecar store under `.memory/ve-lab/`, authenticated control routes, and a zero-DOM Node headless runner (`./headless`). Lab state stays strictly isolated in sidecar files and never writes `ve/*` session events.

## Table of Contents

- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="model-experience"></a>
## Model Experience

### Scripted provider, tools, and pre-step reminder

#### What the model sees

When a session selects the `ve-lab` provider, the model sees five scoped VE tools (`ve_submit_review`, `ve_run_verification`, `ve_record_attempt`, `ve_advance_stage`, and `ve_get_workflow_guide`, with the four write tools excluded for subagent sessions) and one per-step `ve-lab` reminder message appended through `agent/pre-step` before each step.

#### Token effect

Non-`ve-lab` sessions see zero added tools and zero injected messages. On `ve-lab` sessions, the five tool schemas and compact per-step stage reminders add a small bounded prompt overhead proportional to active steps, while auxiliary requests (`purpose !== undefined`) short-circuit without sidecar writes or script progression.

#### KV Cache effect

Tool declarations stay stable across steps within a session, and per-step reminders append at the tail of the message list through `agent/pre-step` rather than rewriting the system prompt prefix, keeping prefix caching intact across turns.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Vertical Slice 1 scope.** The built-in scripted scenario currently implements `L08` (`audit-lead: reviewing`) on top of the full 34-node, 43-edge, 20-stage `WORKFLOW_STATE_GRAPH`; the remaining 19 level scripts are deferred to subsequent slices.
- **Process-local step-pause gates.** Pending step-pause waiters live in host process memory and release cleanly on abort or plugin disposal; cross-restart pause persistence is deferred.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Maintenance context — click to expand</summary>

None.

</details>

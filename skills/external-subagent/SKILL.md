---
name: external-subagent
description: Delegate local-codebase coding, refactoring, debugging, testing, or second-opinion review directly to the user's configured Direct-API model, local OpenAI Codex CLI, Native CodeBuddy CLI, or local Claude Code CLI via the agy-powertools_external MCP server with native reactive wakeup and parallel batch wait.
---

# External Subagent Delegation

Use this skill to delegate local-codebase subtasks or second-opinion reviews directly to the user's configured Direct-API custom provider model, Native OpenAI Codex, Native CodeBuddy CLI engine, or local Claude Code CLI (`子智能体 (Powertools)`) through `call_mcp_tool` on server `agy-powertools_external`. No PreInvocation hooks or wrapper subagents are required.

## 1. When to Delegate vs Keep on Parent Agent

- **Delegate to `agy-powertools_external`**:
  - Local codebase exploration, reading, searching, coding, refactoring, debugging, test execution, and independent code reviews.
  - Parallel independent slices across separate files or modules.
- **Keep on the parent agent**:
  - Browser automation, `search_web`, and third-party MCP servers or external SaaS integrations.
  - Direct-API external subagents use local workspace tools (`list_dir`, `glob_files`, `search_files`, `read_file`, `edit_file`, `write_file`, `run_command`), Native Codex workers run inside Codex's own sandbox (`read-only`, `workspace-write`, or explicitly requested `danger-full-access`), Native CodeBuddy CLI workers run headless (`codebuddy -p --output-format stream-json --strict-mcp-config`) with 4-tier tool/permission enforcement (`read-only` / `workspace-write` / `workspace-exec` / `full-access`) and a runtime `workspace-write` containment guard (`workspace-boundary-violation`), and Native Claude Code workers run through local `claude` CLI (inheriting the user's configured local MCP servers and hooks).

## 2. Available MCP Tools (`agy-powertools_external`)

Call these 4 tools directly with `call_mcp_tool`:

1. `external_list_workers`
   - Checks whether external subagents are enabled (`enabled: true/false`), inspects the user's configured default target, effort, model-override lock (`configured.allowModelOverride`), permission ceiling, and native reactive `wakeupCapability` (`enabled`, `nativePushAvailable`, `via`, `sidecarAvailable`, `preToolHookConfigured`), reports local OpenAI Codex and CodeBuddy CLI availability plus their dynamic `codex.models` and `codebuddy.models` catalogs (with exact case-sensitive slugs and supported reasoning efforts), reports local Claude Code availability on demand (`includeClaudeCatalog: true` or when a `claude::*` target is configured), lists Direct-API providers, and returns live `activeWorkers` (marked with `stillRunning: true`) and `recentWorkers` (with context window occupancy and output speed telemetry).
   - Optional arguments: `forceCodexCatalog` (boolean, bypasses cache and refreshes both local Codex and CodeBuddy catalogs), `forceCodebuddyCatalog` (boolean, refreshes local CodeBuddy catalog), `includeClaudeCatalog`, `forceClaudeCatalog`, `forceCatalog`, `includeCompanionCatalog`, `forceCompanionCatalog`, `conversationId`.
2. `external_ask`
   - Fast single-turn question, architecture check, or second-opinion request across Direct-API, Native Codex, Native CodeBuddy, or local Claude Code targets.
   - Arguments: `prompt` (required), plus optional `target`, `systemPrompt`, `reasoningEffort` (for Codex, CodeBuddy, or Claude targets), `serviceTier` (for Codex targets), `images` (local image paths for Codex `--image`), `ephemeral` (boolean for Codex `--ephemeral`, CodeBuddy `--no-session-persistence`, or Claude `--no-session-persistence`), `timeoutMs`. Omit `target` and `reasoningEffort` by default to use the user's configured Settings target and effort.
3. `external_worker_run`
   - Full autonomous workspace subagent with background execution, live session persistence, diff tracking, native reactive wakeup, and context window / tok/s telemetry.
   - Always pass `prompt` and the absolute project `cwd` when starting a worker or following up on a finished session. For `waitOnly: true`, pass the `sessionId` and omit `prompt` and `cwd`.
   - Optional arguments include `target`, `sessionId`, `role`, `permission`, `reasoningEffort` (for Codex, CodeBuddy, or Claude targets), `serviceTier` (for Codex targets), `images` (local image paths for Codex `--image`), `ephemeral` (boolean for Codex `--ephemeral`, CodeBuddy `--no-session-persistence`, or Claude `--no-session-persistence`; disables resume), `maxSteps` (max turns for Direct-API or `--max-turns` for CodeBuddy; unlimited when omitted for CLI backends), `timeoutMs` (total background execution time), `idleTimeoutMs`, `waitMs` (per-call wait), `async` (boolean, uses `waitMs: 0` unless a positive `waitMs` is supplied), `batchId` (optional shared batch ID), and `notifyOnComplete` (boolean, defaults to `true`). Omit `target` and `reasoningEffort` by default so the user's configured Settings target and effort are respected.
4. `external_wait_workers`
   - Await or inspect a batch of one or more background workers and arm a single coalesced native Antigravity reactive wakeup when members are still running.
   - Arguments: optional `batchId`, optional `members: [{ sessionId, runId? }]`, optional `until` (`"all"` default, or `"any"`), optional `waitMs` (default `0` to inspect and arm immediately; positive values clamped to `50..150000` for bounded synchronous wait), and optional `notifyOnComplete` (defaults to `true`).
   - Returns `{ ok, batchId, until, ready, pendingCount, completedCount, results, pending, missing, wakeArmed, wakeMode, wakeFallbackReason, message }`.

## 3. Target Formats and Exact Model Slugs

- **Omit `target` and `reasoningEffort` by default**: Always let `external_ask` and `external_worker_run` inherit the user's configured Settings target and effort unless the user explicitly asks to switch models or effort. Unless the user enables "Allow main chat to override model & effort" (`externalAllowModelOverride`) in Settings, configured target and effort values are locked and any differing `target` or `reasoningEffort` is clamped back to the user's configured Settings (`targetLocked: true` / `effortLocked: true`).
- **Direct-API target**: `<providerId>::<model>` across the 4 Direct-API protocols (`openai`, `openai-responses`, `anthropic`, `gemini`). Supports `reasoningEffort` (`none`, `low`, `medium`, `high`, `xhigh`); omit it to use the user's configured `externalWorkerEffort` or the model default.
- **Native OpenAI Codex targets**:
  - `codex::default` uses the user's local Codex CLI/Desktop default model from `~/.codex/config.toml`.
  - `codex::<exact_slug>` targets a specific Codex model. Always preserve the **exact case-sensitive slug** returned by `external_list_workers` (for example `codex::example/model-name` or `codex::example/Model-Name`); never lowercase or rewrite model IDs.
  - Pass `reasoningEffort` only with an effort value listed in that model's `supportedReasoningEfforts` (for example `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`). Omit it to use the user's configured `externalWorkerEffort` / `externalCodexEffort` or the model default.
  - Pass `serviceTier` when overriding the Codex speed tier (for example `default`, `priority`, `fast`, `flex`, `ultrafast`). Omit it to use the user's configured `externalCodexServiceTier` or `~/.codex/config.toml`.
- **Native CodeBuddy CLI targets**:
  - `codebuddy::default` uses the user's local CodeBuddy CLI default model (omitting `--model`).
  - `codebuddy::<exact_slug>` targets a specific CodeBuddy model returned by `external_list_workers` (for example `codebuddy::step-5`, `codebuddy::hy4flash-free`, `codebuddy::deepseek-v4.1-flash`, `codebuddy::glm-5.4`). Always preserve the exact slug.
  - Pass `reasoningEffort` (`minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to map to `--effort`, or omit to use `externalCodebuddyEffort` / model default.
  - CodeBuddy subagents always pass `--strict-mcp-config` so local external MCP servers are isolated and cannot trigger recursive loops.
- **Native Claude Code CLI targets**:
  - `claude::default` uses the user's local Claude Code CLI default model (`~/.claude/settings.json`).
  - `claude::<model>` targets a specific Claude Code alias or model ID (such as `claude::opus`, `claude::sonnet`, or `claude::haiku`).
  - `reasoningEffort` accepts `low`, `medium`, `high`, `xhigh`, and `max`.
  - `workspace-exec` uses `--permission-prompts none` and requires Claude Code CLI `>= 2.1.259`; older versions are explicitly rejected instead of passing unsupported flags.
  - Local Claude Code CLI inherits the user's configured local MCP servers and hooks (it is not an isolated sandbox). On follow-up resume, `full-access` automatically downgrades to `workspace-write` unless explicitly re-requested while the Settings ceiling still allows `full-access`.

## 4. Zero-Polling Native Reactive Wakeup and Graceful `schedule` Fallback

Antigravity enforces a hard 3-minute (`180s`) deadline per MCP tool call. To prevent long-running tasks from being killed mid-work:

- **Decoupled background execution**. `external_worker_run` runs the worker in the background with a total execution ceiling (`timeoutMs`, default `1800000` = 30 min, up to `3600000` = 60 min). Native CLI workers check stdout/stderr (and Codex rollout) activity with a 15-minute inactivity timeout (Claude Code defaults to 90 seconds). Use `idleTimeoutMs` to override it within the total timeout. Each MCP call waits up to `waitMs`, which defaults to `120000` and clamps positive values to `50..150000`. Use `waitMs: 0` to return immediately.
- **Fast tasks (< `waitMs`)**: complete and return `{ ok: true, status: "completed", text, touchedFiles, ... }` in a single tool call with zero extra round trips.
- **Long tasks (> `waitMs`)**: cleanly yield `{ ok: true, status: "running", stillRunning: true, sessionId, phase, step, durationMs, contextWindow, usage, touchedFiles, resumeCommand, message }` without aborting the running worker.
- **Native reactive wakeup (`wakeArmed: true`, `wakeMode: "push"`)**:
  - Whenever `external_worker_run` or `external_wait_workers` returns `wakeArmed: true`, **stop polling and end your turn immediately**.
  - Do NOT call `waitOnly: true` in a loop and do NOT start a timer.
  - Antigravity will automatically wake this conversation via a `<SYSTEM_MESSAGE>` containing safe structured metadata (`batchId`, `ready` session IDs, statuses) once the worker or batch finishes.
  - After waking up, call `external_wait_workers({ batchId })` (or `external_worker_run({ sessionId, waitOnly: true })` for a single worker) to collect the complete results.
- **Graceful `schedule` fallback (`wakeArmed: false`, `wakeMode: "schedule_fallback"`)**:
  - When native push wakeup is disabled in Settings (`setting_disabled`), Sidecar / `agentapi` is unavailable (`sidecar_unavailable` / `agentapi_unavailable`), or conversation ownership could not be host-verified (`owner_unverified`), the tool returns `wakeArmed: false`, `wakeMode: "schedule_fallback"`, and `wakeFallbackReason`.
  - Prefer setting a single Antigravity native `schedule` timer (or a bounded `external_wait_workers` wait) and then checking with `external_wait_workers({ batchId })` or `external_worker_run({ sessionId, waitOnly: true })` instead of repeated 120s polling loops.
- **Continue waiting with `waitOnly: true` (when not wake-armed)**: whenever a call returns `stillRunning: true` without a push wakeup, call `external_worker_run({ sessionId, waitOnly: true })` to wait for the next slice or retrieve the final result. Add `waitMs: 0` to check status immediately.
- **Never re-send the prompt or treat `stillRunning: true` as a failure**: re-sending the prompt is unnecessary because the worker is still making progress in the background. You can also inspect live running workers anytime via `external_list_workers`, or explicitly stop a worker from the Powertools UI Stop button.

## 5. Parallel Batch Workflow and Multi-Turn Follow-Ups

- **Fresh task**: call `external_worker_run({ prompt, cwd, role, permission })` (omit `target` to use the user's configured default target). Or add `async: true` to return immediately. If it returns `stillRunning: true` with `wakeArmed: true`, end your turn and wait for the wakeup `<SYSTEM_MESSAGE>`, then collect with `external_worker_run({ sessionId, waitOnly: true })` or `external_wait_workers({ batchId })`.
- **Parallel batch workflow (zero-polling coalesced wakeup)**:
  1. Launch each independent worker with `external_worker_run({ prompt, cwd, role, async: true })` (you may also pass `waitMs: 0`, or `notifyOnComplete: false` on individual fan-out launches). This lets workers run concurrently even when Antigravity dispatches MCP calls serially.
  2. Call `external_wait_workers({ members: [{ sessionId: s1, runId: r1 }, { sessionId: s2, runId: r2 }, ...], until: "all", waitMs: 0 })` (or `until: "any"` to wake on the first completion). This freezes a single `batchId` and supersedes per-worker wakeups so you receive **one** merged wakeup.
  3. If `ready: false` and `wakeArmed: true`, **end your turn immediately**.
  4. When the `<SYSTEM_MESSAGE>` arrives, call `external_wait_workers({ batchId })` once to collect every worker's full output.
- **Follow-up on a finished session**: call `external_worker_run({ sessionId, prompt, cwd })` with a new prompt and the absolute workspace path. Direct-API replays persisted messages; Native Codex runs `codex exec resume` on the stored thread ID; Native CodeBuddy runs `codebuddy --resume <sessionId>` on the stored session ID; Native Claude Code runs `claude --resume` on the stored session ID.

## 6. Permission Ceiling and Disabled State

- External subagents run only when enabled in Powertools Settings (`externalSubagents: true`). When turned off, `external_ask` and `external_worker_run` return `{ ok: false, code: "disabled", error: "Powertools external subagents are disabled in Settings." }`.
- Request the minimum permission needed. A local Codex, CodeBuddy, or Claude Code worker starts with `full-access` only if Settings allows it and the call explicitly requests `permission: "full-access"`. With that ceiling, omitted permission defaults to `workspace-write`.
  - Native Codex maps `read-only` to `-s read-only`, `workspace-write`/`workspace-exec` to `-s workspace-write`, and explicitly granted `full-access` to `danger-full-access`.
  - Native CodeBuddy strictly maps `read-only` to `--permission-mode dontAsk --tools Read,Glob,Grep,LSP` (disallowing write/exec tools), `workspace-write` to `--permission-mode acceptEdits` (disallowing `Bash`/`PowerShell` and enforcing a runtime `workspace-boundary-violation` containment guard), and `workspace-exec`/`full-access` to `--permission-mode bypassPermissions` (with `CODEBUDDY_IS_SANDBOX` stripped from child env). `ephemeral: true` on CodeBuddy disables both CLI persistence and Powertools disk session/status persistence; resume fails fast with `missing-codebuddy-session-id` when no valid CLI session ID is recorded. Direct API workers reject `full-access`.
  - Native Claude Code uses `--dangerously-skip-permissions` only for explicitly granted full access; both apply the current ceiling on resume, and Claude Code downgrades omitted resume permission from `full-access` to `workspace-write`.
- Pass `parentConversationId` when you know the owning Antigravity conversation ID for UI attribution, especially if several conversations are running in the same workspace. Leave it unset when unknown. If ownership is ambiguous, the worker appears under Unattributed. Native reactive wakeup always requires host-verified ownership via the `PreToolUse` hook or `ANTIGRAVITY_CONVERSATION_ID` and never guesses across chats.

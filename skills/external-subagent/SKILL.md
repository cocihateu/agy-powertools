---
name: external-subagent
description: Delegate local-codebase coding, refactoring, debugging, testing, or second-opinion review directly to the user's configured Direct-API model, local OpenAI Codex CLI, or local Claude Code CLI via the zero-hook agy-powertools_external MCP server.
---

# External Subagent Delegation (Zero-Hook MCP)

Use this skill to delegate local-codebase subtasks or second-opinion reviews directly to the user's configured Direct-API custom provider model, local OpenAI Codex CLI, or local Claude Code CLI (`子智能体 (Powertools)`) through `call_mcp_tool` on server `agy-powertools_external`. No PreInvocation hooks or wrapper subagents are required.

## 1. When to Delegate vs Keep on Parent Agent

- **Delegate to `agy-powertools_external`**:
  - Local codebase exploration, reading, searching, coding, refactoring, debugging, test execution, and independent code reviews.
  - Parallel independent slices across separate files or modules.
- **Keep on the parent agent**:
  - Browser automation, `search_web`, and third-party MCP servers or external SaaS integrations.
  - Direct-API external subagents use local workspace tools (`list_dir`, `glob_files`, `search_files`, `read_file`, `edit_file`, `write_file`, `run_command`), while Native Codex workers run inside Codex's own sandbox (`read-only`, `workspace-write`, or explicitly requested `danger-full-access`) and Native Claude Code workers run through local `claude` CLI (inheriting the user's configured local MCP servers and hooks).

## 2. Available MCP Tools (`agy-powertools_external`)

Call these 3 tools directly with `call_mcp_tool`:

1. `external_list_workers`
   - Checks whether external subagents are enabled (`enabled: true/false`), inspects the user's configured default target and permission ceiling, reports local OpenAI Codex availability plus its dynamic `codex.models` catalog (with exact case-sensitive slugs and per-model `supportedReasoningEfforts`), reports local Claude Code availability on demand (`includeClaudeCatalog: true` or when a `claude::*` target is configured), lists Direct-API providers, and returns live `activeWorkers` (marked with `stillRunning: true`) and `recentWorkers` (with context window occupancy and output speed telemetry).
   - Optional arguments: `includeClaudeCatalog` (probes local Claude Code CLI on demand), `forceClaudeCatalog`, `forceCodexCatalog`, or `forceCatalog` (force-refreshes both local catalogs).
2. `external_ask`
   - Fast single-turn question, architecture check, or second-opinion request across Direct-API, local Codex, or local Claude Code targets.
   - Arguments: `prompt` (required), plus optional `target`, `systemPrompt`, `reasoningEffort`, `serviceTier` (Codex only), `images` (Codex only), `ephemeral` (Codex `--ephemeral` or Claude `--no-session-persistence`), `timeoutMs`.
3. `external_worker_run`
   - Full autonomous workspace subagent with background execution, live session persistence, diff tracking, and context window / tok/s telemetry.
   - Always pass `prompt` and the absolute project `cwd` when starting a worker or following up on a finished session. For `waitOnly: true`, pass the `sessionId` and omit `prompt` and `cwd`.
   - Optional arguments include `target`, `sessionId`, `role`, `permission`, `reasoningEffort`, `serviceTier` (Codex only), `images` (Codex only), `ephemeral` (disables native CLI persistence and resume; for Claude Code also omits prompt, steps, and output body from local run records), `maxSteps`, `timeoutMs` (total background execution time), `idleTimeoutMs`, `waitMs` (per-call wait), and `async` (boolean, uses `waitMs: 0` unless a positive `waitMs` is supplied).

## 3. Target Formats and Exact Model Slugs

- **Direct-API target**: `<providerId>::<model>` across the 4 Direct-API protocols (`openai`, `openai-responses`, `anthropic`, `gemini`). Supports `reasoningEffort` (`none`, `low`, `medium`, `high`, `xhigh`); omit it to use the user's configured `externalWorkerEffort` or the model default.
- **Native OpenAI Codex targets**:
  - `codex::default` uses the user's local Codex CLI/Desktop default model from `~/.codex/config.toml`.
  - `codex::<exact_slug>` targets a specific Codex model. Always preserve the **exact case-sensitive slug** returned by `external_list_workers` (for example `codex::cpa/gpt-6.2-astra` or `codex::cpa/GPT-6.2-Astra`); never lowercase or rewrite model IDs.
  - Pass `reasoningEffort` only with an effort value listed in that model's `supportedReasoningEfforts` (for example `none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, `ultra`). Omit it to use the user's configured `externalWorkerEffort` / `externalCodexEffort` or the model default.
  - Pass `serviceTier` when overriding the Codex speed tier (for example `default`, `priority`, `fast`, `flex`, `ultrafast`). Omit it to use the user's configured `externalCodexServiceTier` or `~/.codex/config.toml`.
- **Native Claude Code CLI targets**:
  - `claude::default` uses the user's local Claude Code CLI default model (`~/.claude/settings.json`).
  - `claude::<model>` targets a specific Claude Code alias or model ID (such as `claude::opus`, `claude::sonnet`, or `claude::haiku`).
  - `reasoningEffort` accepts `low`, `medium`, `high`, `xhigh`, and `max`.
  - `workspace-exec` uses `--permission-prompts none` and requires Claude Code CLI `>= 2.1.259`; older versions are explicitly rejected instead of passing unsupported flags.
  - Local Claude Code CLI inherits the user's configured local MCP servers and hooks (it is not an isolated sandbox). On follow-up resume, `full-access` automatically downgrades to `workspace-write` unless explicitly re-requested while the Settings ceiling still allows `full-access`.

## 4. Long-Running Tasks and Non-Aborting Background Wait

Antigravity enforces a hard 3-minute (`180s`) deadline per MCP tool call. To prevent long-running tasks (such as deep `GPT-6.2-Astra (high)` coding or refactoring runs) from being killed mid-work:

- **Decoupled background execution**. `external_worker_run` runs the worker in the background with a total execution ceiling (`timeoutMs`, default `1800000` = 30 min, up to `3600000` = 60 min). Codex checks stdout, stderr, and rollout activity with a 15 minute inactivity timeout; Claude Code defaults to 90 seconds. Use `idleTimeoutMs` to override it within the total timeout. Each MCP call waits up to `waitMs`, which defaults to `120000` and clamps positive values to `50..150000`. Use `waitMs: 0` to return immediately.
- **Fast tasks (< `waitMs`)**: complete and return `{ ok: true, status: "completed", text, touchedFiles, ... }` in a single tool call with zero extra round trips.
- **Long tasks (> `waitMs`)**: cleanly yield `{ ok: true, status: "running", stillRunning: true, sessionId, phase, step, durationMs, contextWindow, usage, touchedFiles, resumeCommand, message }` without aborting the running worker.
- **Continue waiting with `waitOnly: true`**: whenever a call returns `stillRunning: true`, call `external_worker_run({ sessionId, waitOnly: true })` to wait for the next slice or retrieve the final result. Add `waitMs: 0` to check status immediately.
- **Never re-send the prompt or treat `stillRunning: true` as a failure**: re-sending the prompt is unnecessary because the worker is still making progress in the background. You can also inspect live running workers anytime via `external_list_workers`, or explicitly stop a worker from the Powertools UI Stop button.

## 5. Parallel Tasks and Multi-Turn Follow-Ups

- **Fresh task**: call `external_worker_run({ prompt, cwd, role, permission })` (omit `target` to use the user's configured default target).
- **Parallel tasks**: launch each independent worker with `external_worker_run({ prompt, cwd, waitMs: 0 })`. You can use `async: true` in place of `waitMs: 0`. This lets workers run concurrently even when Antigravity dispatches MCP calls serially. Launch all workers first, then call `external_worker_run({ sessionId, waitOnly: true })` for each active session to collect its result.
- **Follow-up on a finished session**: call `external_worker_run({ sessionId, prompt, cwd })` with a new prompt and the absolute workspace path. Direct-API replays persisted messages. Native Codex runs `codex exec resume` on the stored thread ID. Native Claude Code runs `claude --resume` on the stored session ID.

## 6. Permission Ceiling and Disabled State

- External subagents run only when enabled in Powertools Settings (`externalSubagents: true`). When turned off, `external_ask` and `external_worker_run` return `{ ok: false, code: "disabled", error: "Powertools external subagents are disabled in Settings." }`.
- Request the minimum permission needed. A local Codex or Claude Code worker starts with `full-access` only if Settings allows it and the call explicitly requests `permission: "full-access"`. With that ceiling, omitted permission defaults to `workspace-write`. Codex uses `danger-full-access` and Claude Code uses `--dangerously-skip-permissions` only for explicitly granted full access; both apply the current ceiling on resume, and Claude Code downgrades omitted resume permission from `full-access` to `workspace-write`. Direct API workers reject `full-access`.
- Pass `parentConversationId` when you know the owning Antigravity conversation ID, especially if several conversations are running in the same workspace. Leave it unset when unknown. If ownership is ambiguous, the worker appears under Unattributed.

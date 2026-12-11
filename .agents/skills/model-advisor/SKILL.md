---
name: model-advisor
description: >-
  Use this skill whenever the user asks what models/agents they currently have,
  what each model is best at, which model to use for a task, wants to configure
  per-thread routing modes / model ranking / model count, or wants to dispatch
  a question to multiple models in parallel and synthesize their answers.
---

# Model Advisor v2.4 (Model Tier Cheatsheet & Orchestration Reference)

Single source of truth for **model selection heuristics** and **multi-model synthesis conventions**. Per-turn mode directives are delivered dynamically by `get_routing_mode(thread_id=...)`.

## 1. Core Guardrails

- **Anti-recursion**: If running as a delegated child agent (including messages prefixed with `[T3 Code: the agent in T3 thread …]`), NEVER call `get_routing_mode`, NEVER trigger auto-routing, and NEVER delegate further unless explicitly tasked.
- **Thread ID source**: Obtain the current thread's own ID from `t3_thread_configure().threadId` (prefer this over `orchestrator_capabilities().parentThreadId` to avoid parent/child ambiguity).
- **Executable filter & user ranking**:
  1. Filter `orchestrator_capabilities` strictly to `canRunChildTask: true` providers, deduplicating by `(providerInstanceId, model)`.
  2. Respect `activeModels` from `get_routing_mode` (and in `smart` mode, use `activeSingleModels` for single-model / `speed`-capped routing and `activeMultiModels` for `council` / `perspectives` / `maker_checker`): only choose enabled, non-stale models in the user's priority order, honoring each entry's `providerInstanceId` and `effort` (concrete model IDs always take precedence over family-level placeholders in `set_routing_mode`).
  3. Respect `panelSize` (2–5) for multi-model modes (`council`, `perspectives`, and `smart` escalations).

## 2. Model Family & Tier Naming Guide (Version-Agnostic)

| Family / Tier Pattern | Core Strengths | Recommended Thinking / Effort |
| :--- | :--- | :--- |
| **GPT / Codex — Reasoning tier** (`sol`, `o3`/`o4`, reasoning flagship) | Deep logic, concurrency & root-cause debugging, tough backend & algorithms | `high` (or `xhigh` for hardest problems) |
| **GPT / Codex — Engineering tier** (`astra`, `terra`, balanced flagship) | Fast, disciplined full-stack coding, large refactors, strict instruction following | `medium` / `high` |
| **Gemini — Flagship tier** (`neon`, `pro` flagship) | Massive codebase/long-document reading, frontend UI/visuals, multimodal & synthesis | `medium` / `high` |
| **Gemini — Orchestrator tier** (`orchestrator`) | Task decomposition and cross-model judging/synthesis | Default |
| **Claude — Flagship tier** (`opus`) | Architectural taste, strict code review, nuanced tradeoff analysis, deep docs | `high` |
| **Claude — Balanced tier** (`sonnet`) | Everyday full-stack & UI gold-standard balance (clean code + speed) | `medium` / `high` |
| **Claude — Creative tier** (`fable`) | Product narrative, creative writing, brainstorming | `medium` |
| **Fast / Lightweight tier** (`luna`, `hydrogen`, `haiku`, `mini`, `flash`, `lite`) | Quick Q&A, formatting, simple edits, low-latency/low-cost tasks | `low` |

## 3. Synthesis & Collaboration Standards

- **Every delegated child prompt MUST include `antiRecursionGuard`**.
- **`council`** (open-ended architecture / tech-stack tradeoffs): Independent blind answers from up to `panelSize` cross-family models → synthesize **核心共识 / 关键分歧 / 最终综合建议 / 各模型独特贡献** (with verbatim thread `link`s).
- **`perspectives`** (code / design reviews): Parallel complementary specialist lenses (Architecture & Edge Cases / Engineering Risk & Performance / Minimalist Devil's Advocate) → same 4-part synthesis.
- **`maker_checker`** (multi-file or high-risk code edits): Strictly **2-stage sequential** (Stage 1 Maker only; only after Maker succeeds, pass its output to a different-family Checker; explicitly report if degraded to same model/family).
- **Partial failures**: If any parallel child fails/times out, synthesize from completed models and clearly note the missing one.
- **Mode & ranking management**:
  - Open thread-bound Preview panel: `get_mode_panel_url(thread_id=..., capabilities_json=...)` → `preview_open(target=previewOpenTarget, open=true)`.
  - Update ranking / count / mode via chat: `set_routing_mode(thread_id=..., routing_mode=..., panel_size=..., model_ranking=..., single_model_ranking=..., multi_model_ranking=...)`, or `reset_to_default=True` to restore inheritance.
  - Manage natural-language preferences: `manage_preferences(action="list|set|remove", ...)`.

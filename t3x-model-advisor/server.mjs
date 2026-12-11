// T3 Code Extension self-contained Node.js backend, pure-Node Mode Store,
// 1-click Zero-Python Auto-Routing Setup, and dual-mode stdio MCP server
// for Model Advisor v0.3.0.
//
// Single-file ESM (t3code-extensions server constraint: only `node:*` imports).
// Roles:
//   1. Imported by t3x-server (`export function activate(t3x)`):
//      - Fast path: proxies to a verified local loopback panel_server if running.
//      - Optional power-user override: uses custom CLI path if explicitly set in Settings.
//      - Out-of-the-box default: built-in pure-Node Mode Store (~1ms, ZERO Python/uv needed!),
//        sharing the exact ~/.model-advisor/{mode,models_snapshot,preferences}.json v2 schema.
//      - Auto-syncs live T3 providers from chat.overlay so users immediately see real models.
//      - Provides safe, reversible 1-click setup/removal of zero-Python MCP + SKILL.md + AGENTS.md.
//   2. Executed directly (`node ~/.model-advisor/mcp-server.mjs serve`):
//      - Runs the full 4-tool Model Advisor MCP server over JSON-RPC 2.0 stdio
//        (get_routing_mode, set_routing_mode, get_mode_panel_url, manage_preferences).
//   3. Executed directly (`node server.mjs api`):
//      - JSON stdin -> stdout API bridge matching `python -m model_advisor api`.

import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

export const PACKAGE_VERSION = "0.3.0";

const HTTP_TIMEOUT_MS = 4500;
const HEALTH_CACHE_MS = 5000;
const CLI_TIMEOUT_MS = 15000;
const LOCK_TIMEOUT_MS = 3000;
const STALE_LOCK_MS = 8000;
const DEFAULT_PANEL_PORT = 18765;

const VALID_ROUTING_MODES = ["off", "smart", "single", "council", "perspectives", "maker_checker"];
const VALID_DISPATCH_POLICIES = ["confirm", "auto"];
const VALID_PRIORITIES = ["balanced", "quality", "speed"];

const DEFAULT_AUTO_TTL_SECONDS = 7200;
const MAX_TRACKED_THREADS = 200;
const MAX_MODEL_RANKING_ITEMS = 64;

const DEFAULT_SINGLE_ENABLED_ORDER = ["gemini-4-neon"];
const DEFAULT_MULTI_ENABLED_ORDER = ["gemini-4-neon", "claude-opus-5-5", "gpt-6.2-sol"];
const DEFAULT_PRIORITY = "quality";

const DEFAULT_MODEL_RANKING = [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", family: "gemini", tier: "flagship", enabled: true, effort: "high" },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", family: "claude", tier: "flagship", enabled: true, effort: "high" },
  { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", family: "gpt", tier: "flagship", enabled: true, effort: "high" },
];

const MODE_LABELS_ZH = {
  off: "普通对话（关闭自动路由）",
  smart: "智能托管（自动判定模式）",
  single: "单模型优选",
  council: "多模型并发会诊",
  perspectives: "多视角并行审查",
  maker_checker: "主做 + 异模型复核",
};

const POLICY_LABELS_ZH = {
  confirm: "先确认再派发",
  auto: "直接自动派发",
};

const PRIORITY_LABELS_ZH = {
  balanced: "均衡",
  quality: "极致质量",
  speed: "速度优先",
};

const ANTI_RECURSION_GUARD =
  "【执行约束】你当前作为被委托的子专家独立执行本任务，请直接完成分析或实现；" +
  "严禁调用 model-advisor 的路由工具，也严禁再发起子任务或递归委托。";

const GLOBAL_AUTO_BLOCKED_MSG =
  "为防止子线程继承自动派发引发递归扩散，全局默认配置仅允许「先确认再派发（confirm）」；" +
  "如需开启免确认自动派发，请仅针对具体线程设置。";

const FAMILY_PLACEHOLDERS = new Set(["claude", "gpt", "gemini", "grok"]);

const SERVER_INSTRUCTIONS = [
  "Model Advisor v0.3：维护按线程隔离的 6 模式路由、单/多模型细粒度白名单排序与思考深度、多模型个数设置、本地 Preview 控制台与个人偏好。",
  "",
  "执行铁律：",
  "1. 【防递归】若当前是被委托的子智能体（含消息头 `[T3 Code: the agent in T3 thread …]` 或任务声明为子专家），严禁调用 `get_routing_mode` 或发起二次路由/委托（若误调用须传 `is_subagent=true`）。",
  "2. 【按线程隔离】顶层主智能体每线程获取一次 `threadId`（优先 `t3_thread_configure().threadId`），调用 `get_routing_mode` / `set_routing_mode` / `get_mode_panel_url` 时始终传入 `thread_id=<threadId>`。",
  "3. 【唯一执行协议】每次调用 `get_routing_mode(thread_id=...)` 后，严格按返回的 `directive`、`activeModels`（`smart` 模式下参考 `activeSingleModels` / `activeMultiModels`，仅选已开启且 `canRunChildTask=true` 的渠道）、`panelSize`、`preferences` 与 `antiRecursionGuard` 执行；首次查询 `orchestrator_capabilities` 后可在 `get_routing_mode` 或 `get_mode_panel_url` 附带 `capabilities_json` 同步最新具体模型。",
].join("\n");

const AGENTS_MARKER_START = "<!-- model-advisor:start -->";
const AGENTS_MARKER_END = "<!-- model-advisor:end -->";

const AGENTS_TRIGGER_BLOCK = `${AGENTS_MARKER_START}
## Model Advisor 自动路由触发器（硬性前置门禁）

只要当前工具列表中存在 \`model-advisor\`（\`get_routing_mode\`）：
- **防递归红线**：若当前是被委托的子智能体（含消息头 \`[T3 Code: the agent in T3 thread …]\` 或被委派角色），**严禁**调用 \`get_routing_mode\` 或发起二次路由/委托，直接独立完成任务。
- **每轮第一步必查（无论新旧会话）**：遇到任何实质性任务（评审、分析、设计、排错、方案对比、编码实现等），**在读文件、跑命令或直接作答之前，第一步必须先调用 \`get_routing_mode(thread_id=<threadId>)\`**（\`threadId\` 优先取 \`t3_thread_configure().threadId\`，每线程查一次即可复用；**严禁**因老会话历史惯性跳过！仅纯寒暄、切换模式、插件元问题或用户明确要求直答时跳过）。
- **严格遵从返回指令**：拿到结果后严格执行 \`directive\`、\`activeModels\`（\`smart\` 模式下按 \`activeSingleModels\` / \`activeMultiModels\`）、\`panelSize\`、\`preferences\` 与 \`antiRecursionGuard\`；首次查过 \`orchestrator_capabilities\` 后可在 \`get_routing_mode\` 或 \`get_mode_panel_url\` 顺带传入 \`capabilities_json\` 同步实时模型。
- **控制台与切模式**：用户要求打开控制台时调用 \`get_mode_panel_url(thread_id=<threadId>, capabilities_json=...)\` + \`preview_open(target=previewOpenTarget, open=true)\`；切模式默认传 \`thread_id=<threadId>\` 调用 \`set_routing_mode\`。
${AGENTS_MARKER_END}`;

const SKILL_MD_CONTENT = `---
name: model-advisor
description: >-
  Use this skill whenever the user asks what models/agents they currently have,
  what each model is best at, which model to use for a task, wants to configure
  per-thread routing modes / model ranking / model count, or wants to dispatch
  a question to multiple models in parallel and synthesize their answers.
---

# Model Advisor (Model Tier Cheatsheet & Orchestration Reference)

Single source of truth for **model selection heuristics** and **multi-model synthesis conventions**. Per-turn mode directives are delivered dynamically by \`get_routing_mode(thread_id=...)\`.

## 1. Core Guardrails

- **Anti-recursion**: If running as a delegated child agent (including messages prefixed with \`[T3 Code: the agent in T3 thread …]\`), NEVER call \`get_routing_mode\`, NEVER trigger auto-routing, and NEVER delegate further unless explicitly tasked.
- **Thread ID source**: Obtain the current thread's own ID from \`t3_thread_configure().threadId\` (prefer this over \`orchestrator_capabilities().parentThreadId\` to avoid parent/child ambiguity).
- **Executable filter & user ranking**:
  1. Filter \`orchestrator_capabilities\` strictly to \`canRunChildTask: true\` providers, deduplicating by \`(providerInstanceId, model)\`.
  2. Respect \`activeModels\` from \`get_routing_mode\` (and in \`smart\` mode, use \`activeSingleModels\` for single-model / \`speed\`-capped routing and \`activeMultiModels\` for \`council\` / \`perspectives\` / \`maker_checker\`): only choose enabled, non-stale models in the user's priority order, honoring each entry's \`providerInstanceId\` and \`effort\`.
  3. Respect \`panelSize\` (2–5) for multi-model modes (\`council\`, \`perspectives\`, and \`smart\` escalations).

## 2. Model Family & Tier Naming Guide (Version-Agnostic)

| Family / Tier Pattern | Core Strengths | Recommended Thinking / Effort |
| :--- | :--- | :--- |
| **GPT / Codex — Reasoning tier** (\`sol\`, \`o3\`/\`o4\`, reasoning flagship) | Deep logic, concurrency & root-cause debugging, tough backend & algorithms | \`high\` (or \`xhigh\` for hardest problems) |
| **GPT / Codex — Engineering tier** (\`astra\`, \`terra\`, balanced flagship) | Fast, disciplined full-stack coding, large refactors, strict instruction following | \`medium\` / \`high\` |
| **Gemini — Flagship tier** (\`neon\`, \`pro\` flagship) | Massive codebase/long-document reading, frontend UI/visuals, multimodal & synthesis | \`medium\` / \`high\` |
| **Gemini — Orchestrator tier** (\`orchestrator\`) | Task decomposition and cross-model judging/synthesis | Default |
| **Claude — Flagship tier** (\`opus\`) | Architectural taste, strict code review, nuanced tradeoff analysis, deep docs | \`high\` |
| **Claude — Balanced tier** (\`sonnet\`) | Everyday full-stack & UI gold-standard balance (clean code + speed) | \`medium\` / \`high\` |
| **Claude — Creative tier** (\`fable\`) | Product narrative, creative writing, brainstorming | \`medium\` |
| **Fast / Lightweight tier** (\`luna\`, \`hydrogen\`, \`haiku\`, \`mini\`, \`flash\`, \`lite\`) | Quick Q&A, formatting, simple edits, low-latency/low-cost tasks | \`low\` |

## 3. Synthesis & Collaboration Standards

- **Every delegated child prompt MUST include \`antiRecursionGuard\`**.
- **\`council\`** (open-ended architecture / tech-stack tradeoffs): Independent blind answers from up to \`panelSize\` cross-family models → synthesize **核心共识 / 关键分歧 / 最终综合建议 / 各模型独特贡献** (with verbatim thread \`link\`s).
- **\`perspectives\`** (code / design reviews): Parallel complementary specialist lenses (Architecture & Edge Cases / Engineering Risk & Performance / Minimalist Devil's Advocate) → same 4-part synthesis.
- **\`maker_checker\`** (multi-file or high-risk code edits): Strictly **2-stage sequential** (Stage 1 Maker only; only after Maker succeeds, pass its output to a different-family Checker; explicitly report if degraded to same model/family).
- **Partial failures**: If any parallel child fails/times out, synthesize from completed models and clearly note the missing one.
- **Mode & ranking management**:
  - Open thread-bound Preview panel: \`get_mode_panel_url(thread_id=..., capabilities_json=...)\` → \`preview_open(target=previewOpenTarget, open=true)\`.
  - Update ranking / count / mode via chat: \`set_routing_mode(thread_id=..., routing_mode=..., panel_size=..., model_ranking=..., single_model_ranking=..., multi_model_ranking=...)\`, or \`reset_to_default=True\` to restore inheritance.
  - Manage natural-language preferences: \`manage_preferences(action="list|set|remove", ...)\`.
`;

let verifiedPanelCache = null; // { port, statePath, version, checkedAt }
let localPanelServer = null; // { server, port, token, statePath }
const inProcessLocks = new Map(); // path -> Promise chain

class BackendRejectError extends Error {
  constructor(message) {
    super(message);
    this.name = "BackendRejectError";
    this.isBackendRejection = true;
  }
}

class AmbiguousWriteError extends Error {
  constructor(message) {
    super(message);
    this.name = "AmbiguousWriteError";
    this.isAmbiguousWrite = true;
  }
}

// ============================================================================
// Paths & Cross-Process Atomic Storage Helpers
// ============================================================================

function getHomeDir() {
  const override = (process.env.MODEL_ADVISOR_HOME || "").trim();
  return override ? path.resolve(override) : os.homedir();
}

export function getPaths(t3xDataDir = "") {
  const home = getHomeDir();
  const defaultDir = path.join(home, ".model-advisor");
  const modeOverride = (process.env.MODEL_ADVISOR_MODE_PATH || "").trim();
  const modePath = modeOverride ? path.resolve(modeOverride) : path.join(defaultDir, "mode.json");
  const modeDir = path.dirname(modePath);

  const modelsOverride = (process.env.MODEL_ADVISOR_MODELS_PATH || "").trim();
  const modelsPath = modelsOverride ? path.resolve(modelsOverride) : path.join(modeDir, "models_snapshot.json");

  const prefsOverride = (process.env.MODEL_ADVISOR_PREFS_PATH || "").trim();
  const prefsPath = prefsOverride ? path.resolve(prefsOverride) : path.join(modeDir, "preferences.json");

  const metaOverride = (process.env.MODEL_ADVISOR_PANEL_META_PATH || "").trim();
  const panelMetaPath = metaOverride ? path.resolve(metaOverride) : path.join(defaultDir, "panel.json");
  const panelBaseDir = path.dirname(panelMetaPath);

  const t3DataDir = resolveT3DataDir(t3xDataDir, home);

  return {
    home,
    modePath,
    modelsPath,
    prefsPath,
    panelMetaPath,
    panelTokenPath: path.join(panelBaseDir, "panel.token"),
    runtimeMetaPath: path.join(panelBaseDir, "runtime.json"),
    modeOverridePath: modeOverride ? modePath : "",
    mcpScriptPath: path.join(modeDir, "mcp-server.mjs"),
    setupMetaPath: path.join(modeDir, "setup.json"),
    t3DataDir,
    t3SettingsPath: path.join(t3DataDir, "settings.json"),
  };
}

function resolveT3DataDir(t3xDataDir, home) {
  const envOverride = (process.env.MODEL_ADVISOR_T3_DATA_DIR || "").trim();
  if (envOverride) return path.resolve(envOverride);
  if (typeof t3xDataDir === "string" && t3xDataDir.trim()) {
    const resolved = path.resolve(t3xDataDir);
    // t3x.dataDir = <T3DataDir>/t3x-server/data/<id>
    const parent1 = path.dirname(resolved);
    const parent2 = path.dirname(parent1);
    if (path.basename(parent1) === "data" && path.basename(parent2) === "t3x-server") {
      return path.dirname(parent2);
    }
  }
  return path.join(home, ".t3", "userdata");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isoNowSeconds(offsetSeconds = 0) {
  const dt = new Date(Date.now() + offsetSeconds * 1000);
  return dt.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function formatBackupStamp() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return (
    String(d.getFullYear()) +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds())
  );
}

async function pathExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJsonQuiet(filePath) {
  try {
    const text = await fs.readFile(filePath, "utf8");
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

async function readTextQuiet(filePath) {
  try {
    return (await fs.readFile(filePath, "utf8")).trim();
  } catch {
    return "";
  }
}

async function withFileLock(targetPath, fn, timeoutMs = LOCK_TIMEOUT_MS) {
  const key = path.resolve(targetPath);
  const prev = inProcessLocks.get(key) || Promise.resolve();
  let releaseInProcess;
  const next = new Promise((resolve) => {
    releaseInProcess = resolve;
  });
  const tail = prev.then(() => next);
  inProcessLocks.set(key, tail);

  await prev;
  const lockDir = `${key}.nlock`;
  let dirAcquired = false;
  try {
    await fs.mkdir(path.dirname(key), { recursive: true });
    const deadline = Date.now() + timeoutMs;
    while (true) {
      try {
        await fs.mkdir(lockDir);
        dirAcquired = true;
        break;
      } catch (err) {
        if (err?.code !== "EEXIST") throw err;
        try {
          const st = await fs.stat(lockDir);
          if (Date.now() - st.mtimeMs > STALE_LOCK_MS) {
            await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {});
            continue;
          }
        } catch {
          continue;
        }
        if (Date.now() >= deadline) {
          throw new Error(`Timed out acquiring lock for ${targetPath}`);
        }
        await sleep(20);
      }
    }
    return await fn();
  } finally {
    if (dirAcquired) {
      await fs.rm(lockDir, { recursive: true, force: true }).catch(() => {});
    }
    releaseInProcess();
    if (inProcessLocks.get(key) === tail) {
      inProcessLocks.delete(key);
    }
  }
}

async function atomicWriteText(filePath, text, { mode = null } = {}) {
  const dir = path.dirname(filePath);
  await fs.mkdir(dir, { recursive: true });
  const tmpName = path.join(
    dir,
    `.${path.basename(filePath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`,
  );
  let writtenTmp = tmpName;
  try {
    const fh = await fs.open(tmpName, "w");
    try {
      await fh.writeFile(text, "utf8");
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (mode !== null) {
      await fs.chmod(tmpName, mode).catch(() => {});
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.rename(tmpName, filePath);
        writtenTmp = null;
        break;
      } catch (err) {
        if (attempt === 4 || (err?.code !== "EPERM" && err?.code !== "EACCES" && err?.code !== "EBUSY")) {
          throw err;
        }
        await sleep(30 * (attempt + 1));
      }
    }
  } finally {
    if (writtenTmp) {
      await fs.unlink(writtenTmp).catch(() => {});
    }
  }
}

async function atomicWriteJson(filePath, payload) {
  await atomicWriteText(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

async function backupCorruptFile(filePath) {
  try {
    const backup = path.join(path.dirname(filePath), `${path.basename(filePath)}.corrupt.${formatBackupStamp()}`);
    await fs.copyFile(filePath, backup);
    return backup;
  } catch {
    return null;
  }
}

// ============================================================================
// Pure-Node Mode Store (1:1 Schema & Behavior Parity with mode_store.py)
// ============================================================================

function inferFamily(modelId, driverKind = "") {
  const lower = `${modelId || ""} ${driverKind || ""}`.toLowerCase();
  if (["claude", "opus", "sonnet", "haiku", "fable"].some((k) => lower.includes(k))) return "claude";
  if (["gemini", "orchestrator", "antigravity"].some((k) => lower.includes(k))) return "gemini";
  if (["gpt", "codex", "o1", "o3", "o4", "openai"].some((k) => lower.includes(k))) return "gpt";
  if (["grok", "xai"].some((k) => lower.includes(k))) return "grok";
  return (driverKind || "other").toLowerCase();
}

function inferTier(modelId) {
  const tokens = new Set(
    String(modelId || "")
      .toLowerCase()
      .replace(/[_/.]/g, "-")
      .split("-")
      .filter(Boolean),
  );
  if (tokens.has("orchestrator")) return "orchestrator";
  for (const k of ["haiku", "luna", "hydrogen", "mini", "nano", "flash", "lite", "argon", "fast", "instant"]) {
    if (tokens.has(k)) return "fast";
  }
  for (const k of ["opus", "sol", "neon", "astra", "terra", "sonnet", "pro", "max", "ultra"]) {
    if (tokens.has(k)) return "flagship";
  }
  return "balanced";
}

const PRIORITY_TABLE = {
  "gemini-4-neon": 1,
  "claude-opus-5-5": 2,
  "gpt-6.2-sol": 3,
  "claude-sonnet-5-5": 4,
  "gpt-6.2-astra": 5,
  "gemini-4-carbon": 6,
  "gpt-6.1-terra": 7,
  "gpt-6.1-sol": 8,
  "gemini-pro-orchestrator-neon": 9,
  "gpt-6-astra": 10,
  "gpt-6-sol": 11,
  "gemini-pro-orchestrator": 12,
  "gemini-4-hydrogen": 13,
  "gpt-6-luna": 14,
  "gemini-pro-orchestrator-argon": 15,
  "gpt-5.6-luna": 16,
};

const TIER_ORDER = { flagship: 1, balanced: 2, orchestrator: 3, fast: 4 };

function defaultSortRank(item) {
  const mid = String(item?.id || "").toLowerCase();
  if (Object.hasOwn(PRIORITY_TABLE, mid)) {
    return [0, PRIORITY_TABLE[mid], mid];
  }
  return [1, TIER_ORDER[String(item?.tier || "balanced")] || 3, mid];
}

function compareTuples(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] === b[i]) continue;
    if (typeof a[i] === "number" && typeof b[i] === "number") return a[i] - b[i];
    return String(a[i]) < String(b[i]) ? -1 : 1;
  }
  return a.length - b.length;
}

function defaultEffortForOptions(optionValues) {
  return Array.isArray(optionValues) && optionValues.includes("high") ? "high" : "auto";
}

function itemKey(item) {
  const pid = String(item?.providerInstanceId || "").trim().toLowerCase();
  const mid = String(item?.id || "").trim().toLowerCase();
  return pid ? `${pid}::${mid}` : mid;
}

function extractEffortOption(modelObj, driverKind = "") {
  if (Array.isArray(modelObj?.options)) {
    for (const opt of modelObj.options) {
      if (!opt || typeof opt !== "object") continue;
      const oid = String(opt.id || "");
      if (oid === "reasoningEffort" || oid === "thought_level" || oid === "effort") {
        const vals = Array.isArray(opt.values) ? opt.values.map((v) => String(v)).filter(Boolean) : [];
        return { optionId: oid, optionValues: vals };
      }
    }
  }
  const caps = modelObj?.capabilities && typeof modelObj.capabilities === "object" ? modelObj.capabilities : null;
  const levels =
    caps?.reasoningEffortLevels ||
    caps?.effortLevels ||
    modelObj?.reasoningEffortLevels ||
    modelObj?.effortLevels ||
    null;
  if (Array.isArray(levels) && levels.length > 0) {
    const vals = levels
      .map((item) => (typeof item === "string" ? item : String(item?.value || item?.id || "")))
      .filter(Boolean);
    if (vals.length > 0) {
      const oid = /antigravity|gemini/i.test(driverKind) ? "thought_level" : "reasoningEffort";
      return { optionId: oid, optionValues: vals };
    }
  }
  return { optionId: "", optionValues: [] };
}

export async function loadLiveModelsSnapshot(paths = getPaths()) {
  const data = await readJsonQuiet(paths.modelsPath);
  const models = data && Array.isArray(data.models) ? data.models : [];
  return models.filter((m) => m && typeof m === "object" && m.id);
}

export async function syncLiveModels(capabilities, { source = "capabilities", paths = getPaths() } = {}) {
  const caps = typeof capabilities === "string" ? JSON.parse(capabilities) : capabilities;
  if (!caps || typeof caps !== "object" || Array.isArray(caps)) {
    throw new ValueError("capabilities must be a JSON object with a providers list.");
  }

  const existing = source === "ui" ? await loadLiveModelsSnapshot(paths) : [];
  const existingByKey = new Map(existing.map((m) => [itemKey(m), m]));

  const extracted = [];
  const seen = new Set();
  const providers = Array.isArray(caps.providers) ? caps.providers : [];

  for (const prov of providers) {
    if (!prov || typeof prov !== "object") continue;
    const pid = String(prov.providerInstanceId || prov.instanceId || "").trim();
    const pname = String(prov.displayName || prov.name || pid).trim();
    const driver = String(prov.driverKind || prov.driver || "").trim();

    if ("canRunChildTask" in prov) {
      const constraints = Array.isArray(prov.constraints) ? prov.constraints.map(String) : [];
      const isDisabled = constraints.some((c) => c.toLowerCase().includes("disabled"));
      if (!prov.canRunChildTask || isDisabled) continue;
    } else {
      const status = String(prov.status || "").toLowerCase();
      if (prov.enabled === false || status === "disabled" || status === "unavailable") continue;
    }

    const models = Array.isArray(prov.models) ? prov.models : [];
    for (const m of models) {
      if (!m || typeof m !== "object") continue;
      const mid = String(m.id || m.slug || "").trim();
      if (!mid) continue;
      const seenKey = `${pid}\n${mid}`;
      if (seen.has(seenKey)) continue;
      seen.add(seenKey);

      const label = String(m.label || m.name || mid).trim() || mid;
      let { optionId, optionValues } = extractEffortOption(m, driver);
      if (optionValues.length === 0 && source === "ui") {
        const prev = existingByKey.get(itemKey({ providerInstanceId: pid, id: mid }));
        if (prev && Array.isArray(prev.optionValues) && prev.optionValues.length > 0) {
          optionId = String(prev.optionId || "");
          optionValues = prev.optionValues.map(String);
        }
      }

      const tier = inferTier(mid);
      extracted.push({
        id: mid,
        providerInstanceId: pid,
        providerName: pname,
        label,
        family: inferFamily(mid, driver),
        tier,
        optionId,
        optionValues,
        enabled: DEFAULT_MULTI_ENABLED_ORDER.includes(mid.toLowerCase()),
        effort: defaultEffortForOptions(optionValues),
      });
    }
  }

  extracted.sort((a, b) => compareTuples(defaultSortRank(a), defaultSortRank(b)));
  if (extracted.length > 0 && !extracted.some((x) => x.enabled)) {
    for (const x of extracted.slice(0, Math.min(3, extracted.length))) {
      x.enabled = true;
    }
  }

  if (source === "ui" && extracted.length === 0) {
    return { models: existing, changed: false };
  }

  const fingerprint = (list) =>
    JSON.stringify(
      list.map((m) => [
        m.providerInstanceId || "",
        m.id || "",
        m.providerName || "",
        m.label || "",
        m.family || "",
        m.tier || "",
        m.optionId || "",
        m.optionValues || [],
      ]),
    );

  if (source === "ui" && existing.length > 0 && fingerprint(existing) === fingerprint(extracted)) {
    return { models: existing, changed: false };
  }

  await withFileLock(paths.modelsPath, async () => {
    await atomicWriteJson(paths.modelsPath, {
      version: 1,
      updatedAt: isoNowSeconds(),
      models: extracted,
    });
  });
  return { models: extracted, changed: true };
}

class ValueError extends Error {
  constructor(message) {
    super(message);
    this.name = "ValueError";
  }
}

function defaultRankingList(kind = "multi", live = []) {
  const preferred = kind === "single" ? DEFAULT_SINGLE_ENABLED_ORDER : DEFAULT_MULTI_ENABLED_ORDER;
  const prefIndex = new Map(preferred.map((mid, idx) => [mid, idx]));

  if (live && live.length > 0) {
    const items = live.slice(0, MAX_MODEL_RANKING_ITEMS).map((m) => {
      const copy = { ...m, optionValues: Array.isArray(m.optionValues) ? [...m.optionValues] : [] };
      const mid = String(copy.id || "").toLowerCase();
      copy.enabled = prefIndex.has(mid);
      copy.effort = defaultEffortForOptions(copy.optionValues);
      return copy;
    });
    items.sort((a, b) => {
      const aMid = String(a.id || "").toLowerCase();
      const bMid = String(b.id || "").toLowerCase();
      const aKey = [prefIndex.has(aMid) ? 0 : 1, prefIndex.has(aMid) ? prefIndex.get(aMid) : 99, ...defaultSortRank(a)];
      const bKey = [prefIndex.has(bMid) ? 0 : 1, prefIndex.has(bMid) ? prefIndex.get(bMid) : 99, ...defaultSortRank(b)];
      return compareTuples(aKey, bKey);
    });
    if (items.length > 0 && !items.some((x) => x.enabled)) {
      const limit = kind === "single" ? 1 : Math.min(3, items.length);
      for (let i = 0; i < limit; i++) items[i].enabled = true;
    }
    return items;
  }

  return DEFAULT_MODEL_RANKING.map((x) => ({
    ...x,
    enabled: prefIndex.has(String(x.id).toLowerCase()),
  }));
}

function compactRankingForDisk(ranking) {
  const compact = [];
  for (const item of ranking || []) {
    const entry = {
      id: String(item?.id || ""),
      enabled: item?.enabled !== undefined ? Boolean(item.enabled) : true,
    };
    const pid = String(item?.providerInstanceId || "").trim();
    if (pid) entry.providerInstanceId = pid;
    const effort = String(item?.effort || "auto").trim();
    if (effort && effort !== "auto") entry.effort = effort;
    compact.push(entry);
  }
  return compact;
}

function compactEntryForDisk(entry) {
  return {
    routingMode: entry.routingMode,
    dispatchPolicy: entry.dispatchPolicy,
    panelSize: entry.panelSize,
    priority: entry.priority,
    singleModelRanking: compactRankingForDisk(entry.singleModelRanking),
    multiModelRanking: compactRankingForDisk(entry.multiModelRanking),
    autoExpiresAt: entry.autoExpiresAt ?? null,
    updatedAt: entry.updatedAt,
    updatedBy: entry.updatedBy,
  };
}

function normalizeModelRanking(raw, { mergeLive = false, kind = "multi", live = [] } = {}) {
  const liveList = Array.isArray(live) ? live : [];
  const liveByKey = new Map(liveList.map((m) => [itemKey(m), m]));
  const idCounts = new Map();
  const liveByUniqueId = new Map();
  for (const m of liveList) {
    const midLow = String(m.id).toLowerCase();
    idCounts.set(midLow, (idCounts.get(midLow) || 0) + 1);
    liveByUniqueId.set(midLow, m);
  }

  if (!Array.isArray(raw) || raw.length === 0) {
    return defaultRankingList(kind, liveList);
  }

  const cleaned = [];
  const indexByKey = new Map();
  const fromFamily = new Set();

  for (const item of raw) {
    let mid, pid, enabled, hasExplicitEffort, effort, customLabel, customPname, customFamily, customTier;
    if (item && typeof item === "object" && !Array.isArray(item)) {
      mid = String(item.id || "").trim();
      pid = String(item.providerInstanceId || "").trim();
      enabled = item.enabled !== undefined ? Boolean(item.enabled) : true;
      hasExplicitEffort = "effort" in item && String(item.effort || "").trim() !== "";
      effort = String(item.effort || "auto").trim() || "auto";
      customLabel = String(item.label || "").trim();
      customPname = String(item.providerName || "").trim();
      customFamily = String(item.family || "").trim();
      customTier = String(item.tier || "").trim();
    } else {
      mid = String(item || "").trim();
      pid = "";
      enabled = true;
      hasExplicitEffort = false;
      effort = "auto";
      customLabel = "";
      customPname = "";
      customFamily = "";
      customTier = "";
    }

    if (!mid) continue;
    const midLow = mid.toLowerCase();

    if (!pid && FAMILY_PLACEHOLDERS.has(midLow) && liveList.length > 0) {
      const famModels = liveList.filter((m) => String(m.family || "").toLowerCase() === midLow);
      if (famModels.length > 0) {
        const hasFlagship = famModels.some((m) => m.tier === "flagship");
        for (let idxF = 0; idxF < famModels.length; idxF++) {
          const fm = famModels[idxF];
          const k = itemKey(fm);
          if (indexByKey.has(k) || indexByKey.has(String(fm.id).toLowerCase()) || cleaned.length >= MAX_MODEL_RANKING_ITEMS) {
            continue;
          }
          const copy = { ...fm, optionValues: Array.isArray(fm.optionValues) ? [...fm.optionValues] : [] };
          copy.enabled = !enabled ? false : hasFlagship ? fm.tier === "flagship" : idxF === 0;
          if (effort !== "auto" && copy.optionValues.includes(effort)) {
            copy.effort = effort;
          }
          indexByKey.set(k, cleaned.length);
          fromFamily.add(k);
          cleaned.push(copy);
        }
        continue;
      }
    }

    let meta = null;
    if (pid) {
      meta = liveByKey.get(`${pid.toLowerCase()}::${midLow}`) || null;
    } else if (idCounts.get(midLow) === 1) {
      meta = liveByUniqueId.get(midLow) || null;
    }

    const entryPid = pid || (meta ? String(meta.providerInstanceId || "") : "");
    const dedupKey = entryPid ? `${entryPid.toLowerCase()}::${midLow}` : midLow;

    const optValues = meta
      ? Array.isArray(meta.optionValues)
        ? [...meta.optionValues]
        : []
      : item && typeof item === "object" && Array.isArray(item.optionValues)
        ? item.optionValues.map(String)
        : [];
    if (effort !== "auto" && optValues.length > 0 && !optValues.includes(effort)) {
      effort = "auto";
    }

    if (indexByKey.has(dedupKey)) {
      if (fromFamily.has(dedupKey)) {
        const target = cleaned[indexByKey.get(dedupKey)];
        target.enabled = enabled;
        if (hasExplicitEffort) {
          const targetOpts = Array.isArray(target.optionValues) ? target.optionValues : [];
          target.effort = effort === "auto" || targetOpts.length === 0 || targetOpts.includes(effort) ? effort : "auto";
        }
        fromFamily.delete(dedupKey);
      }
      continue;
    }

    if (!pid && meta === null && (idCounts.get(midLow) || 0) > 1) {
      const matchedFamKeys = Array.from(fromFamily).filter((k) => k.endsWith(`::${midLow}`));
      if (matchedFamKeys.length > 0) {
        for (const k of matchedFamKeys) {
          const target = cleaned[indexByKey.get(k)];
          target.enabled = enabled;
          if (hasExplicitEffort) {
            const targetOpts = Array.isArray(target.optionValues) ? target.optionValues : [];
            target.effort = effort === "auto" || targetOpts.length === 0 || targetOpts.includes(effort) ? effort : "auto";
          }
          fromFamily.delete(k);
        }
        indexByKey.set(midLow, indexByKey.get(matchedFamKeys[0]));
        continue;
      }
    }

    indexByKey.set(dedupKey, cleaned.length);
    const out = {
      id: mid,
      providerInstanceId: entryPid,
      providerName: meta ? String(meta.providerName || "") : customPname,
      label: meta ? String(meta.label || "") : customLabel || mid,
      family: meta ? String(meta.family || "") : customFamily || inferFamily(mid),
      tier: meta ? String(meta.tier || "") : customTier || inferTier(mid),
      optionId: meta ? String(meta.optionId || "") : item && typeof item === "object" ? String(item.optionId || "") : "",
      optionValues: optValues,
      enabled,
      effort,
    };
    if (liveList.length > 0 && pid && meta === null) {
      out.stale = true;
    }
    cleaned.push(out);
    if (cleaned.length >= MAX_MODEL_RANKING_ITEMS) break;
  }

  if (mergeLive && liveList.length > 0) {
    for (const m of liveList) {
      const k = itemKey(m);
      if (!indexByKey.has(k) && !indexByKey.has(String(m.id).toLowerCase())) {
        if (cleaned.length >= MAX_MODEL_RANKING_ITEMS) break;
        indexByKey.set(k, cleaned.length);
        cleaned.push({ ...m, optionValues: Array.isArray(m.optionValues) ? [...m.optionValues] : [], enabled: false });
      }
    }
  }

  return cleaned.length > 0 ? cleaned : defaultRankingList(kind, liveList);
}

function defaultModeState(live = []) {
  const singleDefault = defaultRankingList("single", live);
  const multiDefault = defaultRankingList("multi", live);
  return {
    routingMode: "off",
    dispatchPolicy: "confirm",
    panelSize: 3,
    priority: DEFAULT_PRIORITY,
    singleModelRanking: singleDefault,
    multiModelRanking: multiDefault,
    modelRanking: multiDefault.map((x) => ({ ...x })),
    autoExpiresAt: null,
    updatedAt: isoNowSeconds(),
    updatedBy: "default",
  };
}

function parseIsoMs(ts) {
  if (!ts || typeof ts !== "string") return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

function normalizeEntry(raw, { allowAuto = true, mergeLive = false, live = [] } = {}) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  let mode = String(src.routingMode || "off");
  if (!VALID_ROUTING_MODES.includes(mode)) mode = "off";

  let policy = String(src.dispatchPolicy || "confirm");
  if (!VALID_DISPATCH_POLICIES.includes(policy)) policy = "confirm";

  let priority = String(src.priority || DEFAULT_PRIORITY);
  if (!VALID_PRIORITIES.includes(priority)) priority = DEFAULT_PRIORITY;

  const parsedSize = Number.parseInt(src.panelSize, 10);
  const panelSize = Number.isFinite(parsedSize) ? Math.max(2, Math.min(5, parsedSize)) : 3;

  const legacyRank = "modelRanking" in src ? src.modelRanking : src.modelOrder;
  const singleRank = normalizeModelRanking("singleModelRanking" in src ? src.singleModelRanking : legacyRank, {
    mergeLive,
    kind: "single",
    live,
  });
  const multiRank = normalizeModelRanking("multiModelRanking" in src ? src.multiModelRanking : legacyRank, {
    mergeLive,
    kind: "multi",
    live,
  });
  const activeRank = mode === "single" ? singleRank : multiRank;

  let autoExpiresAt = typeof src.autoExpiresAt === "string" ? src.autoExpiresAt : null;
  let autoExpired = false;

  if (!allowAuto || mode === "off") {
    policy = "confirm";
    autoExpiresAt = null;
  } else if (policy === "auto") {
    const expMs = parseIsoMs(autoExpiresAt);
    if (expMs === null || Date.now() >= expMs) {
      policy = "confirm";
      autoExpiresAt = null;
      autoExpired = true;
    }
  } else {
    autoExpiresAt = null;
  }

  const state = {
    routingMode: mode,
    dispatchPolicy: policy,
    panelSize,
    priority,
    singleModelRanking: singleRank,
    multiModelRanking: multiRank,
    modelRanking: activeRank,
    autoExpiresAt,
    updatedAt: String(src.updatedAt || isoNowSeconds()),
    updatedBy: String(src.updatedBy || "default"),
  };
  if (autoExpired) state.autoExpired = true;
  return { state, autoExpired };
}

async function readStoreShellForWrite(modePath, live) {
  if (!(await pathExists(modePath))) {
    return { version: 2, globalDefault: compactEntryForDisk(defaultModeState(live)), threads: {} };
  }
  const rawText = await fs.readFile(modePath, "utf8");
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    await backupCorruptFile(modePath);
    return { version: 2, globalDefault: compactEntryForDisk(defaultModeState(live)), threads: {} };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    await backupCorruptFile(modePath);
    return { version: 2, globalDefault: compactEntryForDisk(defaultModeState(live)), threads: {} };
  }
  if (parsed.version === 2 && parsed.globalDefault && typeof parsed.globalDefault === "object") {
    const threads = parsed.threads && typeof parsed.threads === "object" && !Array.isArray(parsed.threads) ? { ...parsed.threads } : {};
    return { version: 2, globalDefault: parsed.globalDefault, threads };
  }
  const { state: migrated } = normalizeEntry(parsed, { allowAuto: false, mergeLive: true, live });
  return { version: 2, globalDefault: compactEntryForDisk(migrated), threads: {} };
}

async function readStoreForRead(modePath) {
  if (!(await pathExists(modePath))) return null;
  let rawText = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      rawText = await fs.readFile(modePath, "utf8");
      break;
    } catch (err) {
      if (attempt === 2 || (err?.code !== "EACCES" && err?.code !== "EPERM" && err?.code !== "EBUSY")) {
        throw err;
      }
      await sleep(30 * (attempt + 1));
    }
  }
  const parsed = JSON.parse(rawText);
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
}

function pruneThreads(threads) {
  const entries = Object.entries(threads);
  if (entries.length <= MAX_TRACKED_THREADS) return threads;
  entries.sort((a, b) => String(b[1]?.updatedAt || "").localeCompare(String(a[1]?.updatedAt || "")));
  return Object.fromEntries(entries.slice(0, MAX_TRACKED_THREADS));
}

function cleanThreadId(threadId) {
  if (threadId == null) return null;
  const cleaned = String(threadId).trim();
  return cleaned || null;
}

export async function loadModeState(threadId = null, { consumeExpiryNotice = true, paths = getPaths() } = {}) {
  const tid = cleanThreadId(threadId);
  const live = await loadLiveModelsSnapshot(paths);

  let rawDisk = null;
  try {
    rawDisk = await readStoreForRead(paths.modePath);
  } catch {
    const safe = defaultModeState(live);
    return {
      ...safe,
      scope: "global_default",
      threadId: tid,
      hasThreadOverride: false,
      readError: true,
    };
  }

  let state;
  let autoExpired = false;
  let scope = "global_default";

  if (rawDisk === null) {
    ({ state, autoExpired } = normalizeEntry(null, { allowAuto: false, mergeLive: true, live }));
  } else if (rawDisk.version === 2) {
    const threadsMap = rawDisk.threads && typeof rawDisk.threads === "object" ? rawDisk.threads : {};
    if (tid && Object.hasOwn(threadsMap, tid)) {
      ({ state, autoExpired } = normalizeEntry(threadsMap[tid], { allowAuto: true, mergeLive: true, live }));
      scope = "thread";
    } else {
      ({ state, autoExpired } = normalizeEntry(rawDisk.globalDefault, { allowAuto: false, mergeLive: true, live }));
    }
  } else {
    ({ state, autoExpired } = normalizeEntry(rawDisk, { allowAuto: false, mergeLive: true, live }));
  }

  if (autoExpired && consumeExpiryNotice && scope === "thread" && tid && (await pathExists(paths.modePath))) {
    try {
      await withFileLock(paths.modePath, async () => {
        const latestRaw = await readStoreForRead(paths.modePath);
        if (
          latestRaw &&
          latestRaw.version === 2 &&
          latestRaw.threads &&
          typeof latestRaw.threads === "object" &&
          Object.hasOwn(latestRaw.threads, tid)
        ) {
          const { state: latestEntry, autoExpired: stillExpired } = normalizeEntry(latestRaw.threads[tid], {
            allowAuto: true,
            mergeLive: true,
            live,
          });
          if (stillExpired) {
            latestEntry.updatedAt = isoNowSeconds();
            latestEntry.updatedBy = "auto_ttl_expired";
            latestRaw.threads[tid] = compactEntryForDisk(latestEntry);
            await atomicWriteJson(paths.modePath, latestRaw);
          }
          state = latestEntry;
        }
      });
    } catch {
      // ignore transient lock failure on best-effort downgrade persistence
    }
  }

  return {
    ...state,
    scope,
    threadId: tid,
    hasThreadOverride: scope === "thread",
  };
}

export async function updateModeState(
  {
    threadId = null,
    routingMode = null,
    dispatchPolicy = null,
    panelSize = null,
    priority = null,
    modelRanking = null,
    singleModelRanking = null,
    multiModelRanking = null,
    updatedBy = "t3x",
    autoTtlSeconds = DEFAULT_AUTO_TTL_SECONDS,
  } = {},
  { paths = getPaths() } = {},
) {
  if (routingMode != null && !VALID_ROUTING_MODES.includes(routingMode)) {
    throw new ValueError(`Invalid routingMode '${routingMode}'. Expected one of ${VALID_ROUTING_MODES.join(", ")}.`);
  }
  if (dispatchPolicy != null && !VALID_DISPATCH_POLICIES.includes(dispatchPolicy)) {
    throw new ValueError(`Invalid dispatchPolicy '${dispatchPolicy}'. Expected one of ${VALID_DISPATCH_POLICIES.join(", ")}.`);
  }
  if (priority != null && !VALID_PRIORITIES.includes(priority)) {
    throw new ValueError(`Invalid priority '${priority}'. Expected one of ${VALID_PRIORITIES.join(", ")}.`);
  }

  const tid = cleanThreadId(threadId);
  const live = await loadLiveModelsSnapshot(paths);
  let globalAutoBlocked = false;

  return await withFileLock(paths.modePath, async () => {
    const store = await readStoreShellForWrite(paths.modePath, live);
    const baseEntry = tid ? store.threads[tid] || { ...store.globalDefault } : { ...store.globalDefault };
    const scope = tid ? "thread" : "global_default";

    const { state: current } = normalizeEntry(baseEntry, { allowAuto: Boolean(tid), mergeLive: true, live });
    delete current.autoExpired;

    if (routingMode != null) current.routingMode = routingMode;
    if (dispatchPolicy != null) {
      if (!tid && dispatchPolicy === "auto") {
        current.dispatchPolicy = "confirm";
        globalAutoBlocked = true;
      } else {
        current.dispatchPolicy = dispatchPolicy;
      }
    }
    if (priority != null) current.priority = priority;
    if (panelSize != null) {
      const parsed = Number.parseInt(panelSize, 10);
      if (Number.isFinite(parsed)) current.panelSize = Math.max(2, Math.min(5, parsed));
    }

    if (singleModelRanking != null) {
      current.singleModelRanking = normalizeModelRanking(singleModelRanking, { mergeLive: false, kind: "single", live });
    }
    if (multiModelRanking != null) {
      current.multiModelRanking = normalizeModelRanking(multiModelRanking, { mergeLive: false, kind: "multi", live });
    }
    if (modelRanking != null) {
      if (current.routingMode === "single") {
        if (singleModelRanking == null) {
          current.singleModelRanking = normalizeModelRanking(modelRanking, { mergeLive: false, kind: "single", live });
        }
      } else if (current.routingMode === "off" || current.routingMode === "smart") {
        if (singleModelRanking == null) {
          current.singleModelRanking = normalizeModelRanking(modelRanking, { mergeLive: false, kind: "single", live });
        }
        if (multiModelRanking == null) {
          current.multiModelRanking = normalizeModelRanking(modelRanking, { mergeLive: false, kind: "multi", live });
        }
      } else if (multiModelRanking == null) {
        current.multiModelRanking = normalizeModelRanking(modelRanking, { mergeLive: false, kind: "multi", live });
      }
    }

    current.modelRanking = current.routingMode === "single" ? current.singleModelRanking : current.multiModelRanking;

    if (current.routingMode === "off" || !tid) {
      current.dispatchPolicy = "confirm";
      current.autoExpiresAt = null;
    } else if (current.dispatchPolicy === "auto") {
      if (dispatchPolicy === "auto" || !current.autoExpiresAt) {
        const ttl = Math.max(60, Number.parseInt(autoTtlSeconds, 10) || DEFAULT_AUTO_TTL_SECONDS);
        current.autoExpiresAt = isoNowSeconds(ttl);
      }
    } else {
      current.autoExpiresAt = null;
    }

    current.updatedAt = isoNowSeconds();
    current.updatedBy = String(updatedBy || "t3x");

    const compactEntry = compactEntryForDisk(current);
    if (tid) {
      store.threads[tid] = compactEntry;
      store.threads = pruneThreads(store.threads);
    } else {
      store.globalDefault = compactEntry;
    }

    await atomicWriteJson(paths.modePath, store);
    const result = {
      ...current,
      scope,
      threadId: tid,
      hasThreadOverride: scope === "thread",
    };
    if (globalAutoBlocked) {
      result.globalAutoBlocked = true;
      result.warning = GLOBAL_AUTO_BLOCKED_MSG;
    }
    return result;
  });
}

export async function clearThreadMode(threadId, { paths = getPaths() } = {}) {
  const tid = cleanThreadId(threadId);
  if (!tid) throw new ValueError("thread_id is required to clear a thread override.");
  const live = await loadLiveModelsSnapshot(paths);

  return await withFileLock(paths.modePath, async () => {
    const store = await readStoreShellForWrite(paths.modePath, live);
    const existed = Object.hasOwn(store.threads, tid);
    delete store.threads[tid];
    await atomicWriteJson(paths.modePath, store);
    const { state: globalNorm } = normalizeEntry(store.globalDefault, { allowAuto: false, mergeLive: true, live });
    delete globalNorm.autoExpired;
    return {
      ...globalNorm,
      scope: "global_default",
      threadId: tid,
      hasThreadOverride: false,
      clearedOverride: existed,
    };
  });
}

export function getUiMeta(paths = getPaths()) {
  return {
    version: PACKAGE_VERSION,
    validModes: [...VALID_ROUTING_MODES],
    validPolicies: [...VALID_DISPATCH_POLICIES],
    validPriorities: [...VALID_PRIORITIES],
    defaultPriority: DEFAULT_PRIORITY,
    defaultSingleOrder: [...DEFAULT_SINGLE_ENABLED_ORDER],
    defaultMultiOrder: [...DEFAULT_MULTI_ENABLED_ORDER],
    panelSizeRange: [2, 5],
    statePath: path.resolve(paths.modePath),
  };
}

export async function handleModeApiRequest(data, { defaultUpdatedBy = "api", paths = getPaths() } = {}) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new ValueError("Payload must be a JSON object");
  }
  const action =
    data.action != null
      ? String(data.action).trim().toLowerCase()
      : data.resetToDefault
        ? "reset"
        : "set";

  const tid = data.threadId;
  if (action === "health") {
    return { ok: true, app: "model-advisor", version: PACKAGE_VERSION, statePath: path.resolve(paths.modePath) };
  }
  if (action === "meta") {
    return getUiMeta(paths);
  }
  if (action === "get") {
    const state = await loadModeState(tid, { consumeExpiryNotice: false, paths });
    return { ...state, uiMeta: getUiMeta(paths) };
  }
  if (action === "reset") {
    if (!tid) throw new ValueError("threadId is required when resetToDefault is true");
    return { ...(await clearThreadMode(String(tid), { paths })), uiMeta: getUiMeta(paths) };
  }
  if (action === "set") {
    const modelRanking = "modelRanking" in data ? data.modelRanking : data.modelOrder;
    const updated = await updateModeState(
      {
        threadId: tid,
        routingMode: data.routingMode,
        dispatchPolicy: data.dispatchPolicy,
        panelSize: data.panelSize,
        priority: data.priority,
        modelRanking,
        singleModelRanking: data.singleModelRanking,
        multiModelRanking: data.multiModelRanking,
        updatedBy: String(data.updatedBy || defaultUpdatedBy),
      },
      { paths },
    );
    return { ...updated, uiMeta: getUiMeta(paths) };
  }
  throw new ValueError(`Unsupported api action: ${action}`);
}

function formatRankItem(item) {
  const mid = String(item?.id || "");
  const pname = String(item?.providerName || "");
  const effort = String(item?.effort || "auto");
  const extras = [pname, effort !== "auto" ? `effort=${effort}` : ""].filter(Boolean);
  return extras.length > 0 ? `${mid}(${extras.join(", ")})` : mid;
}

function enabledWhitelistStr(items) {
  const enabled = (items || []).filter((x) => (x?.enabled !== undefined ? Boolean(x.enabled) : true) && !x?.stale);
  return { enabled, formatted: enabled.map(formatRankItem).join(" > ") };
}

export function buildAgentDirective(state, live = []) {
  const mode = state.routingMode;
  const policy = state.dispatchPolicy;
  const size = state.panelSize;
  const priority = state.priority;

  const singleRank = normalizeModelRanking(state.singleModelRanking, { kind: "single", live });
  const multiRank = normalizeModelRanking(state.multiModelRanking, { kind: "multi", live });
  const { enabled: singleEnabled, formatted: singleStr } = enabledWhitelistStr(singleRank);
  const { enabled: multiEnabled, formatted: multiStr } = enabledWhitelistStr(multiRank);

  const scopeNote =
    state.scope === "thread" && state.threadId ? `（当前线程独立配置：${state.threadId}）` : "（继承全局默认配置）";
  const expiredNote = state.autoExpired ? "（提示：此前开启的自动派发已到期自动回退为「先确认再派发」。）" : "";

  if (mode === "off") {
    return `当前路由模式为「普通对话（关闭）」${scopeNote}，直接按正常对话回答用户即可，无需触发模型路由或并发会诊。`;
  }

  if (mode === "smart") {
    if (singleEnabled.length === 0 && multiEnabled.length === 0) {
      return `当前路由模式为「智能托管」${scopeNote}，但单/多模型白名单均为空；请提醒用户在控制台至少开启 1 个模型。`;
    }
    const priorityRule = {
      speed: "当前偏好为「速度优先」：封顶至 single（绝不展开多模型并发），优先轻量模型与 low 思考深度。",
      quality: "当前偏好为「极致质量」：重要代码改动优先升档至两阶段 maker_checker，复杂架构/评审优先升档至多模型并发并选用 high 思考深度。",
      balanced: "当前偏好为「均衡」：按任务真实复杂度自然分流，不盲目过度派发。",
    }[priority];
    const execRule =
      policy === "auto"
        ? "判定后先用一句 `[智能托管判定] ...` 交代所选模式与模型理由，随后无需二次确认直接执行（若走 maker_checker 仍须严格两阶段顺序执行，严禁并发；所有子任务附防递归约束）"
        : "判定后先用一句 `[智能托管判定] ...` 展示拟采用的模式、模型、思考深度与理由；若需委托子模型，待用户确认后再派发（判定直接回答则无需确认）";
    return (
      `当前路由模式为「智能托管（自动判定模式）· ${POLICY_LABELS_ZH[policy]}」${scopeNote}` +
      `（多模型个数上限：${size}，偏好：${PRIORITY_LABELS_ZH[priority]}）。${expiredNote}` +
      `${priorityRule}` +
      `单模型白名单（仅限从中选取）：${singleStr || "无"}；` +
      `多模型白名单（仅限从中选取）：${multiStr || "无"}。` +
      "请从 orchestrator_capabilities（每线程仅查一次，严格过滤 canRunChildTask=true）结合用户偏好，按以下硬边界分流：" +
      "1) 简单问答、单行/小改动或当前窗口模型本身最对口 → 直接回答不派发；" +
      "2) 单一明确目标且其他渠道有明显更对口专家 → single（从单模型白名单按顺位选型）；" +
      "3) 涉及多文件修改、核心功能实现或高风险重构 → maker_checker（严格两阶段顺序，从多模型白名单按顺位取主做+异家族复核）；" +
      `4) 代码/设计评审 → perspectives（分工审查），架构选型/开放性决策权衡 → council（独立盲答），均从多模型白名单按顺位选取最多 ${size} 个跨家族模型。` +
      `${execRule}。`
    );
  }

  if (mode === "single") {
    if (singleEnabled.length === 0) {
      return `当前路由模式为「单模型优选」${scopeNote}，但单模型白名单所有候选均已关闭；请提醒用户在控制台至少开启 1 个模型。`;
    }
    const action =
      policy === "auto"
        ? "直接按排名第 1 的最佳可执行模型调用 delegate_task 执行并汇报结果（子任务须附防递归约束）"
        : "先向用户展示按适配度与顺位排出的候选推荐（含建议思考深度与理由），待用户确认后再调用 delegate_task";
    return (
      `当前路由模式为「单模型优选 · ${POLICY_LABELS_ZH[policy]}」${scopeNote}` +
      `（偏好：${PRIORITY_LABELS_ZH[priority]}；仅限从以下已开启白名单选取：${singleStr}）。${expiredNote}` +
      "请从 orchestrator_capabilities（每线程仅查一次）中严格筛选 canRunChildTask=true 且在白名单内的具体渠道与模型，" +
      `结合用户偏好选出最佳 1 个模型及配置思考深度，${action}。`
    );
  }

  if (multiEnabled.length === 0) {
    return `当前路由模式为「${MODE_LABELS_ZH[mode] || mode}」${scopeNote}，但多模型白名单所有候选均已关闭；请提醒用户在控制台至少开启 1 个模型。`;
  }

  if (mode === "maker_checker") {
    const action =
      policy === "auto"
        ? "无需二次确认，严格按【两阶段顺序执行】（严禁并发）：阶段 1 仅派发 Maker 并等待完成；阶段 2 将 Maker 的实际产出填入 Checker 提示词再派发复核（Maker 失败则中止复核并如实报告），最后汇总"
        : "先向用户展示两阶段顺序执行清单（Maker 与异家族 Checker 模型、思考深度及隔离方式），待确认后再按阶段 1 → 阶段 2 顺序派发";
    return (
      `当前路由模式为「主做 + 异模型复核 · ${POLICY_LABELS_ZH[policy]}」${scopeNote}` +
      `（固定 2 阶段 2 模型，偏好：${PRIORITY_LABELS_ZH[priority]}；仅限从以下已开启白名单选取：${multiStr}）。${expiredNote}` +
      "请从 orchestrator_capabilities 中严格筛选 canRunChildTask=true 且在白名单内的渠道，按顺位挑出 Maker 与不同家族的 Checker" +
      `（若仅剩单一家族/单模型须明确告知降级），${action}；两个子任务均须附防递归约束。`
    );
  }

  const modeName = MODE_LABELS_ZH[mode] || mode;
  const roleHint =
    mode === "perspectives"
      ? "按互补视角分工（如架构边界 / 工程风险与性能 / 反方极简挑刺）"
      : "各自独立盲答同一问题（互不可见）";
  const action =
    policy === "auto"
      ? "无需二次确认，直接并发异步发起 delegate_task，完成后按「核心共识 / 关键分歧 / 最终综合建议 / 各模型独特贡献」汇总回复"
      : "先向用户展示按顺位拟派发的模型清单、角色分工、思考深度与隔离方式，待确认后再并发发起 delegate_task 并按共识/分歧/最终建议汇总";
  return (
    `当前路由模式为「${modeName} · ${POLICY_LABELS_ZH[policy]}」${scopeNote}` +
    `（并发个数：${size}，偏好：${PRIORITY_LABELS_ZH[priority]}；仅限从以下已开启白名单选取：${multiStr}）。${expiredNote}` +
    `请从 orchestrator_capabilities 中严格筛选 canRunChildTask=true 且在白名单内的渠道，按顺位优先跨家族选取 ${size} 个模型，` +
    `${roleHint}（所有子任务均须附防递归约束；纯代码修改任务默认不并行开多分支除非用户明确要求），${action}。`
  );
}

function compactEnabledModels(items) {
  const result = [];
  for (const x of items || []) {
    if ((x?.enabled !== undefined && !x.enabled) || x?.stale) continue;
    const entry = { id: x.id, effort: x.effort || "auto" };
    if (x.providerInstanceId) entry.providerInstanceId = x.providerInstanceId;
    if (x.providerName) entry.providerName = x.providerName;
    if (x.optionId) entry.optionId = x.optionId;
    result.push(entry);
  }
  return result;
}

function slimModeResponse(state, live = []) {
  const mode = state.routingMode;
  const singleEnabled = compactEnabledModels(state.singleModelRanking);
  const multiEnabled = compactEnabledModels(state.multiModelRanking);
  const payload = {
    routingMode: mode,
    routingModeLabel: MODE_LABELS_ZH[mode] || mode,
    dispatchPolicy: state.dispatchPolicy,
    dispatchPolicyLabel: POLICY_LABELS_ZH[state.dispatchPolicy] || state.dispatchPolicy,
    panelSize: state.panelSize,
    priority: state.priority,
    priorityLabel: PRIORITY_LABELS_ZH[state.priority] || state.priority,
    scope: state.scope,
    threadId: state.threadId ?? null,
    hasThreadOverride: Boolean(state.hasThreadOverride),
    autoExpiresAt: state.autoExpiresAt ?? null,
    updatedAt: state.updatedAt,
    updatedBy: state.updatedBy,
    directive: buildAgentDirective(state, live),
  };
  if (state.autoExpired) payload.autoExpired = true;
  if (state.globalAutoBlocked) {
    payload.globalAutoBlocked = true;
    payload.warning = state.warning;
  }
  if ("clearedOverride" in state) payload.clearedOverride = state.clearedOverride;

  if (mode === "off") {
    payload.activeModels = [];
  } else if (mode === "single") {
    payload.activeModels = singleEnabled;
  } else if (mode === "smart") {
    payload.activeSingleModels = singleEnabled;
    payload.activeMultiModels = multiEnabled;
    payload.activeModels = multiEnabled;
  } else {
    payload.activeModels = multiEnabled;
  }
  return payload;
}

// ============================================================================
// Pure-Node Personal Preferences Store (Parity with preferences.py)
// ============================================================================

function normalizePrefs(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { version: 2, rules: {} };
  if (raw.version === 2 && raw.rules && typeof raw.rules === "object" && !Array.isArray(raw.rules)) {
    const rules = {};
    for (const [k, v] of Object.entries(raw.rules)) {
      if (String(k).trim() && String(v).trim()) rules[String(k)] = String(v);
    }
    return { version: 2, rules };
  }
  const rules = {};
  for (const [taskKey, modelId] of Object.entries(raw.task_preferences || {})) {
    if (taskKey && modelId) rules[`task:${taskKey}`] = `任务类型 ${taskKey} 优先使用 ${modelId}`;
  }
  for (const [modelId, note] of Object.entries(raw.model_notes || {})) {
    if (modelId && note) rules[`model:${modelId}`] = `${modelId}: ${note}`;
  }
  return { version: 2, rules };
}

async function readPrefsForWrite(prefsPath) {
  if (!(await pathExists(prefsPath))) return { version: 2, rules: {} };
  const rawText = await fs.readFile(prefsPath, "utf8");
  try {
    return normalizePrefs(JSON.parse(rawText));
  } catch {
    await backupCorruptFile(prefsPath);
    return { version: 2, rules: {} };
  }
}

export async function loadPreferences(paths = getPaths()) {
  const data = await readJsonQuiet(paths.prefsPath);
  return data ? normalizePrefs(data).rules : {};
}

export async function setPreference(key, rule, paths = getPaths()) {
  const cleanKey = String(key || "").trim();
  const cleanRule = String(rule || "").trim();
  if (!cleanKey || !cleanRule) throw new ValueError("Both `key` and `rule` must be non-empty strings.");
  return await withFileLock(paths.prefsPath, async () => {
    const existing = await readPrefsForWrite(paths.prefsPath);
    existing.rules[cleanKey] = cleanRule;
    existing.updatedAt = isoNowSeconds();
    await atomicWriteJson(paths.prefsPath, existing);
    return { saved: true, key: cleanKey, rule: cleanRule, rules: existing.rules, path: paths.prefsPath };
  });
}

export async function removePreference(key, paths = getPaths()) {
  const cleanKey = String(key || "").trim();
  return await withFileLock(paths.prefsPath, async () => {
    const existing = await readPrefsForWrite(paths.prefsPath);
    const removed = Object.hasOwn(existing.rules, cleanKey);
    delete existing.rules[cleanKey];
    existing.updatedAt = isoNowSeconds();
    await atomicWriteJson(paths.prefsPath, existing);
    return { removed, key: cleanKey, rules: existing.rules, path: paths.prefsPath };
  });
}

// ============================================================================
// Loopback HTTP Panel Client + Optional Python CLI Bridge (Back-Compat)
// ============================================================================

function loopbackRequest({ port, method, reqPath, headers = {}, body = null, timeoutMs = HTTP_TIMEOUT_MS }) {
  return new Promise((resolve, reject) => {
    let connected = false;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          ...headers,
        },
        timeout: timeoutMs,
      },
      (res) => {
        connected = true;
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode || 0, data: text ? JSON.parse(text) : {} });
          } catch {
            resolve({ status: res.statusCode || 0, data: { raw: text } });
          }
        });
      },
    );
    req.on("socket", (sock) => {
      sock.on("connect", () => {
        connected = true;
      });
    });
    req.on("timeout", () => {
      const err = new Error("Loopback panel timeout");
      err.code = "ETIMEDOUT";
      err.connected = connected;
      req.destroy(err);
    });
    req.on("error", (err) => {
      err.connected = connected;
      reject(err);
    });
    if (body !== null) req.write(body);
    req.end();
  });
}

async function getExpectedIdentity(paths) {
  const rt = await readJsonQuiet(paths.runtimeMetaPath);
  const statePath = paths.modeOverridePath || (typeof rt?.statePath === "string" ? rt.statePath.trim() : "");
  const version = typeof rt?.version === "string" ? rt.version.trim() : "";
  return { rt, statePath, version };
}

async function verifyHttpPanel(paths, { forceCheck = false } = {}) {
  const meta = await readJsonQuiet(paths.panelMetaPath);
  const port = Number(meta?.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    verifiedPanelCache = null;
    return null;
  }
  const expected = await getExpectedIdentity(paths);
  const targetStatePath = expected.statePath || path.resolve(paths.modePath);
  const now = Date.now();
  if (
    !forceCheck &&
    verifiedPanelCache &&
    verifiedPanelCache.port === port &&
    now - verifiedPanelCache.checkedAt < HEALTH_CACHE_MS &&
    (!targetStatePath || verifiedPanelCache.statePath === targetStatePath)
  ) {
    return verifiedPanelCache;
  }

  try {
    const res = await loopbackRequest({ port, method: "GET", reqPath: "/api/health", timeoutMs: 1200 });
    if (res.status !== 200 || !res.data?.ok || res.data?.app !== "model-advisor-panel") {
      verifiedPanelCache = null;
      return null;
    }
    const panelStatePath = typeof res.data.statePath === "string" ? res.data.statePath : "";
    const panelVersion = typeof res.data.version === "string" ? res.data.version : "";
    if (targetStatePath && panelStatePath && path.resolve(panelStatePath) !== path.resolve(targetStatePath)) {
      verifiedPanelCache = null;
      return null;
    }
    verifiedPanelCache = { port, statePath: panelStatePath, version: panelVersion, checkedAt: now };
    return verifiedPanelCache;
  } catch {
    verifiedPanelCache = null;
    return null;
  }
}

async function tryHttpPanel(action, payload = {}, paths = getPaths()) {
  const verified = await verifyHttpPanel(paths, { forceCheck: action === "health" });
  if (!verified) return null;
  const { port } = verified;

  if (action === "health") {
    return { ok: true, transport: "http", port, version: verified.version, statePath: verified.statePath };
  }

  if (action === "get") {
    try {
      const tid = typeof payload.threadId === "string" && payload.threadId.trim() ? payload.threadId.trim() : "";
      const reqPath = tid ? `/api/mode?threadId=${encodeURIComponent(tid)}` : "/api/mode";
      const res = await loopbackRequest({ port, method: "GET", reqPath });
      if (res.status === 200 && res.data && typeof res.data.routingMode === "string") {
        return { data: res.data, transport: "http", port };
      }
      if (res.status === 503) {
        throw new BackendRejectError(res.data?.error || "State file transiently unreadable (503)");
      }
      verifiedPanelCache = null;
      return null;
    } catch (err) {
      if (err?.isBackendRejection) throw err;
      verifiedPanelCache = null;
      return null;
    }
  }

  if (action === "set" || action === "reset") {
    const token = await readTextQuiet(paths.panelTokenPath);
    if (!token) return null;
    const bodyObj =
      action === "reset"
        ? { threadId: payload.threadId, resetToDefault: true, updatedBy: "t3x" }
        : { ...payload, action: "set", updatedBy: "t3x" };
    const bodyStr = JSON.stringify(bodyObj);
    try {
      const res = await loopbackRequest({
        port,
        method: "POST",
        reqPath: "/api/mode",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(bodyStr, "utf8")),
          "X-Panel-Token": token,
        },
        body: bodyStr,
      });
      if (res.status === 200 && res.data && typeof res.data.routingMode === "string") {
        return { data: res.data, transport: "http", port };
      }
      if (res.status === 403) {
        verifiedPanelCache = null;
        return null;
      }
      if (res.status >= 400 && res.status < 500) {
        throw new BackendRejectError(res.data?.error || `Panel rejected request (${res.status})`);
      }
      verifiedPanelCache = null;
      throw new AmbiguousWriteError(
        `回环面板返回异常状态 (${res.status})，写入结果不确定，请刷新确认当前配置后再试。`,
      );
    } catch (err) {
      if (err?.isBackendRejection || err?.isAmbiguousWrite) throw err;
      verifiedPanelCache = null;
      if (err?.connected) {
        throw new AmbiguousWriteError("写入回环面板超时，可能已落盘；为避免重复覆盖已停止重试，请刷新确认。");
      }
      return null;
    }
  }

  return null;
}

function runCommandJson(command, args, inputObj, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      {
        timeout: CLI_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          ...extraEnv,
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
        },
      },
      (err, stdout, stderr) => {
        if (err) {
          const isSpawnMiss = err.code === "ENOENT" || err.code === "EACCES" || err.code === "EINVAL";
          const msg = (stderr || err.message || "").trim();
          if (!isSpawnMiss && typeof err.code === "number") {
            reject(new BackendRejectError(msg || `Backend rejected request (exit ${err.code})`));
            return;
          }
          const wrapped = new Error(msg || `Failed to run ${command}`);
          wrapped.code = err.code;
          wrapped.isSpawnMiss = isSpawnMiss;
          reject(wrapped);
          return;
        }
        try {
          resolve(JSON.parse(stdout.trim()));
        } catch {
          reject(new BackendRejectError(`Invalid JSON from ${command}: ${stdout.slice(0, 160)}`));
        }
      },
    );
    child.stdin?.end(JSON.stringify(inputObj));
  });
}

async function runCustomCliApi(action, payload, customCliPath, paths = getPaths()) {
  const trimmed = typeof customCliPath === "string" ? customCliPath.trim() : "";
  if (!trimmed) return null;
  const isPythonBin = /^(?:python[\d.]*|py)(?:\.exe)?$/i.test(path.basename(trimmed));
  const args = isPythonBin ? ["-m", "model_advisor", "api"] : ["api"];
  const extraEnv = paths.modeOverridePath ? { MODEL_ADVISOR_MODE_PATH: paths.modeOverridePath } : {};
  const inputObj = { ...payload, action, updatedBy: "t3x" };
  const data = await runCommandJson(trimmed, args, inputObj, extraEnv);
  if (data?.readError) {
    throw new BackendRejectError("状态文件读取受阻，请稍后重试。");
  }
  return { data, transport: "cli", cli: trimmed };
}

// ============================================================================
// 1-Click Zero-Python Auto-Routing Setup (MCP + SKILL.md + AGENTS.md)
// ============================================================================

function getSelfFilePath() {
  try {
    return fileURLToPath(import.meta.url);
  } catch {
    return "";
  }
}

function buildBuiltinMcpTransport(mcpScriptPath) {
  const isElectron = Boolean((process.versions && process.versions.electron) || process.env.ELECTRON_RUN_AS_NODE);
  return {
    type: "stdio",
    command: process.execPath,
    args: [mcpScriptPath, "serve"],
    env: isElectron ? [{ name: "ELECTRON_RUN_AS_NODE", value: "1", sensitive: false }] : [],
  };
}

function classifyMcpEntry(entry, mcpScriptPath) {
  if (!entry || typeof entry !== "object") return "none";
  const tr = entry.transport;
  if (!tr || typeof tr !== "object") return "custom";
  if (tr.type === "stdio") {
    const args = Array.isArray(tr.args) ? tr.args.map(String) : [];
    const resolvedScript = path.resolve(mcpScriptPath);
    if (args.some((a) => a && path.resolve(a) === resolvedScript)) {
      return "builtin-node";
    }
    const cmdStr = `${tr.command || ""} ${args.join(" ")}`.toLowerCase();
    if (cmdStr.includes("model-advisor") || cmdStr.includes("model_advisor")) {
      return "python";
    }
  }
  return "custom";
}

async function resolveSkillTargets(home) {
  const targets = [
    path.join(home, ".gemini", "config", "skills", "model-advisor", "SKILL.md"),
    path.join(home, ".agents", "skills", "model-advisor", "SKILL.md"),
  ];
  if (await pathExists(path.join(home, ".claude"))) {
    targets.push(path.join(home, ".claude", "skills", "model-advisor", "SKILL.md"));
  }
  if (await pathExists(path.join(home, ".codex"))) {
    targets.push(path.join(home, ".codex", "skills", "model-advisor", "SKILL.md"));
  }
  return targets;
}

async function resolveAgentsTargets(home) {
  const targets = [path.join(home, ".t3", "AGENTS.md")];
  if (await pathExists(path.join(home, ".gemini"))) {
    targets.push(path.join(home, ".gemini", "AGENTS.md"));
  }
  if (await pathExists(path.join(home, ".codex"))) {
    targets.push(path.join(home, ".codex", "AGENTS.md"));
  }
  if (await pathExists(path.join(home, ".claude"))) {
    targets.push(path.join(home, ".claude", "CLAUDE.md"));
  }
  return targets;
}

function hasMarkedTriggerBlock(text) {
  return text.includes(AGENTS_MARKER_START) && text.includes(AGENTS_MARKER_END);
}

function hasLegacyTriggerBlock(text) {
  return text.includes("Model Advisor 自动路由触发器") || text.includes("get_routing_mode(thread_id=");
}

function upsertMarkedBlock(existingText, block) {
  if (hasMarkedTriggerBlock(existingText)) {
    const startIdx = existingText.indexOf(AGENTS_MARKER_START);
    const endIdx = existingText.indexOf(AGENTS_MARKER_END, startIdx);
    if (endIdx >= startIdx) {
      const before = existingText.slice(0, startIdx);
      const after = existingText.slice(endIdx + AGENTS_MARKER_END.length);
      return `${before}${block}${after}`;
    }
  }
  if (hasLegacyTriggerBlock(existingText)) {
    // Respect existing manually-pasted trigger block without duplicating it
    return null;
  }
  const trimmed = existingText.trimEnd();
  if (!trimmed) return `${block}\n`;
  return `${trimmed}\n\n${block}\n`;
}

function stripMarkedBlock(existingText) {
  if (!hasMarkedTriggerBlock(existingText)) return null;
  const startIdx = existingText.indexOf(AGENTS_MARKER_START);
  const endIdx = existingText.indexOf(AGENTS_MARKER_END, startIdx);
  if (endIdx < startIdx) return null;
  const before = existingText.slice(0, startIdx).replace(/\n+$/, "");
  const after = existingText.slice(endIdx + AGENTS_MARKER_END.length).replace(/^\n+/, "");
  if (!before && !after) return "";
  if (!before) return `${after}\n`;
  if (!after) return `${before}\n`;
  return `${before}\n\n${after}\n`;
}

async function syncBuiltinMcpScript(mcpScriptPath) {
  const selfPath = getSelfFilePath();
  if (!selfPath || !(await pathExists(selfPath))) {
    throw new Error("无法定位扩展后台脚本源文件，请重新安装 Model Advisor 扩展。");
  }
  const source = await fs.readFile(selfPath, "utf8");
  const current = (await pathExists(mcpScriptPath)) ? await fs.readFile(mcpScriptPath, "utf8").catch(() => "") : "";
  if (source !== current) {
    await atomicWriteText(mcpScriptPath, source, { mode: 0o755 });
  }
}

export async function getSetupStatus(t3xDataDir = "") {
  const paths = getPaths(t3xDataDir);
  const settings = await readJsonQuiet(paths.t3SettingsPath);
  const mcpEntry = settings?.mcpServers?.["model-advisor"] || null;
  const mcpKind = classifyMcpEntry(mcpEntry, paths.mcpScriptPath);
  const mcpEnabled = Boolean(mcpEntry && mcpEntry.enabled !== false);
  const mcpScriptExists = await pathExists(paths.mcpScriptPath);
  const mcpCommand = typeof mcpEntry?.transport?.command === "string" ? mcpEntry.transport.command : "";
  const mcpCommandExists =
    mcpKind !== "builtin-node" || !mcpCommand || !path.isAbsolute(mcpCommand) || (await pathExists(mcpCommand));

  const skillCandidates = await resolveSkillTargets(paths.home);
  const installedSkills = [];
  for (const p of skillCandidates) {
    if (await pathExists(p)) installedSkills.push(p);
  }

  const agentsCandidates = await resolveAgentsTargets(paths.home);
  const managedAgents = [];
  const manualAgents = [];
  for (const p of agentsCandidates) {
    const text = await readTextQuiet(p);
    if (!text) continue;
    if (hasMarkedTriggerBlock(text)) managedAgents.push(p);
    else if (hasLegacyTriggerBlock(text)) manualAgents.push(p);
  }

  const mcpReady = mcpKind !== "none" && mcpEnabled && (mcpKind !== "builtin-node" || (mcpScriptExists && mcpCommandExists));
  const rulesReady = managedAgents.length > 0 || manualAgents.length > 0;
  const skillReady = installedSkills.length > 0;

  return {
    ready: mcpReady && rulesReady,
    mcpReady,
    mcpKind,
    mcpEnabled,
    mcpScriptExists,
    mcpScriptPath: paths.mcpScriptPath,
    t3SettingsPath: paths.t3SettingsPath,
    skillReady,
    installedSkills,
    rulesReady,
    managedAgents,
    manualAgents,
    canRemoveManaged: mcpKind === "builtin-node" || managedAgents.length > 0 || (await pathExists(paths.setupMetaPath)),
  };
}

export async function setupAutoRouting({ t3xDataDir = "", overwriteExistingMcp = false } = {}) {
  const paths = getPaths(t3xDataDir);

  // 1. Materialize self-contained zero-Python MCP server script
  await syncBuiltinMcpScript(paths.mcpScriptPath);

  // 2. Register `model-advisor` MCP server in T3 Code settings.json safely
  await withFileLock(paths.t3SettingsPath, async () => {
    let settingsObj = {};
    const existed = await pathExists(paths.t3SettingsPath);
    if (existed) {
      const raw = await fs.readFile(paths.t3SettingsPath, "utf8");
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("settings.json 根节点不是 JSON 对象");
        }
        settingsObj = parsed;
      } catch (err) {
        throw new Error(`无法解析 T3 配置文件 ${paths.t3SettingsPath}：${err.message}`);
      }
    }

    const existingEntry = settingsObj.mcpServers?.["model-advisor"] || null;
    const existingKind = classifyMcpEntry(existingEntry, paths.mcpScriptPath);
    const shouldWriteMcp =
      existingKind === "none" || existingKind === "builtin-node" || Boolean(overwriteExistingMcp);

    if (shouldWriteMcp) {
      if (existed) {
        const backupPath = `${paths.t3SettingsPath}.bak-before-model-advisor`;
        if (!(await pathExists(backupPath))) {
          await fs.copyFile(paths.t3SettingsPath, backupPath).catch(() => {});
        }
      }
      const nextServers =
        settingsObj.mcpServers && typeof settingsObj.mcpServers === "object" && !Array.isArray(settingsObj.mcpServers)
          ? { ...settingsObj.mcpServers }
          : {};
      nextServers["model-advisor"] = {
        enabled: true,
        transport: buildBuiltinMcpTransport(paths.mcpScriptPath),
      };
      settingsObj.mcpServers = nextServers;
      await atomicWriteJson(paths.t3SettingsPath, settingsObj);
    }
  });

  // 3. Install global SKILL.md
  const skillTargets = await resolveSkillTargets(paths.home);
  const writtenSkills = [];
  for (const skillPath of skillTargets) {
    await atomicWriteText(skillPath, SKILL_MD_CONTENT);
    writtenSkills.push(skillPath);
  }

  // 4. Upsert marked routing trigger block into AGENTS.md / CLAUDE.md
  const agentsTargets = await resolveAgentsTargets(paths.home);
  const writtenAgents = [];
  for (const agentsPath of agentsTargets) {
    const current = (await pathExists(agentsPath)) ? await fs.readFile(agentsPath, "utf8") : "";
    const next = upsertMarkedBlock(current, AGENTS_TRIGGER_BLOCK);
    if (next !== null) {
      await atomicWriteText(agentsPath, next);
      writtenAgents.push(agentsPath);
    }
  }

  await atomicWriteJson(paths.setupMetaPath, {
    version: PACKAGE_VERSION,
    mcpScriptPath: paths.mcpScriptPath,
    t3SettingsPath: paths.t3SettingsPath,
    skillPaths: writtenSkills,
    agentsPaths: writtenAgents,
    updatedAt: isoNowSeconds(),
  });

  return await getSetupStatus(t3xDataDir);
}

export async function removeAutoRouting({ t3xDataDir = "", forceRemoveMcp = false } = {}) {
  const paths = getPaths(t3xDataDir);
  const meta = await readJsonQuiet(paths.setupMetaPath);

  // 1. Remove builtin MCP entry from T3 settings.json (leave Python/custom intact unless forced)
  if (await pathExists(paths.t3SettingsPath)) {
    await withFileLock(paths.t3SettingsPath, async () => {
      const raw = await fs.readFile(paths.t3SettingsPath, "utf8").catch(() => "");
      if (!raw) return;
      let settingsObj;
      try {
        settingsObj = JSON.parse(raw);
      } catch {
        return;
      }
      if (!settingsObj || typeof settingsObj !== "object" || !settingsObj.mcpServers?.["model-advisor"]) return;
      const kind = classifyMcpEntry(settingsObj.mcpServers["model-advisor"], paths.mcpScriptPath);
      if (kind === "builtin-node" || forceRemoveMcp) {
        delete settingsObj.mcpServers["model-advisor"];
        await atomicWriteJson(paths.t3SettingsPath, settingsObj);
      }
    });
  }

  // 2. Strip ONLY the marked Model Advisor block from AGENTS.md / CLAUDE.md
  const agentsSet = new Set([
    ...(Array.isArray(meta?.agentsPaths) ? meta.agentsPaths : []),
    ...(await resolveAgentsTargets(paths.home)),
  ]);
  for (const agentsPath of agentsSet) {
    if (!(await pathExists(agentsPath))) continue;
    const current = await fs.readFile(agentsPath, "utf8").catch(() => "");
    const stripped = stripMarkedBlock(current);
    if (stripped !== null) {
      await atomicWriteText(agentsPath, stripped);
    }
  }

  // 3. Remove installed SKILL.md files and empty model-advisor dirs
  const skillSet = new Set([
    ...(Array.isArray(meta?.skillPaths) ? meta.skillPaths : []),
    ...(await resolveSkillTargets(paths.home)),
  ]);
  for (const skillPath of skillSet) {
    if (await pathExists(skillPath)) {
      await fs.unlink(skillPath).catch(() => {});
      const dir = path.dirname(skillPath);
      if (path.basename(dir) === "model-advisor") {
        await fs.rmdir(dir).catch(() => {});
      }
    }
  }

  // 4. Clean up runtime MCP copy & setup manifest (keep user mode.json & preferences.json!)
  await fs.unlink(paths.mcpScriptPath).catch(() => {});
  await fs.unlink(paths.setupMetaPath).catch(() => {});

  return await getSetupStatus(t3xDataDir);
}

// ============================================================================
// Lightweight Built-in Node Loopback Preview Panel (for pure-Node MCP)
// ============================================================================

function timingSafeEqualStr(a, b) {
  const bufA = Buffer.from(String(a || ""), "utf8");
  const bufB = Buffer.from(String(b || ""), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAllowedLoopbackHost(hostHeader) {
  if (!hostHeader || typeof hostHeader !== "string") return false;
  try {
    const u = new URL(`http://${hostHeader.trim()}`);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
  } catch {
    return false;
  }
}

function isAllowedOrigin(originHeader, port) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader.trim());
    if (u.protocol !== "http:") return false;
    const hostOk = u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]";
    return hostOk && String(u.port || "80") === String(port);
  } catch {
    return false;
  }
}

function buildCompactPanelHtml(token) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Model Advisor 模式控制台</title>
<style>
  :root { color-scheme: dark light; --bg:#0f1117; --card:#171a22; --border:#2b3242; --fg:#eef2f8; --muted:#93a0b8; --pri:#3b82f6; }
  @media (prefers-color-scheme: light) { :root { --bg:#f6f8fb; --card:#ffffff; --border:#dde3ee; --fg:#0f172a; --muted:#64748b; --pri:#2563eb; } }
  body { margin:0; background:var(--bg); color:var(--fg); font:13px/1.5 system-ui,-apple-system,sans-serif; }
  .wrap { max-width:520px; margin:0 auto; padding:16px; display:flex; flex-direction:column; gap:12px; }
  .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:12px; display:flex; flex-direction:column; gap:10px; }
  .grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; }
  button { font:inherit; color:var(--fg); background:var(--card); border:1px solid var(--border); border-radius:8px; padding:7px 10px; cursor:pointer; text-align:left; }
  button.active { border-color:var(--pri); background:color-mix(in srgb,var(--pri) 16%,transparent); font-weight:600; }
  .row { display:flex; gap:6px; flex-wrap:wrap; align-items:center; justify-content:space-between; }
  .muted { color:var(--muted); font-size:12px; }
  .save { background:var(--pri); color:#fff; border-color:var(--pri); text-align:center; font-weight:600; }
</style>
</head>
<body>
<div class="wrap">
  <div class="row"><strong>Model Advisor 模式控制台</strong><span class="muted" id="scope-txt"></span></div>
  <div class="card">
    <div class="muted">路由模式</div>
    <div class="grid" id="modes"></div>
    <div class="row"><span class="muted">派发方式</span><div class="row" id="policies"></div></div>
    <div class="row"><span class="muted">调度偏好</span><div class="row" id="priorities"></div></div>
    <div class="row"><span class="muted">多模型个数</span><div class="row" id="sizes"></div></div>
    <div class="row">
      <span class="muted" id="msg">已连接内置 Node 引擎</span>
      <button class="save" id="save-btn">保存更改</button>
    </div>
  </div>
</div>
<script>
const TOKEN = ${JSON.stringify(token)};
const THREAD_ID = (new URLSearchParams(location.search).get("threadId") || "").trim();
const MODES = [["off","普通对话"],["smart","智能托管"],["single","单模型优选"],["council","多模型会诊"],["perspectives","多视角审查"],["maker_checker","主做+复核"]];
const POLICIES = [["confirm","先确认"],["auto","自动派发"]];
const PRIORITIES = [["balanced","均衡"],["quality","极致质量"],["speed","速度优先"]];
let st = { routingMode:"off", dispatchPolicy:"confirm", priority:"quality", panelSize:3 };
document.getElementById("scope-txt").textContent = THREAD_ID ? ("线程: " + THREAD_ID.slice(0, 12)) : "全局默认";
function render() {
  const mk = (elId, items, cur, onPick) => {
    const el = document.getElementById(elId); el.innerHTML = "";
    for (const [v, lbl] of items) {
      const b = document.createElement("button");
      b.textContent = lbl; if (String(cur) === String(v)) b.className = "active";
      if (elId === "policies" && v === "auto" && !THREAD_ID) b.disabled = true;
      b.onclick = () => { onPick(v); render(); };
      el.appendChild(b);
    }
  };
  mk("modes", MODES, st.routingMode, (v) => { st.routingMode = v; });
  mk("policies", POLICIES, st.dispatchPolicy, (v) => { st.dispatchPolicy = v; });
  mk("priorities", PRIORITIES, st.priority, (v) => { st.priority = v; });
  mk("sizes", [[2,"2"],[3,"3"],[4,"4"],[5,"5"]], st.panelSize, (v) => { st.panelSize = Number(v); });
}
async function load() {
  const q = THREAD_ID ? ("?threadId=" + encodeURIComponent(THREAD_ID)) : "";
  const r = await fetch("/api/mode" + q);
  if (r.ok) { st = await r.json(); render(); }
}
document.getElementById("save-btn").onclick = async () => {
  const r = await fetch("/api/mode", {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Panel-Token": TOKEN },
    body: JSON.stringify({ threadId: THREAD_ID || undefined, routingMode: st.routingMode, dispatchPolicy: st.dispatchPolicy, priority: st.priority, panelSize: st.panelSize }),
  });
  const d = await r.json();
  document.getElementById("msg").textContent = r.ok ? "已保存" : (d.error || "保存失败");
  if (r.ok) { st = d; render(); }
};
load();
</script>
</body>
</html>`;
}

async function loadOrCreatePanelToken(paths) {
  const existing = await readTextQuiet(paths.panelTokenPath);
  if (existing.length >= 24) return existing;
  const token = crypto.randomBytes(24).toString("base64url");
  await atomicWriteText(paths.panelTokenPath, `${token}\n`, { mode: 0o600 });
  return token;
}

async function ensureNodePanelRunning({ preferredPort = DEFAULT_PANEL_PORT, paths = getPaths() } = {}) {
  const existing = await verifyHttpPanel(paths, { forceCheck: true });
  if (existing) {
    return {
      port: existing.port,
      url: `http://127.0.0.1:${existing.port}`,
      version: existing.version || PACKAGE_VERSION,
      statePath: existing.statePath || path.resolve(paths.modePath),
      reused: true,
    };
  }
  if (localPanelServer) {
    return {
      port: localPanelServer.port,
      url: `http://127.0.0.1:${localPanelServer.port}`,
      version: PACKAGE_VERSION,
      statePath: path.resolve(paths.modePath),
      reused: true,
    };
  }

  const token = await loadOrCreatePanelToken(paths);
  const statePath = path.resolve(paths.modePath);
  let boundPort = 0;

  const server = http.createServer(async (req, res) => {
    try {
      if (!isAllowedLoopbackHost(req.headers.host)) {
        res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: "Forbidden host" }));
        return;
      }
      const reqUrl = new URL(req.url || "/", `http://127.0.0.1:${boundPort || 80}`);
      if (req.method === "GET" && reqUrl.pathname === "/api/health") {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify({ ok: true, app: "model-advisor-panel", version: PACKAGE_VERSION, statePath }));
        return;
      }
      if (req.method === "GET" && reqUrl.pathname === "/api/mode") {
        const tid = (reqUrl.searchParams.get("threadId") || "").trim() || null;
        const data = await handleModeApiRequest({ action: "get", threadId: tid }, { paths });
        res.writeHead(data.readError ? 503 : 200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(data));
        return;
      }
      if (req.method === "POST" && reqUrl.pathname === "/api/mode") {
        const ct = String(req.headers["content-type"] || "").toLowerCase();
        if (!ct.includes("application/json")) {
          res.writeHead(415, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Content-Type must be application/json" }));
          return;
        }
        if (!isAllowedOrigin(req.headers.origin, boundPort) || !timingSafeEqualStr(req.headers["x-panel-token"], token)) {
          res.writeHead(403, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ error: "Forbidden" }));
          return;
        }
        const chunks = [];
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > 256 * 1024) {
            res.writeHead(413, { "Content-Type": "application/json; charset=utf-8" });
            res.end(JSON.stringify({ error: "Payload too large" }));
            return;
          }
          chunks.push(chunk);
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const result = await handleModeApiRequest(body, { defaultUpdatedBy: "panel", paths });
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
        res.end(JSON.stringify(result));
        return;
      }
      if (req.method === "GET" && (reqUrl.pathname === "/" || reqUrl.pathname === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(buildCompactPanelHtml(token));
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: "Not found" }));
    } catch (err) {
      const status = err instanceof ValueError ? 400 : 500;
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: err?.message || String(err) }));
    }
  });

  const listenOn = (p) =>
    new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(p, "127.0.0.1", () => {
        server.off("error", reject);
        resolve(server.address().port);
      });
    });

  try {
    boundPort = await listenOn(preferredPort);
  } catch {
    boundPort = await listenOn(0);
  }

  localPanelServer = { server, port: boundPort, token, statePath };
  await atomicWriteJson(paths.panelMetaPath, {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    version: PACKAGE_VERSION,
    statePath,
    pid: process.pid,
    engine: "node",
  }).catch(() => {});

  return {
    port: boundPort,
    url: `http://127.0.0.1:${boundPort}`,
    version: PACKAGE_VERSION,
    statePath,
    reused: false,
  };
}

// ============================================================================
// Built-in Zero-Dependency MCP Stdio Server (JSON-RPC 2.0)
// ============================================================================

const MCP_TOOLS = [
  {
    name: "get_routing_mode",
    description:
      "读取指定线程（thread_id）的持久化模型调度模式、精简已开启模型白名单（activeModels）、多模型个数（panelSize）、" +
      "个人偏好规则及本轮执行指引（未单独设置时继承全局默认，继承态强制 confirm 以防子线程递归）。" +
      "请传入当前线程的 thread_id（优先来自 t3_thread_configure().threadId）。" +
      "可选传 capabilities_json 以同步最新可用模型快照。若当前是被委托的子智能体，传 is_subagent=true（或直接跳过），将强制返回 off。",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: ["string", "null"], description: "Current T3 thread ID" },
        is_subagent: { type: "boolean", default: false, description: "Set true if called from a delegated subagent" },
        capabilities_json: {
          type: ["string", "object", "null"],
          description: "Optional orchestrator_capabilities JSON to sync live models",
        },
      },
    },
  },
  {
    name: "set_routing_mode",
    description:
      "修改持久化路由模式、单/多模型白名单排序与思考深度、多模型个数（与原生胶囊和 Preview 面板实时双向同步）。" +
      "传入 thread_id 仅修改该线程；省略 thread_id 修改未覆盖线程的全局默认（全局默认仅允许 confirm）。" +
      "传 reset_to_default=true（配合 thread_id）可恢复继承全局默认。",
    inputSchema: {
      type: "object",
      properties: {
        routing_mode: { type: ["string", "null"], enum: [...VALID_ROUTING_MODES, null] },
        dispatch_policy: { type: ["string", "null"], enum: [...VALID_DISPATCH_POLICIES, null] },
        panel_size: { type: ["integer", "null"], minimum: 2, maximum: 5 },
        priority: { type: ["string", "null"], enum: [...VALID_PRIORITIES, null] },
        model_ranking: { type: ["array", "null"], items: {} },
        single_model_ranking: { type: ["array", "null"], items: {} },
        multi_model_ranking: { type: ["array", "null"], items: {} },
        thread_id: { type: ["string", "null"] },
        reset_to_default: { type: "boolean", default: false },
      },
    },
  },
  {
    name: "get_mode_panel_url",
    description:
      "按需启动（或复用）本地模型调度模式控制面板服务，返回绑定到指定 thread_id 的端口与路径。" +
      "建议传入 orchestrator_capabilities 的 JSON 到 capabilities_json 以同步最新可用具体模型。" +
      "随后调用 preview_open(target=previewOpenTarget, open=true) 展示给用户。",
    inputSchema: {
      type: "object",
      properties: {
        thread_id: { type: ["string", "null"] },
        port: { type: "integer", default: DEFAULT_PANEL_PORT },
        capabilities_json: { type: ["string", "object", "null"] },
      },
    },
  },
  {
    name: "manage_preferences",
    description:
      "管理用户的自然语言选模型个人偏好规则（持久化在 ~/.model-advisor/preferences.json，并在 get_routing_mode 时自动附带给智能体）。" +
      "action 可选：list / set（需 key 和 rule）/ remove（需 key）。",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "set", "remove"], default: "list" },
        key: { type: ["string", "null"] },
        rule: { type: ["string", "null"] },
      },
    },
  },
];

export async function callMcpTool(name, args = {}, paths = getPaths()) {
  const a = args && typeof args === "object" ? args : {};
  if (name === "get_routing_mode") {
    if (a.is_subagent) {
      return {
        routingMode: "off",
        dispatchPolicy: "confirm",
        panelSize: 3,
        priority: "quality",
        activeModels: [],
        scope: "subagent_suppressed",
        threadId: a.thread_id ?? null,
        routingModeLabel: MODE_LABELS_ZH.off,
        dispatchPolicyLabel: POLICY_LABELS_ZH.confirm,
        priorityLabel: PRIORITY_LABELS_ZH.quality,
        suppressedBySubagentGuard: true,
        preferences: {},
        directive: "当前为被委托的子智能体，已强制关闭自动路由（off）以防递归派发；请直接独立完成分配给你的任务。",
      };
    }
    let syncedCount = null;
    if (a.capabilities_json != null) {
      const synced = await syncLiveModels(a.capabilities_json, { source: "capabilities", paths });
      syncedCount = synced.models.length;
    }
    const live = await loadLiveModelsSnapshot(paths);
    const state = await loadModeState(a.thread_id ?? null, { consumeExpiryNotice: true, paths });
    const res = {
      ...slimModeResponse(state, live),
      preferences: await loadPreferences(paths),
      antiRecursionGuard: ANTI_RECURSION_GUARD,
    };
    if (syncedCount !== null) res.syncedLiveModels = syncedCount;
    return res;
  }

  if (name === "set_routing_mode") {
    let updated;
    if (a.reset_to_default) {
      if (!a.thread_id || !String(a.thread_id).trim()) {
        return { error: "reset_to_default=true 时必须提供 thread_id。" };
      }
      updated = await clearThreadMode(String(a.thread_id), { paths });
    } else {
      updated = await updateModeState(
        {
          threadId: a.thread_id ?? null,
          routingMode: a.routing_mode ?? null,
          dispatchPolicy: a.dispatch_policy ?? null,
          panelSize: a.panel_size ?? null,
          priority: a.priority ?? null,
          modelRanking: a.model_ranking ?? null,
          singleModelRanking: a.single_model_ranking ?? null,
          multiModelRanking: a.multi_model_ranking ?? null,
          updatedBy: "chat",
        },
        { paths },
      );
    }
    const live = await loadLiveModelsSnapshot(paths);
    return slimModeResponse(updated, live);
  }

  if (name === "get_mode_panel_url") {
    let syncedCount = null;
    if (a.capabilities_json != null) {
      const synced = await syncLiveModels(a.capabilities_json, { source: "capabilities", paths });
      syncedCount = synced.models.length;
    }
    const preferredPort = Number.isInteger(a.port) ? a.port : DEFAULT_PANEL_PORT;
    const info = await ensureNodePanelRunning({ preferredPort, paths });
    const live = await loadLiveModelsSnapshot(paths);
    const state = await loadModeState(a.thread_id ?? null, { consumeExpiryNotice: false, paths });
    const cleanedTid = a.thread_id ? String(a.thread_id).trim() : "";
    const reqPath = cleanedTid ? `/?threadId=${encodeURIComponent(cleanedTid)}` : "/";
    const target = { kind: "environment-port", port: info.port };
    if (cleanedTid) target.path = reqPath;
    return {
      ...info,
      url: `${info.url}${reqPath}`,
      threadId: cleanedTid || null,
      syncedLiveModels: syncedCount,
      currentMode: slimModeResponse(state, live),
      previewOpenTarget: target,
      nextStep: "请调用 preview_open(target=previewOpenTarget, open=true) 在 T3 Code Preview 面板中打开该线程专属的模式控制台。",
    };
  }

  if (name === "manage_preferences") {
    const action = String(a.action || "list");
    if (action === "list") return { rules: await loadPreferences(paths) };
    if (action === "set") {
      if (!a.key || !a.rule) return { saved: false, error: "action='set' 时必须同时提供 key 和 rule。" };
      return await setPreference(a.key, a.rule, paths);
    }
    if (action === "remove") {
      if (!a.key) return { removed: false, error: "action='remove' 时必须提供 key。" };
      return await removePreference(a.key, paths);
    }
    return { error: `不支持的 action '${action}'，可选：list / set / remove。` };
  }

  throw new ValueError(`Unknown tool: ${name}`);
}

function writeJsonRpc(msg) {
  process.stdout.write(`${JSON.stringify(msg)}\n`);
}

function runMcpStdioServer() {
  const paths = getPaths();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

  rl.on("line", async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req;
    try {
      req = JSON.parse(trimmed);
    } catch (err) {
      writeJsonRpc({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      return;
    }

    const id = req.id;
    const isNotification = id === undefined || id === null;
    const method = req.method;

    try {
      if (method === "initialize") {
        if (!isNotification) {
          writeJsonRpc({
            jsonrpc: "2.0",
            id,
            result: {
              protocolVersion: req.params?.protocolVersion || "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "model-advisor", version: PACKAGE_VERSION },
              instructions: SERVER_INSTRUCTIONS,
            },
          });
        }
        return;
      }
      if (method === "notifications/initialized" || method === "notifications/cancelled") {
        return;
      }
      if (method === "ping") {
        if (!isNotification) writeJsonRpc({ jsonrpc: "2.0", id, result: {} });
        return;
      }
      if (method === "tools/list") {
        if (!isNotification) writeJsonRpc({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
        return;
      }
      if (method === "resources/list") {
        if (!isNotification) writeJsonRpc({ jsonrpc: "2.0", id, result: { resources: [] } });
        return;
      }
      if (method === "prompts/list") {
        if (!isNotification) writeJsonRpc({ jsonrpc: "2.0", id, result: { prompts: [] } });
        return;
      }
      if (method === "tools/call") {
        const toolName = req.params?.name;
        const toolArgs = req.params?.arguments || {};
        try {
          const result = await callMcpTool(toolName, toolArgs, paths);
          if (!isNotification) {
            writeJsonRpc({
              jsonrpc: "2.0",
              id,
              result: {
                content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
                structuredContent: result,
              },
            });
          }
        } catch (toolErr) {
          if (!isNotification) {
            writeJsonRpc({
              jsonrpc: "2.0",
              id,
              result: {
                isError: true,
                content: [{ type: "text", text: toolErr?.message || String(toolErr) }],
              },
            });
          }
        }
        return;
      }
      if (!isNotification) {
        writeJsonRpc({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
      }
    } catch (err) {
      if (!isNotification) {
        writeJsonRpc({ jsonrpc: "2.0", id, error: { code: -32603, message: err?.message || String(err) } });
      }
    }
  });

  rl.on("close", () => {
    if (localPanelServer?.server) {
      try {
        localPanelServer.server.close();
      } catch {
        // ignore
      }
    }
    process.exit(0);
  });
}

async function runCliApiMode() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  const reqObj = raw ? JSON.parse(raw) : { action: "health" };
  const result = await handleModeApiRequest(reqObj, { defaultUpdatedBy: "t3x", paths: getPaths() });
  process.stdout.write(`${JSON.stringify(result)}\n`);
}

// ============================================================================
// T3 Code Extension Background Entry (`activate`)
// ============================================================================

export function activate(t3x) {
  const t3xDataDir = typeof t3x?.dataDir === "string" ? t3x.dataDir : "";
  const paths = getPaths(t3xDataDir);

  // If the user previously enabled built-in auto-routing, keep ~/.model-advisor/mcp-server.mjs
  // automatically updated on extension upgrades (NEVER modifies settings.json / AGENTS.md silently).
  pathExists(paths.mcpScriptPath)
    .then((exists) => (exists ? syncBuiltinMcpScript(paths.mcpScriptPath) : null))
    .catch(() => {});

  const resolveState = async (action, payload, cliPath) => {
    const curPaths = getPaths(t3xDataDir);
    const trimmedCli = typeof cliPath === "string" ? cliPath.trim() : "";

    // 1. If user explicitly provided a custom CLI/Python path, honor it first
    if (trimmedCli) {
      return await runCustomCliApi(action, payload, trimmedCli, curPaths);
    }

    // 2. If a verified loopback panel_server is already running, proxy to it (~2ms)
    const httpRes = await tryHttpPanel(action, payload, curPaths);
    if (httpRes) return httpRes;

    // 3. Built-in pure-Node Mode Store (zero Python/uv dependencies, out-of-the-box!)
    const data = await handleModeApiRequest({ ...payload, action, updatedBy: "t3x" }, { defaultUpdatedBy: "t3x", paths: curPaths });
    if (data?.readError) {
      throw new BackendRejectError("状态文件读取受阻，请稍后重试。");
    }
    return { data, transport: "builtin", version: PACKAGE_VERSION };
  };

  t3x.handle("status", async (req = {}) => {
    const curPaths = getPaths(t3xDataDir);
    const cliPath = typeof req?.cliPath === "string" ? req.cliPath.trim() : "";
    const liveModels = await loadLiveModelsSnapshot(curPaths);
    const setup = await getSetupStatus(t3xDataDir);

    if (cliPath) {
      try {
        const cliRes = await runCustomCliApi("health", {}, cliPath, curPaths);
        return {
          ok: Boolean(cliRes?.data?.ok),
          transport: "cli",
          cli: cliRes?.cli || cliPath,
          version: cliRes?.data?.version || "",
          statePath: cliRes?.data?.statePath || path.resolve(curPaths.modePath),
          liveModelsCount: liveModels.length,
          setup,
        };
      } catch (err) {
        return {
          ok: false,
          transport: "cli",
          cli: cliPath,
          error: err?.message || String(err),
          liveModelsCount: liveModels.length,
          setup,
        };
      }
    }

    const httpHealth = await tryHttpPanel("health", {}, curPaths);
    if (httpHealth) {
      return { ...httpHealth, liveModelsCount: liveModels.length, setup };
    }

    return {
      ok: true,
      transport: "builtin",
      version: PACKAGE_VERSION,
      statePath: path.resolve(curPaths.modePath),
      liveModelsCount: liveModels.length,
      setup,
    };
  });

  t3x.handle("getMode", async (req = {}) => {
    const threadId = typeof req?.threadId === "string" ? req.threadId.trim() : "";
    const cliPath = typeof req?.cliPath === "string" ? req.cliPath : "";
    return await resolveState("get", { threadId }, cliPath);
  });

  t3x.handle("setMode", async (req = {}) => {
    const payload = req?.payload && typeof req.payload === "object" ? req.payload : {};
    const cliPath = typeof req?.cliPath === "string" ? req.cliPath : "";
    const action = payload.resetToDefault ? "reset" : "set";
    return await resolveState(action, payload, cliPath);
  });

  t3x.handle("syncProviders", async (req = {}) => {
    const curPaths = getPaths(t3xDataDir);
    const providers = Array.isArray(req?.providers) ? req.providers : [];
    const { models, changed } = await syncLiveModels({ providers }, { source: "ui", paths: curPaths });
    return { synced: models.length, changed };
  });

  t3x.handle("setupStatus", async () => {
    return await getSetupStatus(t3xDataDir);
  });

  t3x.handle("setupAutoRouting", async (req = {}) => {
    return await setupAutoRouting({
      t3xDataDir,
      overwriteExistingMcp: Boolean(req?.overwriteExistingMcp),
    });
  });

  t3x.handle("removeAutoRouting", async (req = {}) => {
    return await removeAutoRouting({
      t3xDataDir,
      forceRemoveMcp: Boolean(req?.forceRemoveMcp),
    });
  });
}

// ============================================================================
// Direct CLI Dispatch (`serve` for MCP stdio, `api` for JSON bridge)
// ============================================================================

function isDirectMain() {
  try {
    if (!process.argv[1]) return false;
    const selfPath = fsSync.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fsSync.realpathSync(path.resolve(process.argv[1]));
    return selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectMain()) {
  const sub = (process.argv[2] || "").trim().toLowerCase();
  if (sub === "serve") {
    runMcpStdioServer();
  } else if (sub === "api") {
    runCliApiMode().catch((err) => {
      process.stderr.write(`${err?.message || String(err)}\n`);
      process.exit(1);
    });
  }
}

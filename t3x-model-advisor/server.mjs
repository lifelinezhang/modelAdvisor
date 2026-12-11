// T3 Code Extension background bridge for Model Advisor v0.2.5 (Scheme B: thin proxy, NEVER raw-writes mode.json).
// Strategy:
//   1. Verify target identity (/api/health: app + statePath + version) BEFORE trusting panel port or sending X-Panel-Token.
//   2. Fast path (~2ms): loopback HTTP to verified Model Advisor panel_server (127.0.0.1:<port>).
//   3. Fallback: invoke Python `model_advisor api` via execFile (lazy-imported, <100ms, reuses Python file_lock + atomic_write_json).
//   4. Strict error handling: NEVER swallow 4xx/validation errors and NEVER replay ambiguous write timeouts across transports.

import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const HTTP_TIMEOUT_MS = 4500; // > Python file_lock timeout (3000ms)
const HEALTH_CACHE_MS = 5000;
const CLI_TIMEOUT_MS = 15000;

let verifiedPanelCache = null; // { port, statePath, version, checkedAt }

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

function getPaths() {
  const metaOverride = (process.env.MODEL_ADVISOR_PANEL_META_PATH || "").trim();
  const panelMetaPath = metaOverride ? path.resolve(metaOverride) : path.join(os.homedir(), ".model-advisor", "panel.json");
  const baseDir = path.dirname(panelMetaPath);
  const modeOverride = (process.env.MODEL_ADVISOR_MODE_PATH || "").trim();
  return {
    panelMetaPath,
    panelTokenPath: path.join(baseDir, "panel.token"),
    runtimeMetaPath: path.join(baseDir, "runtime.json"),
    modeOverridePath: modeOverride ? path.resolve(modeOverride) : "",
  };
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
    if (body !== null) {
      req.write(body);
    }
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
  const now = Date.now();
  if (
    !forceCheck &&
    verifiedPanelCache &&
    verifiedPanelCache.port === port &&
    now - verifiedPanelCache.checkedAt < HEALTH_CACHE_MS &&
    (!expected.statePath || verifiedPanelCache.statePath === expected.statePath) &&
    (!expected.version || verifiedPanelCache.version === expected.version)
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
    if (expected.statePath && panelStatePath && panelStatePath !== expected.statePath) {
      verifiedPanelCache = null;
      return null;
    }
    if (expected.version && panelVersion && panelVersion !== expected.version) {
      verifiedPanelCache = null;
      return null;
    }
    verifiedPanelCache = {
      port,
      statePath: panelStatePath,
      version: panelVersion,
      checkedAt: now,
    };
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
        // Token rotated or stale: invalidate cache and allow CLI fallback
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
      // Only fall back to CLI if we never even connected (e.g. ECONNREFUSED); if connected & timed out, never replay write!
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

async function resolveCliCandidates(customCliPath, paths) {
  const candidates = [];
  const trimmed = typeof customCliPath === "string" ? customCliPath.trim() : "";
  const isPythonBin = (p) => /^(?:python[\d.]*|py)(?:\.exe)?$/i.test(path.basename(p));

  if (trimmed) {
    candidates.push(isPythonBin(trimmed) ? { cmd: trimmed, args: ["-m", "model_advisor", "api"] } : { cmd: trimmed, args: ["api"] });
  }
  const { rt, statePath } = await getExpectedIdentity(paths);
  if (typeof rt?.python === "string" && rt.python.trim()) {
    candidates.push({ cmd: rt.python.trim(), args: ["-m", "model_advisor", "api"] });
  }
  candidates.push({ cmd: "model-advisor", args: ["api"] });
  const extraEnv = statePath ? { MODEL_ADVISOR_MODE_PATH: statePath } : {};
  return { candidates, extraEnv };
}

async function runViaPythonApi(action, payload, customCliPath, paths = getPaths()) {
  const { candidates, extraEnv } = await resolveCliCandidates(customCliPath, paths);
  // Put `action` AFTER `...payload` so payload.action can never override the intended action
  const inputObj = { ...payload, action, updatedBy: "t3x" };
  let lastErr = null;
  for (const c of candidates) {
    try {
      const data = await runCommandJson(c.cmd, c.args, inputObj, extraEnv);
      if (data?.readError) {
        throw new BackendRejectError("状态文件读取受阻，请稍后重试。");
      }
      return { data, transport: "cli", cli: c.cmd };
    } catch (err) {
      if (err?.isBackendRejection) throw err;
      lastErr = err;
      if (!err?.isSpawnMiss) break;
    }
  }
  throw new Error(
    `无法连接 Model Advisor 后端（回环面板未运行且 CLI 不可用）。请确认已启用 model-advisor MCP，或在扩展设置中填写 model-advisor 可执行文件路径。(${lastErr?.message || "unknown"})`,
  );
}

export function activate(t3x) {
  t3x.handle("status", async (req = {}) => {
    const paths = getPaths();
    const cliPath = typeof req?.cliPath === "string" ? req.cliPath : "";
    const httpHealth = await tryHttpPanel("health", {}, paths);
    if (httpHealth) return httpHealth;
    try {
      const cliRes = await runViaPythonApi("health", {}, cliPath, paths);
      return {
        ok: Boolean(cliRes.data?.ok),
        transport: "cli",
        cli: cliRes.cli,
        version: cliRes.data?.version || "",
        statePath: cliRes.data?.statePath || "",
      };
    } catch (err) {
      return { ok: false, transport: "none", error: err?.message || String(err) };
    }
  });

  t3x.handle("getMode", async (req = {}) => {
    const paths = getPaths();
    const threadId = typeof req?.threadId === "string" ? req.threadId.trim() : "";
    const cliPath = typeof req?.cliPath === "string" ? req.cliPath : "";
    const httpRes = await tryHttpPanel("get", { threadId }, paths);
    if (httpRes) return httpRes;
    return await runViaPythonApi("get", { threadId }, cliPath, paths);
  });

  t3x.handle("setMode", async (req = {}) => {
    const paths = getPaths();
    const payload = req?.payload && typeof req.payload === "object" ? req.payload : {};
    const cliPath = typeof req?.cliPath === "string" ? req.cliPath : "";
    const action = payload.resetToDefault ? "reset" : "set";
    const httpRes = await tryHttpPanel(action, payload, paths);
    if (httpRes) return httpRes;
    return await runViaPythonApi(action, payload, cliPath, paths);
  });
}

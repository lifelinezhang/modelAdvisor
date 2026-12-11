"use strict";

/**
 * Zero-dependency Node.js test suite for Model Advisor's T3 Code Extensions
 * community-installable bundle (`plugin.json`, `web.js`, `styles.css`, `server.mjs`).
 *
 * Run: `node tests/test_t3x.cjs`
 */

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(REPO_ROOT, "t3x-model-advisor", "server.mjs");
const WEB_PATH = path.join(REPO_ROOT, "t3x-model-advisor", "web.js");
const CSS_PATH = path.join(REPO_ROOT, "t3x-model-advisor", "styles.css");
const MANIFEST_PATH = path.join(REPO_ROOT, "plugin.json");

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeTempDir(prefix = "ma-t3x-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

// ---------------------------------------------------------------------------
// 1. Root plugin.json & single-file bundle checks (t3code-extensions contract)
// ---------------------------------------------------------------------------

test("root plugin.json satisfies t3code-extensions community marketplace rules", () => {
  assert.ok(fs.existsSync(MANIFEST_PATH), "Root plugin.json must exist");
  assert.ok(
    !fs.existsSync(path.join(REPO_ROOT, "t3x-model-advisor", "plugin.json")),
    "Nested t3x-model-advisor/plugin.json must be removed to avoid drift",
  );

  const m = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  assert.match(m.id, /^[a-z0-9][a-z0-9.-]{1,63}$/);
  assert.equal(m.id, "model-advisor");
  assert.equal(Number.isInteger(m.apiVersion) && m.apiVersion >= 6 && m.apiVersion <= 9, true);
  assert.ok(typeof m.name === "string" && m.name.trim().length > 0 && m.name.length <= 60);
  assert.ok(typeof m.version === "string" && m.version.trim().length > 0 && m.version.length <= 40);
  assert.ok(typeof m.description === "string" && m.description.length <= 300);
  assert.ok(typeof m.author === "string" && m.author.length <= 60);
  assert.match(m.repository, /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
  assert.ok(m.locales?.en?.name && m.locales?.en?.description);
  assert.ok(m.locales.en.description.length <= 300);
  assert.deepEqual([...m.permissions].sort(), ["agent", "server", "ui"]);

  const PATH_RE = /^(?!\/)(?!.*\.\.)[\w./-]+$/;
  const allPaths = [...m.entries.web, ...m.entries.styles, m.entries.server];
  for (const rel of allPaths) {
    assert.match(rel, PATH_RE, `Invalid entry path: ${rel}`);
    const full = path.join(REPO_ROOT, rel);
    assert.ok(fs.existsSync(full), `Missing entry file: ${rel}`);
    assert.ok(fs.statSync(full).size < 5 * 1024 * 1024, `Entry exceeds 5MB limit: ${rel}`);
  }
  assert.ok(m.entries.server.endsWith(".mjs"), "entries.server must be a single .mjs file");
});

test("server.mjs is a standalone single-file ESM module importing only node:* builtins", () => {
  const src = fs.readFileSync(SERVER_PATH, "utf8");
  const imports = [...src.matchAll(/^\s*import\s+[\s\S]*?\s+from\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(imports.length > 0, "Expected node:* imports in server.mjs");
  for (const spec of imports) {
    assert.ok(spec.startsWith("node:"), `entries.server must not import non-builtin module: ${spec}`);
  }
});

test("web.js compiles cleanly inside function(host) wrapper, passes ui.Row control prop, and disposes cleanly", () => {
  const webSrc = fs.readFileSync(WEB_PATH, "utf8");
  assert.ok(!/^\s*(?:import|export)\s/m.test(webSrc), "web.js must not use ES module import/export");

  const cssSrc = fs.readFileSync(CSS_PATH, "utf8");
  assert.ok(!/\.t3x-ma-anchor\s*\{[^}]*z-index:\s*60/s.test(cssSrc), "Pill z-index must stay below T3 modal z-50");
  assert.match(cssSrc, /\.t3x-ma-anchor\s*\{[^}]*z-index:\s*49/s);

  const fn = new Function("host", `"use strict";\n${webSrc}`);
  const registered = { overlay: null, settings: null, overlayDisposed: false, settingsDisposed: false };
  const rowsRendered = [];

  // Minimal React hook shim to execute one render pass of ChatOverlayPill and SettingsView
  const ReactShim = {
    useState: (init) => [typeof init === "function" ? init() : init, () => {}],
    useEffect: () => {},
    useRef: (init) => ({ current: init }),
    useCallback: (cb) => cb,
    useMemo: (cb) => cb(),
  };
  const h = (type, props, ...children) => {
    if (type === "UI_ROW") rowsRendered.push({ props, children });
    return { type, props, children };
  };

  const mockHost = {
    React: ReactShim,
    h,
    useLang: () => "zh",
    t: (zh) => zh,
    storage: { use: (_k, fb) => fb, set: () => {} },
    agent: {
      useThreads: () => [{ environmentId: "env-1", threadId: "t-1", child: false }],
      providers: () => [{ instanceId: "p1", driver: "codex", name: "Codex", enabled: true, models: [{ id: "gpt-6.2-sol", name: "GPT-6.2 Sol" }] }],
    },
    chat: { last: () => ({ providers: [] }) },
    dom: { composer: () => null },
    server: { call: async () => ({ ok: true, transport: "builtin" }) },
    confirm: async () => true,
    openSettings: () => {},
    register: (slot, Comp) => {
      if (slot === "chat.overlay") registered.overlay = Comp;
      return () => {
        registered.overlayDisposed = true;
      };
    },
    settings: (Comp) => {
      registered.settings = Comp;
      return () => {
        registered.settingsDisposed = true;
      };
    },
  };

  const dispose = fn(mockHost);
  assert.equal(typeof dispose, "function");
  assert.equal(typeof registered.overlay, "function");
  assert.equal(typeof registered.settings, "function");

  // Render ChatOverlayPill (would immediately throw on TDZ or ReferenceError!)
  const pillTree = registered.overlay({
    threadKey: "env-1:t-1",
    environmentId: "env-1",
    providers: [{ instanceId: "p1", driver: "codex", displayName: "Codex", enabled: true, models: [{ slug: "gpt-6.2-sol", name: "GPT-6.2 Sol" }] }],
    embedded: false,
  });
  assert.ok(pillTree, "ChatOverlayPill should render pill anchor");

  // Render SettingsView and verify EVERY ui.Row uses `control` prop!
  const ui = {
    Section: "UI_SECTION",
    Row: "UI_ROW",
    Button: "UI_BUTTON",
    Switch: "UI_SWITCH",
    Input: "UI_INPUT",
  };
  registered.settings({ ui });
  assert.ok(rowsRendered.length >= 4, `Expected >=4 ui.Row entries, got ${rowsRendered.length}`);
  for (const row of rowsRendered) {
    assert.ok(row.props && row.props.control != null, `ui.Row "${row.props?.title}" must pass control prop`);
  }

  dispose();
  assert.equal(registered.overlayDisposed, true);
  assert.equal(registered.settingsDisposed, true);
});

// ---------------------------------------------------------------------------
// 2. Pure-Node built-in Mode Store & t3x activate() RPC lifecycle
// ---------------------------------------------------------------------------

test("activate(t3x) works 100% out of the box without Python (status, syncProviders, getMode, setMode)", async () => {
  const tmp = makeTempDir();
  const t3DataDir = path.join(tmp, "t3userdata");
  const t3xDataDir = path.join(t3DataDir, "t3x-server", "data", "model-advisor");
  fs.mkdirSync(t3xDataDir, { recursive: true });

  await withEnv(
    {
      MODEL_ADVISOR_HOME: tmp,
      MODEL_ADVISOR_MODE_PATH: undefined,
      MODEL_ADVISOR_MODELS_PATH: undefined,
      MODEL_ADVISOR_PREFS_PATH: undefined,
      MODEL_ADVISOR_PANEL_META_PATH: undefined,
      MODEL_ADVISOR_T3_DATA_DIR: undefined,
    },
    async () => {
      const mod = await import(`${pathToFileURL(SERVER_PATH).href}?t=${Date.now()}`);
      const handlers = new Map();
      mod.activate({
        id: "model-advisor",
        version: "0.3.0",
        dataDir: t3xDataDir,
        log: () => {},
        lang: () => "zh",
        handle: (name, fn) => handlers.set(name, fn),
      });

      // Out-of-the-box status is online via built-in Node engine!
      const st = await handlers.get("status")({});
      assert.equal(st.ok, true);
      assert.equal(st.transport, "builtin");
      assert.equal(st.setup.ready, false);

      // Auto-sync live T3 providers from chat.overlay
      const sync1 = await handlers.get("syncProviders")({
        providers: [
          {
            instanceId: "codex_1",
            driver: "codex",
            displayName: "Codex Personal",
            enabled: true,
            status: "ready",
            models: [
              { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", effortLevels: ["low", "medium", "high"] },
              { id: "gpt-6-luna", label: "GPT-6 Luna" },
            ],
          },
          {
            instanceId: "agy_1",
            driver: "antigravity",
            displayName: "Antigravity",
            enabled: true,
            models: [
              { id: "gemini-4-neon", label: "Gemini 4 Neon", options: [{ id: "thought_level", values: ["low", "high"] }] },
              { id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "thought_level", values: ["medium", "high"] }] },
            ],
          },
          {
            instanceId: "disabled_p",
            driver: "cursor",
            displayName: "Disabled",
            enabled: false,
            models: [{ id: "grok-x", label: "Grok X" }],
          },
        ],
      });
      assert.equal(sync1.synced, 4);
      assert.equal(sync1.changed, true);

      // Re-syncing identical providers is a no-op
      const sync2 = await handlers.get("syncProviders")({
        providers: [
          {
            instanceId: "codex_1",
            driver: "codex",
            displayName: "Codex Personal",
            enabled: true,
            status: "ready",
            models: [
              { id: "gpt-6.2-sol", label: "GPT-6.2 Sol", effortLevels: ["low", "medium", "high"] },
              { id: "gpt-6-luna", label: "GPT-6 Luna" },
            ],
          },
          {
            instanceId: "agy_1",
            driver: "antigravity",
            displayName: "Antigravity",
            enabled: true,
            models: [
              { id: "gemini-4-neon", label: "Gemini 4 Neon", options: [{ id: "thought_level", values: ["low", "high"] }] },
              { id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "thought_level", values: ["medium", "high"] }] },
            ],
          },
        ],
      });
      assert.equal(sync2.changed, false);

      // Re-syncing without effortLevels (like minimal host.agent.providers()) preserves existing optionValues
      await handlers.get("syncProviders")({
        providers: [
          {
            instanceId: "agy_1",
            driver: "antigravity",
            displayName: "Antigravity",
            enabled: true,
            models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
          },
        ],
      });
      const snapAfter = JSON.parse(fs.readFileSync(path.join(tmp, ".model-advisor", "models_snapshot.json"), "utf8"));
      assert.deepEqual(snapAfter.models[0].optionValues, ["low", "high"]);

      // Per-thread isolation + global auto blocking + reset
      const globalBlocked = await handlers.get("setMode")({
        payload: { routingMode: "council", dispatchPolicy: "auto", panelSize: 4 },
      });
      assert.equal(globalBlocked.transport, "builtin");
      assert.equal(globalBlocked.data.dispatchPolicy, "confirm");
      assert.equal(globalBlocked.data.globalAutoBlocked, true);

      const threadSaved = await handlers.get("setMode")({
        payload: { threadId: "t-node-1", routingMode: "perspectives", dispatchPolicy: "auto", panelSize: 4, priority: "quality" },
      });
      assert.equal(threadSaved.data.routingMode, "perspectives");
      assert.equal(threadSaved.data.dispatchPolicy, "auto");
      assert.equal(threadSaved.data.hasThreadOverride, true);
      assert.ok(threadSaved.data.autoExpiresAt);

      const sibling = await handlers.get("getMode")({ threadId: "t-node-2" });
      assert.equal(sibling.data.routingMode, "council");
      assert.equal(sibling.data.dispatchPolicy, "confirm");
      assert.equal(sibling.data.hasThreadOverride, false);

      // Switching to off clears auto cleanly
      const offRes = await handlers.get("setMode")({ payload: { threadId: "t-node-1", routingMode: "off" } });
      assert.equal(offRes.data.dispatchPolicy, "confirm");
      assert.equal(offRes.data.autoExpiresAt, null);

      // Reset thread override restores global default
      const resetRes = await handlers.get("setMode")({ payload: { threadId: "t-node-1", resetToDefault: true } });
      assert.equal(resetRes.data.hasThreadOverride, false);
      assert.equal(resetRes.data.clearedOverride, true);
      assert.equal(resetRes.data.routingMode, "council");

      // Verify compact on-disk schema (no modelRanking or optionValues stored)
      const disk = JSON.parse(fs.readFileSync(path.join(tmp, ".model-advisor", "mode.json"), "utf8"));
      assert.equal(disk.version, 2);
      assert.equal("modelRanking" in disk.globalDefault, false);
    },
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 3. One-click Zero-Python Auto-Routing Setup & Clean Removal
// ---------------------------------------------------------------------------

test("setupAutoRouting and removeAutoRouting preserve existing user files and respect Python MCP", async () => {
  const tmp = makeTempDir();
  const t3DataDir = path.join(tmp, ".t3", "userdata");
  const t3xDataDir = path.join(t3DataDir, "t3x-server", "data", "model-advisor");
  fs.mkdirSync(t3xDataDir, { recursive: true });
  fs.mkdirSync(path.join(tmp, ".gemini"), { recursive: true });
  fs.mkdirSync(path.join(tmp, ".codex"), { recursive: true });
  fs.mkdirSync(path.join(tmp, ".claude"), { recursive: true });

  // Pre-existing user settings & AGENTS.md content MUST be preserved!
  const settingsPath = path.join(t3DataDir, "settings.json");
  fs.writeFileSync(
    settingsPath,
    JSON.stringify({ favorites: ["a"], mcpServers: { other: { enabled: true, transport: { type: "stdio", command: "echo", args: [], env: [] } } } }, null, 2),
    "utf8",
  );
  const t3AgentsPath = path.join(tmp, ".t3", "AGENTS.md");
  fs.writeFileSync(t3AgentsPath, "# My Custom User Rules\nDo not delete me.\n", "utf8");

  await withEnv(
    {
      MODEL_ADVISOR_HOME: tmp,
      MODEL_ADVISOR_MODE_PATH: undefined,
      MODEL_ADVISOR_MODELS_PATH: undefined,
      MODEL_ADVISOR_PREFS_PATH: undefined,
      MODEL_ADVISOR_PANEL_META_PATH: undefined,
      MODEL_ADVISOR_T3_DATA_DIR: undefined,
    },
    async () => {
      const mod = await import(`${pathToFileURL(SERVER_PATH).href}?t=${Date.now() + 1}`);
      const handlers = new Map();
      mod.activate({ id: "model-advisor", version: "0.3.0", dataDir: t3xDataDir, handle: (n, f) => handlers.set(n, f) });

      const before = await handlers.get("setupStatus")();
      assert.equal(before.ready, false);
      assert.equal(before.mcpKind, "none");

      // One-click setup
      const after = await handlers.get("setupAutoRouting")({});
      assert.equal(after.ready, true);
      assert.equal(after.mcpReady, true);
      assert.equal(after.mcpKind, "builtin-node");
      assert.equal(after.rulesReady, true);
      assert.equal(after.skillReady, true);
      assert.ok(fs.existsSync(after.mcpScriptPath));
      assert.ok(fs.existsSync(`${settingsPath}.bak-before-model-advisor`));

      // Verify settings.json preserved sibling keys and wrote exact T3 McpServerConfig schema
      const savedSettings = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.deepEqual(savedSettings.favorites, ["a"]);
      assert.ok(savedSettings.mcpServers.other);
      const maMcp = savedSettings.mcpServers["model-advisor"];
      assert.equal(maMcp.enabled, true);
      assert.equal(maMcp.transport.type, "stdio");
      assert.equal(maMcp.transport.args[1], "serve");

      // Verify AGENTS.md preserved user rules and appended marked block idempotently
      const agentsAfter = fs.readFileSync(t3AgentsPath, "utf8");
      assert.ok(agentsAfter.includes("Do not delete me."));
      assert.ok(agentsAfter.includes("<!-- model-advisor:start -->"));

      // Re-running setupAutoRouting is idempotent (no duplicate block)
      await handlers.get("setupAutoRouting")({});
      const agentsAgain = fs.readFileSync(t3AgentsPath, "utf8");
      assert.equal(agentsAgain.split("<!-- model-advisor:start -->").length - 1, 1);

      // Clean removal restores user AGENTS.md and removes only model-advisor MCP
      const removed = await handlers.get("removeAutoRouting")({});
      assert.equal(removed.ready, false);
      assert.equal(removed.mcpKind, "none");
      assert.equal(removed.rulesReady, false);
      assert.equal(removed.skillReady, false);
      assert.equal(fs.existsSync(after.mcpScriptPath), false);

      const agentsCleaned = fs.readFileSync(t3AgentsPath, "utf8");
      assert.ok(agentsCleaned.includes("Do not delete me."));
      assert.ok(!agentsCleaned.includes("model-advisor:start"));

      const settingsCleaned = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
      assert.ok(settingsCleaned.mcpServers.other);
      assert.equal(settingsCleaned.mcpServers["model-advisor"], undefined);

      // Existing Python MCP entry is detected and NOT overwritten by default
      settingsCleaned.mcpServers["model-advisor"] = {
        enabled: true,
        transport: { type: "stdio", command: "/opt/venv/bin/model-advisor", args: ["serve"], env: [] },
      };
      fs.writeFileSync(settingsPath, JSON.stringify(settingsCleaned, null, 2), "utf8");
      const pyStatus = await handlers.get("setupAutoRouting")({});
      assert.equal(pyStatus.mcpKind, "python");
      assert.equal(
        JSON.parse(fs.readFileSync(settingsPath, "utf8")).mcpServers["model-advisor"].transport.command,
        "/opt/venv/bin/model-advisor",
      );
    },
  );
  fs.rmSync(tmp, { recursive: true, force: true });
});

// ---------------------------------------------------------------------------
// 4. Built-in Zero-Dependency MCP Stdio Server End-to-End JSON-RPC Test
// ---------------------------------------------------------------------------

test("standalone Node MCP stdio server handles initialize, tools/list, and all 4 tools + loopback panel", async () => {
  const tmp = makeTempDir();
  const env = {
    ...process.env,
    MODEL_ADVISOR_HOME: tmp,
    MODEL_ADVISOR_MODE_PATH: path.join(tmp, "mode.json"),
    MODEL_ADVISOR_MODELS_PATH: path.join(tmp, "models_snapshot.json"),
    MODEL_ADVISOR_PREFS_PATH: path.join(tmp, "prefs.json"),
    MODEL_ADVISOR_PANEL_META_PATH: path.join(tmp, "panel.json"),
  };

  const child = spawn(process.execPath, [SERVER_PATH, "serve"], { env, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += d.toString("utf8");
  });

  const pending = new Map();
  let buf = "";
  child.stdout.on("data", (chunk) => {
    buf += chunk.toString("utf8");
    let nl;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (pending.has(msg.id)) {
        pending.get(msg.id)(msg);
        pending.delete(msg.id);
      }
    }
  });

  let nextId = 1;
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timeout waiting for ${method} (stderr: ${stderr})`));
      }, 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });

  try {
    const init = await rpc("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1.0" } });
    assert.equal(init.result.serverInfo.name, "model-advisor");
    assert.ok(init.result.capabilities.tools);

    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
    const ping = await rpc("ping", {});
    assert.deepEqual(ping.result, {});

    const list = await rpc("tools/list", {});
    assert.deepEqual(
      list.result.tools.map((t) => t.name).sort(),
      ["get_mode_panel_url", "get_routing_mode", "manage_preferences", "set_routing_mode"],
    );

    // set_routing_mode + get_routing_mode + subagent suppression
    const setRes = await rpc("tools/call", {
      name: "set_routing_mode",
      arguments: { thread_id: "t-mcp", routing_mode: "maker_checker", dispatch_policy: "auto", priority: "quality" },
    });
    assert.equal(setRes.result.structuredContent.routingMode, "maker_checker");
    assert.equal(setRes.result.structuredContent.dispatchPolicy, "auto");
    assert.ok(setRes.result.structuredContent.directive.includes("两阶段顺序执行"));

    const getRes = await rpc("tools/call", {
      name: "get_routing_mode",
      arguments: {
        thread_id: "t-mcp",
        capabilities_json: {
          providers: [
            {
              providerInstanceId: "agy",
              driverKind: "antigravity",
              displayName: "Antigravity",
              canRunChildTask: true,
              constraints: [],
              models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon", options: [{ id: "thought_level", values: ["low", "high"] }] }],
            },
          ],
        },
      },
    });
    assert.equal(getRes.result.structuredContent.syncedLiveModels, 1);
    assert.ok(getRes.result.structuredContent.antiRecursionGuard);

    const subRes = await rpc("tools/call", {
      name: "get_routing_mode",
      arguments: { thread_id: "t-mcp", is_subagent: true },
    });
    assert.equal(subRes.result.structuredContent.routingMode, "off");
    assert.equal(subRes.result.structuredContent.suppressedBySubagentGuard, true);

    // manage_preferences CRUD
    const prefSet = await rpc("tools/call", {
      name: "manage_preferences",
      arguments: { action: "set", key: "review", rule: "优先 Claude Opus" },
    });
    assert.equal(prefSet.result.structuredContent.saved, true);
    const prefList = await rpc("tools/call", { name: "manage_preferences", arguments: { action: "list" } });
    assert.equal(prefList.result.structuredContent.rules.review, "优先 Claude Opus");

    // get_mode_panel_url starts loopback Node panel with health + CSRF guard
    const panelRes = await rpc("tools/call", {
      name: "get_mode_panel_url",
      arguments: { thread_id: "t-mcp", port: 0 },
    });
    const port = panelRes.result.structuredContent.port;
    assert.ok(Number.isInteger(port) && port > 0);

    const httpReq = (opts, body = null) =>
      new Promise((resolve, reject) => {
        const req = http.request({ hostname: "127.0.0.1", port, ...opts }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
        });
        req.on("error", reject);
        if (body) req.write(body);
        req.end();
      });

    const health = await httpReq({ method: "GET", path: "/api/health" });
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.text).app, "model-advisor-panel");

    // Missing token -> 403
    const badPost = await httpReq(
      { method: "POST", path: "/api/mode", headers: { "Content-Type": "application/json" } },
      JSON.stringify({ routingMode: "council" }),
    );
    assert.equal(badPost.status, 403);
  } finally {
    child.stdin.end();
    child.kill();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

(async () => {
  let passed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      console.log(`PASS  ${t.name}`);
      passed++;
    } catch (err) {
      console.error(`FAIL  ${t.name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }
  console.log(`\n${passed}/${tests.length} t3x Node tests passed.`);
})();

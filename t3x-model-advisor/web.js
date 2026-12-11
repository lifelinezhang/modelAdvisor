// Model Advisor native T3 Code Extension v0.3.0 (stable public APIs only, apiVersion 6, zero host.t3 internals).
// Runs inside `function (host) { ... }` in the T3 Code renderer; works out of the box via server.mjs's built-in Node engine.

const { React, h } = host;
const { useState, useEffect, useRef, useCallback, useMemo } = React;

let lastSyncedProvidersSig = "";

function serializeProvidersForSync(rawProviders) {
  if (!Array.isArray(rawProviders)) return [];
  const out = [];
  for (const p of rawProviders) {
    if (!p || typeof p !== "object") continue;
    const instanceId = typeof p.instanceId === "string" ? p.instanceId : typeof p.providerInstanceId === "string" ? p.providerInstanceId : "";
    if (!instanceId) continue;
    const rawModels = Array.isArray(p.models) ? p.models : [];
    const models = [];
    for (const m of rawModels) {
      if (!m || typeof m !== "object") continue;
      const id = typeof m.slug === "string" ? m.slug : typeof m.id === "string" ? m.id : "";
      if (!id) continue;
      const entry = {
        id,
        label: typeof m.name === "string" ? m.name : typeof m.label === "string" ? m.label : id,
      };
      if (Array.isArray(m.options)) entry.options = m.options;
      const caps = m.capabilities && typeof m.capabilities === "object" ? m.capabilities : null;
      const levels = caps?.reasoningEffortLevels || caps?.effortLevels || m.reasoningEffortLevels || m.effortLevels;
      if (Array.isArray(levels) && levels.length > 0) {
        entry.effortLevels = levels;
      }
      models.push(entry);
    }
    out.push({
      instanceId,
      driver: typeof p.driver === "string" ? p.driver : typeof p.driverKind === "string" ? p.driverKind : "",
      displayName: typeof p.displayName === "string" ? p.displayName : typeof p.name === "string" ? p.name : instanceId,
      enabled: p.enabled !== false,
      status: typeof p.status === "string" ? p.status : "",
      models,
    });
  }
  return out;
}

async function syncProvidersIfChanged(rawProviders) {
  const payload = serializeProvidersForSync(rawProviders);
  if (payload.length === 0) return { synced: 0, changed: false };
  const sig = JSON.stringify(
    payload.map((p) => [p.instanceId, p.displayName, p.enabled, p.status, p.models.map((m) => m.id)]),
  );
  if (sig === lastSyncedProvidersSig) return { synced: 0, changed: false };
  try {
    const res = await host.server.call("syncProviders", { providers: payload });
    lastSyncedProvidersSig = sig;
    return res || { synced: 0, changed: false };
  } catch {
    return { synced: 0, changed: false };
  }
}

const MODES = [
  { id: "off", zh: "普通对话", en: "Off", subZh: "关闭自动路由", subEn: "Direct reply" },
  { id: "smart", zh: "智能托管", en: "Smart", subZh: "按任务自动判模式", subEn: "Auto-select mode" },
  { id: "single", zh: "单模型优选", en: "Single", subZh: "单兵匹配最佳专家", subEn: "Best single model" },
  { id: "council", zh: "并发会诊", en: "Council", subZh: "跨家族独立盲答汇总", subEn: "Blind multi-model" },
  { id: "perspectives", zh: "多视角审查", en: "Perspectives", subZh: "分工并行把关", subEn: "Role-based review" },
  { id: "maker_checker", zh: "主做+复核", en: "Maker-Checker", subZh: "2 阶段顺序把关", subEn: "2-stage review" },
];

const MODE_MAP = Object.fromEntries(MODES.map((m) => [m.id, m]));

const EDITABLE_FIELDS = [
  "routingMode",
  "dispatchPolicy",
  "panelSize",
  "priority",
  "singleModelRanking",
  "multiModelRanking",
];

const FAMILY_COLORS = {
  claude: "#f59e0b",
  gpt: "#3b82f6",
  gemini: "#10b981",
  grok: "#8b5cf6",
  other: "#64748b",
};

const TIER_LABELS = {
  flagship: { zh: "旗舰", en: "Flagship" },
  balanced: { zh: "均衡", en: "Balanced" },
  orchestrator: { zh: "编排", en: "Orchestrator" },
  fast: { zh: "轻量", en: "Fast" },
};

const DEFAULT_STATE = {
  routingMode: "off",
  dispatchPolicy: "confirm",
  panelSize: 3,
  priority: "quality",
  singleModelRanking: [],
  multiModelRanking: [],
  modelRanking: [],
  autoExpiresAt: null,
  hasThreadOverride: false,
  scope: "global_default",
  updatedAt: "",
  uiMeta: null,
};

function cloneObj(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function fieldEquals(a, b, key) {
  if (!a || !b) return false;
  if (key === "panelSize") return Number(a[key]) === Number(b[key]);
  if (key === "singleModelRanking" || key === "multiModelRanking") {
    return JSON.stringify(a[key] || []) === JSON.stringify(b[key] || []);
  }
  return a[key] === b[key];
}

function formatRemaining(iso, t) {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return t("自动派发已到期，将自动回退为「先确认」", "Auto dispatch expired; reverting to confirm");
  const mins = Math.ceil(ms / 60000);
  const hrs = Math.floor(mins / 60);
  const rem = mins % 60;
  return hrs > 0
    ? t(`自动派发剩余 ${hrs} 小时 ${rem} 分钟`, `Auto expires in ${hrs}h ${rem}m`)
    : t(`自动派发剩余 ${rem} 分钟`, `Auto expires in ${rem}m`);
}

function resolveThread(threadKey, environmentId, threads) {
  const raw = typeof threadKey === "string" ? threadKey.trim() : "";
  const list = Array.isArray(threads) ? threads : [];
  if (!raw) {
    return { threadId: "", child: false, ready: true };
  }
  const matched = list.find(
    (item) =>
      item.threadId === raw ||
      `${item.environmentId}:${item.threadId}` === raw ||
      `${item.environmentId}/${item.threadId}` === raw ||
      `${item.environmentId}\n${item.threadId}` === raw,
  );
  if (matched) {
    return { threadId: matched.threadId, child: Boolean(matched.child), ready: true };
  }
  // If threads list has not loaded yet, stay conservative (read-only) until identity & child status are known.
  if (list.length === 0) {
    return { threadId: "", child: false, ready: false };
  }
  // Strip known environmentId prefix cleanly for newly-created draft threads not yet in list.
  let candidate = raw;
  if (environmentId) {
    for (const sep of [":", "/", "\n"]) {
      const prefix = `${environmentId}${sep}`;
      if (raw.startsWith(prefix)) {
        candidate = raw.slice(prefix.length);
        break;
      }
    }
  }
  // Reject unrecognized composite keys containing newline or mismatched prefixes so we never write bogus IDs.
  if (!candidate || /[\n\r]/.test(candidate) || (candidate === raw && environmentId && raw.includes(":"))) {
    return { threadId: "", child: false, ready: false };
  }
  return { threadId: candidate, child: false, ready: true };
}

function ModeEditorPanel({ threadId, allowThreadScope, onSynced, onDirtyChange }) {
  host.useLang();
  const t = host.t;
  const cliPath = host.storage.use("cliPath", "");

  const [activeScope, setActiveScope] = useState(allowThreadScope && threadId ? "thread" : "global");
  const [savedState, setSavedState] = useState(DEFAULT_STATE);
  const [draftState, setDraftState] = useState(DEFAULT_STATE);
  const [dirtySet, setDirtySet] = useState(() => new Set());
  const [loadedKey, setLoadedKey] = useState(null); // `${scope}::${effectiveTid}`
  const [isSaving, setIsSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [toast, setToast] = useState(null);
  const [smartTab, setSmartTab] = useState("multi");
  const [familyFilter, setFamilyFilter] = useState("all");
  const [onlyEnabled, setOnlyEnabled] = useState(false);
  const [addInput, setAddInput] = useState("");

  const effectiveTid = activeScope === "thread" && allowThreadScope && threadId ? threadId : "";
  const currentKey = `${activeScope}::${effectiveTid}`;
  const isGlobalView = !effectiveTid;
  const scopeReady = loadedKey === currentKey;
  const hasUnsaved = scopeReady && dirtySet.size > 0;

  const pollSeqRef = useRef(0);
  const inFlightRef = useRef(false);
  const toastTimerRef = useRef(null);
  const onSyncedRef = useRef(onSynced);
  onSyncedRef.current = onSynced;
  const onDirtyRef = useRef(onDirtyChange);
  onDirtyRef.current = onDirtyChange;
  const tRef = useRef(t);
  tRef.current = t;
  const savedRef = useRef(savedState);
  savedRef.current = savedState;
  const draftRef = useRef(draftState);
  draftRef.current = draftState;
  const dirtyRef = useRef(dirtySet);
  dirtyRef.current = dirtySet;
  const isSavingRef = useRef(isSaving);
  isSavingRef.current = isSaving;
  const loadedKeyRef = useRef(loadedKey);
  loadedKeyRef.current = loadedKey;
  const currentKeyRef = useRef(currentKey);
  currentKeyRef.current = currentKey;
  const activeScopeRef = useRef(activeScope);
  activeScopeRef.current = activeScope;
  const effectiveTidRef = useRef(effectiveTid);
  effectiveTidRef.current = effectiveTid;

  useEffect(() => {
    onDirtyRef.current?.(hasUnsaved);
  }, [hasUnsaved]);

  useEffect(() => () => {
    onDirtyRef.current?.(false);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  const showToast = useCallback((text, isErr = false) => {
    setToast({ text, isErr });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), isErr ? 3500 : 2000);
  }, []);

  // Synchronize scope when threadId prop changes (avoid stale cross-thread state)
  const prevThreadRef = useRef(threadId);
  useEffect(() => {
    if (prevThreadRef.current === threadId) return;
    prevThreadRef.current = threadId;
    const nextScope = allowThreadScope && threadId ? "thread" : "global";
    setActiveScope(nextScope);
    setLoadedKey(null);
    setDirtySet(new Set());
    setDraftState(DEFAULT_STATE);
    setErrorMsg("");
  }, [threadId, allowThreadScope]);

  const fetchState = useCallback(
    async (force = false) => {
      if (isSavingRef.current) return;
      if (!force && (inFlightRef.current || (typeof document !== "undefined" && document.hidden))) return;
      const reqSeq = ++pollSeqRef.current;
      const reqScope = activeScopeRef.current;
      const reqTid = effectiveTidRef.current;
      const reqKey = `${reqScope}::${reqTid}`;
      inFlightRef.current = true;
      try {
        const res = await host.server.call("getMode", { threadId: reqTid, cliPath });
        if (reqSeq !== pollSeqRef.current || reqKey !== currentKeyRef.current || isSavingRef.current) return;
        const next = res?.data;
        if (!next || typeof next.routingMode !== "string") {
          throw new Error(tRef.current("后端返回了无效状态", "Invalid state returned from backend"));
        }
        setErrorMsg("");
        const wasSwitching = loadedKeyRef.current !== reqKey;
        loadedKeyRef.current = reqKey;
        setLoadedKey(reqKey);
        const nextClone = cloneObj(next);
        savedRef.current = nextClone;
        setSavedState(nextClone);
        if (force || wasSwitching || dirtyRef.current.size === 0) {
          const fresh = cloneObj(next);
          draftRef.current = fresh;
          dirtyRef.current = new Set();
          setDraftState(fresh);
          setDirtySet(new Set());
        } else {
          const prev = draftRef.current;
          const merged = cloneObj(next);
          const nextDirty = new Set(dirtyRef.current);
          for (const key of Array.from(nextDirty)) {
            if (fieldEquals(prev, next, key)) {
              nextDirty.delete(key);
            } else {
              merged[key] = cloneObj(prev[key]);
            }
          }
          draftRef.current = merged;
          dirtyRef.current = nextDirty;
          setDraftState(merged);
          setDirtySet(nextDirty);
        }
        if (reqScope === "thread" || !allowThreadScope) {
          onSyncedRef.current?.(next, res?.transport || "");
        }
      } catch (err) {
        if (reqSeq !== pollSeqRef.current) return;
        setErrorMsg(err?.message || String(err));
      } finally {
        if (reqSeq === pollSeqRef.current) {
          inFlightRef.current = false;
        }
      }
    },
    [allowThreadScope, cliPath],
  );

  // Fetch whenever target key (scope + threadId) or cliPath changes, plus lightweight 3s poll
  useEffect(() => {
    fetchState(true);
    const id = setInterval(() => fetchState(false), 3000);
    return () => clearInterval(id);
  }, [fetchState, currentKey]);

  const applyPatch = useCallback((patch) => {
    if (loadedKeyRef.current !== currentKeyRef.current || isSavingRef.current) return;
    const next = { ...draftRef.current, ...patch };
    const updatedDirty = new Set(dirtyRef.current);
    for (const key of Object.keys(patch)) {
      if (EDITABLE_FIELDS.includes(key)) {
        if (fieldEquals(next, savedRef.current, key)) {
          updatedDirty.delete(key);
        } else {
          updatedDirty.add(key);
        }
      }
    }
    draftRef.current = next;
    dirtyRef.current = updatedDirty;
    setDraftState(next);
    setDirtySet(updatedDirty);
  }, []);

  const handleConfirm = async () => {
    if (!scopeReady || isSaving) return;
    const payload = {};
    for (const key of dirtySet) {
      if (!fieldEquals(draftState, savedState, key)) {
        payload[key] = key === "panelSize" ? Number(draftState[key]) : draftState[key];
      }
    }
    if (Object.keys(payload).length === 0) {
      dirtyRef.current = new Set();
      setDirtySet(new Set());
      return;
    }
    if (effectiveTid) payload.threadId = effectiveTid;

    const reqScope = activeScope;
    const reqKey = currentKey;
    setIsSaving(true);
    isSavingRef.current = true;
    pollSeqRef.current += 1;
    inFlightRef.current = false;
    try {
      const res = await host.server.call("setMode", { payload, cliPath });
      const persisted = res?.data;
      if (persisted && reqKey === currentKeyRef.current) {
        const savedCopy = cloneObj(persisted);
        const draftCopy = cloneObj(persisted);
        savedRef.current = savedCopy;
        draftRef.current = draftCopy;
        dirtyRef.current = new Set();
        loadedKeyRef.current = reqKey;
        setSavedState(savedCopy);
        setDraftState(draftCopy);
        setLoadedKey(reqKey);
        setDirtySet(new Set());
        setErrorMsg("");
        if (reqScope === "thread" || !allowThreadScope) {
          onSyncedRef.current?.(persisted, res?.transport || "");
        }
        showToast(
          persisted.warning
            ? t("全局默认已保持「先确认」", "Global default kept confirm policy")
            : t("已确认保存并生效", "Saved & active"),
          Boolean(persisted.warning),
        );
      }
    } catch (err) {
      const msg = err?.message || String(err);
      setErrorMsg(msg);
      showToast(t(`保存失败：${msg}`, `Save failed: ${msg}`), true);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  };

  const handleResetOverride = async () => {
    if (!scopeReady || isSaving || !effectiveTid) return;
    const reqScope = activeScope;
    const reqKey = currentKey;
    setIsSaving(true);
    isSavingRef.current = true;
    pollSeqRef.current += 1;
    inFlightRef.current = false;
    try {
      const res = await host.server.call("setMode", {
        payload: { threadId: effectiveTid, resetToDefault: true },
        cliPath,
      });
      const persisted = res?.data;
      if (persisted && reqKey === currentKeyRef.current) {
        const savedCopy = cloneObj(persisted);
        const draftCopy = cloneObj(persisted);
        savedRef.current = savedCopy;
        draftRef.current = draftCopy;
        dirtyRef.current = new Set();
        loadedKeyRef.current = reqKey;
        setSavedState(savedCopy);
        setDraftState(draftCopy);
        setLoadedKey(reqKey);
        setDirtySet(new Set());
        setErrorMsg("");
        if (reqScope === "thread" || !allowThreadScope) {
          onSyncedRef.current?.(persisted, res?.transport || "");
        }
        showToast(t("已恢复继承全局默认", "Restored global default"), false);
      }
    } catch (err) {
      showToast(err?.message || String(err), true);
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  };

  const handleCancel = () => {
    if (isSaving) return;
    const restored = cloneObj(savedState);
    draftRef.current = restored;
    dirtyRef.current = new Set();
    setDraftState(restored);
    setDirtySet(new Set());
    showToast(t("已取消未保存的修改", "Draft discarded"), false);
  };

  const handleSwitchScope = (nextScope) => {
    if (isSaving || nextScope === activeScope) return;
    const hadDraft = dirtySet.size > 0;
    setActiveScope(nextScope);
    setLoadedKey(null);
    loadedKeyRef.current = null;
    dirtyRef.current = new Set();
    setDirtySet(new Set());
    if (hadDraft) {
      showToast(t("切换作用域，已放弃未保存的草稿", "Scope changed; draft discarded"), false);
    }
  };

  const isEditingSingle =
    draftState.routingMode === "single" || (draftState.routingMode === "smart" && smartTab === "single");
  const activeRankField = isEditingSingle ? "singleModelRanking" : "multiModelRanking";
  const ranking = useMemo(() => {
    const list = draftState[activeRankField];
    if (Array.isArray(list) && list.length) return list;
    return Array.isArray(draftState.modelRanking) ? draftState.modelRanking : [];
  }, [draftState, activeRankField]);

  const availableFamilies = useMemo(() => {
    const fams = new Set(["all"]);
    ranking.forEach((x) => {
      const f = String(x.family || "other").toLowerCase();
      if (f) fams.add(f);
    });
    return Array.from(fams);
  }, [ranking]);

  useEffect(() => {
    if (familyFilter !== "all" && !availableFamilies.includes(familyFilter)) {
      setFamilyFilter("all");
    }
  }, [availableFamilies, familyFilter]);

  const enabledCount = ranking.filter((x) => x.enabled && !x.stale).length;
  const isMultiMode =
    draftState.routingMode === "smart" ||
    draftState.routingMode === "council" ||
    draftState.routingMode === "perspectives";
  const countdownText =
    draftState.dispatchPolicy === "auto" ? formatRemaining(draftState.autoExpiresAt, t) : "";

  const updateRanking = (nextList) => {
    applyPatch({ [activeRankField]: nextList });
  };

  const handleAddModel = () => {
    const mid = addInput.trim();
    if (!mid || !scopeReady || isSaving) return;
    if (ranking.some((x) => String(x.id).toLowerCase() === mid.toLowerCase())) {
      showToast(t("该模型已在列表中", "Model already in list"), true);
      return;
    }
    const next = [{ id: mid, label: mid, family: "other", enabled: true, effort: "auto" }, ...ranking.map((x) => ({ ...x }))];
    updateRanking(next);
    setAddInput("");
  };

  const handlePresetFlagships = () => {
    const meta = draftState.uiMeta || savedState.uiMeta;
    const prefOrder = isEditingSingle
      ? (meta?.defaultSingleOrder || ["gemini-4-neon"])
      : (meta?.defaultMultiOrder || ["gemini-4-neon", "claude-opus-5-5", "gpt-6.2-sol"]);
    const prefMap = new Map(prefOrder.map((id, i) => [String(id).toLowerCase(), i]));
    const next = ranking.map((x) => {
      const id = String(x.id || "").toLowerCase();
      const vals = Array.isArray(x.optionValues) ? x.optionValues : [];
      return {
        ...x,
        enabled: !x.stale && prefMap.has(id),
        effort: vals.includes("high") ? "high" : x.effort || "auto",
      };
    });
    next.sort((a, b) => {
      const ia = prefMap.has(String(a.id || "").toLowerCase()) ? prefMap.get(String(a.id || "").toLowerCase()) : 99;
      const ib = prefMap.has(String(b.id || "").toLowerCase()) ? prefMap.get(String(b.id || "").toLowerCase()) : 99;
      return ia - ib;
    });
    if (next.length && !next.some((x) => x.enabled && !x.stale)) {
      const liveItems = next.filter((x) => !x.stale);
      const count = isEditingSingle ? 1 : Math.min(3, liveItems.length);
      for (let i = 0; i < count; i++) liveItems[i].enabled = true;
    }
    applyPatch({ [activeRankField]: next, priority: meta?.defaultPriority || "quality" });
  };

  const enabledRanks = new Map();
  let er = 0;
  ranking.forEach((item, idx) => {
    if (item.enabled && !item.stale) enabledRanks.set(idx, ++er);
  });

  const visibleRows = [];
  ranking.forEach((item, idx) => {
    const fam = String(item.family || "other").toLowerCase();
    if (familyFilter !== "all" && fam !== familyFilter) return;
    if (onlyEnabled && (!item.enabled || item.stale)) return;
    const rankText = item.stale ? t("失效", "Stale") : item.enabled ? `#${enabledRanks.get(idx)}` : t("关", "Off");
    const subParts = [];
    if (item.stale) subParts.push(t("渠道已下线", "Provider offline"));
    if (item.providerName) subParts.push(item.providerName);
    if (item.tier && TIER_LABELS[item.tier]) {
      subParts.push(t(TIER_LABELS[item.tier].zh, TIER_LABELS[item.tier].en));
    }
    const optVals = Array.isArray(item.optionValues) ? item.optionValues : [];
    const curEffort = item.effort || "auto";

    visibleRows.push(
      h(
        "div",
        {
          key: `${item.providerInstanceId || ""}:${item.id}:${idx}`,
          className: `t3x-ma-rank-item ${item.enabled && !item.stale ? "" : "disabled"}`,
        },
        h("input", {
          type: "checkbox",
          checked: Boolean(item.enabled),
          disabled: !scopeReady || isSaving,
          onChange: (e) => {
            const copy = ranking.map((r) => ({ ...r }));
            copy[idx].enabled = e.target.checked;
            updateRanking(copy);
          },
        }),
        h("span", { className: "t3x-ma-rank-num" }, rankText),
        h("span", {
          className: "t3x-ma-fam-dot",
          style: { background: FAMILY_COLORS[fam] || FAMILY_COLORS.other },
        }),
        h(
          "div",
          { className: "t3x-ma-rank-main" },
          h("div", { className: "t3x-ma-rank-name", title: item.id }, item.label || item.id),
          subParts.length ? h("div", { className: "t3x-ma-rank-sub" }, subParts.join(" · ")) : null,
        ),
        optVals.length
          ? h(
              "select",
              {
                className: "t3x-ma-select",
                value: curEffort,
                disabled: !scopeReady || isSaving,
                onChange: (e) => {
                  const copy = ranking.map((r) => ({ ...r }));
                  copy[idx].effort = e.target.value;
                  updateRanking(copy);
                },
              },
              h("option", { value: "auto" }, t("自动", "Auto")),
              ...optVals.map((v) => h("option", { key: v, value: v }, v)),
            )
          : null,
        h(
          "div",
          { className: "t3x-ma-move" },
          h(
            "button",
            {
              type: "button",
              className: "t3x-ma-mini-btn",
              title: t("置顶", "Top"),
              disabled: idx === 0 || !scopeReady || isSaving,
              onClick: () => {
                const copy = ranking.map((r) => ({ ...r }));
                const [moved] = copy.splice(idx, 1);
                copy.unshift(moved);
                updateRanking(copy);
              },
            },
            "⤒",
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ma-mini-btn",
              title: t("上移", "Up"),
              disabled: idx === 0 || !scopeReady || isSaving,
              onClick: () => {
                const copy = ranking.map((r) => ({ ...r }));
                [copy[idx - 1], copy[idx]] = [copy[idx], copy[idx - 1]];
                updateRanking(copy);
              },
            },
            "↑",
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ma-mini-btn",
              title: t("下移", "Down"),
              disabled: idx === ranking.length - 1 || !scopeReady || isSaving,
              onClick: () => {
                const copy = ranking.map((r) => ({ ...r }));
                [copy[idx], copy[idx + 1]] = [copy[idx + 1], copy[idx]];
                updateRanking(copy);
              },
            },
            "↓",
          ),
        ),
      ),
    );
  });

  return h(
    "div",
    { className: "t3x-ma-editor" },
    errorMsg ? h("div", { className: "t3x-ma-err-banner" }, errorMsg) : null,
    !scopeReady && !errorMsg ? h("div", { className: "t3x-ma-hint" }, t("正在同步当前配置…", "Syncing state…")) : null,
    toast ? h("div", { className: `t3x-ma-toast ${toast.isErr ? "err" : ""}` }, toast.text) : null,

    allowThreadScope && threadId
      ? h(
          "div",
          { className: "t3x-ma-box" },
          h(
            "div",
            { className: "t3x-ma-row" },
            h(
              "div",
              { className: "t3x-ma-seg" },
              h(
                "button",
                {
                  type: "button",
                  className: `t3x-ma-seg-btn ${activeScope === "thread" ? "active" : ""}`,
                  disabled: isSaving,
                  onClick: () => handleSwitchScope("thread"),
                },
                t(`当前线程 (${threadId.slice(0, 6)}…)`, `Thread (${threadId.slice(0, 6)}…)`),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: `t3x-ma-seg-btn ${activeScope === "global" ? "active" : ""}`,
                  disabled: isSaving,
                  onClick: () => handleSwitchScope("global"),
                },
                t("未覆盖线程默认", "Global Default"),
              ),
            ),
            activeScope === "thread" && draftState.hasThreadOverride
              ? h(
                  "button",
                  {
                    type: "button",
                    className: "t3x-ma-icon-btn",
                    disabled: !scopeReady || isSaving,
                    onClick: handleResetOverride,
                  },
                  t("恢复继承默认", "Reset Override"),
                )
              : null,
          ),
          h(
            "div",
            { className: "t3x-ma-hint" },
            activeScope === "thread"
              ? draftState.hasThreadOverride
                ? t("已独立覆盖当前线程，不影响其他对话。", "Thread override active.")
                : t("当前继承全局默认；修改后点确认将创建线程独立配置。", "Inheriting global default.")
              : t("全局默认禁止「直接自动派发」，从结构上防子线程递归。", "Global default locks confirm policy to prevent recursion."),
          ),
        )
      : null,

    h(
      "div",
      { className: "t3x-ma-row-col" },
      h("div", { className: "t3x-ma-label" }, t("路由模式", "Routing Mode")),
      h(
        "div",
        { className: "t3x-ma-mode-grid" },
        ...MODES.map((m) =>
          h(
            "button",
            {
              key: m.id,
              type: "button",
              className: `t3x-ma-mode-card ${draftState.routingMode === m.id ? "active" : ""}`,
              disabled: !scopeReady || isSaving,
              onClick: () => applyPatch({ routingMode: m.id }),
            },
            h("div", { className: "t3x-ma-mode-name" }, t(m.zh, m.en)),
            h("div", { className: "t3x-ma-mode-sub" }, t(m.subZh, m.subEn)),
          ),
        ),
      ),
    ),

    h(
      "div",
      { className: `t3x-ma-box ${draftState.routingMode === "off" ? "t3x-ma-dimmed" : ""}` },
      h(
        "div",
        { className: "t3x-ma-row" },
        h("span", { className: "t3x-ma-label" }, t("派发方式", "Dispatch")),
        h(
          "div",
          { className: "t3x-ma-seg" },
          h(
            "button",
            {
              type: "button",
              className: `t3x-ma-seg-btn ${draftState.dispatchPolicy === "confirm" ? "active" : ""}`,
              disabled: !scopeReady || isSaving,
              onClick: () => applyPatch({ dispatchPolicy: "confirm" }),
            },
            t("先确认", "Confirm"),
          ),
          h(
            "button",
            {
              type: "button",
              className: `t3x-ma-seg-btn ${draftState.dispatchPolicy === "auto" ? "active" : ""}`,
              disabled: isGlobalView || !scopeReady || isSaving,
              title: isGlobalView ? t("全局默认锁定先确认以防递归", "Blocked on global default") : "",
              onClick: () => applyPatch({ dispatchPolicy: "auto" }),
            },
            t("自动派发", "Auto (2h)"),
          ),
        ),
      ),
      countdownText ? h("div", { className: "t3x-ma-countdown" }, countdownText) : null,

      h(
        "div",
        { className: "t3x-ma-row" },
        h("span", { className: "t3x-ma-label" }, t("调度偏好", "Priority")),
        h(
          "div",
          { className: "t3x-ma-seg" },
          ...[
            ["balanced", "均衡", "Balanced"],
            ["quality", "极致质量", "Quality"],
            ["speed", "速度优先", "Speed"],
          ].map(([val, zh, en]) =>
            h(
              "button",
              {
                key: val,
                type: "button",
                className: `t3x-ma-seg-btn ${draftState.priority === val ? "active" : ""}`,
                disabled: !scopeReady || isSaving,
                onClick: () => applyPatch({ priority: val }),
              },
              t(zh, en),
            ),
          ),
        ),
      ),

      isMultiMode
        ? h(
            "div",
            { className: "t3x-ma-row" },
            h("span", { className: "t3x-ma-label" }, t("多模型个数", "Panel Size")),
            h(
              "div",
              { className: "t3x-ma-seg" },
              ...[2, 3, 4, 5].map((n) =>
                h(
                  "button",
                  {
                    key: n,
                    type: "button",
                    className: `t3x-ma-seg-btn ${Number(draftState.panelSize) === n ? "active" : ""}`,
                    disabled: !scopeReady || isSaving,
                    onClick: () => applyPatch({ panelSize: n }),
                  },
                  `${n}`,
                ),
              ),
            ),
          )
        : null,

      h(
        "div",
        { className: "t3x-ma-row-col" },
        h(
          "div",
          { className: "t3x-ma-row" },
          h(
            "span",
            { className: "t3x-ma-label" },
            isEditingSingle
              ? t("单模型白名单（独立）", "Single-Model Whitelist")
              : t("多模型白名单（独立）", "Multi-Model Whitelist"),
          ),
          h(
            "span",
            { className: "t3x-ma-hint" },
            enabledCount > 0
              ? t(`已开 ${enabledCount}/${ranking.length}`, `${enabledCount}/${ranking.length} on`)
              : t("请至少开启 1 个", "Enable at least 1"),
          ),
        ),
        draftState.routingMode === "smart"
          ? h(
              "div",
              { className: "t3x-ma-seg full" },
              h(
                "button",
                {
                  type: "button",
                  className: `t3x-ma-seg-btn ${smartTab === "multi" ? "active" : ""}`,
                  onClick: () => setSmartTab("multi"),
                },
                t("多模型白名单（会诊/复核）", "Multi Whitelist"),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: `t3x-ma-seg-btn ${smartTab === "single" ? "active" : ""}`,
                  onClick: () => setSmartTab("single"),
                },
                t("单模型白名单（单兵/速度）", "Single Whitelist"),
              ),
            )
          : null,
        h(
          "div",
          { className: "t3x-ma-toolbar" },
          ...availableFamilies.map((fam) =>
            h(
              "button",
              {
                key: fam,
                type: "button",
                className: `t3x-ma-chip ${familyFilter === fam ? "active" : ""}`,
                onClick: () => setFamilyFilter(fam),
              },
              fam === "all" ? t("全部", "All") : fam.toUpperCase(),
            ),
          ),
          h(
            "label",
            { className: "t3x-ma-only-on" },
            h("input", {
              type: "checkbox",
              checked: onlyEnabled,
              onChange: (e) => setOnlyEnabled(e.target.checked),
            }),
            t("仅看已开", "On only"),
          ),
        ),
        h(
          "div",
          { className: "t3x-ma-toolbar" },
          h(
            "button",
            { type: "button", className: "t3x-ma-chip", disabled: !scopeReady || isSaving, onClick: handlePresetFlagships },
            t("恢复推荐默认", "Defaults"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ma-chip",
              disabled: !scopeReady || isSaving,
              onClick: () => updateRanking(ranking.map((x) => ({ ...x, enabled: true }))),
            },
            t("全开", "All On"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ma-chip",
              disabled: !scopeReady || isSaving,
              onClick: () => updateRanking(ranking.map((x) => ({ ...x, enabled: false }))),
            },
            t("全关", "All Off"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "t3x-ma-chip",
              disabled: !scopeReady || isSaving,
              onClick: () => {
                const copy = ranking.map((x) => ({ ...x }));
                applyPatch({ singleModelRanking: copy, multiModelRanking: copy });
              },
            },
            isEditingSingle ? t("同步到多模型", "Copy to Multi") : t("同步到单模型", "Copy to Single"),
          ),
        ),
        h(
          "div",
          { className: "t3x-ma-rank-list" },
          visibleRows.length
            ? visibleRows
            : h("div", { className: "t3x-ma-hint", style: { textAlign: "center", padding: "8px 0" } }, t("无匹配模型", "No models")),
        ),
        h(
          "div",
          { className: "t3x-ma-add-row" },
          h("input", {
            type: "text",
            className: "t3x-ma-add-input",
            value: addInput,
            disabled: !scopeReady || isSaving,
            placeholder: t("手动添加模型 ID（回车加入顶部）", "Add model ID (Enter)"),
            onChange: (e) => setAddInput(e.target.value),
            onKeyDown: (e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                handleAddModel();
              }
            },
          }),
          h(
            "button",
            { type: "button", className: "t3x-ma-icon-btn", disabled: !scopeReady || isSaving || !addInput.trim(), onClick: handleAddModel },
            t("添加", "Add"),
          ),
        ),
      ),
    ),

    hasUnsaved
      ? h(
          "div",
          { className: "t3x-ma-confirm-bar" },
          h("span", { className: "t3x-ma-confirm-msg" }, t("有未保存的更改", "Unsaved changes")),
          h(
            "div",
            { className: "t3x-ma-confirm-btns" },
            h(
              "button",
              { type: "button", className: "t3x-ma-btn", disabled: isSaving, onClick: handleCancel },
              t("取消", "Cancel"),
            ),
            h(
              "button",
              { type: "button", className: "t3x-ma-btn primary", disabled: isSaving || !scopeReady, onClick: handleConfirm },
              isSaving ? t("保存中…", "Saving…") : t("确认保存", "Save"),
            ),
          ),
        )
      : null,
  );
}

function ChatOverlayPill({ threadKey, environmentId, providers, embedded }) {
  host.useLang();
  const t = host.t;
  const showOverlay = host.storage.use("showOverlay", true);
  const cliPath = host.storage.use("cliPath", "");
  const setupDismissed = host.storage.use("setupBannerDismissed", false);
  const threads = host.agent.useThreads();

  const [open, setOpen] = useState(false);
  const [summary, setSummary] = useState(null);
  const [connError, setConnError] = useState(false);
  const [editorDirty, setEditorDirty] = useState(false);
  const [setupInfo, setSetupInfo] = useState(null);
  const [settingUp, setSettingUp] = useState(false);
  const [setupNotice, setSetupNotice] = useState("");
  const [pos, setPos] = useState({ right: 18, bottom: 96, maxHeight: 560 });
  const anchorRef = useRef(null);
  const badgeInFlightRef = useRef(false);
  const dirtyRef = useRef(editorDirty);
  dirtyRef.current = editorDirty;

  const resolved = useMemo(
    () => resolveThread(threadKey, environmentId, threads),
    [threadKey, environmentId, threads],
  );
  const threadId = resolved.threadId;
  const isChild = resolved.child;
  const identityReady = resolved.ready;

  // Automatically sync live T3 providers/models into models_snapshot.json so users immediately see their real models
  useEffect(() => {
    if (embedded) return undefined;
    const source =
      Array.isArray(providers) && providers.length > 0
        ? providers
        : typeof host.agent?.providers === "function"
          ? host.agent.providers()
          : [];
    if (!Array.isArray(source) || source.length === 0) return undefined;
    let alive = true;
    syncProvidersIfChanged(source).then((res) => {
      if (!alive || !res?.changed) return;
      if (identityReady && !isChild) {
        host.server
          .call("getMode", { threadId, cliPath })
          .then((fresh) => {
            if (alive && fresh?.data && typeof fresh.data.routingMode === "string") {
              setSummary(fresh.data);
              setConnError(false);
            }
          })
          .catch(() => {});
      }
    });
    return () => {
      alive = false;
    };
  }, [embedded, providers, identityReady, isChild, threadId, cliPath]);

  // Check AI auto-routing setup status when popover opens
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    host.server
      .call("setupStatus")
      .then((res) => {
        if (alive && res) setSetupInfo(res);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [open]);

  const handleQuickSetup = useCallback(async () => {
    const ok = await host.confirm(
      t(
        "一键启用 AI 自动路由？\n将在本机写入免 Python 的 MCP 服务、模型速查 Skill 与全局 AGENTS.md 触发规则（随时可在插件设置中一键移除）。",
        "Enable AI auto-routing?\nThis installs the zero-Python MCP server, SKILL.md, and AGENTS.md trigger rule locally (can be removed cleanly anytime in extension settings).",
      ),
    );
    if (!ok) return;
    setSettingUp(true);
    setSetupNotice("");
    try {
      const res = await host.server.call("setupAutoRouting", {});
      setSetupInfo(res);
      setSetupNotice(t("已配置完成！新开对话或重启 T3 后自动生效。", "Configured! Start a new thread or restart T3 to take effect."));
    } catch (err) {
      setSetupNotice(err?.message || String(err));
    } finally {
      setSettingUp(false);
    }
  }, [t]);

  // Position pill cleanly right above the top-right edge of the main composer, rebinding ResizeObserver if composer remounts
  useEffect(() => {
    if (embedded || !showOverlay) return undefined;
    let raf = 0;
    let observedEl = null;
    const ro = typeof ResizeObserver === "function" ? new ResizeObserver(() => schedule()) : null;

    const measure = () => {
      raf = 0;
      const composer = host.dom.composer();
      if (ro && composer !== observedEl) {
        if (observedEl) ro.unobserve(observedEl);
        observedEl = composer;
        if (composer) ro.observe(composer);
      }
      if (!composer) {
        setPos((prev) =>
          prev.right === 18 && prev.bottom === 96 && prev.maxHeight === 560
            ? prev
            : { right: 18, bottom: 96, maxHeight: 560 },
        );
        return;
      }
      const rect = composer.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      const right = Math.max(12, Math.round(window.innerWidth - rect.right + 4));
      const bottom = Math.max(16, Math.round(window.innerHeight - rect.top + 8));
      const maxHeight = Math.max(220, Math.min(660, Math.round(rect.top - 56)));
      setPos((prev) =>
        prev.right === right && prev.bottom === bottom && prev.maxHeight === maxHeight
          ? prev
          : { right, bottom, maxHeight },
      );
    };
    const schedule = () => {
      if (!raf) raf = requestAnimationFrame(measure);
    };
    schedule();
    window.addEventListener("resize", schedule);
    const interval = setInterval(schedule, 1500);
    return () => {
      if (raf) cancelAnimationFrame(raf);
      if (ro) ro.disconnect();
      window.removeEventListener("resize", schedule);
      clearInterval(interval);
    };
  }, [embedded, showOverlay, threadKey]);

  // Lightweight background poll for pill badge while popover is closed (with in-flight + visibility guard)
  useEffect(() => {
    if (embedded || !showOverlay || isChild || !identityReady || open) return undefined;
    let alive = true;
    const loadBadge = async () => {
      if (badgeInFlightRef.current || (typeof document !== "undefined" && document.hidden)) return;
      badgeInFlightRef.current = true;
      try {
        const res = await host.server.call("getMode", { threadId, cliPath });
        if (!alive) return;
        if (res?.data && typeof res.data.routingMode === "string") {
          setSummary((prev) => (JSON.stringify(prev) === JSON.stringify(res.data) ? prev : res.data));
          setConnError(false);
        }
      } catch {
        if (alive) setConnError(true);
      } finally {
        badgeInFlightRef.current = false;
      }
    };
    loadBadge();
    const timer = setInterval(loadBadge, 5000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [embedded, showOverlay, isChild, identityReady, open, threadId, cliPath]);

  const handleSynced = useCallback((st) => {
    setSummary((prev) => (JSON.stringify(prev) === JSON.stringify(st) ? prev : st));
    setConnError(false);
  }, []);

  const requestClose = useCallback(async () => {
    if (dirtyRef.current) {
      const discard = await host.confirm(
        t("放弃未保存的更改？\n当前面板里有未保存的草稿，关闭后将丢失修改。", "Discard unsaved changes?\nClosing now will discard your draft."),
      );
      if (!discard) return;
    }
    setEditorDirty(false);
    setOpen(false);
  }, [t]);

  // Close popover on Escape or outside click (guarding unsaved drafts)
  useEffect(() => {
    if (!open) return undefined;
    const onKey = (e) => {
      if (e.key === "Escape") requestClose();
    };
    const onPointerDown = (e) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target)) {
        if (!dirtyRef.current) setOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, requestClose]);

  if (embedded || !showOverlay) return null;

  if (!identityReady) {
    return h(
      "div",
      { className: "t3x-ma-anchor", style: { right: `${pos.right}px`, bottom: `${pos.bottom}px` } },
      h(
        "div",
        { className: "t3x-ma-pill child", title: t("等待会话身份同步", "Waiting for thread identity") },
        h("span", { className: "t3x-ma-dot idle" }),
        h("span", null, t("Model Advisor · 识别会话中", "Model Advisor · Loading")),
      ),
    );
  }

  if (isChild) {
    return h(
      "div",
      { className: "t3x-ma-anchor", style: { right: `${pos.right}px`, bottom: `${pos.bottom}px` } },
      h(
        "div",
        {
          className: "t3x-ma-pill child",
          title: t("委派子线程：防递归保护已自动禁止二次路由", "Delegated child thread: routing disabled to prevent recursion"),
        },
        h("span", { className: "t3x-ma-dot idle" }),
        h("span", null, t("子线程 · 禁止路由", "Child · No Routing")),
      ),
    );
  }

  const modeMeta = MODE_MAP[summary?.routingMode || "off"] || MODES[0];
  const isMulti =
    summary && (summary.routingMode === "smart" || summary.routingMode === "council" || summary.routingMode === "perspectives");
  const modeLabel = isMulti
    ? `${t(modeMeta.zh, modeMeta.en)} · ${summary.panelSize}`
    : t(modeMeta.zh, modeMeta.en);
  const dotClass = connError
    ? "t3x-ma-dot err"
    : !summary || summary.routingMode === "off"
      ? "t3x-ma-dot idle"
      : "t3x-ma-dot";

  return h(
    "div",
    {
      ref: anchorRef,
      className: "t3x-ma-anchor",
      style: { right: `${pos.right}px`, bottom: `${pos.bottom}px` },
    },
    open
      ? h(
          "div",
          {
            className: "t3x-ma-popover",
            role: "dialog",
            "aria-label": "Model Advisor",
            style: { maxHeight: `${pos.maxHeight}px` },
          },
          h(
            "div",
            { className: "t3x-ma-pop-head" },
            h(
              "div",
              { className: "t3x-ma-pop-title" },
              h("span", { className: dotClass }),
              h("span", null, "Model Advisor"),
              editorDirty ? h("span", { className: "t3x-ma-pill-tag dirty" }, t("未保存", "Draft")) : null,
            ),
            h(
              "div",
              { className: "t3x-ma-pop-actions" },
              h(
                "button",
                {
                  type: "button",
                  className: "t3x-ma-icon-btn",
                  onClick: async () => {
                    if (dirtyRef.current) {
                      const ok = await host.confirm(t("放弃未保存的更改并打开设置？", "Discard draft and open settings?"));
                      if (!ok) return;
                    }
                    setEditorDirty(false);
                    setOpen(false);
                    host.openSettings();
                  },
                },
                t("设置", "Settings"),
              ),
              h(
                "button",
                { type: "button", className: "t3x-ma-icon-btn", onClick: requestClose },
                "✕",
              ),
            ),
          ),
          h(
            "div",
            { className: "t3x-ma-pop-body" },
            setupInfo && !setupInfo.ready && !setupDismissed
              ? h(
                  "div",
                  { className: "t3x-ma-setup-banner" },
                  h(
                    "span",
                    { className: "t3x-ma-setup-text" },
                    t(
                      "AI 自动路由尚未配置（当前仅保存模式，点击即可免 Python 一键启用）",
                      "AI auto-routing not configured yet (modes save locally; 1-click zero-Python setup)",
                    ),
                  ),
                  h(
                    "div",
                    { className: "t3x-ma-setup-actions" },
                    h(
                      "button",
                      {
                        type: "button",
                        className: "t3x-ma-btn primary",
                        disabled: settingUp,
                        onClick: handleQuickSetup,
                      },
                      settingUp ? t("配置中…", "Setting up…") : t("一键启用", "Enable"),
                    ),
                    h(
                      "button",
                      {
                        type: "button",
                        className: "t3x-ma-icon-btn",
                        title: t("稍后再说", "Dismiss"),
                        onClick: () => host.storage.set("setupBannerDismissed", true),
                      },
                      "×",
                    ),
                  ),
                )
              : null,
            setupNotice ? h("div", { className: "t3x-ma-toast" }, setupNotice) : null,
            h(ModeEditorPanel, {
              threadId,
              allowThreadScope: true,
              onSynced: handleSynced,
              onDirtyChange: setEditorDirty,
            }),
          ),
        )
      : null,
    h(
      "button",
      {
        type: "button",
        className: `t3x-ma-pill ${open ? "open" : ""}`,
        onClick: () => {
          if (open) requestClose();
          else setOpen(true);
        },
        title: t("点击切换当前线程的模型路由模式与白名单", "Toggle Model Advisor routing controls"),
      },
      h("span", { className: dotClass }),
      h("span", null, connError ? t("Model Advisor · 离线", "Model Advisor · Offline") : modeLabel),
      summary && summary.routingMode !== "off"
        ? h(
            "span",
            { className: `t3x-ma-pill-tag ${summary.dispatchPolicy === "auto" ? "auto" : ""}` },
            summary.dispatchPolicy === "auto" ? t("自动", "Auto") : t("确认", "Confirm"),
          )
        : null,
      summary && summary.hasThreadOverride
        ? h("span", { className: "t3x-ma-pill-tag" }, t("线程", "Thread"))
        : null,
      editorDirty ? h("span", { className: "t3x-ma-pill-tag dirty" }, t("未保存", "Draft")) : null,
    ),
  );
}

function SettingsView({ ui }) {
  host.useLang();
  const t = host.t;
  const showOverlay = host.storage.use("showOverlay", true);
  const savedCliPath = host.storage.use("cliPath", "");
  const [draftCliPath, setDraftCliPath] = useState(savedCliPath);
  const [status, setStatus] = useState(null);
  const [testing, setTesting] = useState(false);
  const [setupBusy, setSetupBusy] = useState(false);
  const [setupMsg, setSetupMsg] = useState(null);
  const statusSeqRef = useRef(0);

  useEffect(() => {
    setDraftCliPath(savedCliPath);
  }, [savedCliPath]);

  const checkStatus = useCallback(
    async (overridePath) => {
      const seq = ++statusSeqRef.current;
      const targetPath = typeof overridePath === "string" ? overridePath : savedCliPath;
      setTesting(true);
      try {
        const res = await host.server.call("status", { cliPath: targetPath });
        if (seq === statusSeqRef.current) setStatus(res);
      } catch (err) {
        if (seq === statusSeqRef.current) setStatus({ ok: false, error: err?.message || String(err) });
      } finally {
        if (seq === statusSeqRef.current) setTesting(false);
      }
    },
    [savedCliPath],
  );

  // Also sync providers when user opens Settings directly before opening a chat
  useEffect(() => {
    let alive = true;
    const lastProviders = host.chat?.last?.()?.providers;
    const source =
      Array.isArray(lastProviders) && lastProviders.length > 0
        ? lastProviders
        : typeof host.agent?.providers === "function"
          ? host.agent.providers()
          : [];
    if (Array.isArray(source) && source.length > 0) {
      syncProvidersIfChanged(source).then((res) => {
        if (alive && res?.changed) checkStatus();
      });
    }
    return () => {
      alive = false;
    };
  }, [checkStatus]);

  useEffect(() => {
    checkStatus();
  }, [checkStatus]);

  const commitCliPath = () => {
    const cleaned = String(draftCliPath || "").trim();
    if (cleaned !== savedCliPath) {
      host.storage.set("cliPath", cleaned);
    }
  };

  const handleSetupAutoRouting = async () => {
    const ok = await host.confirm(
      t(
        "一键配置 AI 自动路由（无需 Python）？\n将把内置 Node MCP 服务写入 T3 设置，并安装全局 SKILL.md 与 AGENTS.md 触发规则（已有内容不会被覆盖，随时可一键移除）。",
        "Configure AI auto-routing (zero Python)?\nThis registers the built-in Node MCP server in T3 settings and installs global SKILL.md + AGENTS.md routing rules (existing content is preserved; cleanly removable anytime).",
      ),
    );
    if (!ok) return;
    setSetupBusy(true);
    setSetupMsg(null);
    try {
      const res = await host.server.call("setupAutoRouting", {});
      host.storage.set("setupBannerDismissed", false);
      setSetupMsg({
        isErr: false,
        text: t(
          "已配置完成！新开对话或重启 T3 Code 后，AI 将自动读取并遵循你设置的路由模式。",
          "Setup complete! Start a new thread or restart T3 Code for agents to pick up routing automatically.",
        ),
      });
      setStatus((prev) => (prev ? { ...prev, setup: res } : prev));
      await checkStatus();
    } catch (err) {
      setSetupMsg({ isErr: true, text: err?.message || String(err) });
    } finally {
      setSetupBusy(false);
    }
  };

  const handleRemoveAutoRouting = async () => {
    const ok = await host.confirm(
      t(
        "移除 Model Advisor 自动路由配置？\n将从 T3 设置移除内置 MCP，并清理 AGENTS.md 中的触发规则段落与全局 SKILL.md（保留你的模式和偏好数据）。",
        "Remove Model Advisor auto-routing setup?\nThis removes the built-in MCP entry from T3 settings, strips the marked AGENTS.md trigger block, and deletes the installed SKILL.md (your mode and preference files are kept).",
      ),
      { variant: "destructive" },
    );
    if (!ok) return;
    setSetupBusy(true);
    setSetupMsg(null);
    try {
      const res = await host.server.call("removeAutoRouting", {});
      setSetupMsg({
        isErr: false,
        text: t("已移除自动路由配置（模式数据仍保留在 ~/.model-advisor/）。", "Auto-routing setup removed (mode data kept in ~/.model-advisor/)."),
      });
      setStatus((prev) => (prev ? { ...prev, setup: res } : prev));
      await checkStatus();
    } catch (err) {
      setSetupMsg({ isErr: true, text: err?.message || String(err) });
    } finally {
      setSetupBusy(false);
    }
  };

  const statusText = !status
    ? t("正在检测后端连接…", "Checking backend…")
    : status.ok
      ? status.transport === "http"
        ? t(`已连接回环面板 (127.0.0.1:${status.port}, v${status.version || "?"})`, `Connected to loopback panel :${status.port}`)
        : status.transport === "builtin"
          ? t(
              `内置 Node 引擎就绪 (v${status.version || "?"}，已同步 ${status.liveModelsCount || 0} 个模型)`,
              `Built-in Node engine ready (v${status.version || "?"}, ${status.liveModelsCount || 0} live models)`,
            )
          : t(`CLI 直连就绪 (${status.cli}, v${status.version || "?"})`, `CLI bridge ready (${status.cli})`)
      : t(`未连接：${status.error || "请检查后端配置"}`, `Disconnected: ${status.error || "Check backend configuration"}`);

  const setup = status?.setup || null;
  const mcpLabel = !setup
    ? t("检测中…", "Checking…")
    : setup.mcpKind === "builtin-node" && setup.mcpReady
      ? t("MCP: 内置 Node 已就绪", "MCP: Built-in Node ready")
      : setup.mcpKind === "python" && setup.mcpReady
        ? t("MCP: Python 已就绪", "MCP: Python ready")
        : setup.mcpReady
          ? t("MCP: 已配置", "MCP: Configured")
          : t("MCP: 未配置", "MCP: Not configured");
  const rulesLabel = !setup
    ? ""
    : setup.rulesReady
      ? t(`触发规则: 已写入 (${(setup.managedAgents?.length || 0) + (setup.manualAgents?.length || 0)})`, `Rules: Configured (${(setup.managedAgents?.length || 0) + (setup.manualAgents?.length || 0)})`)
      : t("触发规则: 未配置", "Rules: Not configured");
  const skillLabel = !setup
    ? ""
    : setup.skillReady
      ? t("Skill: 已安装", "Skill: Installed")
      : t("Skill: 未安装", "Skill: Not installed");

  const setupDesc = !setup
    ? t("正在检测本机 MCP、全局规则与 Skill 状态…", "Checking local MCP, AGENTS.md rules, and SKILL.md…")
    : setup.ready
      ? t(
          "已启用自动路由：新开对话后 AI 每轮会自动查询当前线程的 Model Advisor 配置。",
          "Auto-routing is active: agents automatically read and follow this thread's Model Advisor mode.",
        )
      : t(
          "点击右侧按钮即可零 Python 一键写入内置 MCP 服务、全局 SKILL.md 与 AGENTS.md 触发规则，让 AI 真正执行你在胶囊里选择的模式。",
          "One-click zero-Python setup registers the built-in MCP server, SKILL.md, and AGENTS.md trigger rules so agents follow your selected modes.",
        );

  return h(
    "div",
    { style: { display: "flex", flexDirection: "column", gap: "16px" } },
    h(
      ui.Section,
      { title: t("连接与自动路由", "Engine & Auto-Routing") },
      h(ui.Row, {
        title: t("后端引擎状态", "Backend Engine"),
        description: statusText,
        control: h(
          ui.Button,
          { size: "xs", variant: "outline", disabled: testing, onClick: () => checkStatus() },
          testing ? t("检测中…", "Checking…") : t("重新检测", "Test"),
        ),
      }),
      h(
        ui.Row,
        {
          title: t("AI 自动路由一键配置（免 Python）", "One-Click AI Auto-Routing (Zero Python)"),
          description: setupDesc,
          control: h(
            "div",
            { style: { display: "flex", gap: "6px", alignItems: "center", flexWrap: "wrap" } },
            h(
              ui.Button,
              {
                size: "xs",
                variant: setup?.ready ? "outline" : "default",
                disabled: setupBusy,
                onClick: handleSetupAutoRouting,
              },
              setupBusy
                ? t("处理中…", "Working…")
                : setup?.ready
                  ? t("修复 / 更新配置", "Repair / Update")
                  : t("一键配置自动路由", "One-Click Setup"),
            ),
            setup?.canRemoveManaged
              ? h(
                  ui.Button,
                  {
                    size: "xs",
                    variant: "outline",
                    disabled: setupBusy,
                    onClick: handleRemoveAutoRouting,
                  },
                  t("移除配置", "Remove"),
                )
              : null,
          ),
        },
        setup
          ? h(
              "div",
              { className: "t3x-ma-setup-pills" },
              h("span", { className: `t3x-ma-status-pill ${setup.mcpReady ? "ok" : ""}` }, mcpLabel),
              h("span", { className: `t3x-ma-status-pill ${setup.rulesReady ? "ok" : ""}` }, rulesLabel),
              h("span", { className: `t3x-ma-status-pill ${setup.skillReady ? "ok" : ""}` }, skillLabel),
            )
          : null,
        setupMsg
          ? h("div", { className: `t3x-ma-toast ${setupMsg.isErr ? "err" : ""}`, style: { marginTop: "6px" } }, setupMsg.text)
          : null,
      ),
      h(ui.Row, {
        title: t("在输入框上方显示模式胶囊", "Show Composer Mode Pill"),
        description: t("在每个主会话输入框右上沿悬浮当前模式胶囊，点击即可切换当前线程配置。", "Anchor a quick mode pill above the main chat composer."),
        control: h(ui.Switch, {
          checked: Boolean(showOverlay),
          onCheckedChange: (val) => host.storage.set("showOverlay", Boolean(val)),
        }),
      }),
      h(ui.Row, {
        title: t("自定义 CLI / Python 路径（高级可选）", "Custom CLI / Python Path (Advanced)"),
        description: t("留空则自动使用内置 Node 引擎（如已运行 Python 回环面板则自动复用）；仅在你想强制指定外部 CLI 时填写。", "Leave empty to use the built-in Node engine automatically (reusing a running panel if present)."),
        control: h(
          "div",
          { style: { display: "flex", gap: "6px", alignItems: "center" } },
          h(ui.Input, {
            value: draftCliPath,
            placeholder: t("留空使用内置引擎", "Empty = built-in engine"),
            onChange: (e) => setDraftCliPath(e.target.value),
            onBlur: commitCliPath,
            onKeyDown: (e) => {
              if (e.key === "Enter") commitCliPath();
            },
          }),
          draftCliPath.trim() !== savedCliPath
            ? h(ui.Button, { size: "xs", variant: "outline", onClick: commitCliPath }, t("应用", "Apply"))
            : null,
        ),
      }),
    ),
    h(
      ui.Section,
      {
        title: t("全局默认路由配置（未覆盖线程生效）", "Global Default Routing"),
      },
      h(ModeEditorPanel, { threadId: "", allowThreadScope: false }),
    ),
  );
}

const unregisterOverlay = host.register("chat.overlay", ChatOverlayPill);
const unregisterSettings = host.settings(SettingsView);

return () => {
  unregisterOverlay();
  if (typeof unregisterSettings === "function") unregisterSettings();
};

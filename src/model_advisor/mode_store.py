"""Persistent per-thread & global-default routing mode store (v2.5 unified API & hardened)."""

from __future__ import annotations

import json
import os
import shutil
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .file_utils import atomic_write_json, file_lock

PACKAGE_VERSION = "0.2.5"

VALID_ROUTING_MODES: tuple[str, ...] = (
    "off",
    "smart",
    "single",
    "council",
    "perspectives",
    "maker_checker",
)

VALID_DISPATCH_POLICIES: tuple[str, ...] = ("confirm", "auto")
VALID_PRIORITIES: tuple[str, ...] = ("balanced", "quality", "speed")

DEFAULT_AUTO_TTL_SECONDS = 7200  # 2 hours: auto dispatch safely expires back to confirm
MAX_TRACKED_THREADS = 200
MAX_MODEL_RANKING_ITEMS = 64

DEFAULT_SINGLE_ENABLED_ORDER: tuple[str, ...] = ("gemini-4-neon",)
DEFAULT_MULTI_ENABLED_ORDER: tuple[str, ...] = (
    "gemini-4-neon",
    "claude-opus-5-5",
    "gpt-6.2-sol",
)
DEFAULT_PRIORITY: str = "quality"

DEFAULT_MODEL_RANKING: tuple[dict[str, Any], ...] = (
    {"id": "gemini-4-neon", "label": "Gemini 4 Neon", "family": "gemini", "tier": "flagship", "enabled": True, "effort": "high"},
    {"id": "claude-opus-5-5", "label": "Claude Opus 5.5", "family": "claude", "tier": "flagship", "enabled": True, "effort": "high"},
    {"id": "gpt-6.2-sol", "label": "GPT-6.2 Sol", "family": "gpt", "tier": "flagship", "enabled": True, "effort": "high"},
)

MODE_LABELS_ZH: dict[str, str] = {
    "off": "普通对话（关闭自动路由）",
    "smart": "智能托管（自动判定模式）",
    "single": "单模型优选",
    "council": "多模型并发会诊",
    "perspectives": "多视角并行审查",
    "maker_checker": "主做 + 异模型复核",
}

POLICY_LABELS_ZH: dict[str, str] = {
    "confirm": "先确认再派发",
    "auto": "直接自动派发",
}

PRIORITY_LABELS_ZH: dict[str, str] = {
    "balanced": "均衡",
    "quality": "极致质量",
    "speed": "速度优先",
}

ANTI_RECURSION_GUARD = (
    "【执行约束】你当前作为被委托的子专家独立执行本任务，请直接完成分析或实现；"
    "严禁调用 model-advisor 的路由工具，也严禁再发起子任务或递归委托。"
)

GLOBAL_AUTO_BLOCKED_MSG = (
    "为防止子线程继承自动派发引发递归扩散，全局默认配置仅允许「先确认再派发（confirm）」；"
    "如需开启免确认自动派发，请仅针对具体线程设置。"
)

_FAMILY_PLACEHOLDERS = frozenset({"claude", "gpt", "gemini", "grok"})


def _now() -> datetime:
    return datetime.now(timezone.utc).astimezone()


def get_mode_path() -> Path:
    override = os.environ.get("MODEL_ADVISOR_MODE_PATH")
    if override:
        return Path(override)
    return Path.home() / ".model-advisor" / "mode.json"


def get_models_snapshot_path() -> Path:
    override = os.environ.get("MODEL_ADVISOR_MODELS_PATH")
    if override:
        return Path(override)
    return get_mode_path().parent / "models_snapshot.json"


def _infer_family(model_id: str, driver_kind: str = "") -> str:
    lower = f"{model_id} {driver_kind}".lower()
    if any(k in lower for k in ("claude", "opus", "sonnet", "haiku", "fable")):
        return "claude"
    if any(k in lower for k in ("gemini", "orchestrator", "antigravity")):
        return "gemini"
    if any(k in lower for k in ("gpt", "codex", "o1", "o3", "o4", "openai")):
        return "gpt"
    if any(k in lower for k in ("grok", "xai")):
        return "grok"
    return (driver_kind or "other").lower()


def _infer_tier(model_id: str) -> str:
    tokens = {t for t in model_id.lower().replace("_", "-").replace("/", "-").replace(".", "-").split("-") if t}
    if "orchestrator" in tokens:
        return "orchestrator"
    if tokens & {"haiku", "luna", "hydrogen", "mini", "nano", "flash", "lite", "argon", "fast", "instant"}:
        return "fast"
    if tokens & {"opus", "sol", "neon", "astra", "terra", "sonnet", "pro", "max", "ultra"}:
        return "flagship"
    return "balanced"


def _default_sort_rank(item: dict[str, Any]) -> tuple[int, int, str]:
    mid = str(item.get("id") or "").lower()
    priority_table = {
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
    }
    if mid in priority_table:
        return (0, priority_table[mid], mid)
    tier_order = {"flagship": 1, "balanced": 2, "orchestrator": 3, "fast": 4}
    return (1, tier_order.get(str(item.get("tier") or "balanced"), 3), mid)


def _default_effort_for_options(option_values: list[str]) -> str:
    return "high" if "high" in option_values else "auto"


def sync_live_models(capabilities: str | dict[str, Any]) -> list[dict[str, Any]]:
    """Extract live dispatchable concrete models from T3 `orchestrator_capabilities` and persist snapshot."""
    caps = json.loads(capabilities) if isinstance(capabilities, str) else capabilities
    if not isinstance(caps, dict):
        raise ValueError("capabilities must be a JSON object from orchestrator_capabilities.")

    extracted: list[dict[str, Any]] = []
    seen: set[tuple[str, str]] = set()
    for prov in caps.get("providers") or []:
        if not isinstance(prov, dict):
            continue
        pid = str(prov.get("providerInstanceId") or "").strip()
        pname = str(prov.get("displayName") or pid).strip()
        driver = str(prov.get("driverKind") or "").strip()
        constraints = [str(c) for c in (prov.get("constraints") or [])]
        is_disabled = any("disabled" in c.lower() for c in constraints)
        dispatchable = bool(prov.get("canRunChildTask", False)) and not is_disabled
        if not dispatchable:
            continue

        for m in prov.get("models") or []:
            if not isinstance(m, dict):
                continue
            mid = str(m.get("id") or "").strip()
            if not mid or (pid, mid) in seen:
                continue
            seen.add((pid, mid))
            label = str(m.get("label") or mid).strip()
            option_id = ""
            option_values: list[str] = []
            for opt in m.get("options") or []:
                if not isinstance(opt, dict):
                    continue
                oid = str(opt.get("id") or "")
                if oid in ("reasoningEffort", "thought_level", "effort"):
                    option_id = oid
                    option_values = [str(v) for v in (opt.get("values") or [])]
                    break
            tier = _infer_tier(mid)
            extracted.append(
                {
                    "id": mid,
                    "providerInstanceId": pid,
                    "providerName": pname,
                    "label": label,
                    "family": _infer_family(mid, driver),
                    "tier": tier,
                    "optionId": option_id,
                    "optionValues": option_values,
                    "enabled": mid.lower() in DEFAULT_MULTI_ENABLED_ORDER,
                    "effort": _default_effort_for_options(option_values),
                }
            )

    extracted.sort(key=_default_sort_rank)
    if extracted and not any(x["enabled"] for x in extracted):
        for x in extracted[: min(3, len(extracted))]:
            x["enabled"] = True

    snap_path = get_models_snapshot_path()
    with file_lock(snap_path):
        atomic_write_json(
            snap_path,
            {
                "version": 1,
                "updatedAt": _now().isoformat(timespec="seconds"),
                "models": extracted,
            },
        )
    return extracted


def load_live_models_snapshot() -> list[dict[str, Any]]:
    snap_path = get_models_snapshot_path()
    if not snap_path.exists():
        return []
    try:
        data = json.loads(snap_path.read_text(encoding="utf-8"))
        models = data.get("models") if isinstance(data, dict) else None
        return [m for m in models if isinstance(m, dict) and m.get("id")] if isinstance(models, list) else []
    except Exception:
        return []


def _default_ranking_list(kind: str = "multi", live: list[dict[str, Any]] | None = None) -> list[dict[str, Any]]:
    live_list = load_live_models_snapshot() if live is None else live
    preferred = DEFAULT_SINGLE_ENABLED_ORDER if kind == "single" else DEFAULT_MULTI_ENABLED_ORDER
    pref_index = {mid: idx for idx, mid in enumerate(preferred)}
    if live_list:
        items: list[dict[str, Any]] = []
        for m in live_list[:MAX_MODEL_RANKING_ITEMS]:
            copy = dict(m)
            mid = str(copy.get("id") or "").lower()
            opt_vals = list(copy.get("optionValues") or [])
            copy["enabled"] = mid in pref_index
            copy["effort"] = _default_effort_for_options(opt_vals)
            items.append(copy)
        items.sort(
            key=lambda m: (
                0 if str(m.get("id") or "").lower() in pref_index else 1,
                pref_index.get(str(m.get("id") or "").lower(), 99),
                _default_sort_rank(m),
            )
        )
        if items and not any(x["enabled"] for x in items):
            limit = 1 if kind == "single" else min(3, len(items))
            for x in items[:limit]:
                x["enabled"] = True
        return items

    fallback = [dict(x) for x in DEFAULT_MODEL_RANKING]
    for x in fallback:
        x["enabled"] = str(x["id"]).lower() in pref_index
    return fallback


def _item_key(item: dict[str, Any]) -> str:
    pid = str(item.get("providerInstanceId") or "").strip().lower()
    mid = str(item.get("id") or "").strip().lower()
    return f"{pid}::{mid}" if pid else mid


def _compact_ranking_for_disk(ranking: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Store only minimal identity + user choices on disk (metadata is rehydrated from snapshot on read)."""
    compact: list[dict[str, Any]] = []
    for item in ranking:
        entry: dict[str, Any] = {
            "id": str(item.get("id") or ""),
            "enabled": bool(item.get("enabled", True)),
        }
        pid = str(item.get("providerInstanceId") or "").strip()
        if pid:
            entry["providerInstanceId"] = pid
        effort = str(item.get("effort") or "auto").strip()
        if effort and effort != "auto":
            entry["effort"] = effort
        compact.append(entry)
    return compact


def _compact_entry_for_disk(entry: dict[str, Any]) -> dict[str, Any]:
    """Strip derived/redundant fields before persisting to mode.json."""
    return {
        "routingMode": entry["routingMode"],
        "dispatchPolicy": entry["dispatchPolicy"],
        "panelSize": entry["panelSize"],
        "priority": entry["priority"],
        "singleModelRanking": _compact_ranking_for_disk(entry.get("singleModelRanking") or []),
        "multiModelRanking": _compact_ranking_for_disk(entry.get("multiModelRanking") or []),
        "autoExpiresAt": entry.get("autoExpiresAt"),
        "updatedAt": entry["updatedAt"],
        "updatedBy": entry["updatedBy"],
    }


def _normalize_model_ranking(
    raw: Any,
    *,
    merge_live: bool = False,
    kind: str = "multi",
    live: list[dict[str, Any]] | None = None,
) -> list[dict[str, Any]]:
    """Normalize & rehydrate ranking items from live snapshot.

    Handles:
    - Pure family lists AND mixed family + concrete model lists (expands family entries into matching live concrete models,
      preserving relative family ordering and enablement!).
    - Strict `(providerInstanceId, modelId)` matching when `providerInstanceId` is specified (never borrows another channel's options).
    """
    live_list = load_live_models_snapshot() if live is None else live
    live_by_key = {_item_key(m): m for m in live_list}
    # Only use bare-id lookup when model ID is unambiguous across live providers
    id_counts: dict[str, int] = {}
    live_by_unique_id: dict[str, dict[str, Any]] = {}
    for m in live_list:
        mid_low = str(m["id"]).lower()
        id_counts[mid_low] = id_counts.get(mid_low, 0) + 1
        live_by_unique_id[mid_low] = m

    if not isinstance(raw, list) or not raw:
        return _default_ranking_list(kind=kind, live=live_list)

    cleaned: list[dict[str, Any]] = []
    index_by_key: dict[str, int] = {}
    from_family: set[str] = set()

    for item in raw:
        if isinstance(item, dict):
            mid = str(item.get("id") or "").strip()
            pid = str(item.get("providerInstanceId") or "").strip()
            enabled = bool(item.get("enabled", True))
            has_explicit_effort = "effort" in item and str(item.get("effort") or "").strip() != ""
            effort = str(item.get("effort") or "auto").strip() or "auto"
            custom_label = str(item.get("label") or "").strip()
            custom_pname = str(item.get("providerName") or "").strip()
            custom_family = str(item.get("family") or "").strip()
            custom_tier = str(item.get("tier") or "").strip()
        else:
            mid = str(item).strip()
            pid = ""
            enabled = True
            has_explicit_effort = False
            effort = "auto"
            custom_label = ""
            custom_pname = ""
            custom_family = ""
            custom_tier = ""

        if not mid:
            continue

        mid_low = mid.lower()
        # Expand family placeholder (e.g. "claude", "gpt", "gemini") into live concrete models when snapshot exists
        if not pid and mid_low in _FAMILY_PLACEHOLDERS and live_list:
            fam_models = [m for m in live_list if str(m.get("family") or "").lower() == mid_low]
            if fam_models:
                # Preserve family order; if enabled, enable its flagship(s) (or first available if no flagship)
                has_flagship = any(m.get("tier") == "flagship" for m in fam_models)
                for idx_f, fm in enumerate(fam_models):
                    k = _item_key(fm)
                    if k in index_by_key or str(fm["id"]).lower() in index_by_key or len(cleaned) >= MAX_MODEL_RANKING_ITEMS:
                        continue
                    copy = dict(fm)
                    if not enabled:
                        copy["enabled"] = False
                    else:
                        copy["enabled"] = (fm.get("tier") == "flagship") if has_flagship else (idx_f == 0)
                    if effort != "auto" and effort in (copy.get("optionValues") or []):
                        copy["effort"] = effort
                    index_by_key[k] = len(cleaned)
                    from_family.add(k)
                    cleaned.append(copy)
                continue

        # Concrete model lookup: if providerInstanceId is provided, match ONLY that exact (provider, model)
        if pid:
            meta = live_by_key.get(f"{pid.lower()}::{mid_low}")
        else:
            meta = live_by_unique_id.get(mid_low) if id_counts.get(mid_low) == 1 else None

        entry_pid = pid or (str(meta.get("providerInstanceId") or "") if meta else "")
        dedup_key = f"{entry_pid.lower()}::{mid_low}" if entry_pid else mid_low

        opt_values = list(meta.get("optionValues") or []) if meta else (
            list(item.get("optionValues") or []) if isinstance(item, dict) else []
        )
        if effort != "auto" and opt_values and effort not in opt_values:
            effort = "auto"

        if dedup_key in index_by_key:
            # Concrete model entry overrides an earlier family-placeholder expansion
            if dedup_key in from_family:
                target = cleaned[index_by_key[dedup_key]]
                target["enabled"] = enabled
                if has_explicit_effort:
                    target_opts = list(target.get("optionValues") or [])
                    target["effort"] = effort if (effort == "auto" or not target_opts or effort in target_opts) else "auto"
                from_family.discard(dedup_key)
            continue

        # Bare ambiguous concrete ID appearing after family expansion: override matching family-expanded entries
        if not pid and meta is None and id_counts.get(mid_low, 0) > 1:
            matched_fam_keys = [k for k in list(from_family) if k.endswith(f"::{mid_low}")]
            if matched_fam_keys:
                for k in matched_fam_keys:
                    target = cleaned[index_by_key[k]]
                    target["enabled"] = enabled
                    if has_explicit_effort:
                        target_opts = list(target.get("optionValues") or [])
                        target["effort"] = effort if (effort == "auto" or not target_opts or effort in target_opts) else "auto"
                    from_family.discard(k)
                index_by_key[mid_low] = index_by_key[matched_fam_keys[0]]
                continue

        index_by_key[dedup_key] = len(cleaned)

        cleaned.append(
            {
                "id": mid,
                "providerInstanceId": entry_pid,
                "providerName": (str(meta.get("providerName") or "") if meta else custom_pname),
                "label": (str(meta.get("label") or "") if meta else (custom_label or mid)),
                "family": (str(meta.get("family") or "") if meta else (custom_family or _infer_family(mid))),
                "tier": (str(meta.get("tier") or "") if meta else (custom_tier or _infer_tier(mid))),
                "optionId": (str(meta.get("optionId") or "") if meta else (str(item.get("optionId") or "") if isinstance(item, dict) else "")),
                "optionValues": opt_values,
                "enabled": enabled,
                "effort": effort,
                **({"stale": True} if (live_list and pid and meta is None) else {}),
            }
        )
        if len(cleaned) >= MAX_MODEL_RANKING_ITEMS:
            break

    if merge_live and live_list:
        for m in live_list:
            k = _item_key(m)
            if k not in index_by_key and str(m["id"]).lower() not in index_by_key:
                if len(cleaned) >= MAX_MODEL_RANKING_ITEMS:
                    break
                index_by_key[k] = len(cleaned)
                extra = dict(m)
                extra["enabled"] = False
                cleaned.append(extra)

    return cleaned or _default_ranking_list(kind=kind, live=live_list)


def default_mode_state(live: list[dict[str, Any]] | None = None) -> dict[str, Any]:
    live_list = load_live_models_snapshot() if live is None else live
    single_default = _default_ranking_list(kind="single", live=live_list)
    multi_default = _default_ranking_list(kind="multi", live=live_list)
    return {
        "routingMode": "off",
        "dispatchPolicy": "confirm",
        "panelSize": 3,
        "priority": DEFAULT_PRIORITY,
        "singleModelRanking": single_default,
        "multiModelRanking": multi_default,
        "modelRanking": [dict(x) for x in multi_default],
        "autoExpiresAt": None,
        "updatedAt": _now().isoformat(timespec="seconds"),
        "updatedBy": "default",
    }


def _parse_iso(ts: Any) -> datetime | None:
    if not ts or not isinstance(ts, str):
        return None
    try:
        dt = datetime.fromisoformat(ts)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt
    except ValueError:
        return None


def _normalize_entry(
    raw: dict[str, Any] | None,
    *,
    allow_auto: bool = True,
    merge_live: bool = False,
    live: list[dict[str, Any]] | None = None,
) -> tuple[dict[str, Any], bool]:
    live_list = load_live_models_snapshot() if live is None else live
    src = raw if isinstance(raw, dict) else {}

    mode = str(src.get("routingMode") or "off")
    if mode not in VALID_ROUTING_MODES:
        mode = "off"

    policy = str(src.get("dispatchPolicy") or "confirm")
    if policy not in VALID_DISPATCH_POLICIES:
        policy = "confirm"

    priority = str(src.get("priority") or DEFAULT_PRIORITY)
    if priority not in VALID_PRIORITIES:
        priority = DEFAULT_PRIORITY

    try:
        panel_size = max(2, min(5, int(src.get("panelSize", 3))))
    except (TypeError, ValueError):
        panel_size = 3

    legacy_rank = src.get("modelRanking") if "modelRanking" in src else src.get("modelOrder")
    single_rank = _normalize_model_ranking(
        src.get("singleModelRanking") if "singleModelRanking" in src else legacy_rank,
        merge_live=merge_live,
        kind="single",
        live=live_list,
    )
    multi_rank = _normalize_model_ranking(
        src.get("multiModelRanking") if "multiModelRanking" in src else legacy_rank,
        merge_live=merge_live,
        kind="multi",
        live=live_list,
    )
    active_rank = single_rank if mode == "single" else multi_rank

    auto_expires_at = src.get("autoExpiresAt") if isinstance(src.get("autoExpiresAt"), str) else None
    auto_expired = False

    if not allow_auto or mode == "off":
        # Structural safety + clean off-state: off never carries a dangling `auto` policy
        policy = "confirm"
        auto_expires_at = None
    elif policy == "auto":
        exp_dt = _parse_iso(auto_expires_at)
        if exp_dt is None or _now() >= exp_dt:
            policy = "confirm"
            auto_expires_at = None
            auto_expired = True
    else:
        auto_expires_at = None

    state = {
        "routingMode": mode,
        "dispatchPolicy": policy,
        "panelSize": panel_size,
        "priority": priority,
        "singleModelRanking": single_rank,
        "multiModelRanking": multi_rank,
        "modelRanking": active_rank,
        "autoExpiresAt": auto_expires_at,
        "updatedAt": str(src.get("updatedAt") or _now().isoformat(timespec="seconds")),
        "updatedBy": str(src.get("updatedBy") or "default"),
    }
    if auto_expired:
        state["autoExpired"] = True
    return state, auto_expired


def _backup_corrupt_file(path: Path) -> Path | None:
    try:
        stamp = _now().strftime("%Y%m%d%H%M%S")
        backup = path.with_name(f"{path.name}.corrupt.{stamp}")
        shutil.copy2(path, backup)
        return backup
    except OSError:
        return None


def _read_store_shell_for_write(path: Path, live: list[dict[str, Any]]) -> dict[str, Any]:
    """Read raw v2 store structure WITHOUT re-normalizing untouched sibling threads."""
    if not path.exists():
        return {"version": 2, "globalDefault": _compact_entry_for_disk(default_mode_state(live=live)), "threads": {}}
    raw_text = path.read_text(encoding="utf-8")
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError:
        _backup_corrupt_file(path)
        return {"version": 2, "globalDefault": _compact_entry_for_disk(default_mode_state(live=live)), "threads": {}}
    if not isinstance(parsed, dict):
        _backup_corrupt_file(path)
        return {"version": 2, "globalDefault": _compact_entry_for_disk(default_mode_state(live=live)), "threads": {}}

    if parsed.get("version") == 2 and isinstance(parsed.get("globalDefault"), dict):
        threads = parsed.get("threads") if isinstance(parsed.get("threads"), dict) else {}
        return {"version": 2, "globalDefault": parsed["globalDefault"], "threads": dict(threads)}

    # Migrate legacy v1 flat mode.json -> v2 globalDefault (forced confirm)
    migrated, _ = _normalize_entry(parsed, allow_auto=False, merge_live=True, live=live)
    return {"version": 2, "globalDefault": _compact_entry_for_disk(migrated), "threads": {}}


def _read_store_for_read(path: Path) -> dict[str, Any] | None:
    if not path.exists():
        return None
    raw_text = ""
    for attempt in range(3):
        try:
            raw_text = path.read_text(encoding="utf-8")
            break
        except PermissionError:
            if attempt == 2:
                raise
            time.sleep(0.03 * (attempt + 1))
    parsed = json.loads(raw_text)
    return parsed if isinstance(parsed, dict) else None


def _prune_threads(threads: dict[str, dict[str, Any]]) -> dict[str, dict[str, Any]]:
    if len(threads) <= MAX_TRACKED_THREADS:
        return threads
    ordered = sorted(
        threads.items(),
        key=lambda kv: str(kv[1].get("updatedAt") or ""),
        reverse=True,
    )
    return dict(ordered[:MAX_TRACKED_THREADS])


def _clean_thread_id(thread_id: str | None) -> str | None:
    if thread_id is None:
        return None
    cleaned = str(thread_id).strip()
    return cleaned or None


def load_mode_state(
    thread_id: str | None = None,
    *,
    consume_expiry_notice: bool = True,
) -> dict[str, Any]:
    """Read routing mode state for `thread_id` (falling back to globalDefault if unset)."""
    tid = _clean_thread_id(thread_id)
    path = get_mode_path()
    live = load_live_models_snapshot()

    try:
        raw_disk = _read_store_for_read(path)
    except Exception:
        safe = default_mode_state(live=live)
        return {
            **safe,
            "scope": "global_default",
            "threadId": tid,
            "hasThreadOverride": False,
            "readError": True,
        }

    if raw_disk is None:
        state, auto_expired = _normalize_entry(None, allow_auto=False, merge_live=True, live=live)
        scope = "global_default"
    elif raw_disk.get("version") == 2:
        threads_map = raw_disk.get("threads") if isinstance(raw_disk.get("threads"), dict) else {}
        if tid and tid in threads_map:
            state, auto_expired = _normalize_entry(threads_map[tid], allow_auto=True, merge_live=True, live=live)
            scope = "thread"
        else:
            state, auto_expired = _normalize_entry(raw_disk.get("globalDefault"), allow_auto=False, merge_live=True, live=live)
            scope = "global_default"
    else:
        state, auto_expired = _normalize_entry(raw_disk, allow_auto=False, merge_live=True, live=live)
        scope = "global_default"

    if auto_expired and consume_expiry_notice and scope == "thread" and tid and path.exists():
        try:
            with file_lock(path):
                latest_raw = _read_store_for_read(path)
                if (
                    isinstance(latest_raw, dict)
                    and latest_raw.get("version") == 2
                    and isinstance(latest_raw.get("threads"), dict)
                    and tid in latest_raw["threads"]
                ):
                    latest_entry, still_expired = _normalize_entry(
                        latest_raw["threads"][tid], allow_auto=True, merge_live=True, live=live
                    )
                    if still_expired:
                        latest_entry["updatedAt"] = _now().isoformat(timespec="seconds")
                        latest_entry["updatedBy"] = "auto_ttl_expired"
                        latest_raw["threads"][tid] = _compact_entry_for_disk(latest_entry)
                        atomic_write_json(path, latest_raw)
                        state = latest_entry
                    else:
                        state = latest_entry
        except Exception:
            pass

    return {
        **state,
        "scope": scope,
        "threadId": tid,
        "hasThreadOverride": scope == "thread",
    }


def update_mode_state(
    *,
    thread_id: str | None = None,
    routing_mode: str | None = None,
    dispatch_policy: str | None = None,
    panel_size: int | None = None,
    priority: str | None = None,
    model_ranking: list[Any] | None = None,
    single_model_ranking: list[Any] | None = None,
    multi_model_ranking: list[Any] | None = None,
    updated_by: str = "mcp",
    auto_ttl_seconds: int = DEFAULT_AUTO_TTL_SECONDS,
) -> dict[str, Any]:
    """Locked atomic read-modify-write update (normalizing only the target entry, storing compact JSON)."""
    if routing_mode is not None and routing_mode not in VALID_ROUTING_MODES:
        raise ValueError(f"Invalid routingMode '{routing_mode}'. Expected one of {VALID_ROUTING_MODES}.")
    if dispatch_policy is not None and dispatch_policy not in VALID_DISPATCH_POLICIES:
        raise ValueError(f"Invalid dispatchPolicy '{dispatch_policy}'. Expected one of {VALID_DISPATCH_POLICIES}.")
    if priority is not None and priority not in VALID_PRIORITIES:
        raise ValueError(f"Invalid priority '{priority}'. Expected one of {VALID_PRIORITIES}.")

    tid = _clean_thread_id(thread_id)
    path = get_mode_path()
    live = load_live_models_snapshot()
    global_auto_blocked = False

    with file_lock(path):
        store = _read_store_shell_for_write(path, live=live)
        if tid:
            base_entry = store["threads"].get(tid) or dict(store["globalDefault"])
            scope = "thread"
        else:
            base_entry = dict(store["globalDefault"])
            scope = "global_default"

        current, _ = _normalize_entry(base_entry, allow_auto=bool(tid), merge_live=True, live=live)
        current.pop("autoExpired", None)

        if routing_mode is not None:
            current["routingMode"] = routing_mode
        if dispatch_policy is not None:
            if not tid and dispatch_policy == "auto":
                current["dispatchPolicy"] = "confirm"
                global_auto_blocked = True
            else:
                current["dispatchPolicy"] = dispatch_policy
        if priority is not None:
            current["priority"] = priority
        if panel_size is not None:
            current["panelSize"] = max(2, min(5, int(panel_size)))

        if single_model_ranking is not None:
            current["singleModelRanking"] = _normalize_model_ranking(
                single_model_ranking, merge_live=False, kind="single", live=live
            )
        if multi_model_ranking is not None:
            current["multiModelRanking"] = _normalize_model_ranking(
                multi_model_ranking, merge_live=False, kind="multi", live=live
            )
        if model_ranking is not None:
            if current["routingMode"] == "single":
                if single_model_ranking is None:
                    current["singleModelRanking"] = _normalize_model_ranking(
                        model_ranking, merge_live=False, kind="single", live=live
                    )
            elif current["routingMode"] in ("off", "smart"):
                if single_model_ranking is None:
                    current["singleModelRanking"] = _normalize_model_ranking(
                        model_ranking, merge_live=False, kind="single", live=live
                    )
                if multi_model_ranking is None:
                    current["multiModelRanking"] = _normalize_model_ranking(
                        model_ranking, merge_live=False, kind="multi", live=live
                    )
            else:
                if multi_model_ranking is None:
                    current["multiModelRanking"] = _normalize_model_ranking(
                        model_ranking, merge_live=False, kind="multi", live=live
                    )

        current["modelRanking"] = (
            current["singleModelRanking"]
            if current["routingMode"] == "single"
            else current["multiModelRanking"]
        )

        now = _now()
        if current["routingMode"] == "off" or not tid:
            # Never leave a dangling `auto` policy on `off` or `globalDefault`
            current["dispatchPolicy"] = "confirm"
            current["autoExpiresAt"] = None
        elif current["dispatchPolicy"] == "auto":
            if dispatch_policy == "auto" or current.get("autoExpiresAt") is None:
                ttl = max(60, int(auto_ttl_seconds))
                current["autoExpiresAt"] = (now + timedelta(seconds=ttl)).isoformat(timespec="seconds")
        else:
            current["autoExpiresAt"] = None

        current["updatedAt"] = now.isoformat(timespec="seconds")
        current["updatedBy"] = updated_by

        compact_entry = _compact_entry_for_disk(current)
        if tid:
            store["threads"][tid] = compact_entry
            store["threads"] = _prune_threads(store["threads"])
        else:
            store["globalDefault"] = compact_entry

        atomic_write_json(path, store)
        result: dict[str, Any] = {
            **current,
            "scope": scope,
            "threadId": tid,
            "hasThreadOverride": scope == "thread",
        }
        if global_auto_blocked:
            result["globalAutoBlocked"] = True
            result["warning"] = GLOBAL_AUTO_BLOCKED_MSG
        return result


def clear_thread_mode(thread_id: str) -> dict[str, Any]:
    tid = _clean_thread_id(thread_id)
    if not tid:
        raise ValueError("thread_id is required to clear a thread override.")
    path = get_mode_path()
    live = load_live_models_snapshot()
    with file_lock(path):
        store = _read_store_shell_for_write(path, live=live)
        existed = store["threads"].pop(tid, None) is not None
        atomic_write_json(path, store)
        global_norm, _ = _normalize_entry(store["globalDefault"], allow_auto=False, merge_live=True, live=live)
        global_norm.pop("autoExpired", None)
        return {
            **global_norm,
            "scope": "global_default",
            "threadId": tid,
            "hasThreadOverride": False,
            "clearedOverride": existed,
        }


def get_ui_meta() -> dict[str, Any]:
    """Single source of truth for UI defaults, limits, and recommended presets."""
    return {
        "version": PACKAGE_VERSION,
        "validModes": list(VALID_ROUTING_MODES),
        "validPolicies": list(VALID_DISPATCH_POLICIES),
        "validPriorities": list(VALID_PRIORITIES),
        "defaultPriority": DEFAULT_PRIORITY,
        "defaultSingleOrder": list(DEFAULT_SINGLE_ENABLED_ORDER),
        "defaultMultiOrder": list(DEFAULT_MULTI_ENABLED_ORDER),
        "panelSizeRange": [2, 5],
        "statePath": str(get_mode_path().resolve()),
    }


def handle_mode_api_request(
    data: dict[str, Any],
    *,
    default_updated_by: str = "api",
) -> dict[str, Any]:
    """Unified request dispatcher shared by HTTP panel_server and CLI `model-advisor api`."""
    if not isinstance(data, dict):
        raise ValueError("Payload must be a JSON object")

    raw_action = data.get("action")
    if raw_action is not None:
        action = str(raw_action).strip().lower()
    elif data.get("resetToDefault"):
        action = "reset"
    else:
        action = "set"

    tid = data.get("threadId")
    if action == "meta":
        return get_ui_meta()
    if action == "get":
        state = load_mode_state(thread_id=tid, consume_expiry_notice=False)
        return {**state, "uiMeta": get_ui_meta()}
    if action == "reset":
        if not tid:
            raise ValueError("threadId is required when resetToDefault is true")
        return {**clear_thread_mode(str(tid)), "uiMeta": get_ui_meta()}
    if action == "set":
        model_ranking = data.get("modelRanking") if "modelRanking" in data else data.get("modelOrder")
        updated = update_mode_state(
            thread_id=tid,
            routing_mode=data.get("routingMode"),
            dispatch_policy=data.get("dispatchPolicy"),
            panel_size=data.get("panelSize"),
            priority=data.get("priority"),
            model_ranking=model_ranking,
            single_model_ranking=data.get("singleModelRanking"),
            multi_model_ranking=data.get("multiModelRanking"),
            updated_by=str(data.get("updatedBy") or default_updated_by),
        )
        return {**updated, "uiMeta": get_ui_meta()}
    raise ValueError(f"Unsupported api action: {action}")


def _format_rank_item(item: dict[str, Any]) -> str:
    mid = str(item.get("id") or "")
    pname = str(item.get("providerName") or "")
    effort = str(item.get("effort") or "auto")
    extras = [p for p in [pname, f"effort={effort}" if effort != "auto" else ""] if p]
    return f"{mid}({', '.join(extras)})" if extras else mid


def _enabled_whitelist_str(items: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], str]:
    enabled = [x for x in items if x.get("enabled", True) and not x.get("stale")]
    formatted = " > ".join(_format_rank_item(x) for x in enabled)
    return enabled, formatted


def build_agent_directive(state: dict[str, Any]) -> str:
    """Single source of truth for per-turn execution instructions (compact whitelist, no redundant blacklists)."""
    mode = state["routingMode"]
    policy = state["dispatchPolicy"]
    size = state["panelSize"]
    priority = state["priority"]

    live = load_live_models_snapshot()
    single_rank = _normalize_model_ranking(state.get("singleModelRanking"), kind="single", live=live)
    multi_rank = _normalize_model_ranking(state.get("multiModelRanking"), kind="multi", live=live)
    single_enabled, single_str = _enabled_whitelist_str(single_rank)
    multi_enabled, multi_str = _enabled_whitelist_str(multi_rank)

    scope_note = (
        f"（当前线程独立配置：{state['threadId']}）"
        if state.get("scope") == "thread" and state.get("threadId")
        else "（继承全局默认配置）"
    )
    expired_note = (
        "（提示：此前开启的自动派发已到期自动回退为「先确认再派发」。）"
        if state.get("autoExpired")
        else ""
    )

    if mode == "off":
        return f"当前路由模式为「普通对话（关闭）」{scope_note}，直接按正常对话回答用户即可，无需触发模型路由或并发会诊。"

    if mode == "smart":
        if not single_enabled and not multi_enabled:
            return f"当前路由模式为「智能托管」{scope_note}，但单/多模型白名单均为空；请提醒用户在控制台至少开启 1 个模型。"
        priority_rule = {
            "speed": "当前偏好为「速度优先」：封顶至 single（绝不展开多模型并发），优先轻量模型与 low 思考深度。",
            "quality": "当前偏好为「极致质量」：重要代码改动优先升档至两阶段 maker_checker，复杂架构/评审优先升档至多模型并发并选用 high 思考深度。",
            "balanced": "当前偏好为「均衡」：按任务真实复杂度自然分流，不盲目过度派发。",
        }[priority]
        exec_rule = (
            "判定后先用一句 `[智能托管判定] ...` 交代所选模式与模型理由，随后无需二次确认直接执行"
            "（若走 maker_checker 仍须严格两阶段顺序执行，严禁并发；所有子任务附防递归约束）"
            if policy == "auto"
            else "判定后先用一句 `[智能托管判定] ...` 展示拟采用的模式、模型、思考深度与理由；若需委托子模型，待用户确认后再派发（判定直接回答则无需确认）"
        )
        return (
            f"当前路由模式为「智能托管（自动判定模式）· {POLICY_LABELS_ZH[policy]}」{scope_note}"
            f"（多模型个数上限：{size}，偏好：{PRIORITY_LABELS_ZH[priority]}）。{expired_note}"
            f"{priority_rule}"
            f"单模型白名单（仅限从中选取）：{single_str or '无'}；"
            f"多模型白名单（仅限从中选取）：{multi_str or '无'}。"
            "请从 orchestrator_capabilities（每线程仅查一次，严格过滤 canRunChildTask=true）结合用户偏好，按以下硬边界分流："
            "1) 简单问答、单行/小改动或当前窗口模型本身最对口 → 直接回答不派发；"
            "2) 单一明确目标且其他渠道有明显更对口专家 → single（从单模型白名单按顺位选型）；"
            "3) 涉及多文件修改、核心功能实现或高风险重构 → maker_checker（严格两阶段顺序，从多模型白名单按顺位取主做+异家族复核）；"
            f"4) 代码/设计评审 → perspectives（分工审查），架构选型/开放性决策权衡 → council（独立盲答），均从多模型白名单按顺位选取最多 {size} 个跨家族模型。"
            f"{exec_rule}。"
        )

    if mode == "single":
        if not single_enabled:
            return f"当前路由模式为「单模型优选」{scope_note}，但单模型白名单所有候选均已关闭；请提醒用户在控制台至少开启 1 个模型。"
        action = (
            "直接按排名第 1 的最佳可执行模型调用 delegate_task 执行并汇报结果（子任务须附防递归约束）"
            if policy == "auto"
            else "先向用户展示按适配度与顺位排出的候选推荐（含建议思考深度与理由），待用户确认后再调用 delegate_task"
        )
        return (
            f"当前路由模式为「单模型优选 · {POLICY_LABELS_ZH[policy]}」{scope_note}"
            f"（偏好：{PRIORITY_LABELS_ZH[priority]}；仅限从以下已开启白名单选取：{single_str}）。{expired_note}"
            "请从 orchestrator_capabilities（每线程仅查一次）中严格筛选 canRunChildTask=true 且在白名单内的具体渠道与模型，"
            f"结合用户偏好选出最佳 1 个模型及配置思考深度，{action}。"
        )

    if not multi_enabled:
        return f"当前路由模式为「{MODE_LABELS_ZH.get(mode, mode)}」{scope_note}，但多模型白名单所有候选均已关闭；请提醒用户在控制台至少开启 1 个模型。"

    if mode == "maker_checker":
        action = (
            "无需二次确认，严格按【两阶段顺序执行】（严禁并发）：阶段 1 仅派发 Maker 并等待完成；"
            "阶段 2 将 Maker 的实际产出填入 Checker 提示词再派发复核（Maker 失败则中止复核并如实报告），最后汇总"
            if policy == "auto"
            else "先向用户展示两阶段顺序执行清单（Maker 与异家族 Checker 模型、思考深度及隔离方式），待确认后再按阶段 1 → 阶段 2 顺序派发"
        )
        return (
            f"当前路由模式为「主做 + 异模型复核 · {POLICY_LABELS_ZH[policy]}」{scope_note}"
            f"（固定 2 阶段 2 模型，偏好：{PRIORITY_LABELS_ZH[priority]}；仅限从以下已开启白名单选取：{multi_str}）。{expired_note}"
            "请从 orchestrator_capabilities 中严格筛选 canRunChildTask=true 且在白名单内的渠道，按顺位挑出 Maker 与不同家族的 Checker"
            f"（若仅剩单一家族/单模型须明确告知降级），{action}；两个子任务均须附防递归约束。"
        )

    mode_name = MODE_LABELS_ZH.get(mode, mode)
    role_hint = (
        "按互补视角分工（如架构边界 / 工程风险与性能 / 反方极简挑刺）"
        if mode == "perspectives"
        else "各自独立盲答同一问题（互不可见）"
    )
    action = (
        "无需二次确认，直接并发异步发起 delegate_task，完成后按「核心共识 / 关键分歧 / 最终综合建议 / 各模型独特贡献」汇总回复"
        if policy == "auto"
        else "先向用户展示按顺位拟派发的模型清单、角色分工、思考深度与隔离方式，待确认后再并发发起 delegate_task 并按共识/分歧/最终建议汇总"
    )
    return (
        f"当前路由模式为「{mode_name} · {POLICY_LABELS_ZH[policy]}」{scope_note}"
        f"（并发个数：{size}，偏好：{PRIORITY_LABELS_ZH[priority]}；仅限从以下已开启白名单选取：{multi_str}）。{expired_note}"
        f"请从 orchestrator_capabilities 中严格筛选 canRunChildTask=true 且在白名单内的渠道，按顺位优先跨家族选取 {size} 个模型，"
        f"{role_hint}（所有子任务均须附防递归约束；纯代码修改任务默认不并行开多分支除非用户明确要求），{action}。"
    )

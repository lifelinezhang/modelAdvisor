"""Minimalist MCP server for per-thread Model Advisor routing, control panel, and preferences (v2.5)."""

from __future__ import annotations

import urllib.parse
from typing import Any

from mcp.server.mcpserver import MCPServer

from .mode_store import (
    ANTI_RECURSION_GUARD,
    MODE_LABELS_ZH,
    PACKAGE_VERSION,
    POLICY_LABELS_ZH,
    PRIORITY_LABELS_ZH,
    build_agent_directive,
    clear_thread_mode,
    load_mode_state,
    sync_live_models,
    update_mode_state,
)
from .panel_server import (
    DEFAULT_PANEL_PORT,
    ensure_panel_running,
    record_runtime_info,
    resume_panel_if_previously_opened,
)
from .preferences import load_preferences, remove_preference, set_preference

SERVER_INSTRUCTIONS = """
Model Advisor v2.5：维护按线程隔离的 6 模式路由、单/多模型细粒度白名单排序与思考深度、多模型个数设置、本地 Preview 控制台与个人偏好。

执行铁律：
1. 【防递归】若当前是被委托的子智能体（含消息头 `[T3 Code: the agent in T3 thread …]` 或任务声明为子专家），严禁调用 `get_routing_mode` 或发起二次路由/委托（若误调用须传 `is_subagent=True`）。
2. 【按线程隔离】顶层主智能体每线程获取一次 `threadId`（优先 `t3_thread_configure().threadId`），调用 `get_routing_mode` / `set_routing_mode` / `get_mode_panel_url` 时始终传入 `thread_id=<threadId>`。
3. 【唯一执行协议】每次调用 `get_routing_mode(thread_id=...)` 后，严格按返回的 `directive`、`activeModels`（`smart` 模式下参考 `activeSingleModels` / `activeMultiModels`，仅选已开启且 `canRunChildTask=true` 的渠道）、`panelSize`、`preferences` 与 `antiRecursionGuard` 执行；首次查询 `orchestrator_capabilities` 后可在 `get_routing_mode` 或 `get_mode_panel_url` 附带 `capabilities_json` 同步最新具体模型（让原生 `t3x` 扩展与 Preview 控制台共享实时模型目录）。
""".strip()

mcp = MCPServer(
    name="model-advisor",
    title="Model Advisor (Minimalist v2.5)",
    description="按线程隔离的 6 模式路由开关、单/多模型细粒度排序与思考深度控制、多模型个数设置、本地 Preview 控制台与个人偏好管理。",
    instructions=SERVER_INSTRUCTIONS,
    version=PACKAGE_VERSION,
)


def _compact_enabled_models(items: list[dict[str, Any]] | None) -> list[dict[str, Any]]:
    result: list[dict[str, Any]] = []
    for x in items or []:
        if not x.get("enabled", True) or x.get("stale"):
            continue
        entry: dict[str, Any] = {
            "id": x.get("id"),
            "effort": x.get("effort", "auto"),
        }
        if x.get("providerInstanceId"):
            entry["providerInstanceId"] = x["providerInstanceId"]
        if x.get("providerName"):
            entry["providerName"] = x["providerName"]
        if x.get("optionId"):
            entry["optionId"] = x["optionId"]
        result.append(entry)
    return result


def _slim_mode_response(state: dict[str, Any]) -> dict[str, Any]:
    """Return a token-efficient MCP response (avoid dumping 3 full 64-item arrays on every turn)."""
    mode = state["routingMode"]
    single_enabled = _compact_enabled_models(state.get("singleModelRanking"))
    multi_enabled = _compact_enabled_models(state.get("multiModelRanking"))

    payload: dict[str, Any] = {
        "routingMode": mode,
        "routingModeLabel": MODE_LABELS_ZH.get(mode, mode),
        "dispatchPolicy": state["dispatchPolicy"],
        "dispatchPolicyLabel": POLICY_LABELS_ZH.get(state["dispatchPolicy"], state["dispatchPolicy"]),
        "panelSize": state["panelSize"],
        "priority": state["priority"],
        "priorityLabel": PRIORITY_LABELS_ZH.get(state["priority"], state["priority"]),
        "scope": state.get("scope"),
        "threadId": state.get("threadId"),
        "hasThreadOverride": state.get("hasThreadOverride", False),
        "autoExpiresAt": state.get("autoExpiresAt"),
        "updatedAt": state.get("updatedAt"),
        "updatedBy": state.get("updatedBy"),
        "directive": build_agent_directive(state),
    }
    if state.get("autoExpired"):
        payload["autoExpired"] = True
    if state.get("globalAutoBlocked"):
        payload["globalAutoBlocked"] = True
        payload["warning"] = state.get("warning")
    if "clearedOverride" in state:
        payload["clearedOverride"] = state["clearedOverride"]

    if mode == "off":
        payload["activeModels"] = []
    elif mode == "single":
        payload["activeModels"] = single_enabled
    elif mode == "smart":
        payload["activeSingleModels"] = single_enabled
        payload["activeMultiModels"] = multi_enabled
        payload["activeModels"] = multi_enabled
    else:
        payload["activeModels"] = multi_enabled
    return payload


@mcp.tool(
    description=(
        "读取指定线程（thread_id）的持久化模型调度模式、精简已开启模型白名单（activeModels）、多模型个数（panelSize）、"
        "个人偏好规则及本轮执行指引（未单独设置时继承全局默认，继承态强制 confirm 以防子线程递归）。"
        "请传入当前线程的 thread_id（优先来自 t3_thread_configure().threadId）。"
        "可选传 capabilities_json 以同步最新可用模型快照（无需打开 Preview 即可让 t3x 扩展显示实时模型与思考深度）。"
        "若当前是被委托的子智能体，传 is_subagent=True（或直接跳过），将强制返回 off。"
    )
)
def get_routing_mode(
    thread_id: str | None = None,
    is_subagent: bool = False,
    capabilities_json: str | dict[str, Any] | None = None,
) -> dict[str, Any]:
    if is_subagent:
        return {
            "routingMode": "off",
            "dispatchPolicy": "confirm",
            "panelSize": 3,
            "priority": "quality",
            "activeModels": [],
            "scope": "subagent_suppressed",
            "threadId": thread_id,
            "routingModeLabel": MODE_LABELS_ZH["off"],
            "dispatchPolicyLabel": POLICY_LABELS_ZH["confirm"],
            "priorityLabel": PRIORITY_LABELS_ZH["quality"],
            "suppressedBySubagentGuard": True,
            "preferences": {},
            "directive": "当前为被委托的子智能体，已强制关闭自动路由（off）以防递归派发；请直接独立完成分配给你的任务。",
        }
    synced_count: int | None = None
    if capabilities_json is not None:
        synced_count = len(sync_live_models(capabilities_json))
    state = load_mode_state(thread_id=thread_id, consume_expiry_notice=True)
    res: dict[str, Any] = {
        **_slim_mode_response(state),
        "preferences": load_preferences(),
        "antiRecursionGuard": ANTI_RECURSION_GUARD,
    }
    if synced_count is not None:
        res["syncedLiveModels"] = synced_count
    return res


@mcp.tool(
    description=(
        "修改持久化路由模式、单/多模型白名单排序与思考深度、多模型个数（与对应线程的 Preview 控制面板实时双向同步）。"
        "传入 thread_id 仅修改该线程自己的模式；省略 thread_id 则修改未覆盖线程的全局默认（全局默认仅允许 confirm）。"
        "传 reset_to_default=True（需配合 thread_id）可撤销该线程独立覆盖，恢复继承全局默认。"
        "routing_mode 可选：off / smart / single / council / perspectives / maker_checker；"
        "dispatch_policy 可选：confirm / auto（仅单线程可用，2 小时自动回退 confirm）；"
        "priority 可选：balanced / quality / speed；panel_size 可选 2~5；"
        "model_ranking / single_model_ranking / multi_model_ranking 建议传具体模型对象列表，如 "
        "[{'id': 'gemini-4-neon', 'enabled': True, 'effort': 'high'}, {'id': 'claude-opus-5-5', 'enabled': True, 'effort': 'high'}]。"
    )
)
def set_routing_mode(
    routing_mode: str | None = None,
    dispatch_policy: str | None = None,
    panel_size: int | None = None,
    priority: str | None = None,
    model_ranking: list[Any] | None = None,
    single_model_ranking: list[Any] | None = None,
    multi_model_ranking: list[Any] | None = None,
    thread_id: str | None = None,
    reset_to_default: bool = False,
) -> dict[str, Any]:
    if reset_to_default:
        if not thread_id or not str(thread_id).strip():
            return {"error": "reset_to_default=True 时必须提供 thread_id。"}
        updated = clear_thread_mode(str(thread_id))
    else:
        updated = update_mode_state(
            thread_id=thread_id,
            routing_mode=routing_mode,
            dispatch_policy=dispatch_policy,
            panel_size=panel_size,
            priority=priority,
            model_ranking=model_ranking,
            single_model_ranking=single_model_ranking,
            multi_model_ranking=multi_model_ranking,
            updated_by="chat",
        )
    return _slim_mode_response(updated)


@mcp.tool(
    description=(
        "按需启动（或复用同状态文件与同版本的已运行）本地模型调度模式控制面板服务，返回绑定到指定 thread_id 的端口与路径。"
        "建议传入 orchestrator_capabilities 的 JSON 到 capabilities_json 以同步最新可用具体模型。"
        "随后调用 `preview_open(target=previewOpenTarget, open=True)` 展示给用户。"
    )
)
def get_mode_panel_url(
    thread_id: str | None = None,
    port: int = DEFAULT_PANEL_PORT,
    capabilities_json: str | dict[str, Any] | None = None,
) -> dict[str, Any]:
    synced_count: int | None = None
    if capabilities_json is not None:
        synced_count = len(sync_live_models(capabilities_json))
    info = ensure_panel_running(preferred_port=int(port))
    state = load_mode_state(thread_id=thread_id, consume_expiry_notice=False)
    cleaned_tid = str(thread_id).strip() if thread_id else ""
    path = f"/?threadId={urllib.parse.quote(cleaned_tid, safe='')}" if cleaned_tid else "/"
    url = f"{info['url']}{path}"
    target: dict[str, Any] = {"kind": "environment-port", "port": info["port"]}
    if cleaned_tid:
        target["path"] = path
    return {
        **info,
        "url": url,
        "threadId": cleaned_tid or None,
        "syncedLiveModels": synced_count,
        "currentMode": _slim_mode_response(state),
        "previewOpenTarget": target,
        "nextStep": "请调用 preview_open(target=previewOpenTarget, open=true) 在 T3 Code Preview 面板中打开该线程专属的模式控制台。",
    }


@mcp.tool(
    description=(
        "管理用户的自然语言选模型个人偏好规则（持久化在 ~/.model-advisor/preferences.json，并在 get_routing_mode 时自动附带给智能体）。"
        "action 可选：list（查看全部）/ set（新增或更新，需传 key 和 rule）/ remove（删除，需传 key）。"
    )
)
def manage_preferences(
    action: str = "list",
    key: str | None = None,
    rule: str | None = None,
) -> dict[str, Any]:
    if action == "list":
        return {"rules": load_preferences()}
    if action == "set":
        if not key or not rule:
            return {"saved": False, "error": "action='set' 时必须同时提供 key 和 rule。"}
        return set_preference(key=key, rule=rule)
    if action == "remove":
        if not key:
            return {"removed": False, "error": "action='remove' 时必须提供 key。"}
        return remove_preference(key=key)
    return {"error": f"不支持的 action '{action}'，可选：list / set / remove。"}


def run_server() -> None:
    """Start the Model Advisor MCP server over stdio, transparently resuming a previously opened Preview panel."""
    try:
        record_runtime_info()
        resume_panel_if_previously_opened()
    except Exception:
        pass
    mcp.run(transport="stdio")

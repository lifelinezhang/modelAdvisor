"""Model Advisor v2.4 package entrypoint."""

from __future__ import annotations

import argparse
import json

from .mode_store import (
    MODE_LABELS_ZH,
    POLICY_LABELS_ZH,
    PRIORITY_LABELS_ZH,
    VALID_DISPATCH_POLICIES,
    VALID_PRIORITIES,
    VALID_ROUTING_MODES,
    clear_thread_mode,
    load_mode_state,
    update_mode_state,
)
from .panel_server import DEFAULT_PANEL_PORT, serve_panel_forever
from .preferences import load_preferences, remove_preference, set_preference
from .server import run_server


def _parse_ranking_arg(raw: str) -> list[dict[str, object]]:
    """Parse comma-separated ranking like 'claude,gpt,!gemini' (`!` prefix disables an entry)."""
    items: list[dict[str, object]] = []
    for part in raw.split(","):
        tok = part.strip()
        if not tok:
            continue
        if tok.startswith("!"):
            items.append({"id": tok[1:].strip(), "enabled": False})
        else:
            items.append({"id": tok, "enabled": True})
    return items


def main() -> None:
    parser = argparse.ArgumentParser(
        prog="model-advisor",
        description="T3 Code Model Advisor v2.4 (Per-Thread Router, Ranking & Panel)",
    )
    sub = parser.add_subparsers(dest="command")
    sub.add_parser("serve", help="Run the MCP server over stdio (default)")

    panel = sub.add_parser("panel", help="Run the local loopback mode control panel HTTP server")
    panel.add_argument("--port", type=int, default=DEFAULT_PANEL_PORT, help="Loopback port (default 18765)")

    mode_cmd = sub.add_parser("mode", help="Show, switch, or reset the persistent routing mode")
    mode_sub = mode_cmd.add_subparsers(dest="mode_action", required=True)
    mode_show = mode_sub.add_parser("show", help="Show current routing mode")
    mode_show.add_argument("--thread", default=None, help="Optional thread ID (omitted = global default)")
    mode_set = mode_sub.add_parser("set", help="Set persistent routing mode")
    mode_set.add_argument("routing_mode", choices=VALID_ROUTING_MODES)
    mode_set.add_argument("--thread", default=None, help="Optional thread ID (omitted = global default)")
    mode_set.add_argument("--policy", choices=VALID_DISPATCH_POLICIES, default=None)
    mode_set.add_argument("--priority", choices=VALID_PRIORITIES, default=None)
    mode_set.add_argument("--size", type=int, default=None, help="Multi-model count (2..5)")
    mode_set.add_argument("--ranking", default=None, help="Comma-separated priority list, prefix ! to disable (e.g. claude,gpt,!gemini)")
    mode_reset = mode_sub.add_parser("reset", help="Clear a thread's override to inherit global default")
    mode_reset.add_argument("--thread", required=True, help="Thread ID to reset")

    prefs_cmd = sub.add_parser("prefs", help="Manage personal model routing preferences")
    prefs_sub = prefs_cmd.add_subparsers(dest="prefs_action", required=True)
    prefs_sub.add_parser("list", help="List saved preference rules")
    prefs_set = prefs_sub.add_parser("set", help="Save or update a preference rule")
    prefs_set.add_argument("key")
    prefs_set.add_argument("rule")
    prefs_rm = prefs_sub.add_parser("remove", help="Remove a preference rule")
    prefs_rm.add_argument("key")

    args = parser.parse_args()

    if args.command in (None, "serve"):
        run_server()
        return

    if args.command == "panel":
        serve_panel_forever(port=args.port)
        return

    if args.command == "mode":
        if args.mode_action == "show":
            state = load_mode_state(thread_id=args.thread, consume_expiry_notice=False)
        elif args.mode_action == "reset":
            state = clear_thread_mode(args.thread)
        else:
            state = update_mode_state(
                thread_id=args.thread,
                routing_mode=args.routing_mode,
                dispatch_policy=args.policy,
                priority=args.priority,
                panel_size=args.size,
                model_ranking=_parse_ranking_arg(args.ranking) if args.ranking else None,
                updated_by="cli",
            )
        scope_tag = (
            f"线程 {state['threadId'][:8]}…"
            if state.get("scope") == "thread" and state.get("threadId")
            else "未覆盖线程默认"
        )
        m_lbl = MODE_LABELS_ZH.get(state["routingMode"], state["routingMode"])
        p_lbl = POLICY_LABELS_ZH.get(state["dispatchPolicy"], state["dispatchPolicy"])
        pri_lbl = PRIORITY_LABELS_ZH.get(state["priority"], state["priority"])
        ranking = state.get("modelRanking") or []
        enabled_str = ">".join(x["id"] for x in ranking if x.get("enabled", True) and not x.get("stale")) or "无"
        if state["routingMode"] == "off":
            print(f"[Model Advisor | {scope_tag}] 当前模式：{m_lbl}")
        elif state["routingMode"] == "single":
            print(f"[Model Advisor | {scope_tag}] 当前模式：{m_lbl} | 排序：{enabled_str} | 派发：{p_lbl} | 偏好：{pri_lbl}")
        else:
            print(
                f"[Model Advisor | {scope_tag}] 当前模式：{m_lbl}（{state['panelSize']} 模型）"
                f" | 排序：{enabled_str} | 派发：{p_lbl} | 偏好：{pri_lbl}"
            )
        if state.get("warning"):
            print(f"[提示] {state['warning']}")
        return

    if args.command == "prefs":
        if args.prefs_action == "list":
            print(json.dumps(load_preferences(), ensure_ascii=False, indent=2))
        elif args.prefs_action == "set":
            print(json.dumps(set_preference(args.key, args.rule), ensure_ascii=False, indent=2))
        elif args.prefs_action == "remove":
            print(json.dumps(remove_preference(args.key), ensure_ascii=False, indent=2))

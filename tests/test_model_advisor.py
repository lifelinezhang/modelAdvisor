"""Tests for Model Advisor v2.1 (per-thread router, structural anti-recursion, model ranking, panel security, multi-process lock)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path

import pytest

from model_advisor.mode_store import (
    build_agent_directive,
    clear_thread_mode,
    load_mode_state,
    update_mode_state,
)
from model_advisor.panel_server import _make_handler
from model_advisor.preferences import load_preferences
from model_advisor.server import get_routing_mode, manage_preferences, set_routing_mode


def test_per_thread_mode_isolation_and_reset_to_default(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode.json"))
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(tmp_path / "prefs.json"))

    assert get_routing_mode(thread_id="thread-A")["routingMode"] == "off"
    assert get_routing_mode(thread_id="thread-B")["routingMode"] == "off"

    set_routing_mode(thread_id="thread-A", routing_mode="council", dispatch_policy="auto", panel_size=4, priority="quality")
    a = get_routing_mode(thread_id="thread-A")
    b = get_routing_mode(thread_id="thread-B")

    assert a["routingMode"] == "council"
    assert a["dispatchPolicy"] == "auto"
    assert a["panelSize"] == 4
    assert a["scope"] == "thread"
    assert a["hasThreadOverride"] is True
    assert a["autoExpiresAt"] is not None

    assert b["routingMode"] == "off"
    assert b["scope"] == "global_default"
    assert b["hasThreadOverride"] is False

    # Reset via MCP set_routing_mode(reset_to_default=True)
    reset = set_routing_mode(thread_id="thread-A", reset_to_default=True)
    assert reset["routingMode"] == "off"
    assert reset["hasThreadOverride"] is False
    assert reset["clearedOverride"] is True


def test_structural_anti_recursion_blocks_global_auto_and_subagents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode.json"))

    # Attempting to set globalDefault to auto MUST be clamped to confirm
    res = set_routing_mode(thread_id=None, routing_mode="council", dispatch_policy="auto")
    assert res["dispatchPolicy"] == "confirm"
    assert res.get("globalAutoBlocked") is True
    assert res.get("warning")

    # Any newly spawned child thread inheriting globalDefault NEVER gets auto
    child = get_routing_mode(thread_id="child-thread-unconfigured")
    assert child["routingMode"] == "council"
    assert child["dispatchPolicy"] == "confirm"

    # Explicit subagent flag always returns off
    set_routing_mode(thread_id="parent-thread", routing_mode="council", dispatch_policy="auto")
    suppressed = get_routing_mode(thread_id="parent-thread", is_subagent=True)
    assert suppressed["routingMode"] == "off"
    assert suppressed["suppressedBySubagentGuard"] is True


def test_fail_safe_ttl_and_panel_polling_does_not_steal_expiry_notice(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    mode_file = tmp_path / "mode.json"
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(mode_file))

    st = update_mode_state(thread_id="thread-mc", routing_mode="maker_checker", dispatch_policy="auto")
    assert "两阶段顺序执行" in build_agent_directive(st)
    assert "严禁并发" in build_agent_directive(st)

    # 1) Missing or malformed autoExpiresAt MUST fail-safe to confirm
    raw = json.loads(mode_file.read_text(encoding="utf-8"))
    raw["threads"]["thread-mc"]["autoExpiresAt"] = None
    mode_file.write_text(json.dumps(raw), encoding="utf-8")

    # Passive polling (consume_expiry_notice=False) sees confirm but does NOT wipe disk notice
    polled = load_mode_state(thread_id="thread-mc", consume_expiry_notice=False)
    assert polled["dispatchPolicy"] == "confirm"
    assert polled.get("autoExpired") is True

    # Agent read (consume_expiry_notice=True) still receives the one-time autoExpired notice and persists downgrade
    agent_read = load_mode_state(thread_id="thread-mc", consume_expiry_notice=True)
    assert agent_read["dispatchPolicy"] == "confirm"
    assert agent_read.get("autoExpired") is True

    # Subsequent read is clean confirm without repeated notice
    second_read = load_mode_state(thread_id="thread-mc", consume_expiry_notice=True)
    assert second_read["dispatchPolicy"] == "confirm"
    assert not second_read.get("autoExpired")


def test_corrupt_json_backed_up_and_io_error_does_not_wipe_config(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    mode_file = tmp_path / "mode.json"
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(mode_file))

    # Corrupt JSON gets backed up to .corrupt.* before rebuilding
    mode_file.write_text("{not valid json", encoding="utf-8")
    updated = update_mode_state(thread_id="t1", routing_mode="single")
    assert updated["routingMode"] == "single"
    backups = list(tmp_path.glob("mode.json.corrupt.*"))
    assert len(backups) == 1

    # Simulated PermissionError on read aborts write without wiping existing data
    original_read_text = Path.read_text

    def fail_mode_read(self: Path, *args, **kwargs):
        if self == mode_file:
            raise PermissionError("Simulated transient lock")
        return original_read_text(self, *args, **kwargs)

    with monkeypatch.context() as ctx:
        ctx.setattr(Path, "read_text", fail_mode_read)
        with pytest.raises(PermissionError):
            update_mode_state(thread_id="t2", routing_mode="council")

    # Original t1 config survived untouched!
    assert load_mode_state(thread_id="t1")["routingMode"] == "single"


def test_model_ranking_toggle_order_and_multi_model_count(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode.json"))
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(tmp_path / "prefs.json"))

    ranking = [
        {"id": "gpt-6.2-sol", "enabled": True},
        {"id": "claude", "enabled": True},
        {"id": "gemini", "enabled": False},
    ]

    # Single mode respects ranking whitelist + omits disabled items cleanly
    single = set_routing_mode(thread_id="t-rank", routing_mode="single", model_ranking=ranking)
    assert [x["id"] for x in single["activeModels"]] == ["gpt-6.2-sol", "claude"]
    assert "gpt-6.2-sol > claude" in single["directive"]
    assert "gemini" not in single["directive"]

    # Multi-model mode respects ranking + panelSize (2..5)
    multi = set_routing_mode(thread_id="t-rank", routing_mode="council", panel_size=5, model_ranking=ranking)
    assert multi["panelSize"] == 5
    assert "并发个数：5" in multi["directive"]
    assert "gpt-6.2-sol > claude" in multi["directive"]

    # All disabled warns gracefully
    all_off = set_routing_mode(
        thread_id="t-rank",
        routing_mode="single",
        model_ranking=[{"id": "claude", "enabled": False}, {"id": "gpt", "enabled": False}],
    )
    assert "均已关闭" in all_off["directive"]


def test_smart_mode_priority_boundaries_and_panel_roundtrip(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    mode_file = tmp_path / "mode.json"
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(mode_file))
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(tmp_path / "prefs.json"))

    speed_smart = set_routing_mode(thread_id="t-smart", routing_mode="smart", priority="speed")
    assert "封顶至 single" in speed_smart["directive"]

    qual_smart = set_routing_mode(thread_id="t-smart", routing_mode="smart", priority="quality", dispatch_policy="auto", panel_size=4)
    assert "[智能托管判定]" in qual_smart["directive"]
    assert "perspectives" in qual_smart["directive"]
    assert "council" in qual_smart["directive"]

    handler_cls = _make_handler(0, write_token="tok-v21")
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler_cls)
    port = server.server_address[1]
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()
    try:
        # Health endpoint exposes statePath identity
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/health", timeout=2) as resp:
            health = json.loads(resp.read().decode("utf-8"))
            assert health["ok"] is True
            assert health["statePath"] == str(mode_file.resolve())

        # HTML includes smart, ranking UI, 5-model selector, and Confirm/Cancel bar
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/?threadId=t-smart", timeout=2) as resp:
            page = resp.read().decode("utf-8")
            assert 'data-mode="smart"' in page
            assert 'id="rank-list"' in page
            assert 'data-size="5"' in page
            assert 'id="confirm-changes-btn"' in page
            assert 'id="cancel-changes-btn"' in page

        # CSRF & Host guards still enforced
        for bad_req, expected_code in [
            (
                urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/mode",
                    data=b'{"routingMode":"council"}',
                    headers={"Content-Type": "text/plain", "X-Panel-Token": "tok-v21"},
                    method="POST",
                ),
                415,
            ),
            (
                urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/mode",
                    data=b'{"routingMode":"council"}',
                    headers={"Content-Type": "application/json"},
                    method="POST",
                ),
                403,
            ),
            (
                urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/mode",
                    data=b'{"routingMode":"council"}',
                    headers={"Content-Type": "application/json", "X-Panel-Token": "tok-v21", "Origin": "https://evil.example"},
                    method="POST",
                ),
                403,
            ),
            (
                urllib.request.Request(
                    f"http://127.0.0.1:{port}/api/mode",
                    headers={"Host": "evil.example"},
                    method="GET",
                ),
                403,
            ),
        ]:
            with pytest.raises(urllib.error.HTTPError) as exc:
                urllib.request.urlopen(bad_req, timeout=2)
            assert exc.value.code == expected_code

        # POST ranking + panelSize + resetToDefault over HTTP
        post_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/mode",
            data=json.dumps({
                "threadId": "t-smart",
                "routingMode": "perspectives",
                "panelSize": 4,
                "modelRanking": [{"id": "gpt", "enabled": True}, {"id": "claude", "enabled": False}],
            }).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Panel-Token": "tok-v21", "Origin": f"http://127.0.0.1:{port}"},
            method="POST",
        )
        with urllib.request.urlopen(post_req, timeout=2) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            assert body["panelSize"] == 4
            assert body["modelRanking"][0]["id"] == "gpt"
            assert body["modelRanking"][1]["enabled"] is False

        reset_req = urllib.request.Request(
            f"http://127.0.0.1:{port}/api/mode",
            data=json.dumps({"threadId": "t-smart", "resetToDefault": True}).encode("utf-8"),
            headers={"Content-Type": "application/json", "X-Panel-Token": "tok-v21"},
            method="POST",
        )
        with urllib.request.urlopen(reset_req, timeout=2) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            assert body["hasThreadOverride"] is False
    finally:
        server.shutdown()
        server.server_close()


def test_preferences_crud_and_v1_migration(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    prefs_file = tmp_path / "prefs.json"
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(prefs_file))
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode.json"))

    prefs_file.write_text(
        json.dumps({"task_preferences": {"frontend_ui": "claude-sonnet-5-5"}, "model_notes": {"gpt-6.2-sol": "排错很稳"}}),
        encoding="utf-8",
    )
    migrated = load_preferences()
    assert "task:frontend_ui" in migrated
    assert "model:gpt-6.2-sol" in migrated

    res = manage_preferences(action="set", key="review", rule="代码审查优先 Claude Opus 5.5 + GPT-6.2 Sol")
    assert res["saved"] is True
    assert "review" in get_routing_mode(thread_id="t1")["preferences"]

    rm = manage_preferences(action="remove", key="review")
    assert rm["removed"] is True
    assert "review" not in load_preferences()


def test_real_multiprocess_concurrent_writes_preserve_all_threads(tmp_path: Path):
    """Spawn 6 independent OS processes writing distinct thread IDs concurrently to prove cross-process locking."""
    mode_file = tmp_path / "mode.json"
    env = dict(os.environ)
    env["MODEL_ADVISOR_MODE_PATH"] = str(mode_file)

    procs = []
    for i in range(6):
        code = (
            "from model_advisor.mode_store import update_mode_state; "
            f"update_mode_state(thread_id='proc-thread-{i}', routing_mode='council', panel_size={2 + (i % 4)}, updated_by='proc-{i}')"
        )
        procs.append(subprocess.Popen([sys.executable, "-c", code], env=env))

    for p in procs:
        assert p.wait(timeout=15) == 0

    raw = json.loads(mode_file.read_text(encoding="utf-8"))
    for i in range(6):
        tid = f"proc-thread-{i}"
        assert tid in raw["threads"], f"Lost update for {tid}"
        assert raw["threads"][tid]["routingMode"] == "council"
        assert raw["threads"][tid]["panelSize"] == 2 + (i % 4)


def test_fine_grained_live_model_snapshot_and_independent_single_multi_rankings(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    from model_advisor.mode_store import sync_live_models

    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode.json"))
    monkeypatch.setenv("MODEL_ADVISOR_MODELS_PATH", str(tmp_path / "models_snapshot.json"))
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(tmp_path / "prefs.json"))

    sample_caps = {
        "providers": [
            {
                "providerInstanceId": "codex_personal",
                "driverKind": "codex",
                "displayName": "ChatGPT - 个人",
                "canRunChildTask": True,
                "constraints": [],
                "models": [
                    {"id": "gpt-6.2-sol", "options": [{"id": "reasoningEffort", "values": ["low", "medium", "high", "ultra"]}]},
                    {"id": "gpt-6-luna", "options": [{"id": "reasoningEffort", "values": ["low", "medium"]}]},
                ],
            },
            {
                "providerInstanceId": "antigravity",
                "driverKind": "antigravity",
                "displayName": "Antigravity",
                "canRunChildTask": True,
                "constraints": [],
                "models": [
                    {"id": "claude-opus-5-5", "label": "Claude Opus 5.5", "options": [{"id": "thought_level", "values": ["low", "medium", "high"]}]},
                    {"id": "gemini-4-neon", "label": "Gemini 4 Neon", "options": [{"id": "thought_level", "values": ["low", "medium", "high", "xhigh"]}]},
                ],
            },
            {
                "providerInstanceId": "disabled_prov",
                "driverKind": "cursor",
                "displayName": "Disabled",
                "canRunChildTask": False,
                "constraints": ["Provider instance is disabled."],
                "models": [{"id": "grok-x"}],
            },
        ]
    }
    synced = sync_live_models(sample_caps)
    assert len(synced) == 4
    assert all(m["id"] != "grok-x" for m in synced)
    by_id = {m["id"]: m for m in synced}
    assert by_id["gemini-4-neon"]["tier"] == "flagship"
    assert by_id["gemini-4-neon"]["enabled"] is True
    assert by_id["gemini-4-neon"]["effort"] == "high"
    assert by_id["claude-opus-5-5"]["enabled"] is True
    assert by_id["gpt-6.2-sol"]["enabled"] is True
    assert by_id["gpt-6-luna"]["tier"] == "fast"
    assert by_id["gpt-6-luna"]["enabled"] is False

    # Verify default_mode_state honors exact user defaults (single=neon only; multi=neon+opus+gpt-6.2-sol; priority=quality; effort=high)
    fresh = load_mode_state(thread_id="brand-new-thread")
    assert fresh["priority"] == "quality"
    assert [m["id"] for m in fresh["singleModelRanking"] if m["enabled"]] == ["gemini-4-neon"]
    assert [m["id"] for m in fresh["multiModelRanking"] if m["enabled"]] == ["gemini-4-neon", "claude-opus-5-5", "gpt-6.2-sol"]
    assert all(m["effort"] == "high" for m in fresh["multiModelRanking"] if m["enabled"])

    # Single & multi rankings can be configured independently with per-model effort
    set_routing_mode(
        thread_id="t-fine",
        routing_mode="single",
        single_model_ranking=[
            {"id": "gpt-6.2-sol", "providerInstanceId": "codex_personal", "enabled": True, "effort": "high"},
            {"id": "claude-opus-5-5", "providerInstanceId": "antigravity", "enabled": False, "effort": "auto"},
        ],
        multi_model_ranking=[
            {"id": "claude-opus-5-5", "providerInstanceId": "antigravity", "enabled": True, "effort": "high"},
            {"id": "gpt-6.2-sol", "providerInstanceId": "codex_personal", "enabled": True, "effort": "medium"},
            {"id": "gemini-4-neon", "providerInstanceId": "antigravity", "enabled": True, "effort": "high"},
        ],
        panel_size=3,
    )
    single_state = get_routing_mode(thread_id="t-fine")
    assert "gpt-6.2-sol(ChatGPT - 个人, effort=high)" in single_state["directive"]
    assert "claude-opus-5-5" not in single_state["directive"]

    multi_state = set_routing_mode(thread_id="t-fine", routing_mode="council")
    assert "claude-opus-5-5(Antigravity, effort=high) > gpt-6.2-sol(ChatGPT - 个人, effort=medium) > gemini-4-neon(Antigravity, effort=high)" in multi_state["directive"]


def test_v23_off_resets_auto_compact_disk_and_mixed_family_expansion(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from model_advisor.mode_store import sync_live_models

    mode_file = tmp_path / "mode.json"
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(mode_file))
    monkeypatch.setenv("MODEL_ADVISOR_MODELS_PATH", str(tmp_path / "models_snapshot.json"))
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(tmp_path / "prefs.json"))

    # 1) Switching auto thread to off cleanly resets dispatchPolicy -> confirm (no false TTL expiry on next read)
    set_routing_mode(thread_id="t-off", routing_mode="council", dispatch_policy="auto")
    off_res = set_routing_mode(thread_id="t-off", routing_mode="off")
    assert off_res["dispatchPolicy"] == "confirm"
    assert off_res["autoExpiresAt"] is None
    assert off_res["activeModels"] == []
    reloaded = load_mode_state(thread_id="t-off")
    assert reloaded["dispatchPolicy"] == "confirm"
    assert not reloaded.get("autoExpired")

    # 2) On-disk mode.json stores compact entries without redundant modelRanking or optionValues
    disk_raw = json.loads(mode_file.read_text(encoding="utf-8"))
    t_disk = disk_raw["threads"]["t-off"]
    assert "modelRanking" not in t_disk
    assert all("optionValues" not in x for x in t_disk["singleModelRanking"])

    # 3) Mixed family + concrete model IDs expand family cleanly without contradicting directive
    sync_live_models(
        {
            "providers": [
                {
                    "providerInstanceId": "antigravity",
                    "driverKind": "antigravity",
                    "displayName": "Antigravity",
                    "canRunChildTask": True,
                    "constraints": [],
                    "models": [
                        {"id": "claude-opus-5-5", "label": "Claude Opus 5.5"},
                        {"id": "gemini-4-neon", "label": "Gemini 4 Neon"},
                    ],
                },
                {
                    "providerInstanceId": "codex_1",
                    "driverKind": "codex",
                    "displayName": "ChatGPT",
                    "canRunChildTask": True,
                    "constraints": [],
                    "models": [{"id": "gpt-6.2-sol"}],
                },
            ]
        }
    )
    mixed = set_routing_mode(
        thread_id="t-mix",
        routing_mode="council",
        model_ranking=[{"id": "claude", "enabled": True}, {"id": "gpt-6.2-sol", "enabled": True}, {"id": "gemini", "enabled": False}],
    )
    active_ids = [x["id"] for x in mixed["activeModels"]]
    assert "claude-opus-5-5" in active_ids
    assert "gpt-6.2-sol" in active_ids
    assert "gemini-4-neon" not in active_ids

    # 4) smart mode surfaces BOTH single & multi whitelists
    smart_res = set_routing_mode(thread_id="t-mix", routing_mode="smart")
    assert "单模型白名单" in smart_res["directive"]
    assert "多模型白名单" in smart_res["directive"]

    # 5) Corrupt preferences.json backs up and recovers cleanly
    prefs_file = tmp_path / "prefs.json"
    prefs_file.write_text("{broken json", encoding="utf-8")
    saved_pref = manage_preferences(action="set", key="k1", rule="r1")
    assert saved_pref["saved"] is True
    assert len(list(tmp_path.glob("prefs.json.corrupt.*"))) == 1


def test_v24_concrete_override_stale_filter_smart_sync_and_panel_hardening(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
):
    import http.client
    from model_advisor.mode_store import sync_live_models
    from model_advisor.panel_server import (
        PANEL_HTML,
        _IPv4ThreadingHTTPServer,
        _IPv6ThreadingHTTPServer,
        _make_handler,
    )

    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode.json"))
    monkeypatch.setenv("MODEL_ADVISOR_MODELS_PATH", str(tmp_path / "models_snapshot.json"))
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(tmp_path / "prefs.json"))
    monkeypatch.setenv("MODEL_ADVISOR_PANEL_META_PATH", str(tmp_path / "panel.json"))

    sync_live_models(
        {
            "providers": [
                {
                    "providerInstanceId": "antigravity",
                    "driverKind": "antigravity",
                    "displayName": "Antigravity",
                    "canRunChildTask": True,
                    "constraints": [],
                    "models": [
                        {"id": "claude-opus-5-5", "label": "Claude Opus 5.5", "options": [{"id": "thought_level", "values": ["low", "medium", "high"]}]},
                        {"id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5", "options": [{"id": "thought_level", "values": ["low", "medium", "high"]}]},
                        {"id": "gemini-4-neon", "label": "Gemini 4 Neon", "options": [{"id": "thought_level", "values": ["low", "medium", "high"]}]},
                    ],
                },
                {
                    "providerInstanceId": "codex_1",
                    "driverKind": "codex",
                    "displayName": "ChatGPT",
                    "canRunChildTask": True,
                    "constraints": [],
                    "models": [
                        {"id": "gpt-6.2-sol", "options": [{"id": "reasoningEffort", "values": ["low", "medium", "high"]}]},
                    ],
                },
            ]
        }
    )

    # 1) [family, concrete] order lets concrete override family-expanded enabled/effort
    fam_then_concrete = set_routing_mode(
        thread_id="t-prec",
        routing_mode="council",
        model_ranking=[
            {"id": "claude", "enabled": True},
            {"id": "claude-opus-5-5", "enabled": False},
            {"id": "claude-sonnet-5-5", "enabled": True, "effort": "medium"},
            {"id": "gpt-6.2-sol", "enabled": True, "effort": "high"},
        ],
    )
    active_by_id = {x["id"]: x for x in fam_then_concrete["activeModels"]}
    assert "claude-opus-5-5" not in active_by_id
    assert active_by_id["claude-sonnet-5-5"]["effort"] == "medium"
    assert active_by_id["gpt-6.2-sol"]["effort"] == "high"

    # 2) Stale provider entries are excluded from activeModels & directive
    stale_res = set_routing_mode(
        thread_id="t-stale",
        routing_mode="council",
        model_ranking=[
            {"id": "gpt-6.2-sol", "providerInstanceId": "vanished_provider", "enabled": True, "effort": "high"},
            {"id": "gemini-4-neon", "providerInstanceId": "antigravity", "enabled": True, "effort": "high"},
        ],
    )
    assert [x["id"] for x in stale_res["activeModels"]] == ["gemini-4-neon"]
    assert "gpt-6.2-sol" not in stale_res["directive"]

    # 3) smart mode generic model_ranking updates BOTH single and multi whitelists
    smart_sync = set_routing_mode(
        thread_id="t-smart-sync",
        routing_mode="smart",
        model_ranking=[
            {"id": "claude-opus-5-5", "enabled": True, "effort": "high"},
            {"id": "gemini-4-neon", "enabled": False},
        ],
    )
    assert [x["id"] for x in smart_sync["activeSingleModels"]] == ["claude-opus-5-5"]
    assert [x["id"] for x in smart_sync["activeMultiModels"]] == ["claude-opus-5-5"]
    assert "gemini-4-neon" not in smart_sync["directive"]

    # 4) Panel UI includes dirtyFields tracking, pollSeq/loadedScope/isSaving guards, and smart dual-whitelist toggle
    assert "dirtyFields" in PANEL_HTML
    assert "pollSeq" in PANEL_HTML
    assert "loadedScope" in PANEL_HTML
    assert "isSaving" in PANEL_HTML
    assert "smart-rank-seg" in PANEL_HTML

    # 5) Multi-provider same-name model dedup in [concrete, family] and [family, concrete, concrete] orders
    sync_live_models(
        {
            "providers": [
                {
                    "providerInstanceId": "prov_a",
                    "driverKind": "antigravity",
                    "displayName": "A",
                    "canRunChildTask": True,
                    "constraints": [],
                    "models": [
                        {"id": "claude-opus-5-5", "label": "Claude Opus 5.5"},
                        {"id": "claude-sonnet-5-5", "label": "Claude Sonnet 5.5"},
                    ],
                },
                {
                    "providerInstanceId": "prov_b",
                    "driverKind": "claudeAgent",
                    "displayName": "B",
                    "canRunChildTask": True,
                    "constraints": [],
                    "models": [
                        {"id": "claude-opus-5-5", "label": "Claude Opus 5.5"},
                    ],
                },
            ]
        }
    )
    cf_res = set_routing_mode(
        thread_id="t-multi-prov-cf",
        routing_mode="council",
        model_ranking=[
            {"id": "claude-opus-5-5", "enabled": False},
            {"id": "claude", "enabled": True},
        ],
    )
    assert all(x["id"] != "claude-opus-5-5" for x in cf_res["activeModels"])

    fcc_res = set_routing_mode(
        thread_id="t-multi-prov-fcc",
        routing_mode="council",
        model_ranking=[
            {"id": "claude", "enabled": True},
            {"id": "claude-opus-5-5", "enabled": False},
            {"id": "claude-opus-5-5", "enabled": True},
        ],
    )
    assert all(x["id"] != "claude-opus-5-5" for x in fcc_res["activeModels"])

    # 6) Cross-platform allow_reuse_address, non-ASCII X-Panel-Token & malformed Host/Origin return 403 cleanly
    assert _IPv4ThreadingHTTPServer.allow_reuse_address == (os.name != "nt")
    assert _IPv6ThreadingHTTPServer.allow_reuse_address == (os.name != "nt")

    server = ThreadingHTTPServer(("127.0.0.1", 0), _make_handler(0, write_token="tok-v24"))
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        conn.request(
            "POST",
            "/api/mode",
            body=json.dumps({"routingMode": "council"}).encode("utf-8"),
            headers={
                "Host": f"127.0.0.1:{port}",
                "Content-Type": "application/json",
                "X-Panel-Token": "非ASCII令牌".encode("utf-8").decode("latin-1"),
            },
        )
        resp = conn.getresponse()
        assert resp.status == 403
        conn.close()

        conn2 = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        conn2.request("GET", "/api/health", headers={"Host": "[::1"})
        resp2 = conn2.getresponse()
        assert resp2.status == 403
        conn2.close()

        conn3 = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
        conn3.request(
            "POST",
            "/api/mode",
            body=json.dumps({"routingMode": "council"}).encode("utf-8"),
            headers={
                "Host": f"127.0.0.1:{port}",
                "Origin": "http://[::1",
                "Content-Type": "application/json",
                "X-Panel-Token": "tok-v24",
            },
        )
        resp3 = conn3.getresponse()
        assert resp3.status == 403
        conn3.close()
    finally:
        server.shutdown()
        server.server_close()


def test_t3x_extension_manifest_and_python_api_bridge(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    from model_advisor.panel_server import get_runtime_meta_path, record_runtime_info

    # 1) Verify root plugin.json & t3x-model-advisor bundle files (community marketplace compatible)
    repo_root = Path(__file__).resolve().parent.parent
    ext_dir = repo_root / "t3x-model-advisor"
    manifest = json.loads((repo_root / "plugin.json").read_text(encoding="utf-8"))
    assert not (ext_dir / "plugin.json").exists(), "plugin.json should live at repo root only"
    assert manifest["id"] == "model-advisor"
    assert manifest["apiVersion"] == 6
    assert manifest["repository"] == "https://github.com/lifelinezhang/modelAdvisor"
    assert "t3-internals" not in manifest["permissions"]
    assert set(manifest["permissions"]) == {"ui", "agent", "server"}
    for f in [*manifest["entries"]["web"], *manifest["entries"]["styles"], manifest["entries"]["server"]]:
        assert (repo_root / f).is_file(), f"Missing t3x entry file: {f}"

    # 2) Verify record_runtime_info persists runtime.json safely
    meta_path = tmp_path / "panel.json"
    monkeypatch.setenv("MODEL_ADVISOR_PANEL_META_PATH", str(meta_path))
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode.json"))
    record_runtime_info()
    rt = json.loads(get_runtime_meta_path().read_text(encoding="utf-8"))
    assert rt["python"] == sys.executable

    # 3) Verify `python -m model_advisor api` JSON stdin/stdout bridge (health -> set -> get -> reset)
    env = dict(os.environ)
    env["MODEL_ADVISOR_MODE_PATH"] = str(tmp_path / "mode.json")
    env["MODEL_ADVISOR_MODELS_PATH"] = str(tmp_path / "models_snapshot.json")
    env["MODEL_ADVISOR_PREFS_PATH"] = str(tmp_path / "prefs.json")

    def call_api(req_obj: dict) -> dict:
        proc = subprocess.run(
            [sys.executable, "-m", "model_advisor", "api"],
            input=json.dumps(req_obj, ensure_ascii=False),
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            timeout=10,
            check=True,
        )
        return json.loads(proc.stdout)

    health = call_api({"action": "health"})
    assert health["ok"] is True

    saved = call_api(
        {
            "action": "set",
            "threadId": "t-t3x",
            "routingMode": "perspectives",
            "dispatchPolicy": "auto",
            "panelSize": 4,
            "priority": "quality",
        }
    )
    assert saved["routingMode"] == "perspectives"
    assert saved["dispatchPolicy"] == "auto"
    assert saved["panelSize"] == 4
    assert saved["updatedBy"] == "t3x"

    fetched = call_api({"action": "get", "threadId": "t-t3x"})
    assert fetched["routingMode"] == "perspectives"
    assert fetched["hasThreadOverride"] is True

    reset = call_api({"action": "reset", "threadId": "t-t3x"})
    assert reset["hasThreadOverride"] is False
    assert reset["dispatchPolicy"] == "confirm"

    # 4) Unified API contract: meta action & modelOrder alias
    meta = call_api({"action": "meta"})
    assert meta["defaultPriority"] == "quality"
    assert "gemini-4-neon" in meta["defaultSingleOrder"]

    alias_res = call_api(
        {
            "action": "set",
            "threadId": "t-alias",
            "routingMode": "council",
            "modelOrder": [{"id": "gpt-6.2-sol", "enabled": True}, {"id": "gemini-4-neon", "enabled": False}],
        }
    )
    assert alias_res["uiMeta"]["defaultPriority"] == "quality"
    assert alias_res["multiModelRanking"][0]["id"] == "gpt-6.2-sol"

    # 5) get_routing_mode accepts optional capabilities_json so pure t3x users sync live models without Preview
    monkeypatch.setenv("MODEL_ADVISOR_MODE_PATH", str(tmp_path / "mode2.json"))
    monkeypatch.setenv("MODEL_ADVISOR_MODELS_PATH", str(tmp_path / "models2.json"))
    monkeypatch.setenv("MODEL_ADVISOR_PREFS_PATH", str(tmp_path / "prefs2.json"))
    synced_mode = get_routing_mode(
        thread_id="t-sync-direct",
        capabilities_json={
            "providers": [
                {
                    "providerInstanceId": "antigravity",
                    "driverKind": "antigravity",
                    "displayName": "Antigravity",
                    "canRunChildTask": True,
                    "constraints": [],
                    "models": [
                        {"id": "gemini-4-neon", "label": "Gemini 4 Neon", "options": [{"id": "thought_level", "values": ["low", "high"]}]}
                    ],
                }
            ]
        },
    )
    assert synced_mode["syncedLiveModels"] == 1
    assert (tmp_path / "models2.json").exists()

    # 6) web.js includes cross-thread key guard, in-flight lock, conservative identityReady & deferred cliPath commit
    web_js = (ext_dir / "web.js").read_text(encoding="utf-8")
    for token in ("loadedKey", "inFlightRef", "identityReady", "commitCliPath"):
        assert token in web_js
    assert "I:\\\\t3" not in web_js

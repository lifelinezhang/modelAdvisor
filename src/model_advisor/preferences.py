"""Lightweight personal model preference store (natural-language rules for LLM routing)."""

from __future__ import annotations

import json
import os
import shutil
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .file_utils import atomic_write_json, file_lock


def get_preferences_path() -> Path:
    override = os.environ.get("MODEL_ADVISOR_PREFS_PATH")
    if override:
        return Path(override)
    return Path.home() / ".model-advisor" / "preferences.json"


def _normalize_prefs(raw: Any) -> dict[str, Any]:
    if not isinstance(raw, dict):
        return {"version": 2, "rules": {}}
    if raw.get("version") == 2 and isinstance(raw.get("rules"), dict):
        return {
            "version": 2,
            "rules": {str(k): str(v) for k, v in raw["rules"].items() if str(k).strip() and str(v).strip()},
        }

    rules: dict[str, str] = {}
    for task_key, model_id in (raw.get("task_preferences") or {}).items():
        if task_key and model_id:
            rules[f"task:{task_key}"] = f"任务类型 {task_key} 优先使用 {model_id}"
    for model_id, note in (raw.get("model_notes") or {}).items():
        if model_id and note:
            rules[f"model:{model_id}"] = f"{model_id}: {note}"
    return {"version": 2, "rules": rules}


def _read_prefs_for_write(path: Path) -> dict[str, Any]:
    if not path.exists():
        return {"version": 2, "rules": {}}
    raw_text = path.read_text(encoding="utf-8")
    try:
        parsed = json.loads(raw_text)
    except json.JSONDecodeError:
        try:
            stamp = datetime.now(timezone.utc).astimezone().strftime("%Y%m%d%H%M%S")
            shutil.copy2(path, path.with_name(f"{path.name}.corrupt.{stamp}"))
        except OSError:
            pass
        return {"version": 2, "rules": {}}
    return _normalize_prefs(parsed)


def load_preferences() -> dict[str, str]:
    """Load saved personal routing preference rules as {key: rule_text}."""
    path = get_preferences_path()
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
        return _normalize_prefs(data)["rules"]
    except Exception:
        return {}


def set_preference(key: str, rule: str) -> dict[str, Any]:
    """Save or update a personal routing preference rule atomically."""
    clean_key = key.strip()
    clean_rule = rule.strip()
    if not clean_key or not clean_rule:
        raise ValueError("Both `key` and `rule` must be non-empty strings.")

    path = get_preferences_path()
    with file_lock(path):
        existing = _read_prefs_for_write(path)
        existing["rules"][clean_key] = clean_rule
        existing["updatedAt"] = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        atomic_write_json(path, existing)
        return {"saved": True, "key": clean_key, "rule": clean_rule, "rules": existing["rules"], "path": str(path)}


def remove_preference(key: str) -> dict[str, Any]:
    """Delete a saved personal routing preference rule atomically."""
    clean_key = key.strip()
    path = get_preferences_path()
    with file_lock(path):
        existing = _read_prefs_for_write(path)
        removed = existing["rules"].pop(clean_key, None) is not None
        existing["updatedAt"] = datetime.now(timezone.utc).astimezone().isoformat(timespec="seconds")
        atomic_write_json(path, existing)
        return {"removed": removed, "key": clean_key, "rules": existing["rules"], "path": str(path)}

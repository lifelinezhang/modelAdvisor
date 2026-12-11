"""Lightweight loopback HTTP control panel for switching Model Advisor routing modes in T3 Code Preview (v2.5)."""

from __future__ import annotations

import errno
import hmac
import json
import os
import secrets
import socket
import sys
import threading
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

from .file_utils import atomic_write_json, atomic_write_text, file_lock
from .mode_store import (
    PACKAGE_VERSION,
    get_mode_path,
    get_ui_meta,
    handle_mode_api_request,
    load_mode_state,
)

DEFAULT_PANEL_PORT = 18765
PANEL_VERSION = PACKAGE_VERSION
_NO_PROXY_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))


def get_panel_meta_path() -> Path:
    override = os.environ.get("MODEL_ADVISOR_PANEL_META_PATH")
    if override:
        return Path(override)
    return Path.home() / ".model-advisor" / "panel.json"


def get_panel_token_path() -> Path:
    return get_panel_meta_path().parent / "panel.token"


def get_runtime_meta_path() -> Path:
    return get_panel_meta_path().parent / "runtime.json"


def record_runtime_info() -> None:
    """Persist current Python executable path for local UI bridges (e.g. t3x-model-advisor)."""
    rt_path = get_runtime_meta_path()
    try:
        with file_lock(rt_path):
            atomic_write_json(
                rt_path,
                {
                    "python": sys.executable,
                    "version": PANEL_VERSION,
                    "statePath": _current_state_identity(),
                },
            )
    except Exception:
        pass


def _load_or_create_panel_token() -> str:
    """Persist a loopback-only random write token so an open Preview tab survives MCP restarts."""
    tok_path = get_panel_token_path()
    try:
        with file_lock(tok_path):
            if tok_path.exists():
                existing = tok_path.read_text(encoding="utf-8").strip()
                if len(existing) >= 24:
                    return existing
            token = secrets.token_urlsafe(24)
            atomic_write_text(tok_path, token + "\n", mode=0o600)
            return token
    except Exception:
        return secrets.token_urlsafe(24)


def _current_state_identity() -> str:
    return str(get_mode_path().resolve())


PANEL_HTML = """<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Model Advisor 模式控制台</title>
<style>
  :root {
    --bg: #0f1117;
    --surface: #171a22;
    --surface-2: #1f2430;
    --border: #2b3242;
    --text: #eef2f8;
    --muted: #93a0b8;
    --primary: #3b82f6;
    --primary-soft: rgba(59, 130, 246, 0.16);
    --success: #22c55e;
    --success-soft: rgba(34, 197, 94, 0.16);
    --warning: #f59e0b;
    --warning-soft: rgba(245, 158, 11, 0.14);
    --radius: 12px;
  }
  @media (prefers-color-scheme: light) {
    :root:not([data-theme="dark"]) {
      --bg: #f6f8fb;
      --surface: #ffffff;
      --surface-2: #f1f5f9;
      --border: #dde3ee;
      --text: #0f172a;
      --muted: #64748b;
      --primary: #2563eb;
      --primary-soft: rgba(37, 99, 235, 0.10);
      --success: #16a34a;
      --success-soft: rgba(22, 163, 74, 0.12);
      --warning: #d97706;
      --warning-soft: rgba(217, 119, 6, 0.12);
    }
  }
  :root[data-theme="light"] {
    --bg: #f6f8fb;
    --surface: #ffffff;
    --surface-2: #f1f5f9;
    --border: #dde3ee;
    --text: #0f172a;
    --muted: #64748b;
    --primary: #2563eb;
    --primary-soft: rgba(37, 99, 235, 0.10);
    --success: #16a34a;
    --success-soft: rgba(22, 163, 74, 0.12);
    --warning: #d97706;
    --warning-soft: rgba(217, 119, 6, 0.12);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--bg);
    color: var(--text);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 13px;
    line-height: 1.5;
  }
  .container {
    max-width: 520px;
    margin: 0 auto;
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .title-wrap { display: flex; flex-direction: column; gap: 2px; }
  .title {
    font-size: 16px;
    font-weight: 700;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .live-dot {
    width: 9px;
    height: 9px;
    border-radius: 999px;
    background: var(--success);
    box-shadow: 0 0 0 4px var(--success-soft);
    display: inline-block;
  }
  .live-dot.idle { background: var(--muted); box-shadow: none; }
  .live-dot.offline { background: var(--warning); box-shadow: 0 0 0 4px var(--warning-soft); }
  .subtitle { font-size: 12px; color: var(--muted); }
  .icon-btn {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    border-radius: 8px;
    padding: 5px 10px;
    font-size: 12px;
    cursor: pointer;
    font-family: inherit;
    white-space: nowrap;
  }
  .icon-btn:hover { border-color: var(--primary); }
  .offline-bar {
    display: none;
    background: var(--warning-soft);
    border: 1px solid var(--warning);
    border-radius: var(--radius);
    padding: 10px 12px;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
  }
  .offline-bar.show { display: flex; }
  .scope-bar {
    display: none;
    flex-direction: column;
    gap: 6px;
  }
  .scope-meta {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 11.5px;
    color: var(--muted);
  }
  .reset-link {
    background: none;
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 999px;
    padding: 2px 9px;
    font-size: 11px;
    cursor: pointer;
    font-family: inherit;
    display: none;
  }
  .reset-link:hover { border-color: var(--primary); color: var(--primary); }
  .reset-link.show { display: inline-block; }
  .banner {
    background: var(--surface);
    border: 1px solid var(--border);
    border-left: 3px solid var(--primary);
    border-radius: var(--radius);
    padding: 11px 13px;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .banner-label {
    font-size: 11px;
    font-weight: 600;
    color: var(--primary);
    display: flex;
    justify-content: space-between;
    align-items: center;
  }
  .banner-text { font-size: 12.5px; color: var(--text); }
  .countdown {
    font-size: 11.5px;
    color: var(--warning);
    font-weight: 600;
    display: none;
  }
  .countdown.show { display: block; }
  .section-title {
    font-size: 11.5px;
    font-weight: 700;
    color: var(--muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
    margin-bottom: 6px;
  }
  .mode-list { display: flex; flex-direction: column; gap: 7px; }
  .mode-card {
    width: 100%;
    text-align: left;
    background: var(--surface);
    border: 1.5px solid var(--border);
    border-radius: var(--radius);
    padding: 10px 12px;
    cursor: pointer;
    color: var(--text);
    font-family: inherit;
    display: flex;
    align-items: flex-start;
    gap: 10px;
    transition: border-color 0.12s ease, background 0.12s ease;
  }
  .mode-card:hover { border-color: var(--primary); }
  .mode-card.active { border-color: var(--primary); background: var(--primary-soft); }
  .radio {
    margin-top: 2px;
    width: 16px;
    height: 16px;
    border-radius: 999px;
    border: 2px solid var(--border);
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  .mode-card.active .radio { border-color: var(--primary); }
  .mode-card.active .radio::after {
    content: "";
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--primary);
  }
  .mode-name { font-size: 13.5px; font-weight: 700; display: flex; align-items: center; gap: 6px; }
  .pill {
    font-size: 10.5px;
    font-weight: 600;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--surface-2);
    color: var(--muted);
    border: 1px solid var(--border);
  }
  .mode-card.active .pill { color: var(--primary); border-color: var(--primary); }
  .mode-desc { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .settings-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: var(--radius);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    gap: 11px;
  }
  .settings-card.dimmed { opacity: 0.45; pointer-events: none; }
  .row { display: flex; flex-direction: column; gap: 6px; }
  .row-label {
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    display: flex;
    justify-content: space-between;
    gap: 6px;
  }
  .row-hint { font-size: 11px; font-weight: 400; color: var(--muted); }
  .seg {
    display: grid;
    grid-auto-flow: column;
    grid-auto-columns: 1fr;
    gap: 6px;
    background: var(--surface-2);
    padding: 4px;
    border-radius: 10px;
    border: 1px solid var(--border);
  }
  .seg-btn {
    border: none;
    background: transparent;
    color: var(--muted);
    padding: 6px 8px;
    border-radius: 7px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
    transition: all 0.12s ease;
  }
  .seg-btn.active { background: var(--primary); color: #ffffff; }
  .seg-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .footer {
    font-size: 11px;
    color: var(--muted);
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 0 2px;
  }
  .toast { color: var(--success); font-weight: 600; opacity: 0; transition: opacity 0.2s ease; }
  .toast.error { color: var(--warning); }
  .toast.show { opacity: 1; }
  .rank-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
    max-height: 360px;
    overflow-y: auto;
    padding-right: 2px;
  }
  .rank-item {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 7px 9px;
    border-radius: 9px;
    background: var(--surface-2);
    border: 1px solid var(--border);
  }
  .rank-item.disabled { opacity: 0.48; }
  .rank-num {
    font-size: 11px;
    font-weight: 700;
    color: var(--primary);
    min-width: 22px;
    text-align: center;
  }
  .rank-item.disabled .rank-num { color: var(--muted); }
  .fam-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .rank-main {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .rank-name {
    font-size: 12.5px;
    font-weight: 600;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .rank-item.disabled .rank-name { text-decoration: line-through; color: var(--muted); }
  .rank-sub {
    font-size: 10.5px;
    color: var(--muted);
    display: flex;
    align-items: center;
    gap: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .effort-sel {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    border-radius: 6px;
    padding: 2px 5px;
    font-size: 11px;
    font-family: inherit;
    max-width: 74px;
  }
  .rank-toggle { width: 15px; height: 15px; cursor: pointer; accent-color: var(--primary); flex-shrink: 0; }
  .rank-actions { display: inline-flex; gap: 3px; flex-shrink: 0; }
  .mini-btn {
    border: 1px solid var(--border);
    background: var(--surface);
    color: var(--text);
    border-radius: 6px;
    padding: 2px 6px;
    font-size: 11px;
    cursor: pointer;
    font-family: inherit;
  }
  .mini-btn:hover:not(:disabled) { border-color: var(--primary); color: var(--primary); }
  .mini-btn:disabled { opacity: 0.35; cursor: not-allowed; }
  .rank-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
  }
  .qchip {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--muted);
    border-radius: 999px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
    font-family: inherit;
  }
  .qchip:hover { border-color: var(--primary); color: var(--text); }
  .qchip.active { background: var(--primary); color: #fff; border-color: var(--primary); }
  .only-on-label {
    margin-left: auto;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-size: 11px;
    color: var(--muted);
    cursor: pointer;
    user-select: none;
  }
  .add-row { display: flex; gap: 6px; margin-top: 2px; }
  .add-input {
    flex: 1;
    min-width: 0;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: 8px;
    padding: 5px 9px;
    font-size: 12px;
    font-family: inherit;
  }
  .container.has-draft { padding-bottom: 76px; }
  .confirm-bar {
    position: fixed;
    left: 0;
    right: 0;
    bottom: 0;
    z-index: 50;
    display: none;
    justify-content: center;
    padding: 10px 14px;
    background: var(--surface);
    border-top: 1px solid var(--primary);
    box-shadow: 0 -6px 20px rgba(0, 0, 0, 0.28);
  }
  .confirm-bar.show { display: flex; }
  .confirm-inner {
    width: 100%;
    max-width: 520px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .confirm-text {
    font-size: 12px;
    font-weight: 600;
    color: var(--warning);
  }
  .confirm-actions { display: inline-flex; gap: 8px; }
  .btn-cancel {
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    border-radius: 8px;
    padding: 6px 14px;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
  }
  .btn-cancel:hover { border-color: var(--muted); }
  .btn-confirm {
    border: 1px solid var(--primary);
    background: var(--primary);
    color: #ffffff;
    border-radius: 8px;
    padding: 6px 16px;
    font-size: 12.5px;
    font-weight: 600;
    cursor: pointer;
    font-family: inherit;
  }
  .btn-confirm:hover { filter: brightness(1.08); }
  .btn-confirm:disabled { opacity: 0.5; cursor: not-allowed; }
  .float-toast {
    position: fixed;
    left: 50%;
    bottom: 68px;
    transform: translateX(-50%) translateY(8px);
    z-index: 80;
    background: var(--success);
    color: #ffffff;
    font-size: 12.5px;
    font-weight: 700;
    padding: 8px 16px;
    border-radius: 999px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.30);
    opacity: 0;
    pointer-events: none;
    transition: opacity 0.18s ease, transform 0.18s ease;
    max-width: 92%;
    text-align: center;
  }
  .float-toast.error { background: #dc2626; }
  .float-toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
</style>
</head>
<body>
<div class="container">
  <div class="header">
    <div class="title-wrap">
      <div class="title">
        <span class="live-dot idle" id="live-dot"></span>
        <span>模型调度控制台</span>
      </div>
      <div class="subtitle" id="scope-subtitle">每个线程独立隔离，互不干扰</div>
    </div>
    <button class="icon-btn" id="theme-btn" title="切换深色/浅色">外观</button>
  </div>

  <div class="offline-bar" id="offline-bar">
    <span id="offline-msg">面板连接已断开或令牌已更新，请刷新重连。</span>
    <button class="icon-btn" id="reload-btn">刷新重连</button>
  </div>

  <div class="scope-bar" id="scope-bar">
    <div class="seg" id="scope-seg">
      <button class="seg-btn active" data-scope="thread" id="scope-thread-btn">仅当前线程</button>
      <button class="seg-btn" data-scope="global">未覆盖线程默认</button>
    </div>
    <div class="scope-meta">
      <span id="override-status">状态：继承默认配置</span>
      <button class="reset-link" id="reset-btn">恢复继承默认</button>
    </div>
  </div>

  <div class="banner">
    <div class="banner-label">
      <span id="banner-label-text">当前生效规则</span>
      <span class="toast" id="toast">已实时保存</span>
    </div>
    <div class="banner-text" id="banner-text">正在读取当前状态...</div>
    <div class="countdown" id="auto-countdown"></div>
  </div>

  <div>
    <div class="section-title">对话路由模式</div>
    <div class="mode-list" id="mode-list">
      <button class="mode-card" data-mode="off">
        <span class="radio"></span>
        <div>
          <div class="mode-name">普通对话 <span class="pill">关闭路由</span></div>
          <div class="mode-desc">不自动介入，当前窗口模型直接回复；需要时再手动呼出推荐或会诊。</div>
        </div>
      </button>
      <button class="mode-card" data-mode="smart">
        <span class="radio"></span>
        <div>
          <div class="mode-name">智能托管 <span class="pill">自动判模式</span></div>
          <div class="mode-desc">由主模型按四档阶梯自动决定直接答、单兵优选、主做复核还是多模型会诊。</div>
        </div>
      </button>
      <button class="mode-card" data-mode="single">
        <span class="radio"></span>
        <div>
          <div class="mode-name">单模型优选 <span class="pill">日常主力</span></div>
          <div class="mode-desc">根据诉求自动匹配最擅长模型 + 最佳思考深度，附带跨家族/高速备选。</div>
        </div>
      </button>
      <button class="mode-card" data-mode="council">
        <span class="radio"></span>
        <div>
          <div class="mode-name">多模型并发会诊 <span class="pill">跨家族盲答</span></div>
          <div class="mode-desc">同时派发给多个不同家族模型独立思考，最终按共识 / 分歧 / 建议汇总。</div>
        </div>
      </button>
      <button class="mode-card" data-mode="perspectives">
        <span class="radio"></span>
        <div>
          <div class="mode-name">多视角并行审查 <span class="pill">分工把关</span></div>
          <div class="mode-desc">自动分配「架构边界 / 工程风险 / 反方挑刺」视角并发分析，适合评审排错。</div>
        </div>
      </button>
      <button class="mode-card" data-mode="maker_checker">
        <span class="radio"></span>
        <div>
          <div class="mode-name">主做 + 异模型复核 <span class="pill">2 阶段顺序</span></div>
          <div class="mode-desc">先派最擅长实现的模型产出，完成后再由另一个家族模型独立审查挑错。</div>
        </div>
      </button>
    </div>
  </div>

  <div class="settings-card" id="extra-settings">
    <div class="row">
      <div class="row-label">
        <span>派发方式</span>
        <span class="row-hint" id="policy-hint">先看清单再决定是否派出</span>
      </div>
      <div class="seg" id="policy-seg">
        <button class="seg-btn" data-policy="confirm">先确认再派发</button>
        <button class="seg-btn" data-policy="auto" id="policy-auto-btn">直接自动派发</button>
      </div>
    </div>

    <div class="row">
      <div class="row-label">
        <span>调度偏好</span>
        <span class="row-hint">速度优先封顶至单模型；极致质量主动升档</span>
      </div>
      <div class="seg" id="priority-seg">
        <button class="seg-btn" data-priority="balanced">均衡</button>
        <button class="seg-btn" data-priority="quality">极致质量</button>
        <button class="seg-btn" data-priority="speed">速度优先</button>
      </div>
    </div>

    <div class="row" id="panel-size-row">
      <div class="row-label">
        <span>多模型个数设置</span>
        <span class="row-hint" id="panel-size-hint">按下方已开启排序选取前 N 个模型</span>
      </div>
      <div class="seg" id="size-seg">
        <button class="seg-btn" data-size="2">2 个</button>
        <button class="seg-btn" data-size="3">3 个</button>
        <button class="seg-btn" data-size="4">4 个</button>
        <button class="seg-btn" data-size="5">5 个</button>
      </div>
    </div>

    <div class="row" id="ranking-row">
      <div class="row-label">
        <span id="ranking-title">模型排序与开关</span>
        <span class="row-hint" id="ranking-hint">按具体模型勾选启停、调思考深度与排序</span>
      </div>
      <div class="seg" id="smart-rank-seg" style="display:none; width:100%;">
        <button class="seg-btn active" data-smart-tab="multi">多模型白名单（会诊 / 复核）</button>
        <button class="seg-btn" data-smart-tab="single">单模型白名单（单兵 / 速度封顶）</button>
      </div>
      <div class="rank-toolbar" id="rank-filter-bar">
        <button class="qchip active" data-fam="all">全部</button>
        <button class="qchip" data-fam="claude">Claude</button>
        <button class="qchip" data-fam="gpt">GPT</button>
        <button class="qchip" data-fam="gemini">Gemini</button>
        <label class="only-on-label">
          <input type="checkbox" id="only-enabled-cb" />
          <span>仅看已开</span>
        </label>
      </div>
      <div class="rank-toolbar" id="rank-preset-bar">
        <button class="qchip" id="preset-flagships">恢复推荐默认</button>
        <button class="qchip" id="preset-all-on">全部开启</button>
        <button class="qchip" id="preset-all-off">全部关闭</button>
        <button class="qchip" id="preset-copy">同步到单/多模型</button>
      </div>
      <div class="rank-list" id="rank-list"></div>
      <div class="add-row">
        <input class="add-input" id="add-model-input" type="text" placeholder="手动添加其他模型 ID（回车加入顶部）" />
        <button class="icon-btn" id="add-model-btn">添加</button>
      </div>
    </div>
  </div>

  <div class="footer">
    <span id="updated-at">同步就绪</span>
    <span>~/.model-advisor/mode.json</span>
  </div>
</div>

<div class="float-toast" id="float-toast"></div>
<div class="confirm-bar" id="confirm-bar">
  <div class="confirm-inner">
    <span class="confirm-text" id="confirm-text">有未保存的更改</span>
    <div class="confirm-actions">
      <button class="btn-cancel" id="cancel-changes-btn">取消</button>
      <button class="btn-confirm" id="confirm-changes-btn">确认保存</button>
    </div>
  </div>
</div>

<script>
const PANEL_TOKEN = __PANEL_TOKEN_JSON__;
const URL_THREAD_ID = (new URLSearchParams(window.location.search).get("threadId") || "").trim();
let activeScope = URL_THREAD_ID ? "thread" : "global";
let isOffline = false;
let activeFamilyFilter = "all";
let onlyEnabledFilter = false;
let savedState = {
  routingMode: "off",
  dispatchPolicy: "confirm",
  panelSize: 3,
  priority: "quality",
  singleModelRanking: [],
  multiModelRanking: [],
  modelRanking: [],
  autoExpiresAt: null,
  hasThreadOverride: false,
  updatedAt: "",
  scope: activeScope
};
let state = cloneState(savedState);
let hasUnsavedChanges = false;
let toastTimer = null;
const EDITABLE_FIELDS = [
  "routingMode",
  "dispatchPolicy",
  "panelSize",
  "priority",
  "singleModelRanking",
  "multiModelRanking"
];
let dirtyFields = new Set();
let pollSeq = 0;
let loadedScope = null;
let isSwitchingScope = false;
let isSaving = false;
let smartRankingTab = "multi";

function cloneState(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function isScopeReady() {
  return loadedScope === activeScope && !isSwitchingScope;
}

function fieldEquals(a, b, key) {
  if (key === "panelSize") return Number(a[key]) === Number(b[key]);
  if (key === "singleModelRanking" || key === "multiModelRanking") {
    return JSON.stringify(a[key] || []) === JSON.stringify(b[key] || []);
  }
  return a[key] === b[key];
}

function syncDirtyFlag() {
  for (const key of Array.from(dirtyFields)) {
    if (fieldEquals(state, savedState, key)) {
      dirtyFields.delete(key);
    }
  }
  hasUnsavedChanges = isScopeReady() && dirtyFields.size > 0;
  document.getElementById("confirm-bar").classList.toggle("show", hasUnsavedChanges);
  document.querySelector(".container").classList.toggle("has-draft", hasUnsavedChanges);
  const lbl = document.getElementById("banner-label-text");
  if (lbl) lbl.textContent = hasUnsavedChanges ? "保存后生效预览" : "当前生效规则";
  const confirmBtn = document.getElementById("confirm-changes-btn");
  if (confirmBtn && !isSaving) {
    confirmBtn.disabled = !isScopeReady();
  }
}

const FAMILY_COLORS = {
  claude: "#f59e0b",
  gpt: "#3b82f6",
  gemini: "#10b981",
  grok: "#8b5cf6",
  other: "#64748b"
};
const TIER_LABELS = {
  flagship: "旗舰",
  balanced: "均衡",
  orchestrator: "编排",
  fast: "轻量"
};

function escapeHtml(s) {
  return String(s || "").replace(/[&<>"']/g, c => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[c]);
}

function isEditingSingleRanking() {
  return state.routingMode === "single" || (state.routingMode === "smart" && smartRankingTab === "single");
}

function getActiveRankingField() {
  return isEditingSingleRanking() ? "singleModelRanking" : "multiModelRanking";
}

function getActiveRanking() {
  const field = getActiveRankingField();
  if (Array.isArray(state[field]) && state[field].length) return state[field];
  if (Array.isArray(state.modelRanking) && state.modelRanking.length) return state.modelRanking;
  return [];
}

function effectiveThreadId() {
  return activeScope === "thread" && URL_THREAD_ID ? URL_THREAD_ID : "";
}

function formatRemaining(iso) {
  if (!iso) return "";
  const ms = Date.parse(iso) - Date.now();
  if (Number.isNaN(ms)) return "";
  if (ms <= 0) return "自动派发已到期，将自动回退为「先确认再派发」";
  const mins = Math.ceil(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h > 0 ? `自动派发剩余 ${h} 小时 ${m} 分钟后回退确认` : `自动派发剩余 ${m} 分钟后回退确认`;
}

function describeNextTurn(s) {
  const scopePrefix = activeScope === "thread" && URL_THREAD_ID
    ? (s.hasThreadOverride ? "【当前线程独立配置】" : "【当前线程・继承默认】")
    : "【未覆盖线程默认】";
  if (s.routingMode === "off") {
    return `${scopePrefix}下一条消息将按「普通对话」直接回复，不会自动触发模型推荐或并发会诊。`;
  }
  const priMap = { balanced: "均衡", quality: "极致质量", speed: "速度优先" };
  const pri = priMap[s.priority] || "均衡";
  const action = s.dispatchPolicy === "auto" ? "无需二次确认，直接派发并给出结果" : "先展示拟派模型与思考深度，等你确认后再派发";
  if (s.routingMode === "smart") {
    return `${scopePrefix}下一条消息将由「智能托管」（偏好：${pri}，会诊上限 ${s.panelSize} 模型）自动判定模式与模型：${action}。`;
  }
  if (s.routingMode === "single") {
    return `${scopePrefix}下一条消息将自动走「单模型优选」（偏好：${pri}）：${action}。`;
  }
  const modeMap = {
    council: `多模型并发会诊（${s.panelSize} 个跨家族模型盲答 + 汇总）`,
    perspectives: `多视角并行审查（${s.panelSize} 个角色分工 + 汇总）`,
    maker_checker: "主做 + 异模型独立复核（2 阶段顺序把关）"
  };
  return `${scopePrefix}下一条消息将自动走「${modeMap[s.routingMode] || s.routingMode}」（偏好：${pri}）：${action}。`;
}

function setOffline(flag, msg) {
  isOffline = flag;
  const bar = document.getElementById("offline-bar");
  bar.classList.toggle("show", flag);
  if (msg) document.getElementById("offline-msg").textContent = msg;
  const dot = document.getElementById("live-dot");
  dot.classList.toggle("offline", flag);
}

function render() {
  const dot = document.getElementById("live-dot");
  dot.classList.toggle("offline", isOffline);
  dot.classList.toggle("idle", !isOffline && state.routingMode === "off");

  const scopeBar = document.getElementById("scope-bar");
  const isGlobalView = activeScope !== "thread" || !URL_THREAD_ID;
  if (URL_THREAD_ID) {
    scopeBar.style.display = "flex";
    const shortId = URL_THREAD_ID.slice(0, 8);
    document.getElementById("scope-thread-btn").textContent = `当前线程 (${shortId}…)`;
    document.getElementById("scope-subtitle").textContent =
      !isGlobalView
        ? `仅作用于线程 ${shortId}…，不影响其他对话`
        : "作用于所有尚未独立覆盖的线程（含老线程与新线程）";
    document.querySelectorAll("#scope-seg .seg-btn").forEach(el => {
      el.classList.toggle("active", el.dataset.scope === activeScope);
    });
    const ovStatus = document.getElementById("override-status");
    const resetBtn = document.getElementById("reset-btn");
    if (!isGlobalView) {
      ovStatus.textContent = state.hasThreadOverride
        ? "状态：已独立覆盖（不再跟随全局默认变化）"
        : "状态：继承全局默认（点选下方选项将创建独立覆盖）";
      resetBtn.classList.toggle("show", Boolean(state.hasThreadOverride));
    } else {
      ovStatus.textContent = "安全限制：全局默认仅允许「先确认再派发」，防止子线程递归";
      resetBtn.classList.remove("show");
    }
  } else {
    scopeBar.style.display = "none";
    document.getElementById("scope-subtitle").textContent = "未覆盖线程默认配置（未传入 threadId）";
  }

  document.getElementById("banner-text").textContent = describeNextTurn(state);

  const cd = document.getElementById("auto-countdown");
  const cdText = state.dispatchPolicy === "auto" ? formatRemaining(state.autoExpiresAt) : "";
  cd.textContent = cdText;
  cd.classList.toggle("show", Boolean(cdText));

  const autoBtn = document.getElementById("policy-auto-btn");
  autoBtn.disabled = isGlobalView;
  autoBtn.title = isGlobalView ? "为防止子线程继承自动派发引发递归，全局默认仅允许先确认" : "";
  document.getElementById("policy-hint").textContent = isGlobalView
    ? "全局默认锁定「先确认」（防子线程递归）"
    : (state.dispatchPolicy === "auto" ? "省去确认步骤，直接开跑（2 小时回退确认）" : "先看清单再决定是否派出");

  document.querySelectorAll("#mode-list .mode-card").forEach(el => {
    el.classList.toggle("active", el.dataset.mode === state.routingMode);
  });
  document.querySelectorAll("#policy-seg .seg-btn").forEach(el => {
    el.classList.toggle("active", el.dataset.policy === state.dispatchPolicy);
  });
  document.querySelectorAll("#priority-seg .seg-btn").forEach(el => {
    el.classList.toggle("active", el.dataset.priority === state.priority);
  });
  document.querySelectorAll("#size-seg .seg-btn").forEach(el => {
    el.classList.toggle("active", Number(el.dataset.size) === Number(state.panelSize));
  });

  document.getElementById("extra-settings").classList.toggle("dimmed", state.routingMode === "off");
  const isMulti = state.routingMode === "smart" || state.routingMode === "council" || state.routingMode === "perspectives";
  document.getElementById("panel-size-row").style.display = isMulti ? "flex" : "none";
  renderRanking();

  if (state.updatedAt) {
    document.getElementById("updated-at").textContent = "最近更新：" + state.updatedAt.replace("T", " ").slice(0, 19);
  }
  syncDirtyFlag();
}

function saveActiveRanking(nextList) {
  const field = getActiveRankingField();
  savePatch({ [field]: nextList, modelRanking: nextList });
}

function renderRanking() {
  const listEl = document.getElementById("rank-list");
  const smartSeg = document.getElementById("smart-rank-seg");
  smartSeg.style.display = state.routingMode === "smart" ? "inline-flex" : "none";
  smartSeg.querySelectorAll(".seg-btn").forEach(b => {
    b.classList.toggle("active", b.dataset.smartTab === smartRankingTab);
  });
  const isSingle = isEditingSingleRanking();
  document.getElementById("ranking-title").textContent = isSingle
    ? "单模型候选排序与开关（独立）"
    : "多模型候选排序与开关（独立）";
  document.getElementById("preset-copy").textContent = isSingle
    ? "同步到多模型"
    : "同步到单模型";

  const ranking = getActiveRanking();
  const enabledCount = ranking.filter(x => x.enabled && !x.stale).length;
  document.getElementById("ranking-hint").textContent =
    enabledCount > 0 ? `已开启 ${enabledCount}/${ranking.length} 个模型` : "请至少开启 1 个模型";

  // Precompute enabled rank numbers across the full ranking
  const enabledRankMap = new Map();
  let er = 0;
  ranking.forEach((item, idx) => {
    if (item.enabled && !item.stale) enabledRankMap.set(idx, ++er);
  });

  const rows = [];
  ranking.forEach((item, idx) => {
    const fam = String(item.family || "other").toLowerCase();
    if (activeFamilyFilter !== "all" && fam !== activeFamilyFilter) return;
    if (onlyEnabledFilter && (!item.enabled || item.stale)) return;

    const rankLabel = item.stale ? "失效" : (item.enabled ? `#${enabledRankMap.get(idx)}` : "关");
    const dotColor = FAMILY_COLORS[fam] || FAMILY_COLORS.other;
    const display = item.label || item.id;
    const subParts = [];
    if (item.stale) subParts.push("渠道已下线");
    if (item.providerName) subParts.push(item.providerName);
    if (item.tier && TIER_LABELS[item.tier]) subParts.push(TIER_LABELS[item.tier]);
    if (item.id && item.label && item.label !== item.id) subParts.push(item.id);

    const optVals = Array.isArray(item.optionValues) ? item.optionValues : [];
    const curEffort = item.effort || "auto";
    const effortHtml = optVals.length
      ? `<select class="effort-sel" data-idx="${idx}" title="默认思考深度">
           <option value="auto" ${curEffort === "auto" ? "selected" : ""}>深度:自动</option>
           ${optVals.map(v => `<option value="${escapeHtml(v)}" ${curEffort === v ? "selected" : ""}>${escapeHtml(v)}</option>`).join("")}
         </select>`
      : "";

    rows.push(`
      <div class="rank-item ${item.enabled && !item.stale ? "" : "disabled"}">
        <input class="rank-toggle" type="checkbox" data-idx="${idx}" ${item.enabled ? "checked" : ""} title="是否开启该模型" />
        <span class="rank-num">${rankLabel}</span>
        <span class="fam-dot" style="background:${dotColor}"></span>
        <div class="rank-main">
          <div class="rank-name" title="${escapeHtml(item.id)}">${escapeHtml(display)}</div>
          ${subParts.length ? `<div class="rank-sub">${escapeHtml(subParts.join(" · "))}</div>` : ""}
        </div>
        ${effortHtml}
        <span class="rank-actions">
          <button class="mini-btn" data-move="top" data-idx="${idx}" ${idx === 0 ? "disabled" : ""} title="置顶">⤒</button>
          <button class="mini-btn" data-move="up" data-idx="${idx}" ${idx === 0 ? "disabled" : ""} title="上移">↑</button>
          <button class="mini-btn" data-move="down" data-idx="${idx}" ${idx === ranking.length - 1 ? "disabled" : ""} title="下移">↓</button>
        </span>
      </div>`);
  });

  listEl.innerHTML = rows.length
    ? rows.join("")
    : `<div style="text-align:center;padding:12px;color:var(--muted);font-size:12px;">当前筛选条件下无匹配模型</div>`;

  listEl.querySelectorAll(".rank-toggle").forEach(cb => {
    cb.addEventListener("change", () => {
      const next = ranking.map(x => ({ ...x }));
      next[Number(cb.dataset.idx)].enabled = cb.checked;
      saveActiveRanking(next);
    });
  });
  listEl.querySelectorAll(".effort-sel").forEach(sel => {
    sel.addEventListener("change", () => {
      const next = ranking.map(x => ({ ...x }));
      next[Number(sel.dataset.idx)].effort = sel.value;
      saveActiveRanking(next);
    });
  });
  listEl.querySelectorAll("[data-move]").forEach(btn => {
    btn.addEventListener("click", () => {
      const i = Number(btn.dataset.idx);
      const dir = btn.dataset.move;
      const next = ranking.map(x => ({ ...x }));
      if (dir === "top" && i > 0) {
        const [moved] = next.splice(i, 1);
        next.unshift(moved);
      } else if (dir === "up" && i > 0) {
        [next[i - 1], next[i]] = [next[i], next[i - 1]];
      } else if (dir === "down" && i < next.length - 1) {
        [next[i], next[i + 1]] = [next[i + 1], next[i]];
      } else {
        return;
      }
      saveActiveRanking(next);
    });
  });
}

function addRankingItem(rawId) {
  const id = String(rawId || "").trim();
  if (!id) return;
  const ranking = getActiveRanking().map(x => ({ ...x }));
  if (ranking.some(x => String(x.id).toLowerCase() === id.toLowerCase())) {
    showToast("该模型已在列表中", true);
    return;
  }
  ranking.unshift({ id, label: id, family: "other", enabled: true, effort: "auto" });
  saveActiveRanking(ranking);
}

function showToast(msg, isError = false) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.toggle("error", Boolean(isError));
  el.classList.add("show");
  const ft = document.getElementById("float-toast");
  ft.textContent = msg;
  ft.classList.toggle("error", Boolean(isError));
  ft.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove("show");
    ft.classList.remove("show");
  }, isError ? 3400 : 1800);
}

async function fetchMode(force = false) {
  if (isSaving && !force) return;
  const reqSeq = ++pollSeq;
  const reqScope = activeScope;
  const tid = effectiveThreadId();
  try {
    const url = tid ? `/api/mode?threadId=${encodeURIComponent(tid)}` : "/api/mode";
    const res = await fetch(url, { cache: "no-store" });
    if (reqSeq !== pollSeq || reqScope !== activeScope || isSaving) return;
    if (!res.ok) {
      setOffline(true, `面板读取异常 (${res.status})，请刷新重连。`);
      syncDirtyFlag();
      return;
    }
    if (isOffline) setOffline(false);
    const next = await res.json();
    if (reqSeq !== pollSeq || reqScope !== activeScope || isSaving) return;
    const wasSwitching = isSwitchingScope || loadedScope !== reqScope;
    loadedScope = reqScope;
    isSwitchingScope = false;
    const savedChanged = JSON.stringify(next) !== JSON.stringify(savedState);
    if (savedChanged || force || wasSwitching) {
      savedState = cloneState(next);
      if (force || wasSwitching || dirtyFields.size === 0) {
        state = cloneState(next);
        dirtyFields.clear();
      } else {
        // Merge external updates for non-dirty fields without clobbering user's dirty draft fields
        const merged = cloneState(next);
        for (const key of Array.from(dirtyFields)) {
          if (fieldEquals(state, next, key)) {
            dirtyFields.delete(key);
          } else {
            merged[key] = cloneState(state[key]);
          }
        }
        state = merged;
      }
      render();
    } else if (state.dispatchPolicy === "auto" && state.autoExpiresAt) {
      render();
    }
  } catch (_) {
    if (reqSeq !== pollSeq) return;
    setOffline(true, "本地面板服务已断开（宿主会话可能已关闭），请刷新或重新呼出控制台。");
    syncDirtyFlag();
  }
}

async function postMode(payload, successMsg) {
  if (isSaving) return;
  isSaving = true;
  pollSeq++;
  const reqScope = activeScope;
  const confirmBtn = document.getElementById("confirm-changes-btn");
  const confirmText = document.getElementById("confirm-text");
  confirmBtn.disabled = true;
  confirmBtn.textContent = "保存中…";
  try {
    const res = await fetch("/api/mode", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Panel-Token": PANEL_TOKEN
      },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      setOffline(false);
      const persisted = await res.json();
      if (reqScope === activeScope) {
        savedState = cloneState(persisted);
        state = cloneState(persisted);
        loadedScope = reqScope;
        isSwitchingScope = false;
        dirtyFields.clear();
        hasUnsavedChanges = false;
        confirmText.textContent = "有未保存的更改";
        render();
      }
      showToast(persisted.warning ? "全局默认已保持「先确认」" : `✓ ${successMsg}`, Boolean(persisted.warning));
    } else if (res.status === 403) {
      setOffline(true, "面板安全令牌已更新（服务曾重启），请点击「刷新重连」。");
      confirmText.textContent = "保存失败：令牌失效，请点顶部「刷新重连」";
      showToast("保存失败：令牌失效，请刷新重连", true);
    } else {
      confirmText.textContent = `保存失败 (${res.status})，请重试`;
      showToast(`保存失败 (${res.status})`, true);
    }
  } catch (_) {
    setOffline(true, "保存失败：本地面板服务未连接，请对智能体说「打开模式控制台」重连。");
    confirmText.textContent = "保存失败：面板服务已断开，请说「打开模式控制台」重连";
    showToast("保存失败：本地服务已断开", true);
  } finally {
    isSaving = false;
    confirmBtn.textContent = "确认保存";
    syncDirtyFlag();
  }
}

function savePatch(patch) {
  if (!isScopeReady() || isSaving) return;
  document.getElementById("confirm-text").textContent = "有未保存的更改";
  state = { ...state, ...patch };
  for (const key of Object.keys(patch)) {
    if (EDITABLE_FIELDS.includes(key)) {
      if (fieldEquals(state, savedState, key)) {
        dirtyFields.delete(key);
      } else {
        dirtyFields.add(key);
      }
    }
  }
  render();
}

function buildDiffPayload() {
  const payload = {};
  for (const key of dirtyFields) {
    if (!fieldEquals(state, savedState, key)) {
      payload[key] = key === "panelSize" ? Number(state[key]) : state[key];
    }
  }
  return payload;
}

document.getElementById("confirm-changes-btn").addEventListener("click", async () => {
  if (!isScopeReady() || isSaving) return;
  const tid = effectiveThreadId();
  const payload = buildDiffPayload();
  if (Object.keys(payload).length === 0) {
    dirtyFields.clear();
    hasUnsavedChanges = false;
    render();
    return;
  }
  if (tid) payload.threadId = tid;
  await postMode(payload, tid ? "已确认保存并生效（当前线程）" : "已确认保存并生效（未覆盖线程默认）");
});

document.getElementById("cancel-changes-btn").addEventListener("click", () => {
  if (isSaving) return;
  state = cloneState(savedState);
  dirtyFields.clear();
  hasUnsavedChanges = false;
  render();
  showToast("已取消未保存的修改", false);
});

document.querySelectorAll("#scope-seg .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    if (isSaving || btn.dataset.scope === activeScope) return;
    const hadDraft = dirtyFields.size > 0;
    activeScope = btn.dataset.scope;
    isSwitchingScope = true;
    dirtyFields.clear();
    hasUnsavedChanges = false;
    state = cloneState(savedState);
    render();
    if (hadDraft) showToast("切换作用域，已放弃未保存的草稿", false);
    fetchMode(true);
  });
});
document.querySelectorAll("#smart-rank-seg .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    smartRankingTab = btn.dataset.smartTab === "single" ? "single" : "multi";
    renderRanking();
  });
});
document.getElementById("reset-btn").addEventListener("click", () => {
  if (!isScopeReady() || isSaving) return;
  const tid = effectiveThreadId();
  if (!tid) return;
  postMode({ threadId: tid, resetToDefault: true }, "已恢复继承全局默认");
});
document.getElementById("reload-btn").addEventListener("click", () => window.location.reload());

document.querySelectorAll("#mode-list .mode-card").forEach(btn => {
  btn.addEventListener("click", () => savePatch({ routingMode: btn.dataset.mode }));
});
document.querySelectorAll("#policy-seg .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => {
    if (btn.disabled) return;
    savePatch({ dispatchPolicy: btn.dataset.policy });
  });
});
document.querySelectorAll("#priority-seg .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => savePatch({ priority: btn.dataset.priority }));
});
document.querySelectorAll("#size-seg .seg-btn").forEach(btn => {
  btn.addEventListener("click", () => savePatch({ panelSize: Number(btn.dataset.size) }));
});
document.querySelectorAll("#rank-filter-bar [data-fam]").forEach(btn => {
  btn.addEventListener("click", () => {
    activeFamilyFilter = btn.dataset.fam;
    document.querySelectorAll("#rank-filter-bar [data-fam]").forEach(b => b.classList.toggle("active", b === btn));
    renderRanking();
  });
});
document.getElementById("only-enabled-cb").addEventListener("change", (e) => {
  onlyEnabledFilter = e.target.checked;
  renderRanking();
});
document.getElementById("preset-flagships").addEventListener("click", () => {
  const isSingle = isEditingSingleRanking();
  const prefOrder = isSingle
    ? ((state.uiMeta && state.uiMeta.defaultSingleOrder) || ["gemini-4-neon"])
    : ((state.uiMeta && state.uiMeta.defaultMultiOrder) || ["gemini-4-neon", "claude-opus-5-5", "gpt-6.2-sol"]);
  const prefMap = new Map(prefOrder.map((id, i) => [id, i]));
  const next = getActiveRanking().map(x => {
    const id = String(x.id || "").toLowerCase();
    const vals = Array.isArray(x.optionValues) ? x.optionValues : [];
    return {
      ...x,
      enabled: !x.stale && prefMap.has(id),
      effort: vals.includes("high") ? "high" : (x.effort || "auto")
    };
  });
  next.sort((a, b) => {
    const ia = prefMap.has(String(a.id || "").toLowerCase()) ? prefMap.get(String(a.id || "").toLowerCase()) : 99;
    const ib = prefMap.has(String(b.id || "").toLowerCase()) ? prefMap.get(String(b.id || "").toLowerCase()) : 99;
    return ia - ib;
  });
  if (next.length && !next.some(x => x.enabled && !x.stale)) {
    const liveCandidates = next.filter(x => !x.stale);
    const fallbackCount = isSingle ? 1 : Math.min(3, liveCandidates.length);
    for (let k = 0; k < fallbackCount; k++) liveCandidates[k].enabled = true;
  }
  savePatch({ [getActiveRankingField()]: next, modelRanking: next, priority: "quality" });
});
document.getElementById("preset-all-on").addEventListener("click", () => {
  saveActiveRanking(getActiveRanking().map(x => ({ ...x, enabled: true })));
});
document.getElementById("preset-all-off").addEventListener("click", () => {
  saveActiveRanking(getActiveRanking().map(x => ({ ...x, enabled: false })));
});
document.getElementById("preset-copy").addEventListener("click", () => {
  const cur = getActiveRanking().map(x => ({ ...x }));
  savePatch({ singleModelRanking: cur, multiModelRanking: cur, modelRanking: cur });
});
document.getElementById("add-model-btn").addEventListener("click", () => {
  const inp = document.getElementById("add-model-input");
  addRankingItem(inp.value);
  inp.value = "";
});
document.getElementById("add-model-input").addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    addRankingItem(e.target.value);
    e.target.value = "";
  }
});

document.getElementById("theme-btn").addEventListener("click", () => {
  const root = document.documentElement;
  const cur = root.getAttribute("data-theme");
  const isLight = cur === "light" || (!cur && window.matchMedia("(prefers-color-scheme: light)").matches);
  root.setAttribute("data-theme", isLight ? "dark" : "light");
});

fetchMode();
setInterval(fetchMode, 2000);
</script>
</body>
</html>
"""


_ALLOWED_LOOPBACK_HOSTS = frozenset({"127.0.0.1", "localhost", "::1"})


def _is_loopback_host(host_header: str) -> bool:
    if not host_header:
        return False
    raw = host_header.strip().lower()
    try:
        parsed = urllib.parse.urlsplit(f"http://{raw}")
    except ValueError:
        return False
    return parsed.hostname in _ALLOWED_LOOPBACK_HOSTS


def _is_loopback_origin(origin_header: str) -> bool:
    try:
        parsed = urllib.parse.urlsplit(origin_header.strip())
    except ValueError:
        return False
    return parsed.scheme in ("http", "https") and (parsed.hostname or "").lower() in _ALLOWED_LOOPBACK_HOSTS


def _make_handler(port: int, write_token: str | None = None) -> type[BaseHTTPRequestHandler]:
    token = write_token or _load_or_create_panel_token()
    rendered_html = PANEL_HTML.replace("__PANEL_TOKEN_JSON__", json.dumps(token))
    state_identity = _current_state_identity()

    class PanelHandler(BaseHTTPRequestHandler):
        panel_token = token

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

        def _send_json(self, code: int, payload: dict[str, Any]) -> None:
            body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def _check_host(self) -> bool:
            host = self.headers.get("Host", "")
            if not _is_loopback_host(host):
                self._send_json(403, {"error": "Forbidden host"})
                return False
            return True

        def do_GET(self) -> None:  # noqa: N802
            if not self._check_host():
                return
            parsed_url = urllib.parse.urlsplit(self.path)
            route = parsed_url.path
            query = urllib.parse.parse_qs(parsed_url.query)
            tid = (query.get("threadId") or [None])[0]

            if route == "/api/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "app": "model-advisor-panel",
                        "version": PANEL_VERSION,
                        "port": port,
                        "pid": os.getpid(),
                        "statePath": state_identity,
                    },
                )
                return
            if route == "/api/mode":
                # Passive polling never consumes the agent's one-time autoExpired notice
                st = load_mode_state(thread_id=tid, consume_expiry_notice=False)
                if st.get("readError"):
                    self._send_json(503, {"error": "Transient state read error", "readError": True})
                else:
                    self._send_json(200, {**st, "uiMeta": get_ui_meta()})
                return
            if route == "/api/meta":
                self._send_json(200, get_ui_meta())
                return
            if route in ("/", "/index.html"):
                body = rendered_html.encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "no-store")
                self.end_headers()
                self.wfile.write(body)
                return
            self._send_json(404, {"error": "Not found"})

        def do_POST(self) -> None:  # noqa: N802
            if not self._check_host():
                return
            parsed_url = urllib.parse.urlsplit(self.path)
            if parsed_url.path != "/api/mode":
                self._send_json(404, {"error": "Not found"})
                return
            query = urllib.parse.parse_qs(parsed_url.query)
            query_tid = (query.get("threadId") or [None])[0]

            origin = self.headers.get("Origin")
            if origin and not _is_loopback_origin(origin):
                self._send_json(403, {"error": "Forbidden origin"})
                return

            content_type = (self.headers.get("Content-Type") or "").split(";")[0].strip().lower()
            if content_type != "application/json":
                self._send_json(415, {"error": "Content-Type must be application/json"})
                return

            provided_token = self.headers.get("X-Panel-Token", "")
            try:
                token_ok = bool(provided_token) and hmac.compare_digest(provided_token, token)
            except TypeError:
                token_ok = False
            if not token_ok:
                self._send_json(403, {"error": "Missing or invalid X-Panel-Token"})
                return

            try:
                raw_len = self.headers.get("Content-Length", "0")
                length = int(raw_len)
            except ValueError:
                self._send_json(400, {"error": "Invalid Content-Length"})
                return
            if length < 0:
                self._send_json(400, {"error": "Negative Content-Length"})
                return
            if length > 65536:
                self._send_json(413, {"error": "Payload too large"})
                return

            try:
                raw = self.rfile.read(length).decode("utf-8") if length > 0 else ""
                data = json.loads(raw) if raw else {}
                if not isinstance(data, dict):
                    raise ValueError("Payload must be a JSON object")
                if "threadId" not in data and query_tid is not None:
                    data = {**data, "threadId": query_tid}
                updated = handle_mode_api_request(data, default_updated_by="panel")
                self._send_json(200, updated)
            except Exception as exc:
                self._send_json(400, {"error": str(exc)})

    return PanelHandler


def is_panel_healthy(
    port: int,
    *,
    expected_state_path: str | None = None,
    expected_version: str | None = None,
    timeout: float = 0.4,
) -> dict[str, Any] | None:
    """Check whether our Model Advisor control panel is healthy (bypassing any system HTTP_PROXY)."""
    try:
        with _NO_PROXY_OPENER.open(f"http://127.0.0.1:{port}/api/health", timeout=timeout) as resp:
            if resp.status != 200:
                return None
            data = json.loads(resp.read().decode("utf-8"))
            if not (isinstance(data, dict) and data.get("ok") and data.get("app") == "model-advisor-panel"):
                return None
            if expected_state_path and data.get("statePath") != expected_state_path:
                return None
            if expected_version and data.get("version") != expected_version:
                return None
            return data
    except (urllib.error.URLError, TimeoutError, OSError, ValueError):
        return None


def _write_panel_meta(port: int, pid: int, state_path: str) -> None:
    meta_path = get_panel_meta_path()
    try:
        with file_lock(meta_path):
            atomic_write_json(
                meta_path,
                {
                    "port": port,
                    "pid": pid,
                    "url": f"http://localhost:{port}",
                    "statePath": state_path,
                    "version": PANEL_VERSION,
                },
            )
    except Exception:
        pass


class _IPv4ThreadingHTTPServer(ThreadingHTTPServer):
    # Windows SO_REUSEADDR permits duplicate port binds; POSIX needs it to avoid TIME_WAIT port drift.
    allow_reuse_address = os.name != "nt"


class _IPv6ThreadingHTTPServer(ThreadingHTTPServer):
    address_family = socket.AF_INET6
    allow_reuse_address = os.name != "nt"


_IN_PROCESS_LOCK = threading.Lock()
_IN_PROCESS_SERVERS: list[ThreadingHTTPServer] = []
_IN_PROCESS_PORT: int | None = None


def _bind_loopback_servers(preferred_port: int) -> tuple[int, list[ThreadingHTTPServer]]:
    """Bind directly on loopback, retrying consecutive ports on collision."""
    base = preferred_port if isinstance(preferred_port, int) and 1 <= preferred_port <= 65535 else DEFAULT_PANEL_PORT
    candidates = [p for p in range(base, min(base + 20, 65536))] + [0]
    last_err: Exception | None = None
    token = _load_or_create_panel_token()
    for candidate in candidates:
        try:
            v4 = _IPv4ThreadingHTTPServer(("127.0.0.1", candidate), _make_handler(candidate, write_token=token))
            actual_port = int(v4.server_address[1])
            if candidate == 0:
                v4.RequestHandlerClass = _make_handler(actual_port, write_token=token)
            servers: list[ThreadingHTTPServer] = [v4]
            try:
                v6 = _IPv6ThreadingHTTPServer(("::1", actual_port), _make_handler(actual_port, write_token=token))
                servers.append(v6)
            except (OSError, OverflowError) as v6_exc:
                # If ::1 already has another listener on this port, release v4 and try the next port
                # so http://localhost:<port> never routes IPv6 browsers to an unrelated server.
                if isinstance(v6_exc, OSError) and getattr(v6_exc, "errno", None) in (
                    errno.EADDRINUSE,
                    10048,  # WSAEADDRINUSE on Windows
                    10013,  # WSAEACCES on Windows
                ):
                    v4.server_close()
                    last_err = v6_exc
                    continue
            return actual_port, servers
        except (OSError, OverflowError) as exc:
            last_err = exc
            continue
    raise RuntimeError(f"Unable to bind loopback control panel near port {preferred_port}: {last_err}")


def serve_panel_forever(port: int = DEFAULT_PANEL_PORT) -> None:
    """Run the control panel HTTP server in the current process (loopback IPv4 + IPv6)."""
    record_runtime_info()
    actual_port, servers = _bind_loopback_servers(port)
    _write_panel_meta(actual_port, os.getpid(), _current_state_identity())
    for srv in servers[1:]:
        threading.Thread(target=srv.serve_forever, daemon=True).start()
    try:
        servers[0].serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        for srv in servers:
            srv.shutdown()
            srv.server_close()


def ensure_panel_running(preferred_port: int = DEFAULT_PANEL_PORT) -> dict[str, Any]:
    """Start or reuse a loopback control panel matching our state file identity & version (cross-process locked)."""
    global _IN_PROCESS_PORT
    state_id = _current_state_identity()
    meta_path = get_panel_meta_path()

    with _IN_PROCESS_LOCK:
        if _IN_PROCESS_PORT is not None and is_panel_healthy(
            _IN_PROCESS_PORT, expected_state_path=state_id, expected_version=PANEL_VERSION
        ):
            return {
                "url": f"http://localhost:{_IN_PROCESS_PORT}",
                "port": _IN_PROCESS_PORT,
                "pid": os.getpid(),
                "alreadyRunning": True,
            }

        with file_lock(meta_path):
            # 1. Check recorded metadata (only reuse if same statePath AND same version)
            if meta_path.exists():
                try:
                    meta = json.loads(meta_path.read_text(encoding="utf-8"))
                    recorded_port = int(meta.get("port", 0))
                    if recorded_port > 0:
                        health = is_panel_healthy(
                            recorded_port, expected_state_path=state_id, expected_version=PANEL_VERSION
                        )
                        if health:
                            return {
                                "url": f"http://localhost:{recorded_port}",
                                "port": recorded_port,
                                "pid": health.get("pid"),
                                "alreadyRunning": True,
                            }
                except Exception:
                    pass

            # 2. Check preferred port directly
            health = is_panel_healthy(
                preferred_port, expected_state_path=state_id, expected_version=PANEL_VERSION
            )
            if health:
                atomic_write_json(
                    meta_path,
                    {"port": preferred_port, "pid": int(health.get("pid") or 0), "url": f"http://localhost:{preferred_port}", "statePath": state_id, "version": PANEL_VERSION},
                )
                return {
                    "url": f"http://localhost:{preferred_port}",
                    "port": preferred_port,
                    "pid": health.get("pid"),
                    "alreadyRunning": True,
                }

            # 3. Bind directly with allow_reuse_address=False
            actual_port, servers = _bind_loopback_servers(preferred_port)
            for srv in servers:
                threading.Thread(target=srv.serve_forever, daemon=True).start()
            _IN_PROCESS_SERVERS.extend(servers)
            _IN_PROCESS_PORT = actual_port
            atomic_write_json(
                meta_path,
                {"port": actual_port, "pid": os.getpid(), "url": f"http://localhost:{actual_port}", "statePath": state_id, "version": PANEL_VERSION},
            )
            return {
                "url": f"http://localhost:{actual_port}",
                "port": actual_port,
                "pid": os.getpid(),
                "alreadyRunning": False,
            }


def resume_panel_if_previously_opened() -> None:
    """If the user previously opened the Preview panel (`panel.json` exists), transparently resume it on MCP restart."""
    meta_path = get_panel_meta_path()
    if not meta_path.exists():
        return
    try:
        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        recorded_port = int(meta.get("port", DEFAULT_PANEL_PORT))
        if recorded_port > 0:
            ensure_panel_running(preferred_port=recorded_port)
    except Exception:
        pass

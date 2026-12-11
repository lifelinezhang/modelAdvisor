# Model Advisor 插件从 0 到 v0.2.4 完整会话复盘

> **会话时间**：2026-12-10 22:54 — 2026-12-11 01:30（UTC+8，共约 2.5 小时 / 66 轮交互，含 5 轮跨家族三模型并发评审）  
> **工作区**：`I:\t3`  
> **最终产物**：**Model Advisor v0.2.4**（面向 T3 Code 的按线程隔离多模型调度 MCP 插件 + Skill + Preview 控制台，11/11 回归测试通过）

---

## 1. 会话目标与最终成果

本轮会话从零开始，围绕「**在 T3 Code 里更聪明、更省心地调度多个 Provider 下的 AI 模型**」这一痛点，完成了从重型规则引擎（v1）到极简确定性状态层（v2.4）的完整设计与迭代：

- **4 工具极简 MCP Server**：[server.py](file:///I:/t3/src/model_advisor/server.py)（`get_routing_mode`、`set_routing_mode`、`get_mode_panel_url`、`manage_preferences`）
- **按线程隔离的状态与护栏层**：[mode_store.py](file:///I:/t3/src/model_advisor/mode_store.py)（6 种路由模式、单/多模型独立细粒度白名单、按模型思考深度、多模型个数 `2~5`、结构性防递归、2 小时 TTL 自动回退）
- **本地 Preview 模式控制台**：[panel_server.py](file:///I:/t3/src/model_advisor/panel_server.py)（按需懒启动、回环 IPv4/IPv6 双栈、`Host`/`Origin`/`X-Panel-Token` 鉴权、确认保存草稿机制、`smart` 双白名单切换）
- **跨进程可靠持久化**：[file_utils.py](file:///I:/t3/src/model_advisor/file_utils.py)、[preferences.py](file:///I:/t3/src/model_advisor/preferences.py)（跨平台文件锁 + 唯一临时文件 `fsync` 原子替换 + 坏 JSON 自动备份）
- **模型速查 Skill 与全局规则**：[SKILL.md](file:///I:/t3/.agents/skills/model-advisor/SKILL.md)、[全局 AGENTS.md](file:///C:/Users/lifeline/.gemini/AGENTS.md)、[仓库 AGENTS.md](file:///I:/t3/AGENTS.md)、[README.md](file:///I:/t3/README.md)
- **自动化回归测试**：[test_model_advisor.py](file:///I:/t3/tests/test_model_advisor.py)（11 项测试全绿，含 6 进程真实并发写测试）

---

## 2. 需求演进与迭代时间线

### 阶段一：原始诉求与 v1.0 原型（22:54 – 23:18）
- **用户核心诉求**：
  1. 装了多个智能体/模型，不知道每个模型擅长什么、什么任务该用哪个模型；
  2. 希望能把一个问题同时派发给多个模型独立思考并汇总答案，与单模型推荐结合。
- **初版落地（v1.0）**：开发了带 Python 关键词任务分类器、硬编码模型打分表（`catalog.py` / `engine.py`）、可视化矩阵（`visualizer.py`）和 9 个 MCP 工具的初版插件，并解释了 T3 Code 中 MCP 插件的位置及通过 GitHub `uvx` / 离线目录分享给别人的方式。

### 阶段二：交互入口探索与「零终端」收口（23:20 – 00:44）
- **核心诉求**：希望有一个可视化切换界面，选中模式后后续对话自动按该模式执行。
- **方案落地**：采用方案 A —— 本地回环 HTTP 控制台 + T3 Code 内置 Preview 面板。
- **关键踩坑与取舍**：
  - 尝试过在项目顶栏/左侧挂载 5 个项目脚本按钮来切换模式，但每次点击都会弹出底部终端窗口，且配置页自带与脚本无关的「预览 URL」输入框，体验割裂。
  - **最终决策**：清空全部 6 个项目的 5 个临时脚本按钮，统一改为在对话中说一句「**打开模式控制台**」零终端呼出 Preview 面板。

### 阶段三：第 1 轮三模型并发评审 & 架构大瘦身（23:35 – 23:58）
- **实测触发**：首次用插件自身的「多视角并行审查」并发派发 **GPT-6.2 Sol + Gemini 4 Neon + Claude Opus 5.5** 评审 `I:\t3` 自身。
- **暴露的核心问题**：
  1. **架构错位**：用 Python 子串匹配和写死的 `0.1` 精度主观打分表去替前沿 LLM 做语义判断，既容易误判又浪费 Token；
  2. **高危隐患**：全局单文件状态无线程隔离、子任务缺防递归约束、面板写接口缺鉴权、`canRunChildTask` 判定写反、`maker_checker` 指令存在并发冲突。
- **关键决策（方案 2 · 极简化重构为 v2）**：
  - 彻底删除 `catalog.py`、`engine.py`、`visualizer.py`，**把语义选型完全交回给主模型**；
  - Python 代码只保留确定性职责（按线程状态隔离、白名单/排序/个数、防递归/TTL 护栏、文件锁持久化、安全控制台）。

### 阶段四：6 种模式、智能托管与全局生效（00:01 – 00:25）
- **新增「智能托管（`smart`）」模式**：由主模型按 4 档阶梯自动判定「直接答 / `single` / `maker_checker` / `council` 或 `perspectives`」，结合 `speed` / `balanced` / `quality` 偏好动态升降档。
- **保留全部 6 种模式**：`off`（普通对话）、`smart`（智能托管）、`single`（单模型优选）、`council`（多模型并发会诊）、`perspectives`（多视角并行审查）、`maker_checker`（主做 + 异模型顺序复核）。
- **解决“新开会话看不到插件规则”的问题**：将极薄的自动路由触发器统一写入单一真相源 `~/.gemini/AGENTS.md`（并与 `~/.codex/AGENTS.md` 同步），全局生效；同时将 `SKILL.md` 同步安装到全局目录。

### 阶段五：细粒度具体模型白名单与体验精打磨（00:25 – 00:50）
- **从家族级升级到具体模型粒度**：
  - 控制台调用 `get_mode_panel_url(..., capabilities_json=...)` 自动同步 T3 Code 全部 16 个可用具体模型及各模型支持的思考深度选项（`thought_level` / `reasoningEffort`）。
  - 单模型与多模型各自维护**独立白名单**，支持逐模型勾选启停、置顶/上移/下移排序、按模型设置思考深度、家族筛选、`仅看已开`、多模型并发个数（`2~5`）。
- **确认保存草稿机制**：切换任何选项先进入草稿态，底部弹出吸顶「**取消 / 确认保存**」栏，避免误触立即生效。
- **固化用户个人默认策略**：
  - 默认偏好：`quality`（极致质量），支持 `high` 的模型默认 `effort=high`；
  - 单模型默认仅开启：`gemini-4-neon`；
  - 多模型默认开启：`gemini-4-neon > claude-opus-5-5 > gpt-6.2-sol`。

### 阶段六：多轮交叉验收与缺陷清零（00:51 – 01:26，v2.2 → v2.3 → v2.4）
通过连续 4 轮跨家族三模型评审，把隐藏的工程、安全、状态机与契约边界逐一挖出并修净：

| 迭代版本 | 核心修复内容 |
| :--- | :--- |
| **v2.2 → v2.3** | ① 解决 MCP 重启后「确认保存」无响应：令牌持久化至 `panel.token` + MCP 启动自动恢复面板 + 悬浮底部 Toast；② 精简 `get_routing_mode` 返回体（~21KB 压缩至 ~1KB 的 `activeModels`）；③ `off` 模式清理残留 `auto`；④ 磁盘存储去冗余；⑤ 支持家族与具体模型混用展开。 |
| **v2.3 → v2.4** | ① 前端 `dirtyFields` 精准 Diff，后台轮询合并未改动字段不误覆盖聊天修改；② `smart` 模式面板新增「多模型白名单 / 单模型白名单」子切换器，后端通用 `model_ranking` 同步双榜；③ `[family, concrete]` 顺序下具体模型就地覆写家族展开，全链路过滤 `stale` 失效渠道，同步更新 `SKILL.md` / `AGENTS.md` / `README.md`；④ 跨平台 `allow_reuse_address = os.name != "nt"` + 非 ASCII 令牌返回 403 + 端口边界捕获。 |
| **v2.4 收口补丁** | ① 前端引入 `loadedScope` + `isScopeReady()` 与独立 `pollSeq` / `isSaving` 锁，彻底封堵切作用域失败串写全局与保存期轮询吞 403 错误；② 「恢复推荐默认」兜底排除 `stale` 项；③ 修复多渠道同名模型在 `[concrete, family]` 与 `[family, concrete, concrete]` 下的裸 ID 去重漏口；④ 畸形 `Host`/`Origin` 返回 403、IPv6 端口冲突自动顺延、CLI 同步过滤 `stale`、`README.md` 补充可复制触发器。 |

---

## 3. 核心架构与安全护栏沉淀

1. **职责边界清晰**
   - **代码只管确定性**：线程隔离、白名单启停与顺序、思考深度、并发个数、TTL、防递归、并发锁。
   - **语义判断交给主模型**：不再维护易腐化的硬编码打分规则。
2. **结构性防递归（不只靠提示词）**
   - `globalDefault` 硬性禁止设为 `auto`；
   - 未独立覆盖的线程（包括所有被委派的子线程）继承态一律强制 `confirm`；
   - 单线程开启 `auto` 强制附带 2 小时 TTL（缺失或异常时间戳 fail-safe 回退 `confirm`，加锁二次校验防覆盖续期）；
   - `is_subagent=True` 直接短路返回 `off`；所有子任务模板附带 `antiRecursionGuard`。
3. **跨进程持久化可靠性**
   - [file_utils.py](file:///I:/t3/src/model_advisor/file_utils.py) 使用跨平台文件锁（Windows `msvcrt.locking` / POSIX `fcntl.flock`）+ 唯一临时文件 `fsync` + `os.replace` 重试；
   - 坏 JSON 先备份为 `.corrupt.<ts>` 再恢复；I/O 权限错误直接中止写入，绝不拿空配置覆盖旧数据。
4. **控制面板安全与前端状态机**
   - 回环绑定 + `Host`/`Origin` 校验（畸形头返回 403）+ 严格 `application/json` + `Content-Length <= 64KB` + 持久化 `X-Panel-Token` 常量时间校验 + `statePath` 与 `version` 身份核对；
   - 前端通过 `dirtyFields` + `loadedScope` + `pollSeq` + `isSaving` 保证跨作用域切换与聊天/面板并发修改互不踩踏。

---

## 4. 插件在 T3 Code 中的客观定位评估

在会话最后，我们客观评估了 **Model Advisor 对比 T3 Code 原生能力是否算一个有效插件**：

- **定性结论**：**算一个有效插件**，它属于「**编排策略与偏好持久化层**」，而不是给 T3 新增底层能力的插件。
- **相比 T3 原生真正多出来的价值**：
  1. 把每次都要手写 200 字的多模型编排提示词，沉淀为按线程持久化的 6 种模式；
  2. 把全量 16+ 个模型收口为单/多模型分离的细粒度白名单、排序与默认思考深度；
  3. 用代码层硬护栏（全局禁 `auto`、继承强 `confirm`、2 小时 TTL）防止多模型并发失控递归；
  4. 固化跨家族盲答汇总（共识 / 分歧 / 综合建议 / 独特贡献）与两阶段 `maker_checker` 协作协议。
- **适用人群与代价**：
  - 仅单模型写常规代码的轻度用户：偏重，T3 原生已足够；
  - 同时挂多 Provider（Gemini / Claude / GPT）、高频做评审/架构决策/主做复核的用户：非常实用，且精简到 4 个工具、响应 ~1KB，维护与上下文税都很低。

---

## 5. 当前项目文件地图

| 文件 | 职责 |
| :--- | :--- |
| [pyproject.toml](file:///I:/t3/pyproject.toml) | `uv` 项目配置（`v0.2.4`，Python >= 3.11，单依赖 `mcp>=2.3.0`） |
| [src/model_advisor/server.py](file:///I:/t3/src/model_advisor/server.py) | 4 工具 MCP Server 与精简白名单响应构造 |
| [src/model_advisor/mode_store.py](file:///I:/t3/src/model_advisor/mode_store.py) | 按线程状态存储、live 模型快照同步、规范化排序、TTL 与唯一执行指引生成 |
| [src/model_advisor/panel_server.py](file:///I:/t3/src/model_advisor/panel_server.py) | 回环双栈 Preview 控制面板服务端与交互式单页 UI |
| [src/model_advisor/preferences.py](file:///I:/t3/src/model_advisor/preferences.py) | 自然语言选模型个人偏好存储（`~/.model-advisor/preferences.json`） |
| [src/model_advisor/file_utils.py](file:///I:/t3/src/model_advisor/file_utils.py) | 跨平台进程文件锁 + 原子替换写入工具 |
| [src/model_advisor/\_\_init\_\_.py](file:///I:/t3/src/model_advisor/__init__.py) | CLI 入口（`serve` / `panel` / `mode` / `prefs`） |
| [.agents/skills/model-advisor/SKILL.md](file:///I:/t3/.agents/skills/model-advisor/SKILL.md) | 版本无关的模型家族/档位速查表与多模型协作规范 |
| [tests/test_model_advisor.py](file:///I:/t3/tests/test_model_advisor.py) | 11 项端到端与多进程并发回归测试 |
| [README.md](file:///I:/t3/README.md) | 安装、分享（`uvx` / 离线目录）与全局触发器配置说明 |

---

## 6. 后续可选操作

- [ ] 在 `I:\t3` 执行一次中文 `git commit` 对 **v0.2.4** 正式封版；
- [ ] 如需分享给他人，推送至 GitHub 后即可通过 `uvx --from git+https://github.com/<user>/<repo> model-advisor serve` 一键接入 T3 Code。

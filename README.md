# Model Advisor v2.4（按线程隔离的多模型调度插件）

一个面向 **T3 Code** 的轻量跨智能体插件（4 工具 MCP Server + Skill + 按线程隔离的 Preview 模式控制台）：代码只负责确定性的 **状态隔离、模型排序/开关、个数限制、安全护栏与偏好存储**，具体语义选型完全交回给当前主模型。

## 核心能力

- **6 种按线程独立模式**（`~/.model-advisor/mode.json`）：`off`（普通对话）/ `smart`（智能托管）/ `single`（单模型优选）/ `council`（多模型并发会诊）/ `perspectives`（多视角并行审查）/ `maker_checker`（主做+异模型顺序复核），支持随时「恢复继承默认」。
- **细粒度模型排序 + 启停开关 + 思考深度 + 多模型个数**：单模型与多模型独立维护具体模型白名单、置顶/上下排序、单独开关与按模型思考深度（`high`/`medium`/`low`/`auto`），`smart` 模式下可在控制台切换编辑单/多双白名单；多模型支持配置并发个数（`2~5` 个）。
- **结构性防递归与安全护栏**：
  - 全局默认配置禁止设为 `auto`（继承态强制 `confirm`），从结构上阻断子线程递归扇出；
  - 单线程 `auto` 派发默认 2 小时到期自动回退 `confirm`（缺失/异常时间戳一律 fail-safe 回退），面板实时展示剩余倒计时；
  - 跨进程文件锁 + 唯一临时文件原子写入，读取 I/O 失败中止写入、损坏 JSON 先备份 `.corrupt`。
- **按需懒启动 Preview 控制台**：仅在调用 `get_mode_panel_url` 时绑定回环端口，校验回环 `Host`/`Origin`、`application/json`、`X-Panel-Token` 与 `statePath` 身份，断连或 403 提供一键刷新重连。

## 项目结构

- `src/model_advisor/server.py`：4 工具 MCP Server（`get_routing_mode`、`set_routing_mode`、`get_mode_panel_url`、`manage_preferences`）。
- `src/model_advisor/mode_store.py`：按线程隔离的状态存储、模型排序/开关、TTL 过期校验与唯一执行指引生成器。
- `src/model_advisor/panel_server.py`：按需懒启动的本地 Preview 模式控制台。
- `src/model_advisor/preferences.py`：自然语言个人选模型偏好存储（`~/.model-advisor/preferences.json`）。
- `src/model_advisor/file_utils.py`：跨平台进程文件锁 + 唯一临时文件原子写入。
- `.agents/skills/model-advisor/SKILL.md`：版本无关的模型家族与档位速查表。
- `t3x-model-advisor/`：面向 [`ZiHao256/t3code-extensions`](https://github.com/ZiHao256/t3code-extensions)（`apiVersion: 6`，仅用稳定公开 API）的原生 UI 扩展薄壳（在聊天输入框上方悬浮模式胶囊 + 扩展设置页，后台通过回环 API / `model-advisor api` 桥接，绝不双端裸写 `mode.json`）。

## 安装 T3 Code 原生 UI 扩展（可选，需已安装 T3 Code Extensions）

1. 在 T3 Code Extensions 打开 **设置 → 扩展 → 添加本地扩展**；
2. 选择本仓库下的 `t3x-model-advisor` 目录并启用；
3. 回到任意主对话窗口，输入框右上沿会出现当前线程的模式胶囊，点击即可直接切换模式、白名单、思考深度与多模型个数（子线程自动显示「子线程 · 禁止路由」）。

## 分享给别人（支持 Python >= 3.11）

1. **按需手动模式（零日常开销，推荐默认）**：只需在 T3 Code 配置一条 MCP 即可按需呼出选模型、多模型会诊与模式控制台：
   - GitHub 远程：`Command: uvx`，`Args: --from git+https://github.com/<用户名>/<仓库名> model-advisor serve`
   - 离线解压：`Command: uv`，`Args: run --directory <解压目录> model-advisor serve`
2. **开启每轮自动路由（可选）**：将以下极薄触发器追加到全局 `AGENTS.md`（如 `~/.gemini/AGENTS.md` / `~/.codex/AGENTS.md`），并安装 `.agents/skills/model-advisor/SKILL.md` 即可：

```markdown
## Model Advisor 自动路由触发器（硬性前置门禁）

只要当前工具列表中存在 `model-advisor`（`get_routing_mode`）：
- **防递归红线**：若当前是被委托的子智能体（含消息头 `[T3 Code: the agent in T3 thread …]` 或被委派角色），**严禁**调用 `get_routing_mode` 或发起二次路由/委托，直接独立完成任务。
- **每轮第一步必查（无论新旧会话）**：遇到任何实质性任务（评审、分析、设计、排错、方案对比、编码实现等），**在读文件、跑命令或直接作答之前，第一步必须先调用 `get_routing_mode(thread_id=<threadId>)`**（`threadId` 优先取 `t3_thread_configure().threadId`，每线程查一次即可复用；**严禁**因老会话历史惯性跳过！仅纯寒暄、切换模式、插件元问题或用户明确要求直答时跳过）。
- **严格遵从返回指令**：拿到结果后严格执行 `directive`、`activeModels`（`smart` 模式下按 `activeSingleModels` / `activeMultiModels`）、`panelSize`、`preferences` 与 `antiRecursionGuard`；首次查过 `orchestrator_capabilities` 后可在 `get_routing_mode` 或 `get_mode_panel_url` 顺带传入 `capabilities_json` 同步实时模型。
- **控制台与切模式**：用户要求打开控制台时调用 `get_mode_panel_url(thread_id=<threadId>, capabilities_json=...)` + `preview_open(target=previewOpenTarget, open=true)`；切模式默认传 `thread_id=<threadId>` 调用 `set_routing_mode`。
```

## 开发与测试（uv）

```powershell
uv sync
uv run pytest -v
```

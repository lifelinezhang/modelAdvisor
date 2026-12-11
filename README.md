# Model Advisor v0.2.5（T3 Code 多模型路由与并发会诊插件）

一个面向 **T3 Code** 的轻量跨智能体调度插件（MCP 后端 + 模型速查 Skill + 内置 Preview 控制台 + 可选 T3 Code Extensions 原生悬浮胶囊）。

你可以为**每个对话线程独立切换** 6 种协作模式，并自由勾选具体模型白名单、顺位、思考深度与并发个数；所有路由配置仅保存在你本机的 `~/.model-advisor/` 目录，代码只负责确定性的隔离、排序与防递归护栏，语义选型完全交由主模型自主判断。

| 模式 | 适用场景 | 行为说明 |
| :--- | :--- | :--- |
| **普通对话（`off`）** | 日常问答、简单修改 | 关闭路由，当前窗口模型直接回复（默认） |
| **智能托管（`smart`）** | 不想每次手动挑模式 | 按任务复杂度自动分流：直答 / 单模型 / 主做复核 / 多模型会诊 |
| **单模型优选（`single`）** | 单一明确目标 | 从单模型白名单按顺位挑最对口模型与思考深度 |
| **多模型并发会诊（`council`）** | 架构设计、技术选型、开放难题 | 跨家族并发独立盲答（2~5 模型），按「共识 / 分歧 / 综合建议 / 独特贡献」汇总 |
| **多视角并行审查（`perspectives`）** | 代码评审、方案挑刺、排错 | 并发分配「架构边界 / 工程风险 / 反方极简」视角把关并汇总 |
| **主做 + 异模型复核（`maker_checker`）** | 多文件实现、高风险重构 | 严格 2 阶段顺序执行：先派主做模型产出，完成后再派异家族模型独立审查 |

---

## 一、前置环境准备

只需要安装 **`uv`**（无需手动安装 Python，`uv` 会自动准备 Python 3.11+ 环境）：

- **Windows（PowerShell）**：
  ```powershell
  powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
  ```
- **macOS / Linux**：
  ```bash
  curl -LsSf https://astral.sh/uv/install.sh | sh
  ```

安装完成后**重开一次终端**，运行 `uv --version` 有版本号输出即表示就绪。

---

## 二、快速安装（推荐：30 秒让 T3 Code AI 自动代装）

### 第 1 步：解压并预热依赖
把收到的压缩包解压到一个**固定、不常移动的目录**（例如 `D:\tools\model-advisor` 或 `~/tools/model-advisor`，路径尽量不含中文和空格），然后在该目录打开终端运行一次：

```bash
uv sync
```

> 提前跑一次 `uv sync` 会把依赖一次性下载好，避免 T3 Code 首次启动 MCP 时超时。

### 第 2 步：让 T3 Code 里的 AI 帮你自动完成配置
打开任意一个 T3 Code 对话，把下面这段提示词里的 `<你的解压目录>` 替换成刚才的实际路径，直接发给 AI：

> 帮我安装位于 `<你的解压目录>` 的 `model-advisor` 插件，按顺序完成以下 3 步：
> 1. 使用 `t3_mcp_server_update` 将 `model-advisor` 注册为全局 MCP（`enabled: true`，Windows 下 `command` 填 `<你的解压目录>\.venv\Scripts\model-advisor.exe`，macOS/Linux 填 `<你的解压目录>/.venv/bin/model-advisor`，`args` 填 `["serve"]`；如果找不到 `.venv` 可改用 `command: "uv"`，`args: ["run", "--directory", "<你的解压目录>", "model-advisor", "serve"]`）。
> 2. 读取 `<你的解压目录>/README.md` 中「全局自动路由触发器」代码块的内容，追加到我本机对应的全局规则文件（如 `~/.gemini/AGENTS.md`、`~/.codex/AGENTS.md`、`~/.t3/AGENTS.md`，保留原有内容不覆盖）。
> 3. 将 `<你的解压目录>/.agents/skills/model-advisor/SKILL.md` 复制到我的全局 skills 目录（如 `~/.gemini/config/skills/model-advisor/SKILL.md`）。

完成后**重启一次 T3 Code**，MCP 和全局自动路由即生效！

### 第 3 步（可选）：安装输入框右上角「原生模式胶囊」
如果你使用的是社区扩展版 **[T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions)**（设置侧边栏里能看到「**扩展**」菜单）：

1. 打开 **设置 → 扩展 → 添加本地扩展**；
2. **点进并选中解压目录下的 `t3x-model-advisor` 子文件夹**（注意：不要选外层根目录，必须选里面直接包含 `plugin.json` 的 `t3x-model-advisor` 目录）；
3. 确认安装并打开开关，回到任意聊天窗口，输入框右上沿就会出现当前线程的模式胶囊。

> 如果你使用的是**官方原版 T3 Code**（没有「扩展」菜单），直接跳过这一步即可——在任意对话里说一句「**打开模式控制台**」就能在内置 Preview 面板里获得完全一致的可视化控制界面。

---

## 三、手动安装步骤（如果你不想让 AI 代装）

1. **预热依赖**：在解压目录执行 `uv sync`。
2. **注册全局 MCP**：在 T3 Code 的 MCP 设置里新增名为 `model-advisor` 的服务：
   - **Windows 推荐**：`Command` = `<解压目录>\.venv\Scripts\model-advisor.exe`，`Args` = `serve`
   - **macOS / Linux 推荐**：`Command` = `<解压目录>/.venv/bin/model-advisor`，`Args` = `serve`
   - **通用方式**：`Command` = `uv`，`Args` = `run --directory <解压目录> model-advisor serve`
3. **安装 Skill**：将 `.agents/skills/model-advisor/SKILL.md` 复制到 `~/.gemini/config/skills/model-advisor/SKILL.md`。
4. **添加全局自动路由触发器**：将下面这段代码块追加到你的全局规则文件（Antigravity 用 `~/.gemini/AGENTS.md`，Codex 用 `~/.codex/AGENTS.md`，T3 全局用 `~/.t3/AGENTS.md`）：

```markdown
## Model Advisor 自动路由触发器（硬性前置门禁）

只要当前工具列表中存在 `model-advisor`（`get_routing_mode`）：
- **防递归红线**：若当前是被委托的子智能体（含消息头 `[T3 Code: the agent in T3 thread …]` 或被委派角色），**严禁**调用 `get_routing_mode` 或发起二次路由/委托，直接独立完成任务。
- **每轮第一步必查（无论新旧会话）**：遇到任何实质性任务（评审、分析、设计、排错、方案对比、编码实现等），**在读文件、跑命令或直接作答之前，第一步必须先调用 `get_routing_mode(thread_id=<threadId>)`**（`threadId` 优先取 `t3_thread_configure().threadId`，每线程查一次即可复用；**严禁**因老会话历史惯性跳过！仅纯寒暄、切换模式、插件元问题或用户明确要求直答时跳过）。
- **严格遵从返回指令**：拿到结果后严格执行 `directive`、`activeModels`（`smart` 模式下按 `activeSingleModels` / `activeMultiModels`）、`panelSize`、`preferences` 与 `antiRecursionGuard`；首次查过 `orchestrator_capabilities` 后可在 `get_routing_mode` 或 `get_mode_panel_url` 顺带传入 `capabilities_json` 同步实时模型。
- **控制台与切模式**：用户要求打开控制台时调用 `get_mode_panel_url(thread_id=<threadId>, capabilities_json=...)` + `preview_open(target=previewOpenTarget, open=true)`；切模式默认传 `thread_id=<threadId>` 调用 `set_routing_mode`。
```

5. 重启 T3 Code。

---

## 四、上手使用指南

1. **首次同步你自己的模型列表**：
   - 安装重启后，在任意会话里说一句 **「打开模式控制台」**，AI 会自动把你当前 T3 Code 里已启用的全部 Provider、模型和思考深度选项同步到控制台（之后用原生胶囊或 Preview 面板都能看到你自己的完整模型清单）。
2. **理解两个作用域（非常重要）**：
   - **「当前线程」**：胶囊/控制台默认操作的是当前这一个对话；修改并点「**确认保存**」后，在这个对话里后续每一轮都会持续生效，不会影响别的对话。
   - **「未覆盖线程默认（全局默认）」**：所有你没单独改过的新老会话都会继承这里（初始默认为 `off` 普通对话）。如果你想让**以后所有新会话默认都开启路由**，切到「未覆盖线程默认」选 `智能托管` 或其他模式并保存即可。
3. **安全护栏说明**：
   - 为从结构上防止子线程递归派发，**全局默认锁定「先确认再派发」**；
   - 单个线程内可以开启「**直接自动派发**」，默认 **2 小时后自动回退为「先确认」**（模式本身保持不变）；
   - 委派出去的子线程会自动识别为只读状态（「子线程 · 禁止路由」），不会触发二次路由。

---

## 五、常见问题（FAQ）

- **点「添加本地扩展」报错「没有找到 plugin.json」？**
  - 请确认选中了子目录 **`<解压目录>/t3x-model-advisor`**，而不是外层根目录。
- **原生胶囊显示「离线 / 未连接后端」？**
  - 先确认已完成第 2 步注册 MCP 并重启过 T3 Code；
  - 也可在 **设置 → 扩展 → Model Advisor 模式控制 → 设置** 里点击「重新检测」，或在「自定义 CLI / Python 路径」里填入 `<解压目录>\.venv\Scripts\model-advisor.exe`（macOS/Linux 填 `.venv/bin/model-advisor`）后回车应用。
- **为什么我切了模式，但开一个新会话又变成普通对话了？**
  - 因为胶囊默认改的是「当前线程」，而「未覆盖线程默认」仍是 `off`。把「未覆盖线程默认」改成你想要的模式并保存即可全局生效。
- **为什么开了会诊模式，让 AI 把结论整理成文件时没再派 3 个模型？**
  - 这是内置的防冲突护栏：纯文件写入/本地代码修改默认不并行开多分支，避免多个模型同时覆盖同一个文件；遇到新问题、评审、方案对比时会自动并发派发。
- **怎么彻底卸载？**
  1. 在 T3 Code 移除 `model-advisor` MCP；
  2. （如装了原生扩展）在 **设置 → 扩展** 移除「Model Advisor 模式控制」；
  3. 删掉全局 `AGENTS.md` 中的触发器段落、全局 `SKILL.md` 及本机 `~/.model-advisor/` 目录。

---

## 六、项目结构与开发测试

```text
model-advisor/
├── pyproject.toml                       # uv 项目配置（v0.2.5，Python >= 3.11，单依赖 mcp）
├── src/model_advisor/
│   ├── server.py                        # 4 工具 MCP Server（get/set_routing_mode, panel, prefs）
│   ├── mode_store.py                    # 按线程状态存储、统一 API 分发、白名单与防递归护栏
│   ├── panel_server.py                  # 按需懒启动的本地 Preview 控制台（回环双栈 + Token 鉴权）
│   ├── preferences.py                   # 自然语言个人选模型偏好存储
│   ├── file_utils.py                    # 跨平台进程文件锁 + 原子替换写入
│   └── __init__.py                      # CLI 与 JSON API 入口（懒导入，冷启 ~70ms）
├── t3x-model-advisor/                   # T3 Code Extensions 原生 UI 扩展（apiVersion: 6）
│   ├── plugin.json                      # 扩展清单
│   ├── web.js / styles.css              # 输入框模式胶囊、弹窗编辑器与设置页
│   └── server.mjs                       # 后台薄代理（校验身份走回环 HTTP，不通回退 CLI）
├── .agents/skills/model-advisor/
│   └── SKILL.md                         # 版本无关的模型家族/档位速查表与协作规范
└── tests/test_model_advisor.py          # 12 项回归测试（含 6 进程真实并发写测试）
```

运行测试：

```powershell
uv run --no-sync pytest -v
```

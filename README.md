# Model Advisor v0.3.0（T3 Code 多模型路由与并发会诊插件）

一个面向 **T3 Code** 的轻量跨智能体调度插件（原生 T3 Code Extensions 悬浮胶囊 + 零 Python 依赖内置 Node 引擎 + 可选 Python/uv 独立 MCP & Preview 控制台）。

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

## 一、T3 Code Extensions 社区一键安装（推荐，零 Python 依赖）

如果你使用的是 **[T3 Code Extensions](https://github.com/ZiHao256/t3code-extensions)**（设置侧边栏能看到「**扩展**」菜单），无需安装 `uv`、无需 Python、无需手动 `git clone`：

### 方式 1：社区浏览一键安装
1. 打开 **设置 → 扩展 → 浏览**；
2. 搜索 **`Model Advisor`**（或直接在输入框粘贴仓库地址 `https://github.com/lifelinezhang/modelAdvisor`）；
3. 点击 **安装** 并开启开关即可！

### 方式 2：本地文件夹安装（开发 / 离线包）
1. 打开 **设置 → 扩展 → 添加本地扩展**；
2. **直接选择本仓库根目录**（根目录已直接包含 `plugin.json`）；
3. 确认安装并开启开关。

### 安装后激活 AI 自动路由（1 次点击）
- 装完扩展后，输入框右上沿就会立即出现 **Model Advisor 模式胶囊**，并自动同步你当前 T3 Code 里配置的真实模型列表（内置纯 Node 引擎，开箱即可读写 `~/.model-advisor/mode.json`）。
- 若要让对话里的 AI 真正按你在胶囊里切换的模式自动调度：
  1. 点开模式胶囊顶部的 **「一键启用」**（或在 **设置 → 扩展 → Model Advisor → 设置** 里点 **「一键配置自动路由」**）；
  2. 插件会自动写入免 Python 的内置 Node MCP 服务（`~/.model-advisor/mcp-server.mjs`）、安装全局模型速查 `SKILL.md`，并在全局 `AGENTS.md` 末尾安全追加带标记的触发规则（保留你原有内容，随时可点 **「移除配置」** 无痕还原）；
  3. **新开一个对话**（或重启一次 T3 Code）即可生效！

> **给仓库维护者的社区收录提示**：将本分支合并到默认分支后，请在 GitHub 仓库的 **About → Topics** 中添加标签 **`t3code-extension`**（建议同时创建一个 GitHub Release 如 `v0.3.0`），即可自动出现在 T3 Code Extensions「设置 → 扩展 → 浏览」社区列表中。

---

## 二、官方原版 T3 Code 安装（无「扩展」菜单，使用 Python + `uv`）

如果你使用的是**官方原版 T3 Code**（没有「扩展」菜单），可以使用仓库内置的 Python MCP 服务 + Preview 控制台：

### 第 1 步：安装 `uv` 并预热依赖
只需要安装 **`uv`**（无需手动安装 Python，`uv` 会自动准备 Python 3.11+ 环境）：

- **Windows（PowerShell）**：
  ```powershell
  powershell -ExecutionPolicy ByPass -c "irm https://astral.sh/uv/install.ps1 | iex"
  ```
- **macOS / Linux**：
  ```bash
  curl -LsSf https://astral.sh/uv/install.sh | sh
  ```

将仓库克隆或解压到一个固定目录后运行一次：
```bash
uv sync
```

### 第 2 步：让 T3 Code AI 自动配置（或手动配置）
打开任意一个 T3 Code 对话，将 `<你的目录>` 替换为实际路径后发给 AI：

> 帮我安装位于 `<你的目录>` 的 `model-advisor` 插件，按顺序完成以下 3 步：
> 1. 使用 `t3_mcp_server_update` 将 `model-advisor` 注册为全局 MCP（`enabled: true`，Windows 下 `command` 填 `<你的目录>\.venv\Scripts\model-advisor.exe`，macOS/Linux 填 `<你的目录>/.venv/bin/model-advisor`，`args` 填 `["serve"]`；如果找不到 `.venv` 可改用 `command: "uv"`，`args: ["run", "--directory", "<你的目录>", "model-advisor", "serve"]`）。
> 2. 读取 `<你的目录>/README.md` 中「全局自动路由触发器」代码块的内容，追加到我本机对应的全局规则文件（如 `~/.gemini/AGENTS.md`、`~/.codex/AGENTS.md`、`~/.t3/AGENTS.md`，保留原有内容不覆盖）。
> 3. 将 `<你的目录>/.agents/skills/model-advisor/SKILL.md` 复制到我的全局 skills 目录（如 `~/.gemini/config/skills/model-advisor/SKILL.md`）。

完成后**重启一次 T3 Code**，在任意对话说一句「**打开模式控制台**」即可在内置 Preview 面板打开控制界面。

### 全局自动路由触发器（手动配置参考）

将下面代码块追加到全局规则文件（`~/.t3/AGENTS.md`、`~/.gemini/AGENTS.md`、`~/.codex/AGENTS.md`）：

```markdown
## Model Advisor 自动路由触发器（硬性前置门禁）

只要当前工具列表中存在 `model-advisor`（`get_routing_mode`）：
- **防递归红线**：若当前是被委托的子智能体（含消息头 `[T3 Code: the agent in T3 thread …]` 或被委派角色），**严禁**调用 `get_routing_mode` 或发起二次路由/委托，直接独立完成任务。
- **每轮第一步必查（无论新旧会话）**：遇到任何实质性任务（评审、分析、设计、排错、方案对比、编码实现等），**在读文件、跑命令或直接作答之前，第一步必须先调用 `get_routing_mode(thread_id=<threadId>)`**（`threadId` 优先取 `t3_thread_configure().threadId`，每线程查一次即可复用；**严禁**因老会话历史惯性跳过！仅纯寒暄、切换模式、插件元问题或用户明确要求直答时跳过）。
- **严格遵从返回指令**：拿到结果后严格执行 `directive`、`activeModels`（`smart` 模式下按 `activeSingleModels` / `activeMultiModels`）、`panelSize`、`preferences` 与 `antiRecursionGuard`；首次查过 `orchestrator_capabilities` 后可在 `get_routing_mode` 或 `get_mode_panel_url` 顺带传入 `capabilities_json` 同步实时模型。
- **控制台与切模式**：用户要求打开控制台时调用 `get_mode_panel_url(thread_id=<threadId>, capabilities_json=...)` + `preview_open(target=previewOpenTarget, open=true)`；切模式默认传 `thread_id=<threadId>` 调用 `set_routing_mode`。
```

---

## 三、上手使用指南

1. **实时同步你的模型列表**：
   - 使用 T3 Code Extensions 安装后，打开任意聊天窗口即自动同步你当前启用的 Provider 与模型列表；
   - 使用原版 Preview 面板时，在任意会话说一句 **「打开模式控制台」** 即可同步。
2. **理解两个作用域（非常重要）**：
   - **「当前线程」**：胶囊/控制台默认操作的是当前这一个对话；修改并点「**确认保存**」后，在这个对话里后续每一轮都会持续生效，不会影响别的对话。
   - **「未覆盖线程默认（全局默认）」**：所有你没单独改过的新老会话都会继承这里（初始默认为 `off` 普通对话）。如果你想让**以后所有新会话默认都开启路由**，切到「未覆盖线程默认」选 `智能托管` 或其他模式并保存即可。
3. **安全护栏说明**：
   - 为从结构上防止子线程递归派发，**全局默认锁定「先确认再派发」**；
   - 单个线程内可以开启「**直接自动派发**」，默认 **2 小时后自动回退为「先确认」**（模式本身保持不变）；
   - 委派出去的子线程会自动识别为只读状态（「子线程 · 禁止路由」），不会触发二次路由。

---

## 四、常见问题（FAQ）

- **在 T3 Code Extensions 装完后，还需要装 Python 或 `uv` 吗？**
  - **完全不需要！** 扩展内置了纯 Node.js 模式存储引擎与零依赖 stdio MCP 服务，安装即可使用胶囊切换模式，点一次「一键启用」即可让 AI 自动路由生效。如果你电脑上已有旧版 Python MCP 正在运行，插件也会自动兼容复用同一份 `~/.model-advisor/` 状态文件。
- **为什么我切了模式，但开一个新会话又变成普通对话了？**
  - 因为胶囊默认改的是「当前线程」，而「未覆盖线程默认」仍是 `off`。把「未覆盖线程默认」改成你想要的模式并保存即可全局生效。
- **为什么开了会诊模式，让 AI 把结论整理成文件时没再派 3 个模型？**
  - 这是内置的防冲突护栏：纯文件写入/本地代码修改默认不并行开多分支，避免多个模型同时覆盖同一个文件；遇到新问题、评审、方案对比时会自动并发派发。
- **怎么彻底卸载？**
  1. 在 **设置 → 扩展 → Model Advisor → 设置** 点击 **「移除配置」**（自动移除内置 MCP、触发规则段落与全局 Skill）；
  2. 在 **设置 → 扩展** 移除「Model Advisor 模式控制」；
  3. （可选）删除本机 `~/.model-advisor/` 目录。

---

## 五、项目结构与开发测试

```text
model-advisor/
├── plugin.json                          # 根目录扩展清单（支持 T3 Code Extensions 社区一键安装）
├── t3x-model-advisor/                   # T3 Code Extensions 扩展源码（apiVersion: 6）
│   ├── web.js / styles.css              # 输入框模式胶囊、弹窗编辑器、自动同步与一键配置设置页
│   └── server.mjs                       # 自包含纯 Node 引擎 + 一键配置 + 双模式 stdio MCP 服务
├── pyproject.toml                       # Python/uv 独立版配置（Python >= 3.11，单依赖 mcp）
├── src/model_advisor/                   # Python MCP Server & Preview 控制台实现
├── .agents/skills/model-advisor/
│   └── SKILL.md                         # 版本无关的模型家族/档位速查表与协作规范
└── tests/
    ├── test_model_advisor.py            # Python 回归测试
    └── test_t3x.cjs                     # T3 Code Extensions 社区清单、纯 Node 引擎与 MCP 集成测试
```

运行测试：

```bash
# Node.js 扩展与零 Python MCP 测试
node tests/test_t3x.cjs

# Python 回归测试
uv run --no-sync pytest -v
```

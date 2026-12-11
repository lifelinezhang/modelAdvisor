# Model Advisor 仓库开发说明

- 本仓库为 `model-advisor` MCP 插件源码，全局自动路由规则统一维护在 `~/.gemini/AGENTS.md`（单一真相源），此处不重复注入路由规则。
- 运行测试：`uv run --no-sync pytest -v`（所有持久化写入必须走 `file_utils.py` 锁 + 原子替换）。

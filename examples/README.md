# `examples/` — 传输层与接入示例

本目录提供最小可运行的 AAP 客户端与服务端（Agent）示例，展示同一套 AAP 业务代码如何在不同传输层上无缝运行：

- `stdio/`（规划）：本地子进程 `stdio`（NDJSON）零依赖最小回环。
- `websocket/`（规划）：浏览器 / Node.js 通过 WebSocket 订阅同一会话并多端并发审批。
- [`meshcall/`](meshcall/README.md)（**推荐**）：将 AAP 绑定到 [MeshCall](https://github.com/t4wefan/meshcall) 传输层的完整最佳实践样例。

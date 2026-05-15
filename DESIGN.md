# pi-remote 设计理念

把本机 pi agent 通过飞书 bot 暴露成"远程 chat"接口，单人组织自用。

## 核心选择

- **每个飞书 chat = 一个 pi 子进程**：用 `pi --mode rpc` 子进程隔离，独立 cwd，方便不同 chat 跑不同项目。
- **飞书长连接（WS）**：免公网回调，机器睡觉关电脑就停，重连交给 SDK。
- **Lazy + idle**：第一条消息才起子进程；30 分钟无活动自动 kill；下次消息 resume 历史。
- **极简渲染**：assistant 文本走飞书 SDK 内置的节流流式 markdown（`channel.stream`）；tool call 一条独立文本消息；thinking 默认隐藏。
- **steer 优先**：用户在 agent 跑期间发消息一律走 RPC `steer`，不排队不合并。
- **bash YOLO**：单人组织，不做鉴权也不做工具确认。
- **cwd 沙箱**：每个 chat 一个 `~/.pi-remote/<slug-chatId>/` 目录，干净空间；跨项目让模型用绝对路径。
- **bot 命令优先 + 其他 `/` 透传**：保留命令固定少量（`/end` `/clear` `/stop` `/status` `/model` `/think` `/verbose`），其他 `/skill:...` `/template` 全部透传给 pi。

## 不做

- 鉴权 / 白名单（单人组织）
- 工具确认 / yolo 之外的策略
- 公网 webhook
- thread 级 session 隔离（一 chat 多 thread 共享 context）
- 持久化 chat 状态（除了 pi 自己的 session 文件）

## 部署

手动 `tmux new -s pi-remote 'cd ~/agent/pi-remote && npm start'`。崩了自己重启。

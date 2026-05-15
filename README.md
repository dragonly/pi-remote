# pi-remote

把本机 [pi](https://github.com/mariozechner/pi-coding-agent) 通过飞书 bot 暴露成远程 chat。

## 一次性设置

1. 飞书开放平台 → 创建企业自建应用 → 启用「机器人」能力。
2. 「事件订阅」选择 **长连接（WebSocket）模式**，订阅事件：
   - `im.message.receive_v1`（接收消息）
3. 给机器人开权限：
   - `im:message`（接收/回复）
   - `im:message:send_as_bot`
   - `im:resource`（下载图片）
   - `im:chat:readonly`（取群名做目录命名）
4. 把应用发布到企业内（自用组织即可）。
5. 拷贝 `App ID` + `App Secret` 到 `~/.pi-remote/config.json`：

```json
{
  "feishu": {
    "appId": "cli_xxx",
    "appSecret": "xxxxxxxxxxxxxxxxxx"
  },
  "agent": {
    "defaultModel": "sonnet",
    "defaultThinking": "off",
    "verbose": false,
    "idleTimeoutMs": 1800000,
    "piBin": "pi"
  }
}
```

## 运行

```bash
npm install
npm start
# 或开机自启：tmux new -s pi-remote -d 'cd ~/agent/pi-remote && npm start >> ~/.pi-remote/logs/run.log 2>&1'
```

## 用法

- **单聊**：所有消息触发。
- **群聊**：首次需 `@bot` 触发；之后该 thread 内的回复（无需再 @）也会被识别并继续对话。
  - 已加入的 thread 会持久化到 `<chat-cwd>/.joined-threads.json`，重启后保留。
  - 配置 `agent.respondToAllThreads = true` 后，群里任意 thread 内的消息都会触发（无需先被 @）。
- **图片**：发图直接附加到下条 prompt。
- **打断 / 改方向**：随时再发一条消息（自动作为 steer 插队）。

### bot 命令

| 命令 | 说明 |
|---|---|
| `/help` | 显示命令列表 |
| `/status` | 当前 cwd / model / thinking |
| `/end` | 停止子进程，下条消息会 resume 历史 |
| `/clear` | 停止 + 清空历史 |
| `/stop` | 中断当前 turn |
| `/model [query]` | 模糊切换模型 |
| `/think [level]` | off / low / medium / high / xhigh |
| `/verbose` | 切换 thinking 显示 |

其他 `/xxx` 命令（如 `/skill:gmail`）原样转给 pi。

## 数据布局

```
~/.pi-remote/
  config.json
  logs/
  <slug>-<chatIdTail>/        # 每 chat 一个 cwd
    .pi-sessions/             # pi 自己的 session 文件
    .session-pointer          # 当前活跃 session 路径
```

## 设计取舍

见 [DESIGN.md](./DESIGN.md)。

## TODO

- [ ] tool call 用飞书 interactive card（折叠/可点开），目前是普通文本两条消息。
- [ ] `auto_compaction` 状态让 bot 知晓避免误判 streaming 状态。

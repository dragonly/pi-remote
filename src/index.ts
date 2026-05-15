import { createLarkChannel } from "@larksuiteoapi/node-sdk";
import { ensureDirs, loadConfig } from "./config.ts";
import { AgentPool } from "./agent-pool.ts";
import { log, logErr } from "./util.ts";

async function main() {
  ensureDirs();
  const config = loadConfig();

  const channel = createLarkChannel({
    appId: config.feishu.appId,
    appSecret: config.feishu.appSecret,
    transport: "websocket",
    source: "pi-remote",
    outbound: {
      // throttled streaming for assistant text; tune if too laggy/spammy
      streamThrottleMs: 400,
      streamThrottleChars: 60,
    },
    policy: {
      // single-person org: be permissive
      requireMention: false, // we do our own check (group=mention, p2p=all)
      respondToMentionAll: false,
      dmMode: "open",
    },
  });

  const pool = new AgentPool(channel, config);

  channel.on("message", async (msg) => {
    try {
      log(`[msg] chat=${msg.chatId} type=${msg.chatType} sender=${msg.senderId} mentioned=${msg.mentionedBot} text="${msg.content.slice(0, 80)}"`);
      await pool.dispatch(msg);
    } catch (e) {
      logErr("dispatch error", e);
    }
  });
  channel.on("error", (e) => logErr("[channel error]", e.code, e.message));
  channel.on("reconnecting", () => log("[channel] reconnecting…"));
  channel.on("reconnected", () => log("[channel] reconnected"));
  channel.on("reject", (r) => log("[channel] rejected", r));

  await channel.connect();
  log("✅ pi-remote connected");

  const shutdown = (sig: string) => {
    log(`received ${sig}, shutting down`);
    pool.shutdown();
    channel.disconnect().finally(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((e) => {
  logErr("fatal", e);
  process.exit(1);
});

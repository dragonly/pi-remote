import type { LarkChannel, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { ChatRunner } from "./runner.ts";
import type { Config } from "./config.ts";
import { log } from "./util.ts";

/**
 * Decides whether a message should trigger the bot, then dispatches to a
 * per-chat ChatRunner (lazy created).
 */
export class AgentPool {
  private runners = new Map<string, ChatRunner>();
  private chatNameCache = new Map<string, string | undefined>();

  constructor(private channel: LarkChannel, private config: Config) {}

  shouldRespond(msg: NormalizedMessage): boolean {
    if (msg.chatType === "p2p") return true;
    // group: require @bot OR reply to bot
    if (msg.mentionedBot) return true;
    // reply to bot? we don't have an easy way to know whom we replied to;
    // SDK gives replyToMessageId; assume that if the user explicitly replied,
    // the SDK's own batching would still deliver it. Trust mentionedBot for now;
    // in groups, we don't trigger purely on reply (avoids false positives).
    return false;
  }

  async dispatch(msg: NormalizedMessage) {
    if (!this.shouldRespond(msg)) return;
    const runner = await this.getOrCreate(msg.chatId);
    await runner.handleMessage(msg);
  }

  private async getOrCreate(chatId: string): Promise<ChatRunner> {
    let r = this.runners.get(chatId);
    if (r) return r;
    let name = this.chatNameCache.get(chatId);
    if (name === undefined) {
      try {
        const info = await this.channel.getChatInfo(chatId);
        name = info?.name;
      } catch {
        name = undefined;
      }
      this.chatNameCache.set(chatId, name);
    }
    r = new ChatRunner({ config: this.config, channel: this.channel, chatId, chatName: name });
    this.runners.set(chatId, r);
    log(`[chat ${chatId}] created runner (name="${name ?? ""}")`);
    return r;
  }

  shutdown() {
    for (const r of this.runners.values()) r.endSoft();
  }
}

import path from "node:path";
import fs from "node:fs";
import type { LarkChannel, NormalizedMessage } from "@larksuiteoapi/node-sdk";
import { ChatRunner } from "./runner.ts";
import type { Config } from "./config.ts";
import { chatDir, log } from "./util.ts";

/**
 * Decides whether a message should trigger the bot, then dispatches to a
 * per-chat ChatRunner (lazy created).
 *
 * Group-chat trigger rules:
 *   1. p2p: always respond
 *   2. group + @bot: respond, and remember the thread root
 *   3. group + message inside an already-joined thread: respond (no @ needed)
 *   4. group + config.agent.respondToAllThreads + message has rootId: respond
 *   5. otherwise: ignore
 */
export class AgentPool {
  private runners = new Map<string, ChatRunner>();
  private chatNameCache = new Map<string, string | undefined>();
  /** rootId of threads where the bot is participating, per chat. */
  private joinedThreads = new Map<string, Set<string>>();

  constructor(private channel: LarkChannel, private config: Config) {}

  async dispatch(msg: NormalizedMessage) {
    const trigger = this.computeTrigger(msg);
    if (!trigger.respond) {
      log(`[chat ${msg.chatId}] skip msgId=${msg.messageId} reason=${trigger.reason}`);
      return;
    }
    log(`[chat ${msg.chatId}] dispatch msgId=${msg.messageId} reason=${trigger.reason}`);
    const runner = await this.getOrCreate(msg.chatId);
    // Remember the thread we just joined, so follow-ups (without @bot) are routed.
    const root = msg.rootId ?? msg.threadId ?? msg.messageId;
    this.rememberThread(msg.chatId, root, runner.cwdPath);
    await runner.handleMessage(msg);
  }

  private computeTrigger(msg: NormalizedMessage): { respond: boolean; reason: string } {
    if (msg.chatType === "p2p") return { respond: true, reason: "p2p" };
    if (msg.mentionedBot) return { respond: true, reason: "mentioned" };
    const root = msg.rootId ?? msg.threadId;
    if (root) {
      if (this.config.agent.respondToAllThreads) return { respond: true, reason: "all-threads" };
      const set = this.joinedThreads.get(msg.chatId);
      if (set?.has(root)) return { respond: true, reason: "joined-thread" };
      return { respond: false, reason: `unknown-thread root=${root}` };
    }
    return { respond: false, reason: "no-mention-no-thread" };
  }

  shouldRespond(msg: NormalizedMessage): boolean {
    return this.computeTrigger(msg).respond;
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
    this.loadThreads(chatId, r.cwdPath);
    log(`[chat ${chatId}] created runner (name="${name ?? ""}")`);
    return r;
  }

  // --- joined-thread persistence (so restart preserves "I'm in this thread") ---

  private threadsFile(cwd: string): string {
    return path.join(cwd, ".joined-threads.json");
  }

  private loadThreads(chatId: string, cwd: string) {
    if (this.joinedThreads.has(chatId)) return;
    const set = new Set<string>();
    try {
      const f = this.threadsFile(cwd);
      if (fs.existsSync(f)) {
        const arr = JSON.parse(fs.readFileSync(f, "utf8"));
        if (Array.isArray(arr)) for (const x of arr) if (typeof x === "string") set.add(x);
      }
    } catch {}
    this.joinedThreads.set(chatId, set);
  }

  private rememberThread(chatId: string, root: string, cwd: string) {
    let set = this.joinedThreads.get(chatId);
    if (!set) {
      set = new Set();
      this.joinedThreads.set(chatId, set);
    }
    if (set.has(root)) return;
    set.add(root);
    // cap to last 200 entries to avoid unbounded growth
    if (set.size > 200) {
      const arr = Array.from(set).slice(-200);
      set.clear();
      for (const x of arr) set.add(x);
    }
    try {
      fs.writeFileSync(this.threadsFile(cwd), JSON.stringify(Array.from(set)));
    } catch {}
  }

  shutdown() {
    for (const r of this.runners.values()) r.endSoft();
  }
}

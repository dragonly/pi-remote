import path from "node:path";
import fs from "node:fs";
import type { LarkChannel, NormalizedMessage, MarkdownStreamController } from "@larksuiteoapi/node-sdk";
import { RpcClient } from "./rpc-client.ts";
import { chatDir, log, logErr, slug } from "./util.ts";
import type { Config } from "./config.ts";
import { handleBotCommand } from "./commands.ts";
import {
  buildErrorCard,
  buildToolCard,
  formatArgsBlock,
  inferArgsLang,
  inferResultLang,
  MAX_INLINE_OUTPUT,
} from "./feishu-render.ts";

interface RunnerDeps {
  config: Config;
  channel: LarkChannel;
  chatId: string;
  chatName: string | undefined;
}

/**
 * Per-chat orchestrator. Owns one pi RPC subprocess (lazy spawned),
 * routes feishu messages → RPC, RPC events → feishu.
 */
export class ChatRunner {
  private rpc: RpcClient | null = null;
  private cwd: string;
  /** Public read-only accessor for the chat's working directory. */
  get cwdPath(): string { return this.cwd; }
  private sessionDir: string;
  /** Persisted session file path (so resume after kill works). */
  private sessionPath: string | undefined;
  private idleTimer: NodeJS.Timeout | null = null;
  private verbose = false;
  /** Currently active assistant-text stream, keyed by message contentIndex. */
  private activeText: ActiveStream | null = null;
  /** Tool call start messages (ids), so on end we can post results. */
  private toolStarts = new Map<string, { name: string; args: unknown; messageIdPromise: Promise<string | undefined> }>();
  /** rootId per inbound message, used to thread replies back. */
  private replyTo: string | undefined;
  /** Whether agent is actively streaming (used to pick prompt vs steer). */
  private isStreaming = false;
  /** Pending image base64s collected from inbound; flushed on next prompt/steer. */
  private pendingImages: { type: "image"; data: string; mimeType: string }[] = [];

  constructor(private deps: RunnerDeps) {
    this.cwd = chatDir(deps.chatId, deps.chatName);
    this.sessionDir = path.join(this.cwd, ".pi-sessions");
    this.verbose = !!deps.config.agent.verbose;
    this.restoreSessionPointer();
  }

  // --- session pointer (so resume across bot restarts works) ---
  private get pointerPath() {
    return path.join(this.cwd, ".session-pointer");
  }
  private restoreSessionPointer() {
    try {
      if (fs.existsSync(this.pointerPath)) {
        const p = fs.readFileSync(this.pointerPath, "utf8").trim();
        if (p && fs.existsSync(p)) this.sessionPath = p;
      }
    } catch {}
  }
  private writeSessionPointer(p: string) {
    try {
      fs.writeFileSync(this.pointerPath, p);
    } catch {}
  }

  // --- subprocess lifecycle ---
  private async ensureRpc(): Promise<RpcClient> {
    if (this.rpc && !this.rpc.closed) return this.rpc;
    const rpc = new RpcClient({
      bin: this.deps.config.agent.piBin || "pi",
      cwd: this.cwd,
      sessionDir: this.sessionDir,
      sessionPath: this.sessionPath,
      model: this.deps.config.agent.defaultModel,
      thinking: this.deps.config.agent.defaultThinking,
      logTag: `${slug(this.deps.chatName, "chat")}-${this.deps.chatId.slice(-6)}`,
    });
    rpc.on("event", (e) => this.onRpcEvent(e));
    rpc.on("exit", ({ code, signal, err }) => {
      log(`[chat ${this.deps.chatId}] pi exited code=${code} signal=${signal}`, err ?? "");
      this.rpc = null;
      this.activeText?.end();
      this.activeText = null;
      this.isStreaming = false;
    });
    this.rpc = rpc;
    // capture session file once available
    setTimeout(async () => {
      try {
        const r = await rpc.send({ type: "get_state" }, 10_000);
        if (r?.success && r.data?.sessionFile) {
          this.sessionPath = r.data.sessionFile;
          this.writeSessionPointer(r.data.sessionFile);
        }
      } catch {}
    }, 1500);
    return rpc;
  }

  private resetIdleTimer() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const ms = this.deps.config.agent.idleTimeoutMs ?? 30 * 60 * 1000;
    this.idleTimer = setTimeout(() => {
      log(`[chat ${this.deps.chatId}] idle timeout, killing pi`);
      this.rpc?.close();
      this.rpc = null;
    }, ms);
  }

  // --- inbound (feishu → rpc) ---
  async handleMessage(msg: NormalizedMessage) {
    log(`[chat ${this.deps.chatId}] handleMessage msgId=${msg.messageId} root=${msg.rootId ?? "-"} thread=${msg.threadId ?? "-"} text="${(msg.content || "").slice(0, 60)}"`);
    this.replyTo = msg.messageId;
    this.resetIdleTimer();

    // Download images, if any
    for (const r of msg.resources) {
      if (r.type !== "image") continue;
      try {
        const buf = await this.deps.channel.downloadResource(r.fileKey, "image");
        this.pendingImages.push({ type: "image", data: buf.toString("base64"), mimeType: "image/png" });
      } catch (e) {
        logErr("downloadResource failed", e);
      }
    }

    const text = (msg.content || "").trim();
    if (!text && this.pendingImages.length === 0) return;

    // Bot commands (slash with reserved name) — handled before RPC spawn
    const handled = await handleBotCommand(text, this);
    if (handled) return;

    const rpc = await this.ensureRpc();
    const images = this.pendingImages.splice(0);
    const cmdType = this.isStreaming ? "steer" : "prompt";
    log(`[chat ${this.deps.chatId}] forwarding to pi as ${cmdType} (images=${images.length}, isStreaming=${this.isStreaming})`);
    try {
      const r = await rpc.send({
        type: cmdType,
        message: text,
        ...(images.length ? { images } : {}),
      });
      if (!r?.success) {
        await this.sendError(`pi rejected: ${r?.error || "unknown"}`);
      }
    } catch (e: any) {
      await this.sendError(`pi error: ${e?.message || e}`);
    }
  }

  // --- outbound (rpc events → feishu) ---
  private onRpcEvent(e: any) {
    if (this.verbose || e.type === "agent_start" || e.type === "agent_end" || e.type === "message_end") {
      log(`[chat ${this.deps.chatId}] rpc event ${e.type}`);
    }
    switch (e.type) {
      case "agent_start":
        this.isStreaming = true;
        break;
      case "agent_end":
        this.isStreaming = false;
        this.activeText?.end();
        this.activeText = null;
        break;
      case "message_update":
        this.handleMessageUpdate(e);
        break;
      case "message_end":
        // ensure any open text stream is closed at message boundary
        this.activeText?.end();
        this.activeText = null;
        break;
      case "tool_execution_start":
        this.handleToolStart(e);
        break;
      case "tool_execution_end":
        this.handleToolEnd(e);
        break;
      case "auto_retry_start":
        this.sendNotice(`⏳ retry ${e.attempt}/${e.maxAttempts} in ${Math.round((e.delayMs || 0) / 1000)}s — ${e.errorMessage || ""}`);
        break;
      case "compaction_start":
        this.sendNotice(`🗜 compacting context (${e.reason})…`);
        break;
      case "extension_ui_request":
        this.handleExtensionUI(e);
        break;
    }
  }

  private handleMessageUpdate(e: any) {
    const ev = e.assistantMessageEvent;
    if (!ev) return;
    if (ev.type === "text_start") {
      // start a new streaming markdown send
      this.activeText?.end();
      this.activeText = new ActiveStream(this.deps.channel, this.deps.chatId, this.replyTo);
      this.activeText.start();
    } else if (ev.type === "text_delta") {
      if (!this.activeText) {
        this.activeText = new ActiveStream(this.deps.channel, this.deps.chatId, this.replyTo);
        this.activeText.start();
      }
      this.activeText.append(ev.delta || "");
    } else if (ev.type === "text_end") {
      this.activeText?.end();
      this.activeText = null;
    } else if (ev.type === "thinking_delta" && this.verbose) {
      // verbose: stream thinking too (treat as separate dim-prefixed text)
      if (!this.activeText) {
        this.activeText = new ActiveStream(this.deps.channel, this.deps.chatId, this.replyTo);
        this.activeText.start();
        this.activeText.append("🧠 _thinking_:\n");
      }
      this.activeText.append(ev.delta || "");
    } else if (ev.type === "error" && ev.reason !== "aborted") {
      this.sendNotice(`⚠️ stream error`);
    }
  }

  private async handleToolStart(e: any) {
    const argsBlock = formatArgsBlock(e.toolName, e.args);
    const argsLang = argsBlock?.lang ?? inferArgsLang(e.toolName, e.args);
    const argsBody = argsBlock?.body ?? "";
    const card = buildToolCard({
      name: e.toolName,
      argsLang,
      argsBody,
      status: "running",
    });
    const messageIdPromise = this.deps.channel
      .send(this.deps.chatId, { card }, this.replyTo ? { replyTo: this.replyTo } : undefined)
      .then((r) => r?.messageId)
      .catch((err) => {
        logErr("send tool card failed", err);
        return undefined;
      });
    this.toolStarts.set(e.toolCallId, { name: e.toolName, args: e.args, messageIdPromise });
    // Surface failures to the log only; don't await here — the RPC event
    // dispatch is sync and we want the next event handled promptly.
    void messageIdPromise;
  }

  private async handleToolEnd(e: any) {
    const start = this.toolStarts.get(e.toolCallId);
    this.toolStarts.delete(e.toolCallId);
    const name = start?.name || e.toolName;
    const args = start?.args ?? {};
    const messageId = start ? await start.messageIdPromise : undefined;
    const txt = extractText(e.result);
    if (!txt && !e.isError) {
      // No output at all — still flip the card to ✅ so the user sees completion.
      await this.finalizeToolCard(messageId, { name, args, status: "ok", body: "" });
      return;
    }

    const fullLen = txt.length;
    const status = e.isError ? "error" : "ok";
    const argsBlock = formatArgsBlock(name, args);
    const argsLang = argsBlock?.lang ?? inferArgsLang(name, args);
    const argsBody = argsBlock?.body ?? "";
    const resultLang = inferResultLang(name, args);

    let body = txt || "(no output)";
    let fileNote: string | undefined;
    let fileToAttach: { name: string; buf: Buffer } | undefined;
    if (body.length > MAX_INLINE_OUTPUT) {
      const preview = body.slice(0, MAX_INLINE_OUTPUT);
      const fileName = `tool-${name}-${e.toolCallId.slice(-6)}.txt`;
      fileToAttach = { name: fileName, buf: Buffer.from(body, "utf8") };
      fileNote = `output truncated (${fullLen} chars total) — see attached file ${fileName}`;
      body = preview;
    }

    const card = buildToolCard({
      name,
      argsLang,
      argsBody,
      status,
      resultLang,
      resultBody: body,
      resultFileNote: fileNote,
      resultFullLen: fullLen,
    });

    if (messageId) {
      try {
        await this.deps.channel.updateCard(messageId, card);
      } catch (err) {
        logErr("updateCard failed", err);
        await this.safeSendCard(card);
      }
    } else {
      await this.safeSendCard(card);
    }

    if (fileToAttach) {
      try {
        await this.deps.channel.send(
          this.deps.chatId,
          { file: { source: fileToAttach.buf, fileName: fileToAttach.name } },
          messageId ? { replyTo: messageId } : this.replyTo ? { replyTo: this.replyTo } : undefined,
        );
      } catch (err) {
        logErr("send tool output file failed", err);
      }
    }
  }

  private async finalizeToolCard(
    messageId: string | undefined,
    opts: { name: string; args: any; status: "ok" | "error"; body: string },
  ) {
    const argsBlock = formatArgsBlock(opts.name, opts.args);
    const card = buildToolCard({
      name: opts.name,
      argsLang: argsBlock?.lang ?? inferArgsLang(opts.name, opts.args),
      argsBody: argsBlock?.body ?? "",
      status: opts.status,
      resultLang: inferResultLang(opts.name, opts.args),
      resultBody: opts.body,
      resultFullLen: opts.body.length,
    });
    if (messageId) {
      try {
        await this.deps.channel.updateCard(messageId, card);
        return;
      } catch (err) {
        logErr("updateCard failed", err);
      }
    }
    await this.safeSendCard(card);
  }

  private async safeSendCard(card: object) {
    try {
      await this.deps.channel.send(
        this.deps.chatId,
        { card },
        this.replyTo ? { replyTo: this.replyTo } : undefined,
      );
    } catch (err) {
      logErr("send card failed", err);
    }
  }

  private handleExtensionUI(e: any) {
    // RPC asked the user something; auto-cancel dialogs (we have no UI),
    // forward fire-and-forget as feishu notices.
    if (e.method === "select" || e.method === "confirm" || e.method === "input" || e.method === "editor") {
      this.sendNotice(`🤖 extension asked "${e.title || e.method}", auto-cancelled`);
      this.rpc?.sendRaw({ type: "extension_ui_response", id: e.id, cancelled: true });
    } else if (e.method === "notify") {
      this.sendNotice(`ℹ️ ${e.message}`);
    }
  }

  // --- helpers ---
  async sendText(text: string) {
    try {
      // Use markdown so code fences (```), inline code, etc. render in Feishu.
      // Plain text is still rendered fine as markdown.
      await this.deps.channel.send(this.deps.chatId, { markdown: text }, this.replyTo ? { replyTo: this.replyTo } : undefined);
    } catch (e) {
      logErr("send failed", e);
    }
  }
  async sendNotice(text: string) {
    return this.sendText(text);
  }
  async sendError(text: string) {
    try {
      await this.deps.channel.send(
        this.deps.chatId,
        { card: buildErrorCard(text) },
        this.replyTo ? { replyTo: this.replyTo } : undefined,
      );
    } catch (e) {
      logErr("sendError failed", e);
    }
  }

  // --- bot-command surface (used by commands.ts) ---
  get rpcOrNull() {
    return this.rpc;
  }
  get rawChannel() {
    return this.deps.channel;
  }
  get rawChatId() {
    return this.deps.chatId;
  }
  setVerbose(v: boolean) {
    this.verbose = v;
  }
  getVerbose() {
    return this.verbose;
  }
  /** End: kill subprocess but keep session file for next resume. */
  endSoft() {
    this.rpc?.close();
    this.rpc = null;
  }
  /** Clear: kill + delete session pointer + delete session file. */
  clearHard() {
    this.endSoft();
    try {
      if (this.sessionPath && fs.existsSync(this.sessionPath)) fs.rmSync(this.sessionPath);
    } catch {}
    try {
      if (fs.existsSync(this.pointerPath)) fs.rmSync(this.pointerPath);
    } catch {}
    this.sessionPath = undefined;
  }
  /** Spawn rpc and call get_state. */
  async getStatus() {
    const rpc = await this.ensureRpc();
    const r = await rpc.send({ type: "get_state" }, 10_000);
    return { ok: !!r?.success, data: r?.data, cwd: this.cwd, sessionPath: this.sessionPath };
  }
  /** Cancel current agent run. */
  async stop() {
    if (!this.rpc || this.rpc.closed) return false;
    await this.rpc.send({ type: "abort" }, 5_000).catch(() => null);
    return true;
  }
  /** Set model with fuzzy matching. Returns "ok" / candidates / "none". */
  async setModelFuzzy(query: string): Promise<{ status: "ok"; name: string } | { status: "many"; candidates: { provider: string; id: string; name: string }[] } | { status: "none"; available: { provider: string; id: string; name: string }[] }> {
    const rpc = await this.ensureRpc();
    const list = await rpc.send({ type: "get_available_models" }, 10_000);
    const all: any[] = list?.data?.models ?? [];
    const q = query.toLowerCase().trim();
    const scored = all.filter((m) => `${m.provider}/${m.id} ${m.name}`.toLowerCase().includes(q));
    if (scored.length === 0) return { status: "none", available: all.map((m) => ({ provider: m.provider, id: m.id, name: m.name })) };
    if (scored.length > 1) {
      // prefer exact id match
      const exact = scored.find((m) => m.id.toLowerCase() === q || `${m.provider}/${m.id}`.toLowerCase() === q);
      if (!exact) return { status: "many", candidates: scored.map((m) => ({ provider: m.provider, id: m.id, name: m.name })) };
      const r = await rpc.send({ type: "set_model", provider: exact.provider, modelId: exact.id });
      if (!r?.success) throw new Error(r?.error || "set_model failed");
      return { status: "ok", name: `${exact.provider}/${exact.id}` };
    }
    const m = scored[0];
    const r = await rpc.send({ type: "set_model", provider: m.provider, modelId: m.id });
    if (!r?.success) throw new Error(r?.error || "set_model failed");
    return { status: "ok", name: `${m.provider}/${m.id}` };
  }
  async setThinking(level: string) {
    const rpc = await this.ensureRpc();
    const r = await rpc.send({ type: "set_thinking_level", level });
    if (!r?.success) throw new Error(r?.error || "set_thinking failed");
  }
  /** Pass-through prompt to pi (e.g. /skill:gmail). */
  async passThrough(text: string) {
    const rpc = await this.ensureRpc();
    const cmdType = this.isStreaming ? "steer" : "prompt";
    const r = await rpc.send({ type: cmdType, message: text });
    if (!r?.success) throw new Error(r?.error || "prompt failed");
  }
}

// =========================================================================
// Streaming markdown helper
// =========================================================================
class ActiveStream {
  private chunks: string[] = [];
  private done = false;
  private waiter: (() => void) | null = null;
  private streamPromise: Promise<unknown> | null = null;

  constructor(
    private channel: LarkChannel,
    private to: string,
    private replyTo: string | undefined,
  ) {}

  start() {
    this.streamPromise = this.channel
      .stream(
        this.to,
        {
          markdown: async (ctl: MarkdownStreamController) => {
            while (true) {
              if (this.chunks.length) {
                const buf = this.chunks.join("");
                this.chunks.length = 0;
                try {
                  await ctl.append(buf);
                } catch (e) {
                  logErr("stream.append failed", e);
                }
              }
              if (this.done) return;
              await new Promise<void>((r) => (this.waiter = r));
            }
          },
        },
        this.replyTo ? { replyTo: this.replyTo } : undefined,
      )
      .catch((e) => logErr("channel.stream failed", e));
  }

  append(s: string) {
    if (!s) return;
    this.chunks.push(s);
    this.notify();
  }

  end() {
    if (this.done) return;
    this.done = true;
    this.notify();
  }

  private notify() {
    const w = this.waiter;
    this.waiter = null;
    if (w) w();
  }
}

function extractText(result: any): string {
  if (!result) return "";
  if (typeof result === "string") return result;
  const content = result.content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c: any) => (c?.type === "text" ? c.text : ""))
    .filter(Boolean)
    .join("\n");
}

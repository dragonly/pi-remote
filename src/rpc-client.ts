import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { log, logErr } from "./util.ts";
import { LOG_DIR } from "./config.ts";

/**
 * Wraps a `pi --mode rpc` subprocess. JSONL framing on stdin/stdout.
 * Strict LF-only split (per pi docs; readline is non-compliant).
 */
export class RpcClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams;
  private stdoutBuf = "";
  private nextId = 1;
  private pending = new Map<string, (resp: any) => void>();
  public closed = false;

  /** Tag for logs (defaults to pid). Caller can pass logTag for grouping. */
  public tag: string = "";
  private stderrStream: fs.WriteStream | null = null;

  constructor(opts: {
    bin: string;
    cwd: string;
    sessionDir: string;
    sessionPath?: string; // existing session file path (resume)
    model?: string;
    thinking?: string;
    /** Optional log tag (e.g. chat slug) used in log lines & stderr filename. */
    logTag?: string;
  }) {
    super();
    const args = ["--mode", "rpc", "--session-dir", opts.sessionDir];
    if (opts.sessionPath) args.push("--session", opts.sessionPath);
    if (opts.model) args.push("--model", opts.model);
    if (opts.thinking) args.push("--thinking", opts.thinking);
    log(`[rpc spawn] bin=${opts.bin} cwd=${opts.cwd} args=${JSON.stringify(args)}`);
    this.proc = spawn(opts.bin, args, {
      cwd: opts.cwd,
      env: { ...process.env, PI_OFFLINE: process.env.PI_OFFLINE ?? "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.tag = opts.logTag ? `${opts.logTag}:${this.proc.pid}` : String(this.proc.pid);

    // Persist pi stderr to its own file so crashes/warnings aren't lost.
    try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch {}
    const safeTag = this.tag.replace(/[^a-zA-Z0-9._:-]/g, "_");
    const stderrLogPath = path.join(LOG_DIR, `pi-${safeTag}.stderr.log`);
    try {
      this.stderrStream = fs.createWriteStream(stderrLogPath, { flags: "a" });
      this.stderrStream.write(`\n----- spawn ${new Date().toISOString()} pid=${this.proc.pid} cwd=${opts.cwd} args=${JSON.stringify(args)} -----\n`);
      log(`[rpc spawn] tag=${this.tag} stderr-log=${stderrLogPath}`);
    } catch (e) {
      logErr(`[pi:${this.tag}] stderr log open failed`, e);
    }

    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (s) => {
      logErr(`[pi:${this.tag}] ${s.trimEnd()}`);
      try { this.stderrStream?.write(s); } catch {}
    });
    this.proc.on("exit", (code, signal) => {
      log(`[rpc exit] tag=${this.tag} code=${code} signal=${signal} pending=${this.pending.size}`);
      this.closed = true;
      try { this.stderrStream?.end(); } catch {}
      // Reject any pending sends so callers unblock immediately on crash.
      for (const [id, cb] of this.pending) {
        try { cb({ id, type: "response", success: false, error: `pi exited code=${code} signal=${signal}` }); } catch {}
      }
      this.pending.clear();
      this.emit("exit", { code, signal });
    });
    this.proc.on("error", (err) => {
      logErr(`[rpc proc error] tag=${this.tag}`, err);
      this.closed = true;
      try { this.stderrStream?.end(); } catch {}
      this.emit("exit", { code: null, signal: null, err });
    });
  }

  private handleStdout(chunk: string) {
    this.stdoutBuf += chunk;
    let idx: number;
    while ((idx = this.stdoutBuf.indexOf("\n")) >= 0) {
      let line = this.stdoutBuf.slice(0, idx);
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        logErr("rpc parse error:", e, line.slice(0, 200));
        continue;
      }
      if (msg.type === "response" && typeof msg.id === "string") {
        const cb = this.pending.get(msg.id);
        if (cb) {
          this.pending.delete(msg.id);
          cb(msg);
        }
      } else if (msg.type === "response") {
        // fire-and-forget response; ignore
      } else {
        this.emit("event", msg);
      }
    }
  }

  /** Send a command, await the response. */
  send(cmd: Record<string, unknown>, timeoutMs = 30_000): Promise<any> {
    if (this.closed) return Promise.reject(new Error("rpc closed"));
    const id = `r${this.nextId++}`;
    const payload = JSON.stringify({ id, ...cmd }) + "\n";
    const t0 = Date.now();
    log(`[rpc send] tag=${this.tag} id=${id} type=${cmd.type} timeoutMs=${timeoutMs}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        logErr(`[rpc timeout] tag=${this.tag} id=${id} type=${cmd.type} elapsed=${Date.now() - t0}ms`);
        reject(new Error(`rpc timeout: ${cmd.type}`));
      }, timeoutMs);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        log(`[rpc resp] tag=${this.tag} id=${id} type=${cmd.type} ok=${!!resp?.success} elapsed=${Date.now() - t0}ms${resp?.error ? ` err=${resp.error}` : ""}`);
        resolve(resp);
      });
      this.proc.stdin.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
          logErr(`[rpc write err] tag=${this.tag} id=${id} type=${cmd.type}`, err);
          reject(err);
        }
      });
    });
  }

  /** Send without waiting for a response (e.g., extension_ui_response). */
  sendRaw(obj: Record<string, unknown>) {
    if (this.closed) return;
    this.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.proc.stdin.end();
      this.proc.kill();
    } catch {}
  }
}

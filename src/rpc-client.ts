import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { logErr } from "./util.ts";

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

  constructor(opts: {
    bin: string;
    cwd: string;
    sessionDir: string;
    sessionPath?: string; // existing session file path (resume)
    model?: string;
    thinking?: string;
  }) {
    super();
    const args = ["--mode", "rpc", "--session-dir", opts.sessionDir];
    if (opts.sessionPath) args.push("--session", opts.sessionPath);
    if (opts.model) args.push("--model", opts.model);
    if (opts.thinking) args.push("--thinking", opts.thinking);
    this.proc = spawn(opts.bin, args, {
      cwd: opts.cwd,
      env: { ...process.env, PI_OFFLINE: process.env.PI_OFFLINE ?? "" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.proc.stdout.setEncoding("utf8");
    this.proc.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    this.proc.stderr.setEncoding("utf8");
    this.proc.stderr.on("data", (s) => logErr(`[pi:${this.proc.pid}] ${s.trimEnd()}`));
    this.proc.on("exit", (code, signal) => {
      this.closed = true;
      this.emit("exit", { code, signal });
    });
    this.proc.on("error", (err) => {
      this.closed = true;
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
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`rpc timeout: ${cmd.type}`));
      }, timeoutMs);
      this.pending.set(id, (resp) => {
        clearTimeout(timer);
        resolve(resp);
      });
      this.proc.stdin.write(payload, (err) => {
        if (err) {
          clearTimeout(timer);
          this.pending.delete(id);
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

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

export interface Config {
  feishu: {
    appId: string;
    appSecret: string;
  };
  agent: {
    defaultModel?: string;
    defaultThinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
    verbose?: boolean;
    idleTimeoutMs?: number;
    piBin?: string;
    /** If true, respond to every thread reply in groups (no @bot needed). */
    respondToAllThreads?: boolean;
  };
}

export const ROOT = path.join(os.homedir(), ".pi-remote");
export const CONFIG_PATH = path.join(ROOT, "config.json");
export const LOG_DIR = path.join(ROOT, "logs");

export function loadConfig(): Config {
  if (!fs.existsSync(CONFIG_PATH)) {
    throw new Error(
      `Config not found at ${CONFIG_PATH}. Create it with feishu app credentials.`,
    );
  }
  const raw = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
  if (!raw.feishu?.appId || !raw.feishu?.appSecret) {
    throw new Error("config.feishu.appId / appSecret required");
  }
  raw.agent ??= {};
  raw.agent.idleTimeoutMs ??= 30 * 60 * 1000;
  raw.agent.piBin ??= "pi";
  return raw as Config;
}

export function ensureDirs() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });
}

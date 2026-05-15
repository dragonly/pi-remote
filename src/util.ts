import path from "node:path";
import fs from "node:fs";
import { ROOT } from "./config.ts";

/** Slugify a chat name for use as a directory: lowercase, ascii, dashes. */
export function slug(s: string | undefined, fallback: string): string {
  const base = (s ?? "").trim();
  if (!base) return fallback;
  const out = base
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return out || fallback;
}

/** Stable per-chat directory: ~/.pi-remote/<slug>-<chatId tail 6>/ */
export function chatDir(chatId: string, name: string | undefined): string {
  const tail = chatId.slice(-6);
  const dir = path.join(ROOT, `${slug(name, "chat")}-${tail}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.join(dir, ".pi-sessions"), { recursive: true });
  return dir;
}

export function log(...args: unknown[]) {
  // eslint-disable-next-line no-console
  console.log(new Date().toISOString(), ...args);
}

export function logErr(...args: unknown[]) {
  // eslint-disable-next-line no-console
  console.error(new Date().toISOString(), ...args);
}

export function truncate(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n…[truncated ${s.length - max} chars]`;
}

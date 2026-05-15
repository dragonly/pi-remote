import type { ChatRunner } from "./runner.ts";

const RESERVED = new Set([
  "/end",
  "/clear",
  "/stop",
  "/status",
  "/verbose",
  "/model",
  "/think",
  "/help",
]);

const THINK_MAP: Record<string, string> = {
  off: "off", no: "off", none: "off", "0": "off",
  min: "minimal", minimal: "minimal",
  l: "low", lo: "low", low: "low",
  m: "medium", med: "medium", medium: "medium",
  h: "high", hi: "high", high: "high",
  max: "xhigh", x: "xhigh", xhigh: "xhigh",
};

/**
 * Returns true if the message was handled as a bot/pi command.
 * Reserved commands handled here; other `/...` messages are passed to pi.
 */
export async function handleBotCommand(text: string, runner: ChatRunner): Promise<boolean> {
  if (!text.startsWith("/")) return false;
  const [head, ...rest] = text.split(/\s+/);
  const arg = rest.join(" ").trim();
  const cmd = head.toLowerCase();

  if (!RESERVED.has(cmd)) {
    // unknown /cmd → pass through to pi (skill / template / extension)
    try {
      await runner.passThrough(text);
    } catch (e: any) {
      await runner.sendText(`⚠️ pass-through failed: ${e?.message || e}`);
    }
    return true;
  }

  switch (cmd) {
    case "/help":
      await runner.sendText(
        [
          "🤖 pi-remote commands",
          "/status            current cwd / model / thinking",
          "/end               stop subprocess (resume on next message)",
          "/clear             stop + delete history",
          "/stop              cancel current run",
          "/model [query]     fuzzy-switch model",
          "/think [level]     off|low|medium|high|xhigh",
          "/verbose           toggle thinking display",
          "Any other /cmd is forwarded to pi (skills, templates).",
        ].join("\n"),
      );
      return true;

    case "/end":
      runner.endSoft();
      await runner.sendText("👋 ended. next message will resume history.");
      return true;

    case "/clear":
      runner.clearHard();
      await runner.sendText("🧹 cleared. next message starts fresh.");
      return true;

    case "/stop": {
      const stopped = await runner.stop();
      await runner.sendText(stopped ? "⏹ stop signaled" : "(nothing running)");
      return true;
    }

    case "/status": {
      try {
        const s = await runner.getStatus();
        const m = s.data?.model;
        const lines = [
          `cwd: ${s.cwd}`,
          `session: ${s.sessionPath || "(new)"}`,
          `model: ${m ? `${m.provider}/${m.id}` : "(none)"}`,
          `thinking: ${s.data?.thinkingLevel}`,
          `streaming: ${s.data?.isStreaming}`,
          `messages: ${s.data?.messageCount}`,
          `verbose: ${runner.getVerbose()}`,
        ];
        await runner.sendText(lines.join("\n"));
      } catch (e: any) {
        await runner.sendText(`⚠️ status failed: ${e?.message || e}`);
      }
      return true;
    }

    case "/verbose": {
      const next = !runner.getVerbose();
      runner.setVerbose(next);
      await runner.sendText(`verbose: ${next}`);
      return true;
    }

    case "/model": {
      if (!arg) {
        const s = await runner.getStatus().catch(() => null);
        const m = s?.data?.model;
        await runner.sendText(`current model: ${m ? `${m.provider}/${m.id}` : "(none)"}`);
        return true;
      }
      try {
        const r = await runner.setModelFuzzy(arg);
        if (r.status === "ok") await runner.sendText(`✅ model: ${r.name}`);
        else if (r.status === "many")
          await runner.sendText(
            "🤔 multiple matches:\n" +
              r.candidates.map((c) => `- ${c.provider}/${c.id}  (${c.name})`).join("\n"),
          );
        else
          await runner.sendText(
            "❌ no match. available:\n" +
              r.available.slice(0, 30).map((c) => `- ${c.provider}/${c.id}`).join("\n"),
          );
      } catch (e: any) {
        await runner.sendText(`⚠️ /model failed: ${e?.message || e}`);
      }
      return true;
    }

    case "/think": {
      if (!arg) {
        const s = await runner.getStatus().catch(() => null);
        await runner.sendText(`current thinking: ${s?.data?.thinkingLevel ?? "?"}`);
        return true;
      }
      const level = THINK_MAP[arg.toLowerCase()];
      if (!level) {
        await runner.sendText("levels: off / low / medium / high / xhigh");
        return true;
      }
      try {
        await runner.setThinking(level);
        await runner.sendText(`✅ thinking: ${level}`);
      } catch (e: any) {
        await runner.sendText(`⚠️ /think failed: ${e?.message || e}`);
      }
      return true;
    }
  }
  return false;
}

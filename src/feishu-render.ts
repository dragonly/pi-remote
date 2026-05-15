import path from "node:path";
import type { InteractiveCard, InteractiveCardElement } from "@larksuiteoapi/node-sdk";

type InteractiveCardHeaderTemplate =
  | "blue"
  | "wathet"
  | "turquoise"
  | "green"
  | "yellow"
  | "orange"
  | "red"
  | "carmine"
  | "violet"
  | "purple"
  | "indigo"
  | "grey";

/** Above this length, tool output is offloaded to an attached file. */
export const MAX_INLINE_OUTPUT = 3000;
/** Hard cap on bash command shown inline (we already truncate to 1000 in formatter). */
export const MAX_INLINE_ARGS = 2000;

const EXT_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  py: "python",
  rb: "ruby",
  go: "go",
  rs: "rust",
  java: "java",
  kt: "kotlin",
  swift: "swift",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  cs: "csharp",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  fish: "bash",
  md: "markdown",
  markdown: "markdown",
  json: "json",
  jsonc: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "toml",
  ini: "ini",
  html: "html",
  htm: "html",
  css: "css",
  scss: "scss",
  less: "less",
  sql: "sql",
  xml: "xml",
  proto: "protobuf",
  dockerfile: "dockerfile",
  tf: "hcl",
};

export function inferLangByPath(p: string | undefined): string {
  if (!p) return "text";
  const base = path.basename(p).toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const ext = path.extname(base).slice(1);
  return EXT_LANG[ext] ?? "text";
}

/** Language used to render the *args* preview of a tool call. */
export function inferArgsLang(name: string, args: any): string {
  if (name === "bash") return "bash";
  if (name === "write" && args?.path) return inferLangByPath(args.path);
  if (name === "edit") return "json";
  return "json";
}

/** Language used to render the *result* of a tool call. */
export function inferResultLang(name: string, args: any): string {
  if (name === "bash") return "text"; // shell output isn't bash code
  if (name === "read" && args?.path) return inferLangByPath(args.path);
  if (name === "write" || name === "edit") return "text";
  return "text";
}

/** Pretty-print a tool's args for inline display. */
export function formatArgsBlock(name: string, args: any): { lang: string; body: string } | null {
  if (name === "bash" && args?.command) {
    return { lang: "bash", body: String(args.command) };
  }
  if (name === "read" && args?.path) {
    const range = args.offset || args.limit ? ` (offset=${args.offset ?? 1}, limit=${args.limit ?? "∞"})` : "";
    return { lang: "text", body: `${args.path}${range}` };
  }
  if (name === "write" && args?.path) {
    const preview = typeof args.content === "string" ? args.content : "";
    return { lang: inferLangByPath(args.path), body: `// → ${args.path}\n${preview}` };
  }
  if (name === "edit" && args?.path) {
    const edits = Array.isArray(args.edits) ? args.edits : [];
    const summary = edits
      .map((ed: any, i: number) => {
        const o = String(ed?.oldText ?? "").split("\n").slice(0, 6).join("\n");
        const n = String(ed?.newText ?? "").split("\n").slice(0, 6).join("\n");
        return `# edit ${i + 1}\n- ${o.replace(/\n/g, "\n- ")}\n+ ${n.replace(/\n/g, "\n+ ")}`;
      })
      .join("\n");
    return { lang: "diff", body: `→ ${args.path}\n${summary}` };
  }
  // default: pretty JSON
  let body = "";
  try {
    body = JSON.stringify(args, null, 2);
  } catch {
    body = String(args);
  }
  return { lang: "json", body };
}

export type ToolStatus = "running" | "ok" | "error";

interface BuildToolCardOpts {
  name: string;
  argsLang: string;
  argsBody: string;
  status: ToolStatus;
  /** Result text (already truncated for display). May be empty while running. */
  resultLang?: string;
  resultBody?: string;
  /** If output was offloaded to a file, render a note for the user. */
  resultFileNote?: string;
  /** Total character count of original (untruncated) result, for display. */
  resultFullLen?: number;
}

export function buildToolCard(opts: BuildToolCardOpts): InteractiveCard {
  const headerEmoji = opts.status === "running" ? "🔧" : opts.status === "ok" ? "✅" : "❌";
  const headerTemplate: InteractiveCardHeaderTemplate =
    opts.status === "running" ? "blue" : opts.status === "ok" ? "green" : "red";
  const headerTitle = `${headerEmoji} ${opts.name}`;

  const elements: InteractiveCardElement[] = [];

  // args block
  elements.push({
    tag: "markdown",
    content: fenced(opts.argsLang, opts.argsBody, MAX_INLINE_ARGS),
  });

  if (opts.status !== "running") {
    elements.push({ tag: "hr" });
    if (opts.resultBody && opts.resultBody.length > 0) {
      elements.push({
        tag: "markdown",
        content: fenced(opts.resultLang ?? "text", opts.resultBody, MAX_INLINE_OUTPUT),
      });
    }
    if (opts.resultFileNote) {
      elements.push({
        tag: "note",
        elements: [{ tag: "plain_text", content: opts.resultFileNote }],
      });
    } else if (typeof opts.resultFullLen === "number" && opts.resultFullLen > 0) {
      elements.push({
        tag: "note",
        elements: [{ tag: "plain_text", content: `${opts.resultFullLen} chars` }],
      });
    }
  } else {
    elements.push({
      tag: "note",
      elements: [{ tag: "plain_text", content: "running…" }],
    });
  }

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      title: { tag: "plain_text", content: headerTitle },
      template: headerTemplate,
    },
    elements,
  };
}

export function buildErrorCard(message: string): InteractiveCard {
  return {
    config: { wide_screen_mode: true },
    header: {
      title: { tag: "plain_text", content: "⚠️ error" },
      template: "red",
    },
    elements: [
      {
        tag: "markdown",
        content: truncateForMd(message, 4000),
      },
    ],
  };
}

function fenced(lang: string, body: string, max: number): string {
  const safe = sanitizeFenceBody(body);
  const truncated = safe.length <= max ? safe : safe.slice(0, max) + `\n…[truncated ${safe.length - max} chars]`;
  return "```" + lang + "\n" + truncated + "\n```";
}

/** Avoid breaking a triple-backtick fence if the body itself contains ```. */
function sanitizeFenceBody(s: string): string {
  return s.replace(/```/g, "``\u200b`");
}

function truncateForMd(s: string, max: number): string {
  return s.length <= max ? s : s.slice(0, max) + `\n…[truncated ${s.length - max} chars]`;
}

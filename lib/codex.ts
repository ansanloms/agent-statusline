import { createInterface } from "node:readline";
import pkg from "../package.json" with { type: "json" };
import {
  formatBarLabel,
  formatCompact,
  formatDirectory,
  formatReset,
  usageLevel,
} from "./common.ts";

// Codex CLI 0.180.0 の create-statusline/references/statusline.d.ts から使用する項目だけを抜粋。
interface Limit {
  window_minutes: number | null;
  used_percent: number;
  resets_at: number | null;
}

interface State {
  thread?: {
    id?: string;
    model?: { display_name?: string };
    workspace?: { cwd?: string };
    usage?: {
      context?: { used_tokens?: number; used_percentage?: number };
      cost?: { total_cost_usd?: number };
    };
  };
  account?: {
    rate_limits?: {
      limit_id: string;
      primary_limit?: Limit | null;
      secondary_limit?: Limit | null;
    }[];
  };
}

const text = (value: string, color = "primary") => ({
  type: "text",
  props: { color, preserveWhitespace: true },
  children: [value],
});

const bar = (name: string, percent: number, detail?: string, low = "green") => {
  const pct = Math.floor(percent);
  const filled = Math.min(10, Math.max(0, Math.floor(pct / 10)));
  const color = { low, mid: "yellow", high: "red" }[usageLevel(pct)];
  return text(
    "█".repeat(filled) +
      "░".repeat(10 - filled) +
      formatBarLabel(name, pct, detail),
    color,
  );
};

const render = async ({ thread, account }: State) => {
  const rows = [];
  const header = [];
  const model = thread?.model?.display_name;
  const cwd = thread?.workspace?.cwd;
  const cost = thread?.usage?.cost?.total_cost_usd;
  if (model) {
    header.push(`󰚩  ${model}`);
  }
  if (cwd) {
    header.push(await formatDirectory(cwd).catch(() => cwd));
  }
  if (typeof cost === "number") {
    header.push(`~$${cost.toLocaleString()}`);
  }
  if (header.length) {
    rows.push(text(header.join(" | ")));
  }

  const context = thread?.usage?.context;
  const tokens = context?.used_tokens;
  const detail =
    typeof tokens === "number" ? `${formatCompact(tokens)} tokens` : undefined;
  if (typeof context?.used_percentage === "number") {
    rows.push(bar("Token", context.used_percentage, detail));
  } else if (detail) {
    rows.push(text(detail));
  }

  const limits = account?.rate_limits;
  const limit =
    limits?.find((l) => l.limit_id === "codex") ??
    (limits?.length === 1 ? limits[0] : undefined);
  const windows = [limit?.primary_limit, limit?.secondary_limit];
  for (const [minutes, label, color] of [
    [300, "5h", "blue"],
    [10080, "7d", "magenta"],
  ] as const) {
    const window = windows.find((w) => w?.window_minutes === minutes);
    if (typeof window?.used_percent !== "number") {
      continue;
    }
    const reset =
      window.resets_at == null
        ? undefined
        : `~${formatReset(window.resets_at)}`;
    rows.push(bar(`Limit ${label}`, window.used_percent, reset, color));
  }
  if (thread?.id) {
    rows.push(text(thread.id));
  }
  return rows.length
    ? { type: "col", props: { gap: 0 }, children: rows }
    : null;
};

const uri = "ui://agent-statusline/footer";
const resource = { name: "footer", uri, mimeType: "application/json" };
const tool = {
  name: "statusline",
  title: pkg.name,
  description: "Show the current Codex status line.",
  inputSchema: { type: "object", properties: {} },
  _meta: {
    "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: uri }] },
  },
};

interface Params {
  name?: string;
  uri?: string;
  _meta?: { "com.openai/codex-statusline-state"?: State };
}

const respond = async (method: string, params: Params) => {
  switch (method) {
    case "initialize":
      return {
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {}, resources: {} },
          serverInfo: { name: pkg.name, version: pkg.version },
        },
      };
    case "ping":
      return { result: {} };
    case "tools/list":
      return { result: { tools: [tool] } };
    case "tools/call":
      if (params.name !== tool.name) {
        break;
      }
      return {
        result: {
          content: [
            { type: "text", text: `The statusline resource is ${uri}.` },
          ],
        },
      };
    case "resources/list":
      return { result: { resources: [resource] } };
    case "resources/templates/list":
      return { result: { resourceTemplates: [] } };
    case "resources/read": {
      if (params.uri !== uri) {
        break;
      }
      const state = params._meta?.["com.openai/codex-statusline-state"] ?? {};
      const tree = await render(state);
      return {
        result: {
          contents: [
            { uri, mimeType: resource.mimeType, text: JSON.stringify(tree) },
          ],
        },
      };
    }
    default:
      return { error: { code: -32601, message: "Method not found" } };
  }
  return { error: { code: -32602, message: "Invalid parameters" } };
};

export const runCodex = async () => {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of lines) {
    const reply = { jsonrpc: "2.0", id: null as string | number | null };
    try {
      const request = JSON.parse(line);
      if (typeof request?.method !== "string") {
        console.log(
          JSON.stringify({
            ...reply,
            error: { code: -32600, message: "Invalid request" },
          }),
        );
        continue;
      }
      if (!("id" in request)) {
        continue;
      }
      reply.id = request.id;
      const response = await respond(request.method, request.params ?? {});
      console.log(JSON.stringify({ ...reply, ...response }));
    } catch (error) {
      const parse = error instanceof SyntaxError;
      console.log(
        JSON.stringify({
          ...reply,
          error: parse
            ? { code: -32700, message: "Parse error" }
            : { code: -32602, message: "Invalid parameters" },
        }),
      );
    }
  }
};

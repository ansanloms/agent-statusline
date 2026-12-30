import { expect, test } from "bun:test";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";

test("codex: 接続を維持したまま表示中のスレッドに切り替える", async () => {
  const child = Bun.spawn([process.execPath, "statusline.ts", "codex"], {
    env: { ...process.env, TZ: "UTC" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  const lines = createInterface({ input: Readable.fromWeb(child.stdout) });
  const replies = lines[Symbol.asyncIterator]();
  let id = 0;
  const request = async (method: string, params = {}) => {
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n",
    );
    await child.stdin.flush();
    const line = await replies.next();
    if (line.done) {
      throw new Error("Unexpected EOF");
    }
    const reply = JSON.parse(line.value);
    expect(reply.id).toBe(id);
    return reply.result;
  };
  try {
    const init = await request("initialize");
    expect(init.capabilities).toEqual({ tools: {}, resources: {} });
    child.stdin.write(
      '{"jsonrpc":"2.0","method":"notifications/initialized"}\n',
    );
    const { tools } = await request("tools/list");
    const [entry] = tools[0]._meta["openai/ui"].entrypoints;
    expect(entry.type).toBe("statusline");
    const read = async (state: unknown) => {
      const { contents } = await request("resources/read", {
        uri: entry.resourceUri,
        _meta: { "com.openai/codex-statusline-state": state },
      });
      expect(contents[0].mimeType).toBe("application/json");
      return JSON.parse(contents[0].text);
    };
    const tree = await read({
      thread: {
        id: "first",
        model: { display_name: "GPT" },
        workspace: { cwd: import.meta.dir },
        usage: {
          cost: { total_cost_usd: 1 },
          context: { used_percentage: 70, used_tokens: 1500 },
        },
      },
      account: {
        rate_limits: [
          {
            limit_id: "codex",
            primary_limit: {
              window_minutes: 10080,
              used_percent: 105,
              resets_at: null,
            },
            secondary_limit: {
              window_minutes: 300,
              used_percent: 25,
              resets_at: 3600,
            },
          },
        ],
      },
    });
    expect(tree.type).toBe("col");
    const [header, context, five, seven, thread] = tree.children;
    expect(header.children[0]).toContain("GPT | lib | ~$1");
    expect(context.children[0]).toContain("70% (1.5K tokens)");
    expect(context.props.color).toBe("yellow");
    expect(five.children[0]).toContain("Limit 5h :  25% (~01/01 01:00)");
    expect(seven.children[0].trimEnd()).toBe("██████████ Limit 7d : 105%");
    expect(seven.props.color).toBe("red");
    expect(thread.children).toEqual(["first"]);
    const next = await read({ thread: { id: "second" } });
    expect(next.children).toHaveLength(1);
    expect(next.children[0].children).toEqual(["second"]);
    expect(await read({})).toBeNull();
    await child.stdin.end();
    expect(await child.exited).toBe(0);
    expect(await child.stderr.text()).toBe("");
  } finally {
    lines.close();
    child.kill();
  }
});

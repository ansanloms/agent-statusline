import { expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { stripAnsiCode } from "@std/fmt/colors";
import { CACHE_TTL_MS } from "./claude-usage.ts";
import { loadFixtures } from "./fixtures.ts";

// エントリポイント (statusline.ts) を実際に spawn して疎通させる統合テスト。
// mockInput は移植元の statusline.test.ts (手動スモークスクリプト) を流用する。

const entryPath = fileURLToPath(new URL("../statusline.ts", import.meta.url));

const basicInput = (await loadFixtures("claude")).find(
  (fixture) => fixture.name === "basic",
)!.input;

/** 実環境のキャッシュを読まず、実物の claude も起動しない env。 */
const isolatedEnv = (dir: string) => ({
  ...process.env,
  XDG_CACHE_HOME: dir,
  AGENT_STATUSLINE_CLAUDE: path.join(dir, "claude"),
});

const cachePath = (dir: string, name: string) =>
  path.join(dir, "agent-statusline", name);

const markAttempt = async (dir: string, time: number) => {
  const attempt = cachePath(dir, "claude-usage.attempt");
  await mkdir(path.dirname(attempt), { recursive: true });
  await writeFile(attempt, "");
  await utimes(attempt, new Date(time), new Date(time));
};

const writeCache = async (
  dir: string,
  fetchedAt: number,
  limits: unknown[],
) => {
  const cache = cachePath(dir, "claude-usage.json");
  await mkdir(path.dirname(cache), { recursive: true });
  await writeFile(cache, JSON.stringify({ fetched_at: fetchedAt, limits }));
};

const scopedLimit = (
  name: unknown,
  resetsAt: unknown = "2999-01-05T01:00:00+00:00",
) => ({
  kind: "weekly_scoped",
  percent: 7.9,
  resets_at: resetsAt,
  scope: { model: { display_name: name } },
});

const render = async (dir: string) => {
  const child = Bun.spawn([process.execPath, entryPath, "claude"], {
    env: { ...isolatedEnv(dir), TZ: "Asia/Tokyo", COLUMNS: "100" },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  child.stdin.write(basicInput);
  await child.stdin.end();

  const [code, stdout] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  expect(code).toBe(0);
  return stripAnsiCode(stdout).trimEnd().split("\n");
};

const withTmpDir = async (run: (dir: string) => Promise<void>) => {
  const dir = await mkdtemp(path.join(tmpdir(), "agent-statusline-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
};

test("claude: statusline を stdout に出力する", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "agent-statusline-"));
  try {
    const mockInput = {
      hook_event_name: "Status",
      session_id: "test-session-123",
      transcript_path: "/tmp/test-transcript",
      cwd: tmpDir,
      model: {
        id: "claude-sonnet-4-6",
        display_name: "Sonnet",
      },
      workspace: {
        current_dir: tmpDir,
        project_dir: tmpDir,
      },
      version: "1.0.0",
      output_style: {
        name: "default",
      },
      cost: {
        total_cost_usd: 0.0123,
        total_duration_ms: 45000,
        total_api_duration_ms: 2300,
        total_lines_added: 10,
        total_lines_removed: 3,
      },
      rate_limits: {
        five_hour: {
          used_percentage: 23.5,
          resets_at: 1738425600,
        },
        seven_day: {
          used_percentage: 41.2,
          resets_at: 1738857600,
        },
      },
      context_window: {
        total_input_tokens: 15000,
        total_output_tokens: 4000,
        context_window_size: 200000,
        used_percentage: 8,
        remaining_percentage: 92,
        current_usage: {
          input_tokens: 8500,
          output_tokens: 1200,
          cache_creation_input_tokens: 5000,
          cache_read_input_tokens: 2000,
        },
      },
    };

    await markAttempt(tmpDir, Date.now());
    const child = Bun.spawn([process.execPath, entryPath, "claude"], {
      env: isolatedEnv(tmpDir),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    child.stdin.write(JSON.stringify(mockInput));
    await child.stdin.end();

    const [code, rawOut, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    // ANSI エスケープが単語の途中(色境界)に挟まることがあるため、
    // 文字列比較は stripAnsiCode 後に行う。
    const out = stripAnsiCode(rawOut);

    if (code !== 0) {
      console.error(stderr);
    }
    expect(code).toBe(0);
    expect(out.includes("Sonnet")).toBe(true);
    expect(out.includes("test-session-123")).toBe(true);
    expect(out.includes("Token")).toBe(true);
    expect(out.includes("Limit 5h")).toBe(true);
    expect(out.includes("Limit 7d")).toBe(true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("claude: five_hour が無い rate_limits では Limit 5h を出さず Limit 7d を出す", async () => {
  const tmpDir = await mkdtemp(path.join(tmpdir(), "agent-statusline-"));
  try {
    const mockInput = {
      hook_event_name: "Status",
      session_id: "test-session-no-five-hour",
      transcript_path: "/tmp/test-transcript",
      cwd: tmpDir,
      model: {
        id: "claude-sonnet-4-6",
        display_name: "Sonnet",
      },
      workspace: {
        current_dir: tmpDir,
        project_dir: tmpDir,
      },
      version: "1.0.0",
      output_style: {
        name: "default",
      },
      cost: {
        total_cost_usd: 0.0123,
        total_duration_ms: 45000,
        total_api_duration_ms: 2300,
        total_lines_added: 10,
        total_lines_removed: 3,
      },
      rate_limits: {
        seven_day: {
          used_percentage: 41.2,
          resets_at: 1738857600,
        },
      },
      context_window: {
        total_input_tokens: 15000,
        total_output_tokens: 4000,
        context_window_size: 200000,
        used_percentage: 8,
        remaining_percentage: 92,
        current_usage: {
          input_tokens: 8500,
          output_tokens: 1200,
          cache_creation_input_tokens: 5000,
          cache_read_input_tokens: 2000,
        },
      },
    };

    await markAttempt(tmpDir, Date.now());
    const child = Bun.spawn([process.execPath, entryPath, "claude"], {
      env: isolatedEnv(tmpDir),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    child.stdin.write(JSON.stringify(mockInput));
    await child.stdin.end();

    const [code, rawOut, stderr] = await Promise.all([
      child.exited,
      child.stdout.text(),
      child.stderr.text(),
    ]);
    const out = stripAnsiCode(rawOut);

    if (code !== 0) {
      console.error(stderr);
    }
    expect(code).toBe(0);
    expect(out.includes("Limit 7d")).toBe(true);
    expect(out.includes("Limit 5h")).toBe(false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("claude: キャッシュのモデル別週次 limit を Limit 7d の後に出す", () =>
  withTmpDir(async (dir) => {
    await markAttempt(dir, Date.now());
    await writeCache(dir, Date.now(), [
      scopedLimit("Fable"),
      { ...scopedLimit("Other"), kind: "session" },
      { kind: "weekly_scoped", percent: 1, scope: null },
      scopedLimit(1),
      scopedLimit("Null", null),
      scopedLimit("Broken", "soon"),
    ]);

    const lines = await render(dir);

    expect(lines.slice(3).map((line) => line.trim())).toEqual([
      expect.stringMatching(/^Limit 7d :/),
      "Fable 7d :   7% (~01/05 10:00)",
      "Null 7d  :   7%",
      "Broken 7d :   7%",
      "session-basic",
    ]);
  }));

test.each([
  ["15 分より古いキャッシュ", CACHE_TTL_MS + 60_000, scopedLimit("Fable")],
  [
    "resets_at が過去の枠",
    0,
    scopedLimit("Fable", "2000-01-01T00:00:00+00:00"),
  ],
])("claude: %s は出さない", (_, age, limit) =>
  withTmpDir(async (dir) => {
    await markAttempt(dir, Date.now());
    await writeCache(dir, Date.now() - age, [limit]);

    const lines = await render(dir);

    expect(lines.some((line) => line.includes("Fable"))).toBe(false);
  }),
);

test.each([
  [150, "100%"],
  [-5, "0%"],
])("claude: percent %d は %s に収めて出す", (percent, expected) =>
  withTmpDir(async (dir) => {
    await markAttempt(dir, Date.now());
    await writeCache(dir, Date.now(), [{ ...scopedLimit("Fable"), percent }]);

    const lines = await render(dir);

    const limit7d = lines.find((line) => line.includes("Limit 7d"))!;
    const fable = lines.find((line) => line.includes("Fable"))!;
    expect(fable).toContain(` ${expected} `);
    expect(fable).toHaveLength(limit7d.length);
  }),
);

const writeFakeClaude = async (dir: string) => {
  const claude = path.join(dir, "claude");
  const report = JSON.stringify({
    usage_report: { rate_limits: { limits: [scopedLimit("Fable")] } },
  });
  await writeFile(claude, `#!/bin/sh\necho '${report}'\n`);
  await chmod(claude, 0o755);
};

test(
  "claude: キャッシュが無ければバックグラウンドで更新する",
  () =>
    withTmpDir(async (dir) => {
      await writeFakeClaude(dir);

      const first = await render(dir);
      expect(first.some((line) => line.includes("Fable"))).toBe(false);

      // rename で置き換わるので、現れた時点で書き終わっている。
      const cache = Bun.file(cachePath(dir, "claude-usage.json"));
      const deadline = Date.now() + 10_000;
      while (!(await cache.exists()) && Date.now() < deadline) {
        await Bun.sleep(50);
      }

      const second = await render(dir);
      expect(second.some((line) => line.includes("Fable 7d"))).toBe(true);
    }),
  15_000,
);

test("claude: 更新を試みてから 5 分以内は更新しない", () =>
  withTmpDir(async (dir) => {
    await writeFakeClaude(dir);
    await markAttempt(dir, Date.now() - 60_000);
    const attempt = cachePath(dir, "claude-usage.attempt");
    const before = (await stat(attempt)).mtimeMs;

    await render(dir);

    // 起動する場合は、描画の終了前に mtime が更新される。
    expect((await stat(attempt)).mtimeMs).toBe(before);
    await expect(
      readFile(cachePath(dir, "claude-usage.json")),
    ).rejects.toThrow();
  }));

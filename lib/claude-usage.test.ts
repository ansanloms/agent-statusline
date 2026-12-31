import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  CACHE_TTL_MS,
  fetchClaudeUsage,
  getUsageCachePaths,
  markRefreshAttempt,
  parseUsageReport,
  readClaudeUsageCache,
  REFRESH_INTERVAL_MS,
  shouldRefresh,
} from "./claude-usage.ts";

const entryPath = fileURLToPath(new URL("../statusline.ts", import.meta.url));

const limits = [
  {
    kind: "weekly_scoped",
    group: "weekly",
    percent: 7,
    resets_at: "2027-01-01T01:00:00+00:00",
    scope: { model: { display_name: "Fable" }, surface: null },
    severity: "normal",
    is_active: false,
  },
];

const report = [
  JSON.stringify({ type: "system" }),
  JSON.stringify({
    type: "assistant",
    usage_report: { rate_limits: { limits } },
  }),
  JSON.stringify({ type: "result" }),
].join("\n");

const originalCacheHome = process.env.XDG_CACHE_HOME;
const originalClaude = process.env.AGENT_STATUSLINE_CLAUDE;
let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(tmpdir(), "agent-statusline-"));
  process.env.XDG_CACHE_HOME = tmpDir;
});

afterEach(async () => {
  if (originalCacheHome === undefined) {
    delete process.env.XDG_CACHE_HOME;
  } else {
    process.env.XDG_CACHE_HOME = originalCacheHome;
  }
  if (originalClaude === undefined) {
    delete process.env.AGENT_STATUSLINE_CLAUDE;
  } else {
    process.env.AGENT_STATUSLINE_CLAUDE = originalClaude;
  }
  await rm(tmpDir, { recursive: true, force: true });
});

const writeCache = async (content: string) => {
  const { dir, cache } = getUsageCachePaths();
  await mkdir(dir, { recursive: true });
  await writeFile(cache, content);
};

const writeFakeClaude = async (script: string) => {
  const claude = path.join(tmpDir, "claude");
  await writeFile(claude, `#!/bin/sh\n${script}\n`);
  await chmod(claude, 0o755);
  return claude;
};

const runUsageCommand = async (script: string) => {
  const claude = await writeFakeClaude(script);

  const child = Bun.spawn([process.execPath, entryPath, "claude-usage"], {
    env: {
      ...process.env,
      XDG_CACHE_HOME: tmpDir,
      AGENT_STATUSLINE_CLAUDE: claude,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  return { code, stdout, stderr };
};

const printReport = `cat <<'EOF'\n${report}\nEOF`;

test("parseUsageReport: usage_report の limits を返す", () => {
  expect(parseUsageReport(report)).toEqual(limits);
});

test("parseUsageReport: usage_report が無ければ undefined", () => {
  expect(parseUsageReport('{"type":"system"}\nnull\n')).toBeUndefined();
});

test("parseUsageReport: JSON でない行を読み飛ばす", () => {
  expect(parseUsageReport(`warning: x\n{"broken\n${report}`)).toEqual(limits);
});

test("claude-usage: 成功するとキャッシュを書く", async () => {
  const { code, stdout } = await runUsageCommand(printReport);

  expect(code).toBe(0);
  expect(stdout).toBe("");
  const { dir, cache } = getUsageCachePaths();
  const written = JSON.parse(await readFile(cache, "utf8"));
  expect(written.limits).toEqual(limits);
  expect(typeof written.fetched_at).toBe("number");
  expect(await readdir(dir)).toEqual(["claude-usage.json"]);
});

test.each([
  ["claude が終了コード 1", `${printReport}\nexit 1`],
  ["usage_report が無い", `echo '{"type":"system"}'`],
])("claude-usage: %s ならキャッシュを変えない", async (_, script) => {
  await writeCache("previous");

  const { code, stdout, stderr } = await runUsageCommand(script);

  expect(code).toBe(1);
  expect(stdout).toBe("");
  expect(stderr).not.toBe("");
  expect(await readFile(getUsageCachePaths().cache, "utf8")).toBe("previous");
});

test("fetchClaudeUsage: timeout したらキャッシュを変えずに終わる", async () => {
  await writeCache("previous");
  // SIGTERM を無視し、stdout を継承した孫プロセスを残す claude。
  process.env.AGENT_STATUSLINE_CLAUDE = await writeFakeClaude(
    `trap '' TERM\n${printReport}\nsleep 4 2>/dev/null &\nwait`,
  );

  const startedAt = Date.now();
  await expect(fetchClaudeUsage(500)).rejects.toThrow("claude exited");

  expect(Date.now() - startedAt).toBeLessThan(3000);
  const { dir, cache } = getUsageCachePaths();
  expect(await readFile(cache, "utf8")).toBe("previous");
  expect(await readdir(dir)).toEqual(["claude-usage.json"]);
});

test("fetchClaudeUsage: 残っていた stdout のファイルは読まない", async () => {
  await writeCache("previous");
  const { dir, cache } = getUsageCachePaths();
  // 偽の claude の出力で上書きされる先頭より後ろに、古い行を置く。
  await writeFile(
    `${cache}.${process.pid}.stdout`,
    `${"x".repeat(100)}\n${report}\n`,
  );
  process.env.AGENT_STATUSLINE_CLAUDE = await writeFakeClaude(
    `echo '{"type":"system"}'`,
  );

  await expect(fetchClaudeUsage()).rejects.toThrow("usage_report not found");

  expect(await readFile(cache, "utf8")).toBe("previous");
  expect(await readdir(dir)).toEqual(["claude-usage.json"]);
});

test("readClaudeUsageCache: 有効期間内なら limits を返す", async () => {
  const now = Date.now();
  await writeCache(JSON.stringify({ fetched_at: now - CACHE_TTL_MS, limits }));

  expect(await readClaudeUsageCache(now)).toEqual(limits);
});

test("readClaudeUsageCache: 有効期間を過ぎていれば undefined", async () => {
  const now = Date.now();
  await writeCache(
    JSON.stringify({ fetched_at: now - CACHE_TTL_MS - 1, limits }),
  );

  expect(await readClaudeUsageCache(now)).toBeUndefined();
});

test("readClaudeUsageCache: fetched_at が未来なら undefined", async () => {
  const now = Date.now();
  await writeCache(JSON.stringify({ fetched_at: now + 1, limits }));

  expect(await readClaudeUsageCache(now)).toBeUndefined();
});

test.each([
  ["null の要素", [null], []],
  ["percent の無い要素", [{ kind: "weekly_scoped" }], []],
  [
    "壊れた要素との混在",
    [null, ...limits, { kind: "weekly_scoped" }, { percent: 1 }],
    limits,
  ],
])("readClaudeUsageCache: %s は捨てる", async (_, stored, expected) => {
  const now = Date.now();
  await writeCache(JSON.stringify({ fetched_at: now, limits: stored }));

  expect(await readClaudeUsageCache(now)).toEqual(expected);
});

test.each(["{broken", "null", "{}"])(
  "readClaudeUsageCache: %s なら undefined",
  async (content) => {
    await writeCache(content);

    expect(await readClaudeUsageCache(Date.now())).toBeUndefined();
  },
);

test("readClaudeUsageCache: ファイルが無ければ undefined", async () => {
  expect(await readClaudeUsageCache(Date.now())).toBeUndefined();
});

test("shouldRefresh: attempt が無ければ true", async () => {
  expect(await shouldRefresh(Date.now())).toBe(true);
});

test("shouldRefresh: 更新間隔が過ぎるまで false", async () => {
  const now = 1_800_000_000_000;
  await markRefreshAttempt(now);

  expect(await shouldRefresh(now + REFRESH_INTERVAL_MS)).toBe(false);
  expect(await shouldRefresh(now + REFRESH_INTERVAL_MS + 1)).toBe(true);
});

test("shouldRefresh: attempt が未来なら true", async () => {
  const now = 1_800_000_000_000;
  await markRefreshAttempt(now);

  expect(await shouldRefresh(now - 1)).toBe(true);
});

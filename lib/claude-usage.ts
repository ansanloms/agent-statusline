import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import * as path from "node:path";

/** キャッシュの有効期間。 */
export const CACHE_TTL_MS = 15 * 60 * 1000;

/** 更新を試みる間隔。取得に失敗した場合もこの間隔は空ける。 */
export const REFRESH_INTERVAL_MS = 5 * 60 * 1000;

/**
 * `usage_report.rate_limits.limits` の要素。
 * `usage_report` は experimental のため形が変わりうる。検証していない
 * フィールドは、呼び出し側で絞り込んでから使う。
 */
export interface UsageLimit {
  kind: string;
  percent: number;
  resets_at?: unknown;
  scope?: unknown;
}

export interface UsageCache {
  /** 取得した時刻 (epoch ミリ秒)。 */
  fetched_at: number;
  limits: UsageLimit[];
}

export const getUsageCachePaths = () => {
  const dir = path.join(
    process.env.XDG_CACHE_HOME || path.join(homedir(), ".cache"),
    "agent-statusline",
  );
  return {
    dir,
    cache: path.join(dir, "claude-usage.json"),
    attempt: path.join(dir, "claude-usage.attempt"),
  };
};

export const parseUsageReport = (stdout: string): UsageLimit[] | undefined => {
  for (const line of stdout.split("\n")) {
    try {
      const limits = JSON.parse(line)?.usage_report?.rate_limits?.limits;
      if (Array.isArray(limits)) {
        return limits;
      }
    } catch {
      continue;
    }
  }
  return undefined;
};

export const fetchClaudeUsage = async (timeout = 30_000): Promise<void> => {
  const { dir, cache } = getUsageCachePaths();
  await mkdir(dir, { recursive: true });

  // --setting-sources と --strict-mcp-config はユーザの hooks と MCP サーバーを
  // 読ませないため。--bare は OAuth 認証を読まず usage_report が付かない。
  // pipe で読むと、claude の子孫プロセスが stdout を継承して残った場合に
  // timeout を過ぎても読み取りが終わらないため、ファイルに書かせる。
  const output = `${cache}.${process.pid}.stdout`;
  let stdout: string;
  // Bun.file への出力は既存の内容を truncate しないため、kill された実行が
  // 同じ pid で残したファイルがあると古い usage_report を読んでしまう。
  await rm(output, { force: true });
  try {
    const child = Bun.spawn(
      [
        process.env.AGENT_STATUSLINE_CLAUDE || "claude",
        "-p",
        "/usage",
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
        "--setting-sources",
        "",
        "--strict-mcp-config",
      ],
      {
        cwd: dir,
        stdin: "ignore",
        stdout: Bun.file(output),
        stderr: "inherit",
        timeout,
        killSignal: "SIGKILL",
      },
    );

    const code = await child.exited;
    if (code !== 0) {
      throw new Error(`claude exited with code ${code}`);
    }
    stdout = await readFile(output, "utf8");
  } finally {
    await rm(output, { force: true });
  }

  const limits = parseUsageReport(stdout);
  if (limits === undefined) {
    throw new Error("usage_report not found in claude output");
  }

  // 描画が書きかけのファイルを読まないよう、rename で置き換える。
  const tmp = `${cache}.${process.pid}.tmp`;
  try {
    await writeFile(
      tmp,
      JSON.stringify({ fetched_at: Date.now(), limits } satisfies UsageCache),
    );
    await rename(tmp, cache);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
};

const isUsageLimit = (value: unknown): value is UsageLimit =>
  typeof value === "object" &&
  value !== null &&
  "kind" in value &&
  typeof value.kind === "string" &&
  "percent" in value &&
  Number.isFinite(value.percent);

export const readClaudeUsageCache = async (
  now: number,
): Promise<UsageLimit[] | undefined> => {
  try {
    const { fetched_at, limits } = JSON.parse(
      await readFile(getUsageCachePaths().cache, "utf8"),
    ) as Partial<UsageCache>;
    if (
      typeof fetched_at !== "number" ||
      !Array.isArray(limits) ||
      // 未来の時刻は時計の補正で生じうる。有効扱いすると古い値が残り続ける。
      fetched_at > now ||
      now - fetched_at > CACHE_TTL_MS
    ) {
      return undefined;
    }
    return limits.filter(isUsageLimit);
  } catch {
    return undefined;
  }
};

export const shouldRefresh = async (now: number): Promise<boolean> => {
  try {
    const { mtimeMs } = await stat(getUsageCachePaths().attempt);
    return mtimeMs > now || now - mtimeMs > REFRESH_INTERVAL_MS;
  } catch {
    return true;
  }
};

export const markRefreshAttempt = async (now: number): Promise<void> => {
  const { dir, attempt } = getUsageCachePaths();
  await mkdir(dir, { recursive: true });
  await writeFile(attempt, "");
  await utimes(attempt, new Date(now), new Date(now));
};

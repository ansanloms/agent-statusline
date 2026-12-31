import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFixtures } from "./fixtures.ts";

const entryPath = fileURLToPath(new URL("../statusline.ts", import.meta.url));

let cacheHome: string;

beforeAll(async () => {
  cacheHome = await mkdtemp(path.join(tmpdir(), "agent-statusline-"));
  // 更新の試行済みにして、テストの後に残る子プロセスを起動させない。
  await mkdir(path.join(cacheHome, "agent-statusline"));
  await writeFile(
    path.join(cacheHome, "agent-statusline", "claude-usage.attempt"),
    "",
  );
});

afterAll(async () => {
  await rm(cacheHome, { recursive: true, force: true });
});

/**
 * fixture の入力を実際にエントリポイント経由で描画し、stdout の生文字列
 * (ANSI エスケープ込み) を返す。
 *
 * env は親から引き継がず、必要なものだけを明示的に渡す。NO_COLOR 等の
 * 実行環境依存の値がスナップショットへ混入しないようにするため。
 * TZ を固定するのは claude の rate limit 表示が toLocaleString でローカル
 * タイムゾーン依存になるため。
 */
const render = async (input: string): Promise<string> => {
  const child = Bun.spawn([process.execPath, entryPath, "claude"], {
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TZ: "Asia/Tokyo",
      COLUMNS: "100",
      // 実環境のキャッシュを読まず、実物の claude も起動しないようにする。
      XDG_CACHE_HOME: cacheHome,
      AGENT_STATUSLINE_CLAUDE: path.join(cacheHome, "no-claude"),
    },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  child.stdin.write(input);
  await child.stdin.end();

  const [code, stdout, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  if (code !== 0) {
    console.error(stderr);
  }
  expect(code).toBe(0);

  return stdout;
};

const fixtures = await loadFixtures("claude");

describe("claude", () => {
  for (const fixture of fixtures) {
    test(fixture.name, async () => {
      const stdout = await render(fixture.input);
      expect(stdout).toMatchSnapshot();
    });
  }
});

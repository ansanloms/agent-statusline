/**
 * Storybook 相当のプレビュースクリプト。
 * fixtures/claude/*.json と fixtures/codex/*.json をすべてエントリポイント
 * (statusline.ts) 経由で実際に描画し、並べて表示する。目視での見た目確認用。
 * codex は UI ツリーをこのスクリプトで ANSI に置き換えた近似表示であり、
 * Codex CLI 上の実際の見た目とは一致しない。
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { loadFixtures } from "../lib/fixtures.ts";

const entryPath = fileURLToPath(new URL("../statusline.ts", import.meta.url));

/**
 * 端末幅。非 TTY 環境 (CI・パイプ経由の実行) では process.stdout.columns が
 * undefined になるため、COLUMNS 環境変数 → 固定値 80 の順でフォールバックする。
 */
const getColumns = (): number => {
  if (process.stdout.columns) {
    return process.stdout.columns;
  }
  const cols = Number(process.env.COLUMNS);
  return Number.isFinite(cols) && cols > 0 ? cols : 80;
};

const columns = getColumns();

// 実環境のキャッシュを読まず、実物の claude も起動しないようにする。
const cacheHome = await mkdtemp(path.join(tmpdir(), "agent-statusline-"));
// 更新の試行済みにして子プロセスを起動させない。起動すると、末尾の削除より後に
// ディレクトリを作り直すことがある。
await mkdir(path.join(cacheHome, "agent-statusline"));
await writeFile(
  path.join(cacheHome, "agent-statusline", "claude-usage.attempt"),
  "",
);
// モデル別の週次 limit の行は stdin ではなくキャッシュから出るため、見本を置く。
await writeFile(
  path.join(cacheHome, "agent-statusline", "claude-usage.json"),
  JSON.stringify({
    fetched_at: Date.now(),
    limits: [
      {
        kind: "weekly_scoped",
        percent: 12,
        resets_at: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000).toISOString(),
        scope: { model: { display_name: "Fable" } },
      },
    ],
  }),
);

/**
 * fixture 1 件を実際にエントリポイント経由で描画し、stdout をそのまま返す。
 */
const render = async (
  input: string,
): Promise<{ code: number; stdout: string; stderr: string }> => {
  const child = Bun.spawn([process.execPath, entryPath, "claude"], {
    env: {
      ...process.env,
      COLUMNS: String(columns),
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
  return { code, stdout, stderr };
};

interface Tree {
  children: { props: { color: string }; children: string[] }[];
}

const ansiColors: Record<string, number> = {
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  red: 31,
};

const toAnsi = (tree: Tree | null): string => {
  if (!tree) {
    return "(表示なし)";
  }
  return tree.children
    .map(({ props, children }) => {
      const code = ansiColors[props.color];
      const line = children.join("");
      return `${code ? `\x1b[${code}m` : ""}${line}\x1b[0m`;
    })
    .join("\n");
};

const parseJson = (stage: string, text: string) => {
  try {
    return { value: JSON.parse(text) };
  } catch (error) {
    return { error: `${stage}の JSON パースに失敗しました: ${String(error)}` };
  }
};

/**
 * codex の fixture 1 件を MCP サーバーへの resources/read で描画する。
 */
const renderCodex = async (
  input: string,
): Promise<{ code: number; stdout: string; stderr: string }> => {
  const state = parseJson("fixture ", input);
  if (state.error) {
    return { code: 1, stdout: "", stderr: state.error };
  }

  const child = Bun.spawn([process.execPath, entryPath, "codex"], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });

  const readId = 2;
  const requests = [
    { jsonrpc: "2.0", id: 1, method: "initialize" },
    {
      jsonrpc: "2.0",
      id: readId,
      method: "resources/read",
      params: {
        uri: "ui://agent-statusline/footer",
        _meta: { "com.openai/codex-statusline-state": state.value },
      },
    },
  ];
  child.stdin.write(
    requests.map((request) => JSON.stringify(request) + "\n").join(""),
  );
  await child.stdin.end();

  const [code, output, stderr] = await Promise.all([
    child.exited,
    child.stdout.text(),
    child.stderr.text(),
  ]);
  if (code !== 0) {
    return { code, stdout: "", stderr };
  }

  const lines = output
    .split("\n")
    .filter(Boolean)
    .map((line) => parseJson("応答行", line));
  const broken = lines.find(({ error }) => error);
  if (broken?.error) {
    return { code: 1, stdout: "", stderr: broken.error };
  }
  const reply = lines.map(({ value }) => value).find(({ id }) => id === readId);
  if (!reply) {
    return { code: 1, stdout: "", stderr: "resources/read の応答がありません" };
  }
  if (reply.error) {
    return { code: 1, stdout: "", stderr: JSON.stringify(reply.error) };
  }
  const tree = parseJson("UI ツリー", reply.result.contents[0].text);
  if (tree.error) {
    return { code: 1, stdout: "", stderr: tree.error };
  }
  return { code, stdout: toAnsi(tree.value), stderr };
};

let hasError = false;

const targets = [
  ...(await loadFixtures("claude")).map((fixture) => ({
    ...fixture,
    name: `claude/${fixture.name}`,
    render,
  })),
  ...(await loadFixtures("codex")).map((fixture) => ({
    ...fixture,
    name: `codex/${fixture.name}`,
    render: renderCodex,
  })),
];

for (const target of targets) {
  console.log(`── ${target.name} ` + "─".repeat(40));

  const { code, stdout, stderr } = await target.render(target.input);

  if (code !== 0) {
    console.error(stderr);
    hasError = true;
    continue;
  }

  console.log(stdout);
  console.log();
}

await rm(cacheHome, { recursive: true, force: true });

if (hasError) {
  process.exit(1);
}

# agent-statusline

[Claude Code](https://code.claude.com/) と [Codex CLI](https://developers.openai.com/codex/cli/) のステータスラインを表示します。

## インストール

[Releases](https://github.com/ansanloms/agent-statusline/releases) から、自分の
arch に合う asset をダウンロードします。asset は Linux (x64 / arm64) 向けに配布
しています。

| OS    | arch  | asset                          |
| ----- | ----- | ------------------------------ |
| Linux | x64   | `agent-statusline-linux-x64`   |
| Linux | arm64 | `agent-statusline-linux-arm64` |

ダウンロードしたファイルを `agent-statusline` という名前で PATH 上に置き、実行
権限を付けます。

```sh
chmod +x agent-statusline
```

asset は単体の実行ファイルで、依存は同梱済みです。runtime
のインストールは不要です。

## 使い方

### Claude Code

`~/.claude/settings.json` に次のように設定します。

```json
{
  "statusLine": {
    "type": "command",
    "command": "agent-statusline claude"
  }
}
```

旧コマンド `claude-statusline main` を使っている場合は、上記の設定に変更してください。
`subagentStatusLine` が残っている場合は削除してください。

モデル別の週次 limit の行は、stdin の JSON に含まれないため `claude` コマンドを
実行して取得します。PATH 上の `claude` か、環境変数 `AGENT_STATUSLINE_CLAUDE`
に指定した実行ファイルを使います。取得はバックグラウンドで行い、5 分おきに更新を
試みます。表示する値は最大 15 分前のもので、15 分以内に取得できた値が無い場合
(初めて使うときや、取得に失敗し続けているとき) は行が出ません。取得結果は
`${XDG_CACHE_HOME:-~/.cache}/agent-statusline/` にキャッシュします。

#### 入力仕様

stdin に JSON が渡されます。フィールドの詳細は Claude Code
の公式ドキュメントを参照してください。

- https://code.claude.com/docs/en/statusline

### Codex CLI

Codex CLI 0.180.0 の [カスタムステータスライン](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/skills/src/assets/samples/create-statusline/SKILL.md) に対応しています。
Codex が動くホストで次のコマンドを実行し、MCP サーバーを登録します。

```sh
codex mcp add agent-statusline -- agent-statusline codex
```

新しい会話を開き、`/statusline` の **Choose a status line provider** で **agent-statusline** を選択します。
ドル表示はスレッドの推定費用です。Codex から取得できない項目は表示しません。

## 開発

```sh
bun install --frozen-lockfile  # 依存のインストール
bun run test                   # テスト実行
bun lint --max-warnings 0      # lint
bun fmt --check                # フォーマットチェック
bun check                      # 型チェック
bun run build                  # ホスト向けの単体実行ファイルを dist/agent-statusline へ出力
bun run preview                # 全 fixture を一括描画して見た目を確認する
```

開発に使う [Bun](https://bun.sh/) のバージョンは `.bun-version`（1.5.0）で固定
しています。`bun.lock` はコミット対象で、`--frozen-lockfile` で同じ依存を再現
できます。Bun の version を上げるときは `.bun-version` と `@types/bun` を揃えて
ください。`dist/` は `.gitignore` 済みでコミットしません。

依存の追加は `bunfig.toml` の設定に従い、exact version で、公開から 7 日未満の
version は解決しません（lifecycle script も実行しません）。CI では `bun audit`
を実行し、`bun.lock` の依存を npm の advisory に照会します。JSR 由来の依存
（`@gunshi/gunshi`、`@std/fmt`）は `npm.jsr.io` が audit に応答しないため、検査
対象外（skip）になります。

### fixture とプレビュー

`fixtures/claude/*.json` に `agent-statusline claude` への入力サンプルを、
`fixtures/codex/*.json` に `agent-statusline codex` へ渡すステータスの
サンプルを置いています。JSON 内の `{{PROJECT_DIR}}` はリポジトリルート
の絶対パスに置き換わるプレースホルダです（`lib/fixtures.ts` が読み込み時に置換
します）。`bun run preview` はこれらの fixture すべてを
エントリポイント (`statusline.ts`) 経由で実際に描画し、順番に表示します。codex
は返ってくる UI ツリーを ANSI カラーに置き換えた近似表示です。表示
崩れの確認や新しい表示パターンの追加時に使ってください。

### スナップショットテスト

`lib/snapshot.test.ts` は上記 fixture を使い、`claude` の stdout（ANSI
エスケープ込み）を `lib/__snapshots__/snapshot.test.ts.snap` と突き合わせます。
ローカルの `bun run test` は欠落しているスナップショットを自動生成します（CI
では失敗します）。新しい fixture を足したときは、生成されたスナップショットの
内容を確認してからコミットしてください。意図した表示変更をした場合は、次の
コマンドでスナップショットを更新し、差分を確認してからコミットしてください。

```sh
bun test --update-snapshots lib/snapshot.test.ts
```

## リリース

`package.json` の `version` を上げて main へマージしておきます。GitHub 上で release
を手動作成してください（タグ `<version>` を main の HEAD で新規作成
します）。release の published をトリガに GitHub Actions がテスト・ビルドを
実行し、ビルドした 2 ファイル（`agent-statusline-linux-x64` と
`agent-statusline-linux-arm64`）をその release に添付します。タグと
`package.json` の `version` が一致しない場合は workflow が失敗し、asset は
添付されません。linux-x64 と linux-arm64 はそれぞれのネイティブ runner で
ビルドし、smoke test で `claude` の全 fixture と `codex` サブコマンドの出力を
`bun run statusline.ts` の出力と比較して、version を確認します。asset は
これらがすべて通った後に添付されます。`workflow_dispatch` で手動実行すると、
release を作らずに build と smoke test だけを試せます。workflow はタグの
コミット時点のファイルで実行されるため、失敗した場合は release とタグを削除し、
修正を main へ取り込んでから作り直してください（run の再実行では回復しません）。

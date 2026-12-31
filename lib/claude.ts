import { bgBlue, bgCyan, bgMagenta, black, white } from "@std/fmt/colors";
import {
  markRefreshAttempt,
  readClaudeUsageCache,
  shouldRefresh,
} from "./claude-usage.ts";
import {
  buildInlineProgressBar,
  formatBarLabel,
  formatCompact,
  formatDirectory,
  formatReset,
  getInput,
  type ProgressBarColorScheme,
} from "./common.ts";
import type { StatusLineInput } from "./types.ts";

/**
 * プログレスバーの横幅を端末幅に合わせて算出する。
 *
 * Claude Code はスクリプトの stdout を端末に直結せずキャプチャするため、
 * `tput cols` や `process.stdout.columns` では端末幅を取得できない。
 * 代わりに Claude Code が実行前に設定する `COLUMNS` 環境変数を読む
 * (Claude Code v2.1.153 以降)。末尾の折り返しを避けるため 4 桁マージンを取る。
 * `COLUMNS` が無効・未設定の環境では従来の固定幅 60 にフォールバックする。
 */
const getBarWidth = (): number => {
  const cols = Number(process.env.COLUMNS);
  return Number.isFinite(cols) && cols > 0 ? cols - 4 : 60;
};

const buildRateLimitBar = (
  window: { used_percentage: number; resets_at: number | null } | undefined,
  label: string,
  scheme: Partial<ProgressBarColorScheme>,
) => {
  if (window === undefined) {
    return undefined;
  }

  const pct = Math.floor(window.used_percentage);
  const detail =
    window.resets_at === null ? undefined : `~${formatReset(window.resets_at)}`;

  return buildInlineProgressBar(
    pct,
    formatBarLabel(label, pct, detail),
    getBarWidth(),
    scheme,
  );
};

/**
 * キャッシュにあるモデル別の週次 limit の行を返す。
 * 付加情報の行なので、失敗しても他の行を出せるよう例外は投げない。
 */
const buildScopedLimitBars = async (now: number): Promise<string[]> => {
  try {
    const limits = (await readClaudeUsageCache(now)) ?? [];
    return limits.flatMap((limit) => {
      // usage_report は experimental で形が保証されないため、使う前に絞り込む。
      const scope = limit.scope as
        { model?: { display_name?: unknown } | null } | null | undefined;
      const name = scope?.model?.display_name;
      if (limit.kind !== "weekly_scoped" || typeof name !== "string") {
        return [];
      }

      const resetsAtMs =
        typeof limit.resets_at === "string"
          ? Date.parse(limit.resets_at)
          : Number.NaN;
      // リセット後の使用率は古い。stdin の window も Claude Code 側が落とす。
      if (resetsAtMs < now) {
        return [];
      }

      return (
        buildRateLimitBar(
          {
            // キャッシュの値は検証されていないため 0〜100 に収める。100 を超えると
            // バーが端末幅を超えて折り返し、負の値は表示と塗り分けが崩れる。
            used_percentage: Math.min(
              100,
              Math.max(0, Math.floor(limit.percent)),
            ),
            resets_at: Number.isNaN(resetsAtMs) ? null : resetsAtMs / 1000,
          },
          `${name} 7d`,
          { low: (s) => bgCyan(black(s)) },
        ) ?? []
      );
    });
  } catch {
    return [];
  }
};

/**
 * キャッシュが古ければ、自分自身を切り離した子プロセスで起動して更新する。
 * 取得は数秒かかるため、描画は完了を待たない。
 */
const refreshUsageCache = async (now: number): Promise<void> => {
  try {
    if (!(await shouldRefresh(now))) {
      return;
    }
    // 起動より先に記録する。記録できない環境で描画のたびに claude を
    // 起動しないようにするため。
    await markRefreshAttempt(now);
    Bun.spawn(
      [
        process.execPath,
        ...(Bun.isStandaloneExecutable ? [] : [Bun.main]),
        "claude-usage",
      ],
      { detached: true, stdio: ["ignore", "ignore", "ignore"] },
    ).unref();
  } catch {
    // 更新の失敗は描画の結果に影響させない。
  }
};

const getTokens = (input: StatusLineInput) => {
  return (
    (input.context_window.current_usage?.input_tokens ?? 0) +
    (input.context_window.current_usage?.cache_creation_input_tokens ?? 0) +
    (input.context_window.current_usage?.cache_read_input_tokens ?? 0)
  );
};

export const runClaude = async (): Promise<void> => {
  try {
    const input = await getInput<StatusLineInput>();
    const now = Date.now();

    const model = input.model.display_name;
    const dir = await formatDirectory(input.workspace.current_dir);
    const cost = input.cost.total_cost_usd;
    const tokens = getTokens(input);
    const pct = Math.floor(input.context_window.used_percentage ?? 0);

    console.log(
      [
        ["󰚩", model],
        ["", dir],
        ["", `$${cost.toLocaleString()}`],
      ]
        .map(([icon, label]) => `${icon}  ${label}`)
        .join(" | "),
    );
    console.log(
      buildInlineProgressBar(
        pct,
        formatBarLabel("Token", pct, `${formatCompact(tokens)} tokens`),
        getBarWidth(),
      ),
    );
    for (const bar of [
      buildRateLimitBar(input.rate_limits?.five_hour, "Limit 5h", {
        low: (s) => bgBlue(white(s)),
      }),
      buildRateLimitBar(input.rate_limits?.seven_day, "Limit 7d", {
        low: (s) => bgMagenta(white(s)),
      }),
      ...(await buildScopedLimitBars(now)),
    ]) {
      if (bar !== undefined) {
        console.log(bar);
      }
    }

    console.log(input.session_id);

    await refreshUsageCache(now);
  } catch (error) {
    console.error(error);
    throw error;
  }
};

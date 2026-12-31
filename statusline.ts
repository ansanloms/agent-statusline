#!/usr/bin/env bun

import { cli, define } from "@gunshi/gunshi";
import { runClaude } from "./lib/claude.ts";
import { fetchClaudeUsage } from "./lib/claude-usage.ts";
import { runCodex } from "./lib/codex.ts";
import pkg from "./package.json" with { type: "json" };

const claudeCommand = define({
  name: "claude",
  description: "Render the status line for the main Claude Code session",
  run: async () => {
    await runClaude();
  },
});

const claudeUsageCommand = define({
  name: "claude-usage",
  description: "Fetch Claude usage limits into the cache",
  run: async () => {
    try {
      await fetchClaudeUsage();
    } catch (error) {
      console.error(error);
      process.exit(1);
    }
  },
});

const rootCommand = define({
  name: "agent-statusline",
  description: "Status line renderer for Claude Code and Codex CLI",
  run: () => {
    console.error("Usage: agent-statusline <claude|claude-usage|codex>");
    process.exit(1);
  },
});

await cli(process.argv.slice(2), rootCommand, {
  name: "agent-statusline",
  version: pkg.version,
  description: "Status line renderer for Claude Code and Codex CLI",
  // gunshi の global options プラグインはコマンド実行前に必ずヘッダーを
  // stdout へ出力する (--help の有無を問わない)。statusline は生の stdout を
  // そのまま解釈されるため、余計な行を出力フォーマットに混入させないよう
  // 明示的に無効化する。
  renderHeader: null,
  subCommands: {
    claude: claudeCommand,
    "claude-usage": claudeUsageCommand,
    codex: define({
      name: "codex",
      description: "Serve the Codex CLI status line over stdio MCP",
      run: runCodex,
    }),
  },
});

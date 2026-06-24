import { Command } from 'commander';

import {
  createChatRunner,
  createDaemonRunner,
  type ChatRunnerOptions,
  type DaemonRunnerOptions,
} from './app-factory.js';

// ── Command options ─────────────────────────────────────────────────────

export interface CommandOptions {
  /**
   * Override the chat action handler.
   * When provided, it receives the parsed agentId and is responsible
   * for all subsequent logic (config, runtime, REPL, etc.).
   *
   * Tests inject a fake handler to verify that `chat --agent <id>`
   * correctly routes to the expected agent.
   */
  runChat?: (agentId: string) => Promise<void>;

  /**
   * Override the daemon action handler.
   *
   * Tests inject a fake handler to verify that `daemon` correctly
   * creates Feishu channels per agent.
   */
  runDaemon?: () => Promise<void>;

  /**
   * Options passed through to the default runner factories
   * (only used when runChat / runDaemon are not injected).
   */
  runnerOptions?: ChatRunnerOptions & DaemonRunnerOptions;
}

// ── createCommand ───────────────────────────────────────────────────────

/**
 * Creates the Commander CLI program with `chat` and `daemon` subcommands.
 *
 * In production, the default runners are used:
 *   - `chat --agent <id>`  → createChatRunner() (LocalReplChannel + AgentRuntime)
 *   - `daemon`             → createDaemonRunner() (FeishuChannel per agent)
 *
 * In tests, `options.runChat` and `options.runDaemon` are injected to verify
 * the command structure and wiring without real I/O.
 */
export function createCommand(options?: CommandOptions): Command {
  const program = new Command();

  program
    .name('gangdann')
    .description('AI agent CLI and daemon')
    .version('0.1.0')
    .exitOverride();

  // ── chat subcommand ───────────────────────────────────────────────

  const runChat = options?.runChat ?? createChatRunner(options?.runnerOptions);

  program
    .command('chat')
    .description('Start an interactive chat REPL with the specified agent')
    .requiredOption('--agent <agentId>', 'Agent ID to chat with')
    .action(async (opts: { agent: string }) => {
      await runChat(opts.agent);
    });

  // ── daemon subcommand ─────────────────────────────────────────────

  const runDaemon =
    options?.runDaemon ?? createDaemonRunner(options?.runnerOptions);

  program
    .command('daemon')
    .description(
      'Start the daemon — listens for events on all configured channels',
    )
    .action(async () => {
      await runDaemon();
    });

  return program;
}

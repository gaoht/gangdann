import type { AgentMessage, ModelTurnOutput } from '../agent/protocol.js';

/**
 * Core model adapter interface.
 * Agent layer depends only on this contract, not on any specific provider.
 */
export interface ChatModel {
  /**
   * Send a completion request to the model.
   * MVP: non-streaming only. Returns a single-turn output.
   */
  complete(input: {
    messages: AgentMessage[];
    tools: unknown[];
    signal?: AbortSignal;
  }): Promise<ModelTurnOutput>;
}

/**
 * Event types emitted during model streaming.
 * Reserved for future use — not wired in MVP.
 */
export type ModelStreamEvent =
  | { type: 'text_delta'; delta: string }
  | { type: 'tool_call'; call: unknown }
  | { type: 'done' };

/**
 * Normalised error for model call failures (HTTP errors, schema errors, etc.).
 * The error message MUST NOT contain secrets such as API keys.
 */
export class ModelCallError extends Error {
  readonly code?: string;
  readonly status?: number;

  constructor(message: string, opts?: { code?: string; status?: number }) {
    super(message);
    this.name = 'ModelCallError';
    this.code = opts?.code;
    this.status = opts?.status;
  }
}

/**
 * Thrown when a model request exceeds the configured timeout.
 */
export class ModelTimeoutError extends Error {
  readonly timeoutMs: number;

  constructor(message: string, timeoutMs: number) {
    super(message);
    this.name = 'ModelTimeoutError';
    this.timeoutMs = timeoutMs;
  }
}

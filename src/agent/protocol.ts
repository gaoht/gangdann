export type AgentMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AgentMessage {
  role: AgentMessageRole;
  content: string;
  name?: string;
  toolCallId?: string;
  /** Assistant messages with tool calls must include this for OpenAI API ordering */
  tool_calls?: Array<{ id: string; name: string; arguments: unknown }>;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface TokenUsage {
  prompt: number;
  completion: number;
  total: number;
  cached?: number;
}

export type ModelTurnOutput =
  | { kind: 'message'; content: string; usage?: TokenUsage; reasoning?: string }
  | { kind: 'tool_calls'; content?: string; calls: ToolCallRequest[]; usage?: TokenUsage; reasoning?: string };

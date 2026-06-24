export type AgentMessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface AgentMessage {
  role: AgentMessageRole;
  content: string;
  name?: string;
  toolCallId?: string;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type ModelTurnOutput =
  | { kind: 'message'; content: string }
  | { kind: 'tool_calls'; content?: string; calls: ToolCallRequest[] };

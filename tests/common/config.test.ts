import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, resolveAgent, validateConfig } from '../../src/common/config.js';

function configFile(data: unknown): string {
  const file = join(mkdtempSync(join(tmpdir(), 'gangdann-config-')), 'config.json');
  writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

describe('config loader', () => {
  it('resolves model, limits, tools, approvers, and workspace by agent id', () => {
    const file = configFile({ models: { fast: { provider: 'openai-compatible', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-test', model: 'gpt-test' } }, defaultModel: 'fast', agents: [{ id: 'main', tools: ['file_read'], skills: ['daily-assistant'], approverUserIds: ['ou_1'] }] });
    const resolved = resolveAgent(loadConfig(file), 'main');
    expect(resolved.modelRef).toBe('fast');
    expect(resolved.model.model).toBe('gpt-test');
    expect(resolved.tools).toEqual(['file_read']);
    expect(resolved.skills).toEqual(['daily-assistant']);
    expect(resolved.approverUserIds).toEqual(['ou_1']);
    expect(resolved.turnTimeoutSeconds).toBe(180);
  });

  it('validates uniqueness and references', () => {
    const file = configFile({ models: { fast: { provider: 'openai-compatible', baseUrl: 'https://api.example.test/v1', apiKey: 'sk-test', model: 'gpt-test' } }, agents: [
      { id: 'a', model: 'missing', feishuBot: { appId: 'cli_dup', appSecret: 'secret-a', botOpenId: 'ou_bot_a' }, tools: ['bad.tool'] },
      { id: 'a', model: 'fast', feishuBot: { appId: 'cli_dup', appSecret: 'secret-b', botOpenId: 'ou_bot_b' }, approverUserIds: [''] }
    ] });
    expect(validateConfig(loadConfig(file))).toEqual(expect.arrayContaining([
      'agent id 重复: a',
      'agent "a" 引用未知 model: missing',
      '飞书 appId 重复绑定: cli_dup',
      'agent "a" 配置未知工具: bad.tool',
      'agent "a" 配置了空审批用户 ID'
    ]));
  });
});

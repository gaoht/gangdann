import { describe, expect, it } from 'vitest';

describe('common smoke', () => {
  it('exports main entrypoint', async () => {
    const mod = await import('../../src/index.js');
    expect(mod.main).toBeTypeOf('function');
  });
});

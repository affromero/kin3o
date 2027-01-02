import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PROVIDERS } from './registry.js';

describe('PROVIDERS registry', () => {
  it('lists current Claude Code aliases including fable with sonnet as default', () => {
    assert.deepEqual(PROVIDERS['claude-code']?.models, ['sonnet', 'opus', 'fable', 'haiku']);
    assert.equal(PROVIDERS['claude-code']?.defaultModel, 'sonnet');
  });

  it('lists current GPT-6 Codex models with gpt-6.2-sol as default', () => {
    assert.deepEqual(PROVIDERS.codex?.models, [
      'gpt-6.3-astra',
      'gpt-6.2-sol',
      'gpt-6.1-terra',
      'gpt-6-luna',
    ]);
    assert.equal(PROVIDERS.codex?.defaultModel, 'gpt-6.2-sol');
  });
});

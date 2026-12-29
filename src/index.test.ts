import { it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

it('prints the installed package version outside the project directory', () => {
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
  const entry = fileURLToPath(new URL('./index.ts', import.meta.url));
  const output = execFileSync(process.execPath, ['--import', import.meta.resolve('tsx/esm'), entry, '--version'], {
    cwd: tmpdir(),
    encoding: 'utf-8',
  });
  assert.strictEqual(output.trim(), version);
});

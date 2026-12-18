import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { exports as entries, dependencies } from './package.json';

test('[PKIT-029] provider exports resolve with only public npm dependencies', async () => {
  expect(Object.keys(dependencies).sort()).toEqual(['@chrona-org/sdk', 'semver', 'zod']);
  for (const path of Object.values(entries)) expect(existsSync(new URL(path, import.meta.url)), path).toBe(true);
  for (const path of ['.', './contracts', './process', './process/build-helper', './drivers/pi', './drivers/codex'] as const) {
    expect(await import(entries[path])).toBeDefined();
  }
});

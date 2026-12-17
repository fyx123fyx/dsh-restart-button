import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

test('package declares an installable DSH bundle', () => {
  assert.equal(pkg.name, 'dsh-restart-button');
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.private, undefined);
  assert.match(readFileSync(join(root, 'cordis.patch.yml'), 'utf8'), /dsh-restart-button/);
  assert.equal(pkg.exports['.'], './index.js');
  assert.equal(pkg.exports['./client'], './client.js');
});

test('every kit file needed by the Host exists', () => {
  for (const relative of ['guard/guard.ps1', 'guard/start-guard.vbs', 'launch-client.ps1', 'launch-client.vbs', 'tools/session-check.mjs', 'install.ps1', 'uninstall.ps1']) {
    assert.ok(statSync(join(root, 'kit', relative)).isFile(), relative);
  }
});

test('PowerShell scripts are ASCII-only (Windows PowerShell 5.1 reads BOM-less files as ANSI)', () => {
  for (const relative of ['guard/guard.ps1', 'launch-client.ps1', 'install.ps1', 'uninstall.ps1']) {
    const bytes = readFileSync(join(root, 'kit', relative));
    assert.equal(bytes.filter((b) => b > 127).length, 0, relative);
  }
});

test('the shipped kit contains no machine-specific user path', () => {
  const files = ['guard/guard.ps1', 'launch-client.ps1', 'install.ps1', 'uninstall.ps1', 'guard/start-guard.vbs', 'launch-client.vbs'];
  for (const relative of files) {
    const text = readFileSync(join(root, 'kit', relative), 'utf8').toLowerCase();
    assert.ok(!text.includes('fanyuxiao'), relative);
    assert.ok(!text.includes('c:\\users\\'), relative);
  }
});

test('Host source carries no test-only kill switch or hardcoded user profile', () => {
  const host = readFileSync(join(root, 'index.js'), 'utf8');
  assert.ok(!host.includes('fail-on-load'));
  assert.ok(!host.includes('fanyuxiao'));
  const client = readFileSync(join(root, 'client.js'), 'utf8');
  assert.ok(!client.includes('fanyuxiao'));
});

test('no stray files outside the shipped kit are referenced by package files', () => {
  for (const entry of pkg.files) {
    if (entry.includes('*')) continue;
    assert.ok(readdirSync(root).includes(entry), entry);
  }
});

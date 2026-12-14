import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const script = join(__dirname, '../scripts/check-doc-refs.mjs');

function checkRefs(files: Record<string, string>) {
  const cwd = mkdtempSync(join(tmpdir(), 'mnemo-doc-refs-'));
  try {
    mkdirSync(join(cwd, 'docs'));
    for (const [name, text] of Object.entries(files)) {
      const path = join(cwd, name);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, text);
    }
    return spawnSync(process.execPath, [script], { cwd, encoding: 'utf8' });
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test('checks *.md and docs/*.md only, skipping device paths and model IDs', () => {
  const result = checkRefs({
    'README.md': '`docs/guide.md` `files/models` `owner/repo`',
    'CHANGELOG.md': '`README.md`',
    'docs/guide.md': '`android/keystore.properties`',
    'docs/nested/guide.md': '`src/missing.ts`',
    'android/README.md': '`src/missing.ts`',
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toContain('Checked 2 paths and 0 line references.');
});

test('reports missing paths by file and line, even for a similar filename', () => {
  const result = checkRefs({
    'README.md': '# Readme\n`src/missing.ts`',
    'docs/guide.md': '`android/keystore.properties.bak`',
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toContain(
    'FAIL README.md:2 missing path: src/missing.ts',
  );
  expect(result.stderr).toContain(
    'FAIL docs/guide.md:1 missing path: android/keystore.properties.bak',
  );
});

test('fails when the only path is an exempt local file', () => {
  const result = checkRefs({ 'README.md': '`./android\\keystore.properties`' });
  expect(result.status).toBe(1);
  expect(result.stdout).toContain('Checked 0 paths and 0 line references.');
  expect(result.stderr).toContain('FAIL no repository paths found');
});

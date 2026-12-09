import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gitGrep } from '../dist/tools.js';

test('gitGrep: no match is no lines, output past maxBuffer is cut at a whole line, a bad pattern still throws', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'opensrcer-grep-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', dir, ...a]);
    git('init', '-q');
    writeFileSync(path.join(dir, 'a.py'), Array.from({ length: 500 }, (_, i) => `x = ${i}  # needle`).join('\n') + '\n');
    git('add', '-A');
    const grep = (pattern, maxBuffer) => gitGrep(['-C', dir, 'grep', '-n', '-E', '-I', '--no-color', '-e', pattern], maxBuffer);

    assert.deepEqual(await grep('haystack', 1 << 20), { lines: [], more: false });
    const all = await grep('needle', 1 << 20);
    assert.deepEqual([all.lines.length, all.more], [500, false]);
    const cut = await grep('needle', 2000);
    assert.equal(cut.more, true);
    assert.ok(cut.lines.length > 10 && cut.lines.length < 500, `${cut.lines.length} lines`);
    for (const line of cut.lines) assert.match(line, /^a\.py:\d+:x = \d+  # needle$/, 'only whole lines');
    await assert.rejects(grep('(', 1 << 20));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

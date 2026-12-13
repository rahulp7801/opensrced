// The code map builds here (run by scripts/create-worker-snapshot.mjs in the worker image):
// archify from harness/vendor on a small committed Python checkout, through harness/codemap.mjs.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve, basename } from 'node:path';
import assert from 'node:assert/strict';
import { buildCodeMap } from '../harness/codemap.mjs';

const root = mkdtempSync(join(tmpdir(), 'opensrcer-graph-smoke-'));
try {
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { stdio: 'pipe' });
  git('init', '-q');
  git('config', 'user.email', 'smoke@example.com');
  git('config', 'user.name', 'smoke');
  writeFileSync(join(root, 'example.py'), "def greet(name):\n    return 'hello ' + name\n\ndef main():\n    return greet('world')\n");
  git('add', '-A');
  git('commit', '-qm', 'smoke');
  const { graph, html } = await buildCodeMap(root, null);
  assert.ok(graph.nodes.some(node => node.label === 'greet()'));
  assert.ok(graph.links.some(edge => edge.relation === 'calls'));
  assert.ok(html.includes('vis-network@9.1.6'));
  console.log(JSON.stringify({ nodes: graph.nodes.length, edges: graph.links.length, html: true }));
} finally {
  assert.equal(dirname(resolve(root)), resolve(tmpdir()));
  assert.ok(basename(root).startsWith('opensrcer-graph-smoke-'));
  rmSync(root, { recursive: true, force: true });
}

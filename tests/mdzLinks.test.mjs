// Conformance test for src/lib/mdzLinks.ts against the shared MDZip spec fixtures
// (src-tauri/tests/fixtures/link-resolution-cases.json, spec v1.2.1).
//
// resolveMdzDest() resolves links that stay inside the *same* archive. The spec's host
// and cross-archive cases are outside that domain, so only the in-domain subset runs:
//   internal        → internal (entry + fragment must match; "#frag" may stay a fragment)
//   url             → external
//   host            → outside (the resolver refuses to leave the archive)
//   unresolved/invalid      → unresolved
//   unresolved/not-found    → unresolved, when the link does not climb above the root
// Run with: pnpm test:links   (Node >= 22.18 runs .ts directly via type stripping)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { buildMdzIndex, resolveMdzDest } from '../src/lib/mdzLinks.ts';

const here = dirname(fileURLToPath(import.meta.url));
const spec = JSON.parse(
  readFileSync(join(here, '..', 'src-tauri', 'tests', 'fixtures', 'link-resolution-cases.json'), 'utf8'),
);

const ARCHIVE = 'MyVault/Project.mdz';
const index = buildMdzIndex(spec.host.archives[ARCHIVE].entries);

const fromArchive = (c) =>
  Boolean(c.from) && typeof c.from.path === 'string' && typeof c.from.archive === 'string';

function climbsAboveRoot(link) {
  const rest = link.split('#')[0].split('?')[0];
  const stack = [];
  for (const seg of rest.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (stack.length === 0) return true;
      stack.pop();
    } else {
      stack.push(seg);
    }
  }
  return false;
}

function inDomain(c) {
  if (!fromArchive(c)) return false;
  const k = c.expected.kind;
  if (k === 'internal' || k === 'url' || k === 'host') return true;
  if (k !== 'unresolved') return false;
  if (c.expected.reason === 'invalid') return true;
  if (c.expected.reason === 'not-found') return !climbsAboveRoot(c.link);
  return false;
}

test('in-archive link resolution matches the shared spec cases', () => {
  const failures = [];
  const counts = {};
  let ran = 0;
  for (const c of spec.cases) {
    if (!inDomain(c)) continue;
    ran++;
    const exp = c.expected;
    counts[exp.kind] = (counts[exp.kind] ?? 0) + 1;
    const r = resolveMdzDest(c.from.path, c.link, index);
    const label = `case "${c.name}" (${c.from.path} + ${c.link})`;

    if (exp.kind === 'internal') {
      if (r.kind === 'internal') {
        if (r.entry !== exp.entry) failures.push(`${label}: entry ${r.entry} != ${exp.entry}`);
        if ((r.fragment ?? undefined) !== (exp.fragment ?? undefined)) {
          failures.push(`${label}: fragment ${r.fragment} != ${exp.fragment}`);
        }
      } else if (r.kind === 'fragment' && exp.entry === c.from.path) {
        // "#frag" / "?query" stay same-document fragments in the editor; same meaning.
        if ((r.fragment || undefined) !== (exp.fragment ?? undefined)) {
          failures.push(`${label}: fragment ${r.fragment} != ${exp.fragment}`);
        }
      } else {
        failures.push(`${label}: got ${JSON.stringify(r)}, expected internal → ${exp.entry}`);
      }
    } else if (exp.kind === 'url') {
      if (r.kind !== 'external') failures.push(`${label}: got ${JSON.stringify(r)}, expected external URL`);
    } else if (exp.kind === 'host') {
      if (r.kind !== 'outside') failures.push(`${label}: got ${JSON.stringify(r)}, expected outside (leaves archive)`);
    } else if (exp.kind === 'unresolved') {
      if (r.kind !== 'unresolved') failures.push(`${label}: got ${JSON.stringify(r)}, expected unresolved (${exp.reason})`);
    }
  }
  assert.ok(ran >= 28, `expected at least 28 in-domain cases, ran ${ran}`);
  assert.deepEqual(counts, { internal: 10, unresolved: 9, host: 9, url: 1 });
  assert.deepEqual(failures, []);
});

test('near-miss hints suggest the stored entry when only case differs', () => {
  const r = resolveMdzDest('index.md', 'Chapters/intro.md', index);
  assert.equal(r.kind, 'unresolved');
  assert.equal(r.nearMatch, 'chapters/intro.md');
});

test('fragment-only links resolve to same-document fragments', () => {
  assert.deepEqual(resolveMdzDest('chapters/intro.md', '#background', index), {
    kind: 'fragment',
    fragment: 'background',
  });
  assert.deepEqual(resolveMdzDest('index.md', '?view=print', index), { kind: 'fragment', fragment: '' });
});

test('percent-encoded separators and bad escapes are rejected', () => {
  for (const bad of ['..%2FNotes.md', '%ZZ.md', '%C3%28.md', '/Notes.md', '..\\Notes.md']) {
    assert.equal(resolveMdzDest('index.md', bad, index).kind, 'unresolved', bad);
  }
  const ok = resolveMdzDest('index.md', 'chapters/c%23-notes.md', index);
  assert.equal(ok.kind, 'internal');
  assert.equal(ok.entry, 'chapters/c#-notes.md');
});

test('out-of-archive links resolve against the archive directory when archivePath is known', () => {
  const archivePath = 'E:/docs/vault/Project.mdz';
  assert.deepEqual(resolveMdzDest('index.md', '../neighbor.md', index, archivePath), {
    kind: 'outside',
    path: 'E:/docs/vault/neighbor.md',
    fragment: undefined,
  });
  assert.deepEqual(resolveMdzDest('index.md', '../../shared.md#sec', index, archivePath), {
    kind: 'outside',
    path: 'E:/docs/shared.md',
    fragment: 'sec',
  });
  // Without archivePath the old "outside" sentinel is preserved.
  assert.deepEqual(resolveMdzDest('index.md', '../neighbor.md', index), { kind: 'outside' });
});

test('links into another archive resolve to archive path + entry', () => {
  const archivePath = 'E:/docs/vault/Project.mdz';
  assert.deepEqual(resolveMdzDest('index.md', '../other.mdz/a/b.md#x', index, archivePath), {
    kind: 'into-archive',
    archive: 'E:/docs/vault/other.mdz',
    entry: 'a/b.md',
    fragment: 'x',
  });
  assert.deepEqual(resolveMdzDest('index.md', '../other.mdz', index, archivePath), {
    kind: 'into-archive',
    archive: 'E:/docs/vault/other.mdz',
    entry: '',
    fragment: undefined,
  });
  const nested = resolveMdzDest('index.md', '../other.mdz/inner.mdz/a.md', index, archivePath);
  assert.equal(nested.kind, 'unresolved');
});
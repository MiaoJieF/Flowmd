// Unit tests for src/lib/imagePaste.ts (pure helpers backing clipboard-image paste).
// Run with: pnpm test:paste  (Node >= 22.18 runs .ts directly via type stripping)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PENDING_REF_ROOT,
  decodeSegment,
  encodeMarkdownSegment,
  imageExtFromMime,
  imageMarkdown,
  imagePasteEdit,
  imageTokens,
  markdownAssetRef,
  mdzPasteEntry,
  mdzPasteTarget,
  newPendingId,
  parsePendingAssetRef,
  pendingAssetRef,
  referencedPendingFiles,
  rewritePendingRefs,
  uniqueMdzPasteEntry,
} from '../src/lib/imagePaste.ts';

test('imageExtFromMime maps common clipboard image types and rejects others', () => {
  assert.equal(imageExtFromMime('image/png'), 'png');
  assert.equal(imageExtFromMime('image/jpeg;charset=utf-8'), 'jpg');
  assert.equal(imageExtFromMime('IMAGE/JPG'), 'jpg');
  assert.equal(imageExtFromMime('image/gif'), 'gif');
  assert.equal(imageExtFromMime('image/webp'), 'webp');
  assert.equal(imageExtFromMime('image/bmp'), 'bmp');
  assert.equal(imageExtFromMime('image/avif'), 'avif');
  assert.equal(imageExtFromMime('image/svg+xml'), null);
  assert.equal(imageExtFromMime('text/plain'), null);
  assert.equal(imageExtFromMime(''), null);
});

test('encodeMarkdownSegment keeps CJK readable and escapes reserved characters', () => {
  assert.equal(encodeMarkdownSegment('截图 2026 (1).png'), '截图%202026%20%281%29.png');
  assert.equal(encodeMarkdownSegment('a#b?c%20d.png'), 'a%23b%3Fc%2520d.png');
  assert.equal(decodeSegment('截图%202026%20%281%29.png'), '截图 2026 (1).png');
  assert.equal(decodeSegment('%E0%A4%A'), '%E0%A4%A'); // malformed escapes pass through
});

test('pendingAssetRef / parsePendingAssetRef round-trip and reject unsafe refs', () => {
  const ref = pendingAssetRef('p-abc-1', 'image-123-0.png');
  assert.equal(ref, './.flowmd-pending/p-abc-1/image-123-0.png');
  assert.equal(PENDING_REF_ROOT, '.flowmd-pending');
  assert.deepEqual(parsePendingAssetRef(ref), { pendingId: 'p-abc-1', fileName: 'image-123-0.png' });

  // Backslashes, query/fragment, and repeated ./ prefixes are tolerated.
  assert.deepEqual(parsePendingAssetRef('.flowmd-pending\\p-abc-1\\image-123-0.png?raw=1#frag'), {
    pendingId: 'p-abc-1',
    fileName: 'image-123-0.png',
  });
  assert.deepEqual(parsePendingAssetRef('./.flowmd-pending/p-abc-1/a%20b.png'), {
    pendingId: 'p-abc-1',
    fileName: 'a b.png',
  });

  assert.equal(parsePendingAssetRef('./a.assets/image.png'), null);
  assert.equal(parsePendingAssetRef('/.flowmd-pending/p-abc-1/image.png'), null);
  assert.equal(parsePendingAssetRef('./.flowmd-pending/p-abc-1/../secret.png'), null);
  assert.equal(parsePendingAssetRef('./.flowmd-pending/p-abc-1/a%2Fb.png'), null);
  assert.equal(parsePendingAssetRef('./.flowmd-pending/p-abc-1/..%5Cx.png'), null);
  assert.equal(parsePendingAssetRef('./.flowmd-pending/bad id/image.png'), null);
  assert.equal(parsePendingAssetRef('./.flowmd-pending/p-abc-1/'), null);
  assert.equal(parsePendingAssetRef('./.flowmd-pending/p-abc-1/sub/image.png'), null);
});

test('referencedPendingFiles finds unique local refs for one pending id only', () => {
  const text = [
    '![a](./.flowmd-pending/p-1/image-1.png)',
    '![b](./.flowmd-pending/p-1/image-2.png "title")',
    '![c](./.flowmd-pending/p-2/other.png)',
    'inline `./.flowmd-pending/p-1/image-3.png` and [x](./.flowmd-pending/p-1/中文.png).',
    '![a again](./.flowmd-pending/p-1/image-1.png)',
    '<img src="./.flowmd-pending/p-1/image-4.png" />',
  ].join('\n');
  assert.deepEqual(referencedPendingFiles(text, 'p-1'), [
    'image-1.png',
    'image-2.png',
    'image-3.png',
    '中文.png',
    'image-4.png',
  ]);
  assert.deepEqual(referencedPendingFiles(text, 'p-2'), ['other.png']);
  assert.deepEqual(referencedPendingFiles(text, 'missing'), []);
  // Dots before a header slash are stripped, but real extension dots stay.
  assert.deepEqual(referencedPendingFiles('![x](./.flowmd-pending/p-1/pic.png.)', 'p-1'), ['pic.png']);
  // A pending id containing regex metacharacters must not match another id.
  assert.deepEqual(referencedPendingFiles('![x](./.flowmd-pending/p.1/a.png)', 'p.1'), ['a.png']);
  assert.deepEqual(referencedPendingFiles('![x](./.flowmd-pending/px1/a.png)', 'p.1'), []);
});

test('rewritePendingRefs migrates ./ and bare refs, longest names first, CJK asset dir', () => {
  const text = [
    '![one](./.flowmd-pending/p-1/image-10.png)',
    '![one again](.flowmd-pending/p-1/image-10.png "t")',
    '![prefix](./.flowmd-pending/p-1/image-1.png)',
    '![other](./.flowmd-pending/p-2/image-10.png)',
  ].join('\n');
  const out = rewritePendingRefs(text, 'p-1', '笔记.assets', [
    { from: 'image-1.png', to: 'image-1.png' },
    { from: 'image-10.png', to: 'image-10.png' },
  ]);
  assert.equal(
    out,
    [
      '![one](./笔记.assets/image-10.png)',
      '![one again](笔记.assets/image-10.png "t")',
      '![prefix](./笔记.assets/image-1.png)',
      '![other](./.flowmd-pending/p-2/image-10.png)',
    ].join('\n'),
  );
  // Renamed files (conflict suffix) are updated too.
  assert.equal(
    rewritePendingRefs('![x](./.flowmd-pending/p-1/a.png)', 'p-1', 'doc.assets', [
      { from: 'a.png', to: 'a-1.png' },
    ]),
    '![x](./doc.assets/a-1.png)',
  );
  // Empty rename list leaves text untouched.
  assert.equal(rewritePendingRefs('plain', 'p-1', 'doc.assets', []), 'plain');
  // Space in an encoded pending ref is handled because matching uses the encoded form.
  const spaced = `![x](${pendingAssetRef('p-1', 'a b.png')})`;
  assert.equal(
    rewritePendingRefs(spaced, 'p-1', 'doc.assets', [{ from: 'a b.png', to: 'a b-1.png' }]),
    '![x](./doc.assets/a%20b-1.png)',
  );
  assert.equal(markdownAssetRef('doc.assets', 'a b.png'), './doc.assets/a%20b.png');
});

test('mdzPasteTarget / entry / uniqueMdzPasteEntry handle root, nested and collisions', () => {
  assert.deepEqual(mdzPasteTarget('index.md'), {
    docDir: '',
    assetsDirName: 'index.assets',
    markdownPrefix: './index.assets',
  });
  assert.deepEqual(mdzPasteTarget('docs/指南 手册.md'), {
    docDir: 'docs',
    assetsDirName: '指南 手册.assets',
    markdownPrefix: './指南%20手册.assets',
  });
  assert.deepEqual(mdzPasteTarget('/deep/a/b.markdown'), {
    docDir: 'deep/a',
    assetsDirName: 'b.assets',
    markdownPrefix: './b.assets',
  });

  const rootTarget = mdzPasteTarget('readme.md');
  const nested = mdzPasteTarget('docs/guide.md');
  assert.equal(mdzPasteEntry(rootTarget, 'pasted-abc-0.png'), 'readme.assets/pasted-abc-0.png');
  assert.equal(mdzPasteEntry(nested, 'pasted-abc-0.png'), 'docs/guide.assets/pasted-abc-0.png');

  const existing = [
    'docs/guide.assets/pasted-abc-0.png',
    'DOCS/GUIDE.ASSETS/PASTED-ABC-0-1.png',
    'docs/guide.assets/pasted-abc-0.png.bak',
  ];
  const picked = uniqueMdzPasteEntry(existing, nested, 'png', Number.parseInt('abc', 36), 0);
  assert.equal(picked.fileName, 'pasted-abc-0-2.png');
  assert.equal(picked.entry, 'docs/guide.assets/pasted-abc-0-2.png');
  assert.ok(!existing.map((e) => e.toLowerCase()).includes(picked.entry.toLowerCase()));
});

test('newPendingId produces safe unique-looking ids; imageMarkdown formats refs', () => {
  const a = newPendingId(1_700_000_000_000, 0);
  const b = newPendingId(1_700_000_000_000, 1);
  assert.match(a, /^p-[a-z0-9]+-0-[a-z0-9]{4,}$/);
  assert.match(b, /^p-[a-z0-9]+-1-[a-z0-9]{4,}$/);
  assert.ok(parsePendingAssetRef(pendingAssetRef(a, 'image-1.png')));
  assert.equal(
    imageMarkdown([
      { ref: './a.assets/x.png' },
      { ref: './a.assets/y.png', alt: '图 2' },
    ]),
    '![image](./a.assets/x.png)\n\n![图 2](./a.assets/y.png)',
  );
  assert.equal(
    imageMarkdown(
      [{ ref: './a.assets/x.png' }, { ref: './a.assets/y.png' }],
      '\n',
    ),
    '![image](./a.assets/x.png)\n![image](./a.assets/y.png)',
  );
  assert.deepEqual(
    imageTokens([{ ref: './a.assets/x.png' }, { ref: './a.assets/y.png', alt: '图 2' }]),
    ['![image](./a.assets/x.png)', '![图 2](./a.assets/y.png)'],
  );
});

function applyEdit(doc, edit) {
  return doc.slice(0, edit.from) + edit.insert + doc.slice(edit.to);
}

const IMG_A = ['![image](a.png)'];
const IMG_B = ['![image](b.png)'];

function assertBlockPaste(doc, from, to, tokens, expectedDoc, cursorOffset) {
  const edit = imagePasteEdit(doc, from, to, tokens, true);
  const out = applyEdit(doc, edit);
  assert.equal(out, expectedDoc);
  assert.equal(edit.cursor, expectedDoc.length - cursorOffset);
  return edit;
}

test('imagePasteEdit: empty document gets image block, blank line and cursor paragraph', () => {
  const edit = imagePasteEdit('', 0, 0, IMG_A, true);
  assert.equal(edit.from, 0);
  assert.equal(edit.to, 0);
  assert.equal(applyEdit('', edit), '![image](a.png)\n\n');
  assert.equal(edit.cursor, '![image](a.png)\n\n'.length);
});

test('imagePasteEdit: end of paragraph appends block and fresh cursor paragraph', () => {
  assertBlockPaste(
    'hello',
    5,
    5,
    IMG_A,
    'hello\n\n![image](a.png)\n\n',
    0,
  );
});

test('imagePasteEdit: mid-paragraph split leaves image block and cursor before trailing text', () => {
  assertBlockPaste(
    'beforeafter',
    6,
    6,
    IMG_A,
    'before\n\n![image](a.png)\n\nafter',
    5, // "after".length
  );
  assert.equal(
    imagePasteEdit('beforeafter', 6, 6, IMG_A, true).cursor,
    'before\n\n![image](a.png)\n\n'.length,
  );
});

test('imagePasteEdit: start of paragraph puts image above and cursor at existing text', () => {
  const edit = imagePasteEdit('world', 0, 0, IMG_A, true);
  assert.equal(applyEdit('world', edit), '![image](a.png)\n\nworld');
  assert.equal(edit.cursor, '![image](a.png)\n\n'.length);
});

test('imagePasteEdit: blank line between paragraphs reuses separators and lands on next paragraph', () => {
  const doc = 'a\n\nb';
  const edit = imagePasteEdit(doc, 2, 2, IMG_A, true);
  assert.equal(applyEdit(doc, edit), 'a\n\n![image](a.png)\n\nb');
  assert.equal(edit.cursor, 'a\n\n![image](a.png)\n\n'.length);
});

test('imagePasteEdit: end of line before existing blank line reuses separator', () => {
  const doc = 'hello\n\nworld';
  const edit = imagePasteEdit(doc, 5, 5, IMG_A, true);
  assert.equal(applyEdit(doc, edit), 'hello\n\n![image](a.png)\n\nworld');
  assert.equal(edit.cursor, 'hello\n\n![image](a.png)\n\n'.length);
});

test('imagePasteEdit: end of line before next paragraph creates one separator', () => {
  const doc = 'a\nb';
  const edit = imagePasteEdit(doc, 1, 1, IMG_A, true);
  assert.equal(applyEdit(doc, edit), 'a\n\n![image](a.png)\n\nb');
  assert.equal(edit.cursor, 'a\n\n![image](a.png)\n\n'.length);
});

test('imagePasteEdit: doc ending in newline still leaves a blank lines then cursor paragraph', () => {
  const doc = 'hello\n';
  const edit = imagePasteEdit(doc, 6, 6, IMG_A, true);
  assert.equal(applyEdit(doc, edit), 'hello\n\n![image](a.png)\n\n');
  assert.equal(edit.cursor, 'hello\n\n![image](a.png)\n\n'.length);

  const atLineEnd = imagePasteEdit(doc, 5, 5, IMG_A, true);
  assert.equal(applyEdit(doc, atLineEnd), 'hello\n\n![image](a.png)\n\n');
  assert.equal(atLineEnd.cursor, 'hello\n\n![image](a.png)\n\n'.length);
});

test('imagePasteEdit: multiple images each get their own paragraph', () => {
  const edit = imagePasteEdit('', 0, 0, IMG_A.concat(IMG_B), true);
  assert.equal(
    applyEdit('', edit),
    '![image](a.png)\n\n![image](b.png)\n\n',
  );
  assert.equal(edit.cursor, applyEdit('', edit).length);
});

test('imagePasteEdit: replaces selection and lands before remaining text', () => {
  const doc = 'keepremovetail';
  const edit = imagePasteEdit(doc, 4, 10, IMG_A, true);
  assert.equal(applyEdit(doc, edit), 'keep\n\n![image](a.png)\n\ntail');
  assert.equal(edit.cursor, 'keep\n\n![image](a.png)\n\n'.length);
});

test('imagePasteEdit: preserves extra existing blank lines after paste point', () => {
  const doc = 'a\n\n\nb';
  const edit = imagePasteEdit(doc, 1, 1, IMG_A, true);
  assert.equal(applyEdit(doc, edit), 'a\n\n![image](a.png)\n\n\nb');
  assert.equal(edit.cursor, 'a\n\n![image](a.png)\n\n\n'.length);
});

test('imagePasteEdit: non-block contexts keep inline insertion and cursor at end', () => {
  const edit = imagePasteEdit('- item', 6, 6, IMG_A.concat(IMG_B), false);
  assert.equal(edit.insert, '![image](a.png)\n![image](b.png)');
  assert.equal(applyEdit('- item', edit), '- item![image](a.png)\n![image](b.png)');
  assert.equal(edit.cursor, 6 + edit.insert.length);
});
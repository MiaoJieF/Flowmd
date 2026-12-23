import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relativeFileHref, suggestHtmlFileName } from '../src/lib/exportPath.ts';

test('relative href in the same directory', () => {
  assert.equal(relativeFileHref('E:/docs/report.html', 'E:/docs/notes.md'), 'notes.md');
});

test('relative href climbs out of nested export directory', () => {
  assert.equal(
    relativeFileHref('E:/work/out/report.html', 'E:/work/notes/ch1.md'),
    '../notes/ch1.md',
  );
});

test('relative href descends into target directories', () => {
  assert.equal(
    relativeFileHref('E:/work/report.html', 'E:/work/guide/intro.md', 'intro'),
    'guide/intro.md#intro',
  );
});

test('relative href encodes spaces, unicode and reserved characters', () => {
  assert.equal(
    relativeFileHref('E:/文档/report.html', 'E:/文档/子目录/my note#1.md'),
    '%E5%AD%90%E7%9B%AE%E5%BD%95/my%20note%231.md',
  );
});

test('different drive falls back to a file URL', () => {
  assert.equal(
    relativeFileHref('E:/docs/report.html', 'D:/notes/a.md', 'sec 2'),
    'file:///D:/notes/a.md#sec%202',
  );
});

test('suggested HTML file names', () => {
  assert.equal(
    suggestHtmlFileName({ kind: 'local', path: 'E:/docs/m3-demo.md', entry: '', title: 'm3-demo.md' }),
    'm3-demo.html',
  );
  assert.equal(
    suggestHtmlFileName({ kind: 'mdz', path: 'E:/docs/proj.mdz', entry: 'chapters/one.md', title: 'one · proj.mdz' }),
    'one.html',
  );
  assert.equal(suggestHtmlFileName({ kind: 'local', path: '', entry: '', title: '未命名.md' }), '未命名.html');
  assert.equal(suggestHtmlFileName({ kind: 'local', path: '', entry: '', title: '' }), '未命名.html');
});
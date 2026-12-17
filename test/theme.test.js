import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../public/theme.js', import.meta.url), 'utf8');

function openBoard(storage) {
  const window = {
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    location: { search: '' }, dispatchEvent() {},
  };
  runInNewContext(source, {
    window, URLSearchParams, CustomEvent,
    document: { documentElement: { dataset: {} }, querySelector: () => null },
    localStorage: {
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
  });
  return window.agenthubTheme;
}

test('the logo bounces by default and only the device choosing spin remembers it', () => {
  const phone = new Map();
  const desktop = new Map();
  const first = openBoard(phone);
  assert.equal(first.playfulLogo(), true);
  first.setPlayfulLogo(false);
  assert.equal(first.playfulLogo(), false);
  first.setStyle('tactile');
  first.set('dark');
  const next = openBoard(phone);
  assert.equal(next.playfulLogo(), false);
  assert.equal(openBoard(desktop).playfulLogo(), true);
  next.setPlayfulLogo(true);
  assert.equal(openBoard(phone).playfulLogo(), true);
  assert.equal(next.style(), 'tactile');
  assert.equal(next.choice(), 'dark');
});

test('the logo setting works for this visit when storage is unavailable', () => {
  const board = openBoard(null);
  assert.equal(board.playfulLogo(), true);
  board.setPlayfulLogo(false);
  assert.equal(board.playfulLogo(), false);
  assert.equal(openBoard(null).playfulLogo(), true);
});

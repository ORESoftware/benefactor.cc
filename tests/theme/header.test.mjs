import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const layout = readFileSync(new URL('../../src/layouts/BaseLayout.astro', import.meta.url), 'utf8');
const css = readFileSync(new URL('../../src/styles/global.css', import.meta.url), 'utf8');
const script = layout.match(/<script is:inline>([\s\S]*?)<\/script>/)?.[1];
assert.ok(script, 'shared pre-paint theme script exists');

function page(storage = new Map(), unavailable = false) {
  const root = { dataset: { theme: 'medium' } };
  const meta = { content: '#e3e5e8' };
  const picker = { value: 'medium', disabled: true };
  const listeners = new Map();
  const eventTarget = (name) => ({
    addEventListener(type, callback) { listeners.set(name + ':' + type, callback); },
  });
  Object.assign(picker, eventTarget('picker'));
  const colors = { medium: '#e3e5e8', light: '#ffffff', dark: '#0f1117' };
  vm.runInNewContext(script, {
    document: {
      ...eventTarget('document'), documentElement: root,
      getElementById(id) { assert.equal(id, 'theme-picker'); return picker; },
      querySelector(selector) { assert.equal(selector, 'meta[name="theme-color"]'); return meta; },
    },
    window: eventTarget('window'),
    localStorage: {
      getItem(key) { if (unavailable) throw Error('storage unavailable'); return storage.get(key) ?? null; },
      setItem(key, value) { if (unavailable) throw Error('storage unavailable'); storage.set(key, value); },
    },
    getComputedStyle() { return { getPropertyValue() { return colors[root.dataset.theme]; } }; },
  });
  const beforeReady = root.dataset.theme;
  listeners.get('document:DOMContentLoaded')();
  return {
    root, meta, picker, beforeReady,
    select(theme) { picker.value = theme; listeners.get('picker:change')(); },
    storageEvent(key) { listeners.get('window:storage')({ key }); },
    restoreFromCache(persisted) { listeners.get('window:pageshow')({ persisted }); },
  };
}

test('server markup defaults to Medium and exposes exactly three labelled choices', () => {
  assert.match(layout, /<html lang="en" data-theme="medium">/);
  const select = layout.match(/<select id="theme-picker"[\s\S]*?<\/select>/)?.[0];
  assert.ok(select);
  assert.match(select, /aria-label="Theme" disabled/);
  assert.deepEqual([...select.matchAll(/<option value="([^"]+)"(?: selected)?>([^<]+)<\/option>/g)].map(m => m.slice(1)), [
    ['light', 'Light Theme'], ['medium', 'Medium Theme'], ['dark', 'Dark Theme'],
  ]);
  assert.match(select, /value="medium" selected/);
});

for (const theme of ['light', 'medium', 'dark']) {
  test('selection persists before paint on the next page: ' + theme, () => {
    const storage = new Map();
    const first = page(storage);
    assert.equal(first.beforeReady, 'medium');
    assert.equal(first.picker.disabled, false);
    first.select(theme);
    assert.equal(storage.get('benefactor-theme'), theme);
    const second = page(storage);
    assert.equal(second.beforeReady, theme);
    assert.equal(second.picker.value, theme);
    assert.equal(second.root.dataset.theme, theme);
    assert.equal(second.meta.content, { medium: '#e3e5e8', light: '#ffffff', dark: '#0f1117' }[theme]);
  });
}

test('invalid stored choice and unavailable storage leave the page usable', () => {
  const bad = page(new Map([['benefactor-theme', 'unknown']]));
  assert.equal(bad.beforeReady, 'medium');
  const blocked = page(new Map(), true);
  assert.equal(blocked.beforeReady, 'medium');
  blocked.select('dark');
  assert.equal(blocked.root.dataset.theme, 'dark');
  assert.equal(blocked.picker.value, 'dark');
  assert.equal(blocked.meta.content, '#0f1117');
});

test('cross-tab and back-forward restoration keep picker, root and browser color aligned', () => {
  const storage = new Map();
  const p = page(storage);
  storage.set('benefactor-theme', 'dark');
  p.storageEvent('unrelated');
  assert.equal(p.root.dataset.theme, 'medium');
  p.storageEvent('benefactor-theme');
  assert.equal(p.picker.value, 'dark');
  assert.equal(p.meta.content, '#0f1117');
  storage.set('benefactor-theme', 'light');
  p.restoreFromCache(false);
  assert.equal(p.picker.value, 'dark');
  p.restoreFromCache(true);
  assert.equal(p.picker.value, 'light');
  assert.equal(p.meta.content, '#ffffff');
  storage.clear();
  p.storageEvent(null);
  assert.equal(p.picker.value, 'medium');
  assert.equal(p.meta.content, '#e3e5e8');
});

function tokens(block) {
  return Object.fromEntries([...block.matchAll(/(--bf-[\w-]+):\s*(#[0-9a-f]{6})\s*;/gi)].map(m => [m[1], m[2]]));
}
const base = tokens(css.match(/:root\s*\{([^}]+)\}/)[1]);
function luminance(hex) {
  assert.match(hex, /^#[0-9a-f]{6}$/i);
  return [0, 1, 2].map(i => parseInt(hex.slice(1 + 2*i, 3 + 2*i), 16) / 255)
    .map(c => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
    .reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
}
function contrast(a, b) {
  const x = luminance(a), y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}
for (const theme of ['light', 'medium', 'dark']) {
  test('theme text and control token contrast: ' + theme, () => {
    const overrides = theme === 'medium' ? {} : tokens(css.match(new RegExp(':root\\[data-theme="' + theme + '"\\]\\s*\\{([^}]+)\\}'))[1]);
    const t = { ...base, ...overrides };
    for (const fg of ['--bf-text-primary', '--bf-text-secondary', '--bf-text-muted']) {
      for (const bg of ['--bf-bg', '--bf-surface', '--bf-black']) {
        assert.ok(contrast(t[fg], t[bg]) >= 4.5, fg + ' on ' + bg);
      }
    }
    for (const bg of ['--bf-bg', '--bf-surface']) {
      assert.ok(contrast(t['--bf-control-border'], t[bg]) >= 3, 'control boundary on ' + bg);
    }
  });
}

test('compact navigation retains an accessible home link and disclosure relationship', () => {
  assert.match(layout, /id="nav-logo" aria-label="Benefactor Marketing — home"/);
  assert.match(layout, /id="nav-toggle"[^>]+aria-controls="nav-links" aria-expanded="false"/);
  assert.match(layout, /toggle\.setAttribute\('aria-expanded', String\(open\)\)/);
  assert.match(layout, /event\.key === 'Escape'/);
  assert.match(layout, /toggle\.focus\(\)/);
  assert.match(layout, /@media \(max-width: 420px\)/);
  assert.match(layout, /max-height: calc\(100dvh - var\(--nav-height\) - 2rem\)/);
});

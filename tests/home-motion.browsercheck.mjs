/**
 * Dependency-free browser smoke: serves Astro's exact production output, then
 * drives installed Chromium through the Chrome DevTools Protocol. It does not
 * require npm playwright/puppeteer, cross-org tokens, or downloading browsers.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve, sep } from 'node:path';

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const browserCandidates = [process.env.CHROME_BIN, 'google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'].filter(Boolean);
const browser = browserCandidates.find((candidate) =>
  spawnSync('which', [candidate], { stdio: 'ignore' }).status === 0
);
if (!browser) {
  if (process.env.CI) throw new Error('A Chromium/Chrome binary is required for the CI motion smoke test');
  console.log('SKIP browser smoke: no Chromium/Chrome available');
  process.exit(0);
}

const dist = resolve('dist');
assert.ok(readFileSync(join(dist, 'index.html'), 'utf8').includes('hero__title'), 'Production home page missing');
const bundles = readdirSync(join(dist, '_astro')).filter((name) => /^(gsap|ScrollTrigger|lenis)\.[^/]+\.js$/.test(name));
assert.equal(bundles.length, 3, 'Expected separately cached GSAP, ScrollTrigger and Lenis chunks');
const bytes = bundles.reduce((sum, name) => sum + statSync(join(dist, '_astro', name)).size, 0);
assert.ok(bytes < 200_000, `Animation engine chunks exceed 200 KB uncompressed: ${bytes}`);

const contentTypes = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.woff2': 'font/woff2', '.json': 'application/json' };
const server = createServer(async (request, response) => {
  try {
    const pathname = decodeURIComponent(new URL(request.url ?? '/', 'http://localhost').pathname);
    const file = resolve(dist, `.${pathname}`, pathname.endsWith('/') ? 'index.html' : '.');
    if (file !== dist && !file.startsWith(dist + sep)) {
      response.writeHead(403).end();
      return;
    }
    const data = await readFile(file);
    response.writeHead(200, { 'Content-Type': contentTypes[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    response.end(data);
  } catch {
    response.writeHead(404).end();
  }
});

function cdpSocket(socket) {
  let nextId = 0;
  const pending = new Map();
  socket.addEventListener('message', ({ data }) => {
    const result = JSON.parse(String(data));
    const waiter = pending.get(result.id);
    if (!waiter) return;
    pending.delete(result.id);
    clearTimeout(waiter.timer);
    if (result.error) waiter.reject(new Error(result.error.message));
    else waiter.resolve(result.result);
  });
  return (method, params = {}) => new Promise((accept, reject) => {
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15_000);
    pending.set(id, { resolve: accept, reject, timer });
    socket.send(JSON.stringify({ id, method, params }));
  });
}

async function eventually(check, name, timeout = 10_000) {
  const end = Date.now() + timeout;
  let last;
  while (Date.now() < end) {
    last = await check();
    if (last) return;
    await sleep(150);
  }
  throw new Error(`Timed out checking ${name}`);
}

let chrome;
let socket;
let profile;
try {
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const { port } = server.address();
  profile = mkdtempSync(join(tmpdir(), 'benefactor-chrome-'));
  chrome = spawn(browser, [
    '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage',
    '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', `--user-data-dir=${profile}`, 'about:blank',
  ], { stdio: 'ignore' });

  let cdpPort = 0;
  await eventually(async () => {
    try {
      cdpPort = Number(readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n')[0]);
      return Number.isInteger(cdpPort) && cdpPort > 0;
    } catch {
      return false;
    }
  }, 'Chrome DevTools startup', 15_000);

  const tabs = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
  const tab = tabs.find((entry) => entry.type === 'page');
  assert.ok(tab?.webSocketDebuggerUrl, 'No Chromium page target');
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((ok, bad) => {
    socket.addEventListener('open', ok, { once: true });
    socket.addEventListener('error', bad, { once: true });
  });
  const send = cdpSocket(socket);
  const evaluate = async (expression) => {
    const value = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (value.exceptionDetails) throw new Error(value.exceptionDetails.text);
    return value.result.value;
  };
  const flags = () => evaluate(`({
    animated: document.documentElement.classList.contains('motion-enhanced'),
    lenis: document.documentElement.classList.contains('lenis'),
    titleVisible: !!document.querySelector('.hero__title') &&
      Number(getComputedStyle(document.querySelector('.hero__title')).opacity) > 0.95,
    serviceVisible: !!document.querySelector('.services__card') &&
      Number(getComputedStyle(document.querySelector('.services__card')).opacity) > 0.95,
    viewportWidth: innerWidth,
    reduced: matchMedia('(prefers-reduced-motion: reduce)').matches
  })`);

  await send('Page.enable');
  await send('Runtime.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 860, deviceScaleFactor: 1, mobile: false });
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await eventually(async () => (await flags())?.animated, 'desktop motion bootstrap');
  await eventually(async () => (await flags())?.titleVisible, 'visible hero after entrance');
  assert.equal((await flags()).reduced, false);

  // OS preference changes must reverse active GSAP styles while the page is open.
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
  await eventually(async () => !(await flags())?.animated, 'reduced-motion teardown');
  await eventually(async () => (await flags())?.titleVisible, 'hero visible after reduced-motion teardown');
  assert.equal((await flags()).lenis, false, 'Lenis must be destroyed under reduced motion');

  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] });
  await eventually(async () => (await flags())?.animated, 'motion re-enabled');

  // Responsive resize must recreate the mobile animation scope without Lenis.
  await send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 1, mobile: false });
  await eventually(async () => (await flags())?.viewportWidth === 390, 'mobile viewport');
  await eventually(async () => (await flags())?.animated, 'mobile motion scope');
  assert.equal((await flags()).lenis, false, 'Mobile must use native scroll');

  await evaluate(`window.scrollTo({top: document.getElementById('services').offsetTop, behavior: 'instant'})`);
  await eventually(async () => (await flags())?.serviceVisible, 'service card visible after scroll', 10_000);

  // Exercise the shared picker against rendered colors and a second route.
  assert.equal(await evaluate("document.documentElement.dataset.theme"), 'medium');
  const luminance = (rgb) => {
    const linear = rgb.match(/\d+/g).slice(0, 3).map((channel) => {
      const value = Number(channel) / 255;
      return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
    });
    return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
  };
  const backgrounds = new Set();
  for (const theme of ['medium', 'light', 'dark']) {
    const pairs = await evaluate(`(() => {
      const picker = document.querySelector('#theme-picker');
      picker.value = ${JSON.stringify(theme)};
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      const colors = (selector, surface) => [
        getComputedStyle(document.querySelector(selector)).color,
        getComputedStyle(document.querySelector(surface)).backgroundColor,
      ];
      return [
        colors('.hero__title', 'body'), colors('.hero__subtitle', 'body'),
        colors('.stats__label', '.stats'), colors('.footer__copy', 'footer'),
        colors('#theme-picker', '#theme-picker'), colors('.nav__brand-name', '#main-nav'),
      ];
    })()`);
    backgrounds.add(pairs[0][1]);
    const ratios = pairs.map((pair) => {
      const [low, high] = pair.map(luminance).sort((a, b) => a - b);
      return (high + 0.05) / (low + 0.05);
    });
    assert.ok(Math.min(...ratios) >= 4.5, theme + ' contrast ratios: ' + ratios.join(', '));
    console.log(theme + ' minimum measured text contrast: ' + Math.min(...ratios).toFixed(2) + ':1');
  }
  assert.equal(backgrounds.size, 3, 'each theme has a distinct page background');
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/blogs/` });
  await eventually(() => evaluate("location.pathname === '/blogs/' && document.querySelector('#theme-picker')?.value === 'dark' && document.documentElement.dataset.theme === 'dark'"), 'stored theme on the blog');


  // Exercise real layout geometry, not just body scrollWidth (overflow-x is hidden).
  for (const width of [320, 375, 768, 1200, 1280]) {
    await send('Emulation.setDeviceMetricsOverride', { width, height: 640, deviceScaleFactor: 1, mobile: false });
    await eventually(() => evaluate('innerWidth === ' + width), 'header viewport ' + width);
    for (const theme of ['light', 'medium', 'dark']) {
      const geometry = await evaluate(`(() => {
        const picker = document.querySelector('#theme-picker');
        picker.value = ${JSON.stringify(theme)};
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        const elements = ['#nav-logo', '#theme-picker', '#nav-toggle', '#nav-links']
          .map(selector => document.querySelector(selector))
          .filter(el => getComputedStyle(el).display !== 'none')
          .map(el => ({ id: el.id, left: el.getBoundingClientRect().left, right: el.getBoundingClientRect().right, height: el.getBoundingClientRect().height }));
        return { elements, theme: document.documentElement.dataset.theme, width: innerWidth };
      })()`);
      assert.equal(geometry.theme, theme);
      for (const el of geometry.elements) {
        assert.ok(el.left >= -1 && el.right <= width + 1, theme + ' ' + width + ' overflow: ' + JSON.stringify(el));
        if (width <= 1200 && ['theme-picker','nav-toggle'].includes(el.id)) assert.ok(el.height >= 44);
      }
      const sorted = geometry.elements.sort((a, b) => a.left - b.left);
      for (let i = 1; i < sorted.length; i++) {
        assert.ok(sorted[i].left >= sorted[i-1].right - 1, theme + ' ' + width + ' header overlap: ' + JSON.stringify(sorted));
      }
    }
  }
  await send('Emulation.setDeviceMetricsOverride', { width: 320, height: 480, deviceScaleFactor: 1, mobile: false });
  await eventually(() => evaluate('innerWidth === 320'), 'compact navigation viewport');
  // Let the resize-triggered matchMedia change and layout settle before input.
  await evaluate("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))");
  await eventually(() => evaluate("matchMedia('(max-width: 1200px)').matches && document.querySelector('#nav-toggle').getAttribute('aria-expanded') === 'false' && getComputedStyle(document.querySelector('#nav-toggle')).display !== 'none'"), 'stable compact disclosure');
  await evaluate("document.querySelector('#nav-toggle').focus()");
  assert.equal(await evaluate("document.activeElement.id"), 'nav-toggle', 'keyboard target receives focus');
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
  await eventually(() => evaluate("document.querySelector('#nav-toggle').getAttribute('aria-expanded') === 'true' && document.activeElement === document.querySelector('#nav-links a')"), 'keyboard opens navigation and focuses first link');
  const menu = await evaluate("(() => { const r = document.querySelector('#nav-links').getBoundingClientRect(); return { bottom: r.bottom, top: r.top }; })()");
  assert.ok(menu.bottom <= 480 && menu.top >= 0, 'open navigation fits viewport');
  await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await eventually(() => evaluate("document.querySelector('#nav-toggle').getAttribute('aria-expanded') === 'false' && document.activeElement.id === 'nav-toggle' && getComputedStyle(document.querySelector('#nav-links')).display === 'none'"), 'Escape closes navigation and restores focus');
  await send('Page.navigate', { url: `http://127.0.0.1:${port}/contact/` });
  await eventually(() => evaluate("location.pathname === '/contact/' && document.querySelector('#theme-picker')?.value === 'dark' && document.documentElement.dataset.theme === 'dark'"), 'stored theme on contact');
  console.log('PASS header: 15 viewport/theme combinations, keyboard disclosure and cross-route persistence');


  await send('Page.navigate', { url: `http://127.0.0.1:${port}/quote/` });
  await eventually(() => evaluate("location.pathname === '/quote/' && document.querySelector('#theme-picker')?.value === 'dark' && !document.querySelector('#theme-picker')?.disabled"), 'quote route theme');
  const quote = await evaluate(`(() => {
    const form = document.querySelector('[data-quote-form]');
    return {
      disabled: form.querySelector('button[type="submit"]').disabled,
      sitekey: form.querySelector('[data-turnstile-container]').dataset.sitekey,
      status: form.querySelector('[data-quote-status]').textContent,
      fallback: !!form.querySelector('a[href="mailto:hello@benefactor.cc"]'),
      tiers: [...document.querySelectorAll('[data-tier-link]')].map(a => a.dataset.tierLink)
    };
  })()`);
  assert.equal(quote.disabled, true);
  assert.equal(quote.sitekey, '');
  assert.match(quote.status, /not enabled yet/);
  assert.equal(quote.fallback, true);
  assert.deepEqual(quote.tiers, ['diagnostic','launch','build','scale','embedded']);
  for (const tier of quote.tiers) {
    await evaluate(`document.querySelector('[data-tier-link="' + ${JSON.stringify(tier)} + '"]').click()`);
    assert.equal(await evaluate("document.querySelector('select[name=tier]').value"), tier);
    assert.equal(await evaluate("location.hash"), '#quote-form');
  }
  console.log('PASS quote route: default-off intake, human fallback, five tier links and persistent theme');

  console.log(`PASS Chromium motion smoke: responsive, reduced-motion teardown/restart, content visible; bundle ${bytes} bytes`);
} finally {
  socket?.close();
  if (chrome && chrome.exitCode === null) chrome.kill('SIGTERM');
  await new Promise((ok) => server.close(ok));
  if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 }).catch(() => {});
}

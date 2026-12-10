import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { test } from 'node:test';

const root = join(process.cwd(), 'dist');
const site = 'https://benefactor.cc/';

async function htmlFiles(dir, out = []) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await htmlFiles(path, out);
    else if (entry.isFile() && entry.name === 'index.html') out.push(path);
  }
  return out;
}

test('sitemap is exact parity with every indexable prerendered canonical URL', async () => {
  const xml = await readFile(join(root, 'sitemap.xml'), 'utf8');
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>\n/);
  assert.match(xml, /<urlset xmlns="http:\/\/www\.sitemaps\.org\/schemas\/sitemap\/0\.9">/);
  assert.ok(Buffer.byteLength(xml) <= 50 * 1024 * 1024);
  const urls = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map((match) => match[1]);
  assert.ok(urls.length > 0 && urls.length <= 50000);
  assert.equal(urls.length, new Set(urls).size, 'duplicate URLs');
  const expected = [];
  for (const file of await htmlFiles(root)) {
    const fileName = relative(root, file).split(sep).join('/');
    const route = fileName === 'index.html' ? '' : fileName.slice(0, -'index.html'.length);
    const html = await readFile(file, 'utf8');
    const noindex = (html.match(/<meta[^>]*>/gi) ?? []).some((tag) =>
      /name=["']robots["']/i.test(tag) && /content=["'][^"']*noindex/i.test(tag));
    if (route.startsWith('internal/') || route === 'unsubscribe/') {
      assert.ok(noindex, 'utility page lacks noindex: ' + route);
      continue;
    }
    if (noindex) continue;
    const canonical = new URL(route, site).href;
    const links = (html.match(/<link\b[^>]*>/gi) ?? []).filter((tag) => /\srel="canonical"/i.test(tag));
    assert.deepEqual(links.map((tag) => tag.match(/\shref="([^"]*)"/i)?.[1]), [canonical],
      'missing, duplicate or incorrect canonical link on ' + route);
    expected.push(canonical);
  }
  assert.ok(expected.includes(site) && expected.includes(site + 'blogs/'));
  assert.ok(expected.some((url) => url.startsWith(site + 'blogs/') && url !== site + 'blogs/'));
  assert.deepEqual(urls, expected.sort(), 'sitemap differs from built public pages');

  const blogIndex = await readFile(join(root, 'blogs', 'index.html'), 'utf8');
  const postPaths = [...blogIndex.matchAll(/<a\b[^>]*\shref="(\/blogs\/[^"/?#]+\/)"/gi)]
    .map((match) => new URL(match[1], site).href);
  const listedPosts = [...new Set(postPaths)].sort();
  const sitemapPosts = urls.filter((url) => url.startsWith(site + 'blogs/') && url !== site + 'blogs/');
  assert.deepEqual(listedPosts, sitemapPosts, 'blog index and sitemap disagree on published articles');
  for (const url of urls) {
    assert.ok(url.startsWith(site) && url.endsWith('/') && !url.includes('#') && !url.includes('?'));
  }
});

test('robots.txt points Google to production sitemap', async () => {
  const robots = await readFile(join(root, 'robots.txt'), 'utf8');
  assert.deepEqual(robots.trim().split(/\r?\n/).filter(Boolean), [
    'User-agent: *', 'Allow: /', 'Sitemap: https://benefactor.cc/sitemap.xml',
  ], 'production artifact must allow crawling and advertise its canonical sitemap');
  assert.equal((await readFile(join(root, 'CNAME'), 'utf8')).trim(), 'benefactor.cc');
  await readFile(join(root, '.nojekyll'));
});

test('every indexed page ships the shared accessible three-theme header', async () => {
  const xml = await readFile(join(root, 'sitemap.xml'), 'utf8');
  const urls = [...xml.matchAll(/<loc>(.*?)<\/loc>/g)].map(match => match[1]);
  assert.ok(urls.length > 0);
  for (const url of urls) {
    const parsed = new URL(url);
    assert.equal(parsed.origin, new URL(site).origin);
    const route = parsed.pathname.slice(1);
    const html = await readFile(join(root, route, 'index.html'), 'utf8');
    const context = ' on ' + url;
    assert.match(html, /<html\b[^>]*\bdata-theme="medium"/i, 'wrong default' + context);
    const pickers = [...html.matchAll(/<select\b[^>]*\bid="theme-picker"[^>]*>[\s\S]*?<\/select>/gi)];
    assert.equal(pickers.length, 1, 'missing or duplicate theme picker' + context);
    const picker = pickers[0][0];
    assert.match(picker, /aria-label="Theme"/, 'missing accessible picker name' + context);
    const options = [...picker.matchAll(/<option\b([^>]*)>/gi)];
    assert.deepEqual(options.map(o => o[1].match(/\bvalue="([^"]+)"/)?.[1]), ['light','medium','dark'], 'theme options' + context);
    assert.deepEqual(options.filter(o => /\sselected(?:\s|$|=)/.test(o[1])).map(o => o[1].match(/\bvalue="([^"]+)"/)?.[1]), ['medium'], 'selected theme' + context);
    const toggle = [...html.matchAll(/<button\b[^>]*\bid="nav-toggle"[^>]*>/gi)];
    assert.equal(toggle.length, 1, 'navigation toggle count' + context);
    assert.match(toggle[0][0], /\baria-controls="nav-links"/, 'disclosure target' + context);
    assert.match(toggle[0][0], /\baria-expanded="false"/, 'initial disclosure state' + context);
    assert.match(toggle[0][0], /\baria-label="[^"]+"/, 'disclosure name' + context);
    assert.equal([...html.matchAll(/\bid="nav-links"/g)].length, 1, 'disclosure target count' + context);
    assert.match(html, /<meta\b[^>]*\bname="theme-color"[^>]*\bcontent="#e3e5e8"/i, 'default theme color' + context);
    assert.match(html, /benefactor-theme/, 'theme preference script' + context);
  }
  console.log('SITEWIDE_THEME_BUILD_PASS pages=' + urls.length);
});

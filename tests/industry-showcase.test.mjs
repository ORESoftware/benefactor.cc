import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const component = readFileSync(new URL('../src/components/IndustryShowcase.astro', import.meta.url), 'utf8');
const homepage = readFileSync(new URL('../src/pages/index.astro', import.meta.url), 'utf8');
const expected = [
  'Roofing companies', 'Plumbing companies', 'Pest control services',
  'Dental practices', 'Medical tourism clinics', 'Canadian ski resorts',
  'Aspen resorts', 'New York City venues', 'California law firms', 'Manufacturing sales',
];

test('showcase has exactly ten unique industry labels in the requested order', () => {
  const labels = [...component.matchAll(/\{ name: '([^']+)', focus: '[^']+', path: '[^']+' \}/g)].map(match => match[1]);
  assert.deepEqual(labels, expected);
  assert.equal(new Set(labels).size, 10);
});

test('industry showcase is explicitly illustrative and does not present customer endorsements', () => {
  assert.match(component, /examples of the markets/);
  assert.match(component, /Industry focus/);
  assert.doesNotMatch(component, /flagship customers|trusted by|our clients|customers served/i);
  assert.doesNotMatch(component, /<img\b|https?:\/\//i);
});

test('homepage includes the showcase exactly once before contact', () => {
  assert.equal([...homepage.matchAll(/<IndustryShowcase\s*\/>/g)].length, 1);
  assert.ok(homepage.indexOf('<IndustryShowcase />') < homepage.indexOf('id="contact"'));
  assert.ok(homepage.indexOf('id="contact"') >= 0);
});

test('showcase retains accessible heading, list, decorative icons, and responsive layouts', () => {
  assert.match(component, /aria-labelledby="industry-showcase-heading"/);
  assert.match(component, /<h2 id="industry-showcase-heading">/);
  assert.match(component, /<ul[^>]*role="list"/);
  assert.match(component, /<li class="industry-showcase__tile">/);
  assert.match(component, /aria-hidden="true" focusable="false"/);
  for (const columns of [5, 3, 2]) {
    assert.ok(component.includes(`repeat(${columns}, minmax(0, 1fr))`));
  }
  assert.match(component, /@media \(max-width: 360px\)/);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GROUPS, isSection, PAGE, PAGES } from '../src/settings/pages.ts';

test('every Settings page has one id, one name and a one-line description', () => {
  assert.equal(new Set(PAGES.map((p) => p.id)).size, PAGES.length);
  assert.equal(new Set(PAGES.map((p) => p.label)).size, PAGES.length);
  for (const p of PAGES) {
    assert.match(p.description, /^[A-Z].*\.$/, p.id);
    assert.ok(p.description.length <= 160, `${p.id} description is one line`);
    assert.equal(PAGE[p.id], p);
  }
  assert.ok(GROUPS.every(([, pages]) => pages.length > 0), 'no empty groups');
});

test('links made before the pages were regrouped still open a page', () => {
  for (const id of ['folders', 'servers', 'quality', 'files', 'indexers', 'clients', 'lists', 'people', 'signin', 'notifications', 'integrations', 'health', 'cleanup', 'keys', 'import', 'account']) {
    assert.ok(isSection(id), id);
  }
  assert.equal(isSection('constructor'), false);
  assert.equal(isSection(null), false);
});

test('people who are not admins see their account, profiles, devices, Home, lists, notifications and their player choices', () => {
  assert.deepEqual(PAGES.filter((p) => p.member).map((p) => p.id).sort(), ['account', 'audio', 'devices', 'home', 'lists', 'notifications', 'player', 'profiles']);
});

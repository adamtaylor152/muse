import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultTemplates, EVENT_TYPES, escapeHtml, preview, render, sampleEvent } from '../src/index.ts';

test('render fills placeholders and derived name', () => {
  const r = render({ title: '{{name}}', body: '{{ title }} in {{quality}} for {{user}}' },
    { type: 'imported', title: 'Severance', year: 2022, episode: 'S02E01', quality: 'WEB-DL', user: 'sam' });
  assert.equal(r.title, 'Severance (2022) S02E01');
  assert.equal(r.body, 'Severance in WEB-DL for sam');
});

test('missing and unknown fields render empty; fully empty lines are dropped', () => {
  const r = render({ title: 'Hi {{title}}{{nope}}', body: 'Line one {{title}}\nQuality: {{quality}}\nStatic line' }, { type: 'grabbed', title: 'X' });
  assert.equal(r.title, 'Hi X');
  assert.equal(r.body, 'Line one X\nStatic line');
});

test('substituted values are not re-expanded and prototype keys are ignored', () => {
  const r = render({ title: '{{title}}', body: '{{constructor}}{{toString}}' }, { type: 'test', title: '{{user}}', user: 'secret' });
  assert.equal(r.title, '{{user}}');
  assert.equal(r.body, '');
});

test('escape function applies only to values', () => {
  const r = render({ title: '<b>{{title}}</b>', body: '' }, { type: 'test', title: 'Tom & <Jerry>' }, escapeHtml);
  assert.equal(r.title, '<b>Tom &amp; &lt;Jerry&gt;</b>');
});

test('every event type has a default template that previews cleanly', () => {
  for (const type of EVENT_TYPES) {
    const r = preview(defaultTemplates[type], type);
    assert.ok(r.title.length > 0, type);
    assert.doesNotMatch(r.title + r.body, /\{\{|undefined|null/, type);
    assert.equal(sampleEvent(type).type, type);
  }
  assert.equal(preview(defaultTemplates.failed, 'failed').title, 'Download failed: Pioneer One (2010) S01E01');
  assert.match(preview(defaultTemplates['request.created'], 'request.created').body, /Requested by: Alex/);
});

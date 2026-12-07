import assert from 'node:assert/strict';
import { test } from 'node:test';
import { child, children, decodeEntities, escapeXml, parseXml, textOf } from '../src/xml.ts';
import { decodeResponse, encodeCall } from '../src/xmlrpc.ts';
import { magnetInfoHash, torrentInfoHash } from '../src/torrent.ts';
import { TORRENT, TORRENT_HASH } from './stub.ts';

test('parses elements, attributes, self-closing tags and namespaces', () => {
  const root = parseXml(`<?xml version="1.0" encoding="UTF-8"?>
    <!-- comment -->
    <rss version="2.0" xmlns:torznab="http://torznab.com/schemas/2015/feed">
      <channel><item a='single' b="double"><torznab:attr name="seeders" value="12"/></item></channel>
    </rss>`);
  assert.equal(root.name, 'rss');
  assert.equal(root.attrs.version, '2.0');
  const item = child(child(root, 'channel'), 'item')!;
  assert.deepEqual(item.attrs, { a: 'single', b: 'double' });
  assert.equal(children(item, 'torznab:attr')[0]!.attrs.value, '12');
});

test('decodes entities in text and attributes, keeps CDATA verbatim', () => {
  const root = parseXml('<a t="x &amp; y &quot;z&quot; &#39;q&apos;"><b>&lt;tag&gt; &#x263A; &#9731;</b><c><![CDATA[raw &amp; <b>bold</b>]]></c></a>');
  assert.equal(root.attrs.t, `x & y "z" 'q'`);
  assert.equal(textOf(root, 'b'), '<tag> ☺ ☃');
  assert.equal(textOf(root, 'c'), 'raw &amp; <b>bold</b>');
});

test('leaves unknown entities alone and ignores DOCTYPE entity definitions', () => {
  const root = parseXml('<!DOCTYPE x [<!ENTITY boom "BOOM">]><x>&boom; &nbsp; &#0;</x>');
  assert.equal(root.text, '&boom; &nbsp; &#0;');
  assert.equal(decodeEntities('&amp;amp;'), '&amp;');
  assert.equal(escapeXml(`<a href="x">'&'</a>`), '&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;');
});

test('rejects malformed documents with a plain error', () => {
  assert.throws(() => parseXml('<a><b></a>'), /Malformed XML/);
  assert.throws(() => parseXml('<a>'), /unclosed <a>/);
  assert.throws(() => parseXml('just text'), /no root element/);
  assert.throws(() => parseXml('<a><![CDATA[oops</a>'), /Malformed XML/);
  assert.throws(() => parseXml('<a>'.repeat(300) + '</a>'.repeat(300)), /nested too deeply/);
});

test('XML-RPC round trip: encodes params and decodes typed responses', () => {
  const body = encodeCall('d.multicall2', ['', 'main', 7, true, new Uint8Array([1, 2]), ['x'], { k: 'v & w' }]);
  assert.match(body, /<methodName>d\.multicall2<\/methodName>/);
  assert.match(body, /<i4>7<\/i4>.*<boolean>1<\/boolean>.*<base64>AQI=<\/base64>/);
  assert.match(body, /<member><name>k<\/name><value><string>v &amp; w<\/string><\/value><\/member>/);
  const out = decodeResponse(`<?xml version="1.0"?><methodResponse><params><param><value><array><data>
    <value><array><data><value><string>ABC</string></value><value><i8>5000000000</i8></value><value>plain</value><value><boolean>0</boolean></value></data></array></value>
  </data></array></value></param></params></methodResponse>`);
  assert.deepEqual(out, [['ABC', 5000000000, 'plain', false]]);
  assert.throws(
    () => decodeResponse('<methodResponse><fault><value><struct><member><name>faultCode</name><value><int>-506</int></value></member><member><name>faultString</name><value><string>Method not defined</string></value></member></struct></value></fault></methodResponse>'),
    /Method not defined/,
  );
});

test('computes torrent and magnet info hashes', () => {
  assert.equal(torrentInfoHash(TORRENT), TORRENT_HASH);
  assert.throws(() => torrentInfoHash(new TextEncoder().encode('<html>')), /valid torrent/);
  assert.equal(magnetInfoHash('magnet:?xt=urn:btih:ABCDEF0123456789ABCDEF0123456789ABCDEF01'), 'abcdef0123456789abcdef0123456789abcdef01');
  // base32 form of 0x00…00ff…: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB" -> hash ending in 01
  assert.equal(magnetInfoHash('magnet:?xt=urn:btih:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAB'), '0000000000000000000000000000000000000001');
  assert.equal(magnetInfoHash('magnet:?dn=nohash'), undefined);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  assertSafeSpeakerUrl,
  buildDidlLiteMetadata,
  buildMdnsPtrQuery,
  buildMdnsQuery,
  decodeCastMessage,
  encodeCastPacket,
  mergePhysicalEndpoints,
  parseMdnsPacket,
  parseSonosZoneGroupState,
  parseSsdpPacket,
  parseUpnpDeviceXml,
  type DiscoveredEndpoint,
} from '../src/index.ts';

test('mergePhysicalEndpoints deduplicates multi-protocol speakers by MAC/IP and honors priority + overrides', () => {
  const now = new Date().toISOString();
  const endpoints: DiscoveredEndpoint[] = [
    {
      protocol: 'dlna',
      endpointId: 'uuid:RINCON_AABBCCDDEEFF01400',
      name: 'Living Room',
      host: '192.168.1.40',
      port: 1400,
      udn: 'uuid:RINCON_AABBCCDDEEFF01400',
      capabilities: ['play', 'pause', 'stop', 'volume'],
      lastSeenAt: now,
    },
    {
      protocol: 'airplay',
      endpointId: 'airplay-living',
      name: 'Living Room',
      host: '192.168.1.40',
      port: 7000,
      mac: 'aa:bb:cc:dd:ee:ff',
      capabilities: ['play', 'pause', 'stop', 'volume'],
      lastSeenAt: now,
    },
    {
      protocol: 'sonos',
      endpointId: 'RINCON_AABBCCDDEEFF01400',
      name: 'Living Room',
      host: '192.168.1.40',
      port: 1400,
      mac: 'AA:BB:CC:DD:EE:FF',
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'mute', 'group'],
      lastSeenAt: now,
    },
    {
      protocol: 'connect',
      endpointId: 'tab-1',
      name: 'MacBook Chrome',
      host: '192.168.1.10',
      port: 0,
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'queue'],
      lastSeenAt: now,
    },
    {
      protocol: 'connect',
      endpointId: 'tab-2',
      name: 'iPhone Safari',
      host: '192.168.1.10',
      port: 0,
      capabilities: ['play', 'pause', 'stop', 'seek', 'volume', 'queue'],
      lastSeenAt: now,
    },
  ];

  const merged = mergePhysicalEndpoints(endpoints);
  assert.equal(merged.length, 3, '3 endpoints on 192.168.1.40 merge into 1 physical speaker + 2 separate Connect tabs');
  const living = merged.find((p) => p.name === 'Living Room');
  assert.ok(living);
  assert.equal(living.primaryProtocol, 'sonos', 'Sonos wins protocol priority over AirPlay and DLNA');
  assert.deepEqual(living.protocols, ['sonos', 'airplay', 'dlna']);
  assert.ok(living.capabilities.includes('group'));

  // Preferred protocol override switches primary protocol cleanly
  const overridden = mergePhysicalEndpoints(endpoints, {
    overrides: new Map([[living.id, { preferredProtocol: 'airplay', customName: 'Main Lounge' }]]),
  });
  const renamed = overridden.find((p) => p.id === living.id);
  assert.equal(renamed?.name, 'Main Lounge');
  assert.equal(renamed?.primaryProtocol, 'airplay');
});

test('SSDP, UPnP device XML, DIDL-Lite, and Sonos ZoneGroupTopology parsers handle real payloads', () => {
  const ssdp = parseSsdpPacket(
    'HTTP/1.1 200 OK\r\nLOCATION: http://192.168.1.40:1400/xml/device_description.xml\r\nST: urn:schemas-upnp-org:device:ZonePlayer:1\r\nUSN: uuid:RINCON_11223344556601400::urn:schemas-upnp-org:device:ZonePlayer:1\r\n\r\n',
    '192.168.1.40',
  );
  assert.equal(ssdp?.location, 'http://192.168.1.40:1400/xml/device_description.xml');

  const desc = parseUpnpDeviceXml(
    `<root><device><roomName>Studio</roomName><manufacturer>Sonos, Inc.</manufacturer><modelName>Sonos Era 300</modelName><UDN>uuid:RINCON_11223344556601400</UDN><serviceList><service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>/MediaRenderer/AVTransport/Control</controlURL></service></serviceList></device></root>`,
    'http://192.168.1.40:1400/xml/device_description.xml',
  );
  assert.equal(desc?.friendlyName, 'Studio');
  assert.equal(desc?.mac, '112233445566');
  assert.equal(desc?.services[0]?.controlUrl, 'http://192.168.1.40:1400/MediaRenderer/AVTransport/Control');

  const didl = buildDidlLiteMetadata({
    title: 'Neon & Rain',
    artist: 'Velvet Pulse',
    album: 'Midnight Signals',
    streamUrl: 'http://192.168.1.2:4000/api/music/players/stream/tok.flac',
    contentType: 'audio/flac',
    durationSec: 215,
  });
  assert.ok(didl.includes('Neon &amp; Rain'));
  assert.ok(didl.includes('duration="00:03:35"'));

  const groups = parseSonosZoneGroupState(
    `<ZoneGroupState>&lt;ZoneGroups&gt;&lt;ZoneGroup Coordinator="RINCON_AAA" ID="RINCON_AAA:1"&gt;&lt;ZoneGroupMember UUID="RINCON_AAA" ZoneName="Studio"/&gt;&lt;ZoneGroupMember UUID="RINCON_BBB" ZoneName="Kitchen"/&gt;&lt;ZoneGroupMember UUID="RINCON_SUB" Invisible="1"/&gt;&lt;/ZoneGroup&gt;&lt;/ZoneGroups&gt;</ZoneGroupState>`,
  );
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.coordinatorUdn, 'RINCON_AAA');
  assert.deepEqual(groups[0]!.memberUdns, ['RINCON_AAA', 'RINCON_BBB']);
});

test('CastV2 protobuf CastMessage encode/decode and mDNS PTR query builder round-trip cleanly', () => {
  const frame = {
    sourceId: 'sender-0',
    destinationId: 'receiver-0',
    namespace: 'urn:x-cast:com.google.cast.receiver',
    payloadUtf8: JSON.stringify({ type: 'GET_STATUS', requestId: 42 }),
  };
  const wire = encodeCastPacket(frame);
  const bodyLen = wire.readUInt32BE(0);
  assert.equal(bodyLen, wire.length - 4);
  const decoded = decodeCastMessage(wire.subarray(4));
  assert.deepEqual(decoded, frame);

  const query = buildMdnsPtrQuery('_googlecast._tcp.local');
  const parsed = parseMdnsPacket(query);
  assert.ok(parsed);
  assert.equal(parsed.ptrs.length, 0);
  const srvQuery = buildMdnsQuery('LivingRoom._googlecast._tcp.local', 33);
  assert.ok(srvQuery.length > 16);
});

test('SSRF destination policy, UPnP relative URLBase resolution, MAC identity preservation, and explicit null ungrouping', async () => {
  await assert.rejects(() => assertSafeSpeakerUrl('http://127.0.0.1:1400/xml/device_description.xml'));
  await assert.rejects(() => assertSafeSpeakerUrl('http://169.254.169.254/latest/meta-data/'));
  await assert.rejects(() => assertSafeSpeakerUrl('http://localhost:4000/api/health'));
  const lanOk = await assertSafeSpeakerUrl('http://192.168.1.40:1400/xml/device_description.xml');
  assert.equal(lanOk.hostname, '192.168.1.40');

  // Relative UPnP controlURL must resolve against description path (and URLBase when present)
  const relDesc = parseUpnpDeviceXml(
    `<root><device><friendlyName>AV Receiver</friendlyName><serviceList><service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType><controlURL>AVTransport/control</controlURL></service></serviceList></device></root>`,
    'http://192.168.1.50:8080/xml/description.xml',
  );
  assert.equal(relDesc?.services[0]?.controlUrl, 'http://192.168.1.50:8080/xml/AVTransport/control');

  // Later MAC discovery preserves the canonical IP-based player ID & retains live group state when static attaches
  const now = new Date().toISOString();
  const knownIds = new Map<string, string>();
  const ipOnly = mergePhysicalEndpoints([{
    protocol: 'sonos',
    endpointId: 'sonos:192.168.1.90:1400',
    name: 'Patio',
    host: '192.168.1.90',
    port: 1400,
    capabilities: ['play', 'pause', 'stop', 'volume', 'group'],
    staticConfigId: 'cfg-1',
    lastSeenAt: now,
  }], { knownIds });
  const initialId = ipOnly[0]!.id;

  const afterMacScan = mergePhysicalEndpoints([
    {
      protocol: 'sonos',
      endpointId: 'RINCON_99887766554401400',
      name: 'Patio',
      host: '192.168.1.90',
      port: 1400,
      mac: '998877665544',
      groupId: 'RINCON_111:1',
      groupCoordinatorId: 'RINCON_111',
      capabilities: ['play', 'pause', 'stop', 'volume', 'group'],
      lastSeenAt: now,
    },
    {
      protocol: 'sonos',
      endpointId: 'RINCON_99887766554401400',
      name: 'Patio Custom',
      host: '192.168.1.90',
      port: 1400,
      mac: '998877665544',
      capabilities: ['play', 'pause', 'stop', 'volume', 'group'],
      staticConfigId: 'cfg-1',
      lastSeenAt: now,
    },
  ], { knownIds });
  assert.equal(afterMacScan.length, 1);
  assert.equal(afterMacScan[0]!.id, initialId, 'Canonical ID must remain stable after MAC discovery');
  assert.equal(afterMacScan[0]!.groupCoordinatorId, 'RINCON_111', 'Static attachment must retain discovered group state');

  // Explicit null in runtime overlay clears discovered group state after ungrouping
  const ungrouped = mergePhysicalEndpoints(afterMacScan[0]!.endpoints, {
    knownIds,
    runtime: new Map([[initialId, { groupId: null, groupCoordinatorId: null }]]),
  });
  assert.equal(ungrouped[0]!.groupId, null);
  assert.equal(ungrouped[0]!.groupCoordinatorId, null);
});

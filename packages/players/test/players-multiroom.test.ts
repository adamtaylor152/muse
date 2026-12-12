import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  computeGroupVolumes,
  mergePhysicalEndpoints,
  PlayerManager,
  type DiscoveredEndpoint,
  type PlayerProvider,
} from '../src/index.ts';

function makeMockProvider(
  protocol: 'sonos' | 'cast',
  endpoints: DiscoveredEndpoint[],
  log: Array<{ op: string; ep: string; arg?: unknown }>,
  opts: { failVolumeOn?: Set<string>; failGroupOn?: Set<string> } = {},
): PlayerProvider {
  return {
    protocol,
    label: protocol === 'sonos' ? 'Sonos' : 'Google Cast',
    async discover() {
      return endpoints;
    },
    async playStream(ep) {
      log.push({ op: 'play', ep: ep.endpointId });
    },
    async pause(ep) {
      log.push({ op: 'pause', ep: ep.endpointId });
    },
    async stop(ep) {
      log.push({ op: 'stop', ep: ep.endpointId });
    },
    async setVolume(ep, volume) {
      if (opts.failVolumeOn?.has(ep.endpointId)) throw new Error('Speaker offline');
      log.push({ op: 'volume', ep: ep.endpointId, arg: volume });
    },
    async setMute(ep, muted) {
      log.push({ op: 'mute', ep: ep.endpointId, arg: muted });
    },
    ...(protocol === 'sonos'
      ? {
          async joinGroup(ep: DiscoveredEndpoint, coord: DiscoveredEndpoint) {
            if (opts.failGroupOn?.has(ep.endpointId)) throw new Error('Room unreachable');
            log.push({ op: 'join', ep: ep.endpointId, arg: coord.endpointId });
          },
          async leaveGroup(ep: DiscoveredEndpoint) {
            log.push({ op: 'leave', ep: ep.endpointId });
          },
        }
      : {}),
  };
}

test('computeGroupVolumes preserves relative room balance proportionally and equalizes in absolute mode', () => {
  const rooms = [
    { id: 'living', volume: 0.6 },
    { id: 'kitchen', volume: 0.4 },
  ];

  // Upward scaling: mean 0.5 -> 0.75 preserves ordering and hits target mean exactly
  const up = computeGroupVolumes(rooms, 0.75, 'proportional');
  assert.equal(up.get('living'), 0.8);
  assert.equal(up.get('kitchen'), 0.7);
  assert.equal((up.get('living')! + up.get('kitchen')!) / 2, 0.75);

  // Downward scaling: mean 0.5 -> 0.25 preserves 60:40 ratio
  const down = computeGroupVolumes(rooms, 0.25, 'proportional');
  assert.equal(down.get('living'), 0.3);
  assert.equal(down.get('kitchen'), 0.2);

  // Zero & full bounds
  const muted = computeGroupVolumes(rooms, 0, 'proportional');
  assert.equal(muted.get('living'), 0);
  assert.equal(muted.get('kitchen'), 0);

  const full = computeGroupVolumes(rooms, 1, 'proportional');
  assert.equal(full.get('living'), 1);
  assert.equal(full.get('kitchen'), 1);

  // Recovery from all-zero rooms
  const fromZero = computeGroupVolumes([{ id: 'a', volume: 0 }, { id: 'b', volume: 0 }], 0.4, 'proportional');
  assert.equal(fromZero.get('a'), 0.4);
  assert.equal(fromZero.get('b'), 0.4);

  // Absolute ("Sync Levels") mode sets every room equal
  const synced = computeGroupVolumes(rooms, 0.55, 'absolute');
  assert.equal(synced.get('living'), 0.55);
  assert.equal(synced.get('kitchen'), 0.55);
});

test('mergePhysicalEndpoints canonicalizes discovered Sonos RINCON group IDs and dissolves 1-room groups', () => {
  const now = new Date().toISOString();
  const eps: DiscoveredEndpoint[] = [
    {
      protocol: 'sonos',
      endpointId: 'RINCON_AAA',
      name: 'Living Room',
      host: '192.168.1.40',
      port: 1400,
      mac: 'AA:AA:AA:AA:AA:01',
      groupId: 'RINCON_AAA:1',
      groupCoordinatorId: 'RINCON_AAA',
      groupMemberIds: ['RINCON_AAA', 'RINCON_BBB'],
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      lastSeenAt: now,
    },
    {
      protocol: 'sonos',
      endpointId: 'RINCON_BBB',
      name: 'Kitchen',
      host: '192.168.1.41',
      port: 1400,
      mac: 'AA:AA:AA:AA:AA:02',
      groupId: 'RINCON_AAA:1',
      groupCoordinatorId: 'RINCON_AAA',
      groupMemberIds: ['RINCON_AAA', 'RINCON_BBB'],
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      lastSeenAt: now,
    },
  ];

  const merged = mergePhysicalEndpoints(eps);
  const living = merged.find((p) => p.name === 'Living Room')!;
  const kitchen = merged.find((p) => p.name === 'Kitchen')!;
  assert.equal(living.groupCoordinatorId, living.id, 'Coordinator ID should normalize from RINCON to canonical player ID');
  assert.equal(kitchen.groupCoordinatorId, living.id, 'Follower coordinator ID should match canonical player ID');
  assert.deepEqual(living.groupMemberIds, [living.id, kitchen.id]);
  assert.deepEqual(kitchen.groupMemberIds, [living.id, kitchen.id]);

  // Explicitly ungrouping Kitchen via runtime overlay dissolves the 2-room group for Living Room too
  const afterLeave = mergePhysicalEndpoints(eps, {
    runtime: new Map([[kitchen.id, { groupCoordinatorId: null, groupId: null, groupMemberIds: undefined }]]),
  });
  assert.equal(afterLeave.find((p) => p.id === kitchen.id)?.groupCoordinatorId, null);
  assert.equal(afterLeave.find((p) => p.id === living.id)?.groupCoordinatorId, null);
  assert.equal(afterLeave.find((p) => p.id === living.id)?.groupMemberIds, undefined);
});

test('PlayerManager Whole House groupAll, setGroupMembers, Master Group Volume/Mute, and ungroupAll', async () => {
  const now = new Date().toISOString();
  const log: Array<{ op: string; ep: string; arg?: unknown }> = [];
  const sonosEps: DiscoveredEndpoint[] = [
    {
      protocol: 'sonos',
      endpointId: 'RINCON_LIVING',
      name: 'Living Room',
      host: '192.168.1.40',
      port: 1400,
      mac: '00:0E:58:00:00:01',
      reportedVolume: 0.6,
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      lastSeenAt: now,
    },
    {
      protocol: 'sonos',
      endpointId: 'RINCON_KITCHEN',
      name: 'Kitchen',
      host: '192.168.1.41',
      port: 1400,
      mac: '00:0E:58:00:00:02',
      reportedVolume: 0.4,
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      lastSeenAt: now,
    },
    {
      protocol: 'sonos',
      endpointId: 'RINCON_BEDROOM',
      name: 'Bedroom',
      host: '192.168.1.42',
      port: 1400,
      mac: '00:0E:58:00:00:03',
      reportedVolume: 0.5,
      capabilities: ['play', 'pause', 'stop', 'volume', 'mute', 'group'],
      lastSeenAt: now,
    },
  ];
  const castEps: DiscoveredEndpoint[] = [
    {
      protocol: 'cast',
      endpointId: 'cast-office',
      name: 'Office Nest',
      host: '192.168.1.50',
      port: 8009,
      capabilities: ['play', 'pause', 'stop', 'volume'],
      lastSeenAt: now,
    },
  ];

  const mgr = new PlayerManager();
  mgr.registerProvider(makeMockProvider('sonos', sonosEps, log));
  mgr.registerProvider(makeMockProvider('cast', castEps, log));
  await mgr.discoverAll(50);

  const living = mgr.listPlayers().find((p) => p.name === 'Living Room')!;
  const kitchen = mgr.listPlayers().find((p) => p.name === 'Kitchen')!;
  const bedroom = mgr.listPlayers().find((p) => p.name === 'Bedroom')!;

  // Mark Kitchen as currently playing -> groupAll should automatically elect Kitchen as Whole House coordinator!
  mgr.updateRuntime(kitchen.id, { state: 'playing' });
  const wh = await mgr.groupAll();
  assert.equal(wh.protocol, 'sonos');
  assert.equal(wh.coordinatorId, kitchen.id);
  assert.equal(wh.memberIds.length, 3);
  assert.deepEqual(new Set(wh.joined), new Set([living.id, bedroom.id]));
  assert.equal(wh.failed.length, 0);

  // Verify all 3 rooms report canonical group membership and Cast speaker is untouched
  assert.equal(mgr.getPlayer(living.id)?.groupCoordinatorId, kitchen.id);
  assert.equal(mgr.getPlayer(bedroom.id)?.groupCoordinatorId, kitchen.id);
  assert.equal(mgr.getPlayer(kitchen.id)?.groupMemberIds?.length, 3);
  assert.equal(mgr.listPlayers().find((p) => p.name === 'Office Nest')?.groupCoordinatorId, null);

  // Master Group Volume (proportional): avg is (0.6 + 0.4 + 0.5) / 3 = 0.5 -> target 0.75
  log.length = 0;
  const gv = await mgr.setGroupVolume(kitchen.id, 0.75, { mode: 'proportional' });
  assert.equal(gv.failed.length, 0);
  assert.equal(gv.members.length, 3);
  assert.equal(mgr.getPlayer(living.id)?.volume, 0.8);
  assert.equal(mgr.getPlayer(bedroom.id)?.volume, 0.75);
  assert.equal(mgr.getPlayer(kitchen.id)?.volume, 0.7);
  assert.equal(gv.groupVolume, 0.75);

  // Master Group Volume (absolute / Sync Levels)
  const synced = await mgr.setGroupVolume(living.id, 0.45, { mode: 'absolute' });
  assert.equal(synced.groupVolume, 0.45);
  assert.equal(mgr.getPlayer(living.id)?.volume, 0.45);
  assert.equal(mgr.getPlayer(kitchen.id)?.volume, 0.45);
  assert.equal(mgr.getPlayer(bedroom.id)?.volume, 0.45);

  // Master Group Mute
  const gm = await mgr.setGroupMute(kitchen.id, true);
  assert.equal(gm.muted, true);
  assert.equal(gm.memberIds.length, 3);
  assert.equal(mgr.getPlayer(bedroom.id)?.muted, true);

  // Declarative setGroupMembers: remove Bedroom, keep Kitchen + Living Room
  const trimmed = await mgr.setGroupMembers(kitchen.id, [kitchen.id, living.id]);
  assert.deepEqual(trimmed.left, [bedroom.id]);
  assert.equal(trimmed.memberIds.length, 2);
  assert.equal(mgr.getPlayer(bedroom.id)?.groupCoordinatorId, null);

  // Reconcile with a follower (Living Room) promoted to new coordinator + Bedroom added
  const promoted = await mgr.setGroupMembers(living.id, [living.id, bedroom.id]);
  assert.equal(promoted.coordinatorId, living.id);
  assert.deepEqual(new Set(promoted.memberIds), new Set([living.id, bedroom.id]));
  assert.equal(mgr.getPlayer(kitchen.id)?.groupCoordinatorId, null);

  // ungroupAll detaches followers cleanly without invoking leaveGroup on the coordinator
  log.length = 0;
  const ungrouped = await mgr.ungroupAll({ protocol: 'sonos' });
  assert.deepEqual(ungrouped.ungrouped, [bedroom.id]);
  assert.deepEqual(log.filter((l) => l.op === 'leave').map((l) => l.ep), ['RINCON_BEDROOM']);
  assert.equal(mgr.getPlayer(living.id)?.groupCoordinatorId, null);
  assert.equal(mgr.getPlayer(bedroom.id)?.groupCoordinatorId, null);

  // Moving a former coordinator (Kitchen, leading Bedroom) into Living Room's group preserves Kitchen's new coordinator
  // and cleanly dissolves Bedroom's stale association with Kitchen.
  await mgr.joinGroup(bedroom.id, kitchen.id);
  assert.equal(mgr.getPlayer(bedroom.id)?.groupCoordinatorId, kitchen.id);
  await mgr.joinGroup(kitchen.id, living.id);
  assert.equal(mgr.getPlayer(kitchen.id)?.groupCoordinatorId, living.id);
  assert.deepEqual(new Set(mgr.getPlayer(living.id)?.groupMemberIds), new Set([living.id, kitchen.id]));
  assert.equal(mgr.getPlayer(bedroom.id)?.groupCoordinatorId, null);

  // Reject non-groupable coordinator in setGroupMembers
  const castSpeaker = mgr.listPlayers().find((p) => p.name === 'Office Nest')!;
  await assert.rejects(() => mgr.setGroupMembers(castSpeaker.id, [castSpeaker.id]), /does not support/);
});

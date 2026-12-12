// JSON Schema (Draft 2020-12 / Fastify AJV compatible) definitions for @muse/music-protocol.

export const MOBILE_PLATFORMS = ['ios', 'ipados', 'watchos', 'android', 'wearos'] as const;
export const MOBILE_STREAM_PROFILES = ['original', 'high', 'medium', 'low'] as const;
export const MOBILE_AUDIO_FORMATS = ['aac', 'opus', 'mp3', 'flac'] as const;

export const MOBILE_LOGIN_BODY_SCHEMA = {
  type: 'object',
  required: ['username', 'password', 'clientDeviceId', 'deviceName', 'platform'],
  additionalProperties: false,
  properties: {
    username: { type: 'string', minLength: 1, maxLength: 160 },
    password: { type: 'string', minLength: 1, maxLength: 256 },
    clientDeviceId: { type: 'string', minLength: 4, maxLength: 120, pattern: '^[a-zA-Z0-9._:-]+$' },
    deviceName: { type: 'string', minLength: 1, maxLength: 120 },
    platform: { enum: [...MOBILE_PLATFORMS] },
    appVersion: { type: ['string', 'null'], maxLength: 40 },
  },
} as const;

export const MOBILE_PAIR_CREATE_BODY_SCHEMA = {
  type: ['object', 'null'],
  additionalProperties: false,
  properties: {
    serverName: { type: 'string', minLength: 1, maxLength: 80 },
    lanUrl: { type: 'string', maxLength: 500 },
    publicUrl: { type: ['string', 'null'], maxLength: 500 },
  },
} as const;

export const MOBILE_PAIR_REDEEM_BODY_SCHEMA = {
  type: 'object',
  required: ['code', 'clientDeviceId', 'deviceName', 'platform'],
  additionalProperties: false,
  properties: {
    code: { type: 'string', minLength: 6, maxLength: 32 },
    clientDeviceId: { type: 'string', minLength: 4, maxLength: 120, pattern: '^[a-zA-Z0-9._:-]+$' },
    deviceName: { type: 'string', minLength: 1, maxLength: 120 },
    platform: { enum: [...MOBILE_PLATFORMS] },
    appVersion: { type: ['string', 'null'], maxLength: 40 },
  },
} as const;

export const MOBILE_REFRESH_BODY_SCHEMA = {
  type: 'object',
  required: ['refreshToken'],
  additionalProperties: false,
  properties: {
    refreshToken: { type: 'string', minLength: 20, maxLength: 256 },
    deviceName: { type: 'string', minLength: 1, maxLength: 120 },
    appVersion: { type: ['string', 'null'], maxLength: 40 },
  },
} as const;

export const BATCH_OFFLINE_MANIFEST_BODY_SCHEMA = {
  type: 'object',
  required: ['items'],
  additionalProperties: false,
  properties: {
    items: {
      type: 'array',
      minItems: 1,
      maxItems: 50,
      items: {
        type: 'object',
        required: ['kind'],
        additionalProperties: false,
        properties: {
          kind: { enum: ['liked', 'playlist', 'album'] },
          id: { type: 'string', format: 'uuid' },
          mbid: { type: 'string', minLength: 4, maxLength: 80 },
        },
      },
    },
    profile: { enum: [...MOBILE_STREAM_PROFILES] },
    format: { enum: [...MOBILE_AUDIO_FORMATS] },
  },
} as const;

export const SYNC_QUERY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    cursor: { type: 'string', maxLength: 512 },
    limit: { type: 'string', pattern: '^\\d{1,4}$' },
  },
} as const;

export const AUTOMOTIVE_TREE_QUERY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    parentId: { type: 'string', maxLength: 160 },
    limit: { type: 'string', pattern: '^\\d{1,3}$' },
  },
} as const;

export const AUTOMOTIVE_SEARCH_QUERY_SCHEMA = {
  type: 'object',
  required: ['q'],
  additionalProperties: false,
  properties: {
    q: { type: 'string', minLength: 1, maxLength: 160 },
    kind: { enum: ['all', 'track', 'album', 'artist', 'playlist', 'radio'] },
    limit: { type: 'string', pattern: '^\\d{1,2}$' },
  },
} as const;

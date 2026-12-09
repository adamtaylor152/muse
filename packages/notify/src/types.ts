export type EventType =
  | 'grabbed' | 'imported' | 'upgraded' | 'failed'
  | 'request.created' | 'request.approved' | 'request.declined' | 'request.available'
  | 'issue.created' | 'issue.resolved' | 'health'
  | 'playback.started' | 'playback.transcode' | 'playback.concurrent' | 'media.digest'
  | 'test';

export const EVENT_TYPES: readonly EventType[] = [
  'grabbed', 'imported', 'upgraded', 'failed',
  'request.created', 'request.approved', 'request.declined', 'request.available',
  'issue.created', 'issue.resolved', 'health',
  'playback.started', 'playback.transcode', 'playback.concurrent', 'media.digest',
  'test',
];

export type MediaKind = 'movie' | 'series' | 'album';

export interface NotifyEvent {
  type: EventType;
  title: string;
  year?: number;
  kind?: MediaKind;
  episode?: string;
  quality?: string;
  user?: string;
  message?: string;
  imageUrl?: string;
  url?: string;
}

export interface Template { title: string; body: string }
export interface Rendered { title: string; body: string }

export interface PushSubscription { endpoint: string; keys: { p256dh: string; auth: string } }
export interface VapidKeys { publicKey: string; privateKey: string }

export type ChannelConfig =
  | { type: 'discord'; webhookUrl: string; username?: string; avatarUrl?: string }
  | { type: 'telegram'; botToken: string; chatId: string; apiUrl?: string; silent?: boolean }
  | { type: 'ntfy'; serverUrl?: string; topic: string; token?: string; username?: string; password?: string; priority?: 1 | 2 | 3 | 4 | 5 }
  | { type: 'pushover'; appToken: string; userKey: string; priority?: -2 | -1 | 0 | 1 | 2; device?: string }
  | { type: 'webhook'; url: string; method?: 'POST' | 'PUT' | 'PATCH'; headers?: Record<string, string> }
  | { type: 'apprise'; serverUrl: string; urls?: string; key?: string; tag?: string }
  | {
      type: 'email'; host: string; port?: number; secure?: boolean; starttls?: 'auto' | 'required' | 'never';
      username?: string; password?: string; from: string; to: string[]; clientName?: string; rejectUnauthorized?: boolean;
    }
  | { type: 'webpush'; subscription: PushSubscription; vapid: VapidKeys & { subject: string }; ttl?: number; urgency?: 'very-low' | 'low' | 'normal' | 'high' };

export type ChannelType = ChannelConfig['type'];

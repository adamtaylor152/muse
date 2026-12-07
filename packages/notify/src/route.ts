import type { EventType, MediaKind, NotifyEvent } from './types.ts';

export interface RouteRule {
  channelId: string;
  /** When set, the rule is personal: it only matches events whose `user` is one of these (e.g. a requester's own requests). */
  userIds?: string[];
  eventTypes: EventType[];
  kinds?: MediaKind[];
}

/** Channel ids that should receive this event, de-duplicated, in rule order. */
export function route(event: NotifyEvent, rules: RouteRule[]): string[] {
  const out = new Set<string>();
  for (const r of rules) {
    if (!r.eventTypes.includes(event.type)) continue;
    if (r.kinds?.length && (!event.kind || !r.kinds.includes(event.kind))) continue;
    if (r.userIds && (!event.user || !r.userIds.includes(event.user))) continue;
    out.add(r.channelId);
  }
  return [...out];
}

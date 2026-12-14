// Adapters that connect the Notifier to the rest of the system without those modules importing
// this package: each target declares a small structural interface and these functions fill it.

import type { Notifier } from "./scheduler.ts";
import type { Channel } from "./types.ts";
import type { Clock } from "../../core/src/clock.ts";
import type { RecipientCheck } from "../../blooio/src/outbound-queue.ts";

/**
 * For packages/blooio OutboundQueue `AppChecks.recipient` (the Postgres queue, platform.outbound). A
 * Notifier delivery is queued with its delivery id as the row id; once every item in it was seen on
 * another surface, a message still waiting in the queue (quiet hours, the unanswered cap) is not sent.
 * Other rows pass through to `next`, which keeps the existing member checks.
 */
export function queuePolicy<R extends { id: string }>(
  notifier: Pick<Notifier, "stillNeeded">,
  clock: Clock,
  next?: (row: R, agentInitiated: boolean) => RecipientCheck | Promise<RecipientCheck>,
) {
  return async (row: R, agentInitiated: boolean): Promise<RecipientCheck> => {
    if (row.id.startsWith("ntf_") && !(await notifier.stillNeeded(row.id, clock.now()))) return { ok: false, reason: "notification_obsolete" };
    return next ? next(row, agentInitiated) : { ok: true };
  };
}

/** The part of packages/blooio OutboundQueue the sink uses (its pool and `enqueue`). */
export interface QueueLike<T> {
  readonly sql: T;
  enqueue(tx: T, items: Array<{ id: string; to: string; kind: "proactive" | "transactional"; text: string; timeZone: string; channel?: Channel }>): Promise<void>;
}

/** Ordered multi-channel fallback chain so iMessage/Blooio is never a single point of failure. */
export const DEFAULT_CHANNEL_FALLBACK_ORDER: readonly Channel[] = [
  "imessage",
  "sms",
  "rcs",
  "whatsapp",
  "telegram",
  "mcp",
];

export interface FallbackChannelOptions {
  unavailable?: Iterable<Channel>;
  available?: Iterable<Channel>;
  fallbackOrder?: readonly Channel[];
}

/**
 * Selects the preferred delivery channel when healthy/available, or walks the fallback chain
 * (`imessage -> sms -> rcs -> whatsapp -> telegram -> mcp`) to find the first healthy channel.
 */
export function selectFallbackChannel(
  preferred: Channel,
  opts: FallbackChannelOptions = {},
): Channel | null {
  const unavailable = new Set<Channel>(opts.unavailable ?? []);
  const available = opts.available !== undefined ? new Set<Channel>(opts.available) : null;
  const usable = (ch: Channel): boolean => !unavailable.has(ch) && (available === null || available.has(ch));
  if (usable(preferred)) return preferred;
  const order = opts.fallbackOrder ?? DEFAULT_CHANNEL_FALLBACK_ORDER;
  for (const candidate of order) {
    if (candidate !== preferred && usable(candidate)) return candidate;
  }
  return null;
}

export interface QueueSinkOptions<T> {
  /** Optional per-channel queues (e.g. Twilio 10DLC SMS, RCS, WhatsApp, Telegram, MCP inbox). */
  channelQueues?: Partial<Record<Channel, QueueLike<T>>>;
  unavailableChannels?: Iterable<Channel> | (() => Iterable<Channel>);
  availableChannels?: Iterable<Channel> | (() => Iterable<Channel>);
  fallbackOrder?: readonly Channel[];
}

/**
 * Turns the Postgres OutboundQueue (and optional per-channel fallback queues) into the Notifier's
 * sink. Preserves `x.channel` on the enqueued item and automatically selects a healthy fallback
 * channel when the preferred channel is unavailable.
 */
export function queueSink<T>(queue: QueueLike<T>, opts: QueueSinkOptions<T> = {}) {
  if (!queue || typeof queue.enqueue !== "function") throw new Error("queueSink needs a queue with an enqueue function");
  for (const [channel, channelQueue] of Object.entries(opts.channelQueues ?? {})) {
    if (!channelQueue || typeof channelQueue.enqueue !== "function") throw new Error(`queueSink channel queue for ${channel} needs an enqueue function`);
  }
  return {
    enqueue: (x: { idempotencyKey: string; channel: Channel; to: string; text: string; kind: "proactive" | "transactional"; timeZone: string; briefId: string }) => {
      const unavailable = typeof opts.unavailableChannels === "function" ? opts.unavailableChannels() : opts.unavailableChannels;
      const available = typeof opts.availableChannels === "function" ? opts.availableChannels() : opts.availableChannels;
      const resolvedChannel = selectFallbackChannel(x.channel, {
        unavailable,
        available,
        fallbackOrder: opts.fallbackOrder,
      }) ?? x.channel;
      const targetQueue = opts.channelQueues?.[resolvedChannel] ?? queue;
      return targetQueue.enqueue(targetQueue.sql, [
        {
          id: x.idempotencyKey,
          to: x.to,
          kind: x.kind,
          text: x.text,
          timeZone: x.timeZone,
          channel: resolvedChannel,
        },
      ]);
    },
  };
}

/** For the iMessage/SMS agent and plugin-network's NetworkStore.readUpdates. */
export function threadHooks(notifier: Pick<Notifier, "threadReply" | "readUpdates">, now: () => number) {
  return {
    inbound: (personId: string, channel: Channel) => notifier.threadReply(personId, channel, now()),
    readUpdates: async (personId: string, channel: Channel = "imessage") =>
      ({ items: (await notifier.readUpdates(personId, channel, now())).map(i => ({ summary: i.summary })) }),
  };
}

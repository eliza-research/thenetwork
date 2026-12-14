/**
 * Shared wire-protocol helpers for Autonomous Corporation Digital Twins (`/mock/corp/*`):
 * - `Idempotency-Key` deduplication with SHA-256 request body hash conflict detection (`409`).
 * - Deterministic `limit` / `cursor` pagination for list endpoints.
 * - Signed webhook dispatch + recording to `webhooks-sink`.
 */

import {
  jsonResponse,
  sha256Hex,
  stableJsonStringify,
  type ServiceContext,
  type ServiceResult,
} from "./http-helpers.ts";
import { getWebhooksSinkTwinState } from "./services/webhooks-sink.ts";
import type {
  CorpIdempotencyEntry,
  MockServiceName,
  WebhookSubscription,
} from "./state.ts";

export interface CorpIdempotencyHandle {
  /** If defined, immediately return this replayed or conflict `ServiceResult`. */
  readonly hit?: ServiceResult;
  /** Call before returning a mutating response to persist it under the `Idempotency-Key`. */
  readonly save: (status: number, body: Record<string, unknown>) => void;
}

/**
 * In-flight reservations, keyed by the session's idempotency map. A key is
 * reserved synchronously at begin() so a concurrent duplicate cannot also
 * execute the mutation while the first request is still running: previously
 * both begins missed, both handlers ran, and only the first save() won the
 * stored response — the side effect still happened twice.
 */
const inFlight = new WeakMap<object, Map<string, string>>();

export function beginCorpIdempotency(
  ctx: ServiceContext,
  service: MockServiceName,
  req: Request,
  path: string,
  body: Record<string, unknown>,
): CorpIdempotencyHandle {
  const rawKey = (req.headers.get("idempotency-key") ?? req.headers.get("x-idempotency-key") ?? "").trim();
  if (!rawKey) {
    return {
      save: () => {},
    };
  }

  const compositeKey = `${service}:${req.method.toUpperCase()}:${path}:${rawKey}`;
  const bodyHash = sha256Hex(stableJsonStringify(body));
  const existing = ctx.state.corp.idempotency.get(compositeKey);
  const reserved = inFlight.get(ctx.state.corp.idempotency);
  const reservedHash = reserved?.get(compositeKey);
  if (!existing && reservedHash !== undefined) {
    const conflict = reservedHash !== bodyHash;
    return {
      hit: {
        service,
        response: jsonResponse(
          {
            ok: false,
            code: conflict ? "IDEMPOTENCY_CONFLICT" : "IDEMPOTENCY_IN_PROGRESS",
            error: conflict
              ? `Idempotency-Key '${rawKey}' was already used with a different request payload.`
              : `Idempotency-Key '${rawKey}' is already in progress.`,
          },
          409,
        ),
        responseSummary: {
          code: conflict ? "IDEMPOTENCY_CONFLICT" : "IDEMPOTENCY_IN_PROGRESS",
          idempotencyKey: rawKey,
        },
      },
      save: () => {},
    };
  }

  if (existing) {
    if (existing.bodyHash !== bodyHash) {
      return {
        hit: {
          service,
          response: jsonResponse(
            {
              ok: false,
              code: "IDEMPOTENCY_CONFLICT",
              error: `Idempotency-Key '${rawKey}' was already used with a different request payload.`,
            },
            409,
          ),
          responseSummary: { code: "IDEMPOTENCY_CONFLICT", idempotencyKey: rawKey },
        },
        save: () => {},
      };
    }

    return {
      hit: {
        service,
        response: jsonResponse(existing.body, existing.status, {
          "x-idempotent-replayed": "true",
          "idempotency-key": rawKey,
        }),
        responseSummary: { replayed: true, idempotencyKey: rawKey },
      },
      save: () => {},
    };
  }

  const reservations = reserved ?? new Map<string, string>();
  if (!reserved) inFlight.set(ctx.state.corp.idempotency, reservations);
  reservations.set(compositeKey, bodyHash);
  return {
    save: (status: number, responseBody: Record<string, unknown>) => {
      reservations.delete(compositeKey);
      if (ctx.state.corp.idempotency.has(compositeKey)) return;
      const entry: CorpIdempotencyEntry = {
        bodyHash,
        status,
        body: structuredClone(responseBody),
      };
      ctx.state.corp.idempotency.set(compositeKey, entry);
    },
  };
}

export interface PaginatedSlice<T> {
  readonly items: T[];
  readonly total: number;
  readonly limit: number;
  readonly cursor: string | null;
  readonly nextCursor: string | null;
  readonly hasMore: boolean;
}

export function paginateCorpList<T>(items: readonly T[], url: URL): PaginatedSlice<T> {
  const rawLimit = url.searchParams.get("limit");
  const rawCursor = url.searchParams.get("cursor");
  const total = items.length;

  if (rawLimit === null && rawCursor === null) {
    return {
      items: [...items],
      total,
      limit: total,
      cursor: null,
      nextCursor: null,
      hasMore: false,
    };
  }

  const wholeNumber = (raw: string): number | null => (/^\d+$/.test(raw.trim()) ? Number(raw.trim()) : null);
  const parsedLimit = rawLimit !== null ? wholeNumber(rawLimit) : null;
  const limit = parsedLimit !== null ? Math.max(1, Math.min(200, parsedLimit)) : 50;

  let offset = 0;
  if (rawCursor !== null && rawCursor.trim() !== "") {
    const parsed = wholeNumber(rawCursor.trim().replace(/^c_/, ""));
    if (parsed !== null) {
      offset = Math.min(parsed, total);
    }
  }

  const sliced = items.slice(offset, offset + limit);
  const nextOffset = offset + sliced.length;
  const hasMore = nextOffset < total;
  const nextCursor = hasMore ? `c_${nextOffset}` : null;

  return {
    items: sliced,
    total,
    limit,
    cursor: offset > 0 ? `c_${offset}` : null,
    nextCursor,
    hasMore,
  };
}

export type CorpWebhookService = Extract<
  WebhookSubscription["service"],
  | "corp_video_avatar"
  | "corp_sponsorship"
  | "corp_compute_pool"
  | "corp_missions"
  | "corp_evolution"
  | "corp_treasury"
  | "corp_demand_exchange"
  | "corp_channels"
  | "corp_gpu_github"
>;

export async function emitCorpWebhook(
  ctx: ServiceContext,
  service: CorpWebhookService,
  eventType: string,
  data: Record<string, unknown>,
): Promise<string[]> {
  const nowMs = ctx.registry.clock.now();
  const envelope: Record<string, unknown> = {
    id: ctx.registry.nextId(ctx.state, "cwh"),
    service,
    type: eventType,
    timestampMs: nowMs,
    data,
  };

  // Record into the shared webhooks-sink so full-app telemetry & tests can inspect corp events
  // without requiring an external listener socket.
  const sink = getWebhooksSinkTwinState(ctx.state);
  const rawBody = JSON.stringify(envelope);
  sink.events.push({
    kind: "telemetry",
    method: "POST",
    path: `/webhooks-sink/corp/${service}/${eventType}`,
    receivedAtMs: nowMs,
    bodyText: rawBody.slice(0, 8192),
    bodyJson: envelope,
  });
  if (sink.events.length > 500) {
    sink.events.splice(0, sink.events.length - 500);
  }

  const deliveries = await ctx.webhooks.dispatch(ctx.state, service, eventType, envelope);
  return deliveries.map((d) => d.deliveryId);
}

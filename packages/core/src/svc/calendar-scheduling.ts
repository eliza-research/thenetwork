import {
  readCalendarFreeBusy,
  type CalendarFreeBusyAuthority,
  type CalendarFreeBusyGrant,
  type CalendarInterval,
} from "../calendar-free-busy.ts";
import {
  calendarAuthorityLifetimeMs,
  calendarBridgeProofCurrent,
  calendarBusyIntervalLimit,
  calendarCoverageMaxMs,
  calendarIntervalWithin,
  calendarSchedulingPurpose,
  calendarSource,
} from "../generated/calendarFreeBusy.ts";
import { isAppId, type AppId, type MemberId } from "../types.ts";

export const CALENDAR_SCHEDULING_MAX_BODY = 16 * 1024;

export interface CalendarSchedulingOwner {
  app: AppId;
  personId: string;
  memberId: MemberId;
}

export interface CalendarOwnerRequest {
  app: AppId;
  e164: string;
  organizationId: string;
  userId: string;
  connectionId: string;
  purpose: string;
  nonce: string;
}

export interface CalendarPreloadRequest extends CalendarSchedulingOwner {
  purpose: string;
  nonce: string;
  coverage: CalendarInterval;
}

export interface CalendarOwnerProof extends CalendarSchedulingOwner {
  purpose: string;
  requestSha256: string;
  issuedAt: number;
  expiresAt: number;
}

export type CalendarSchedulingObservation = NonNullable<ReturnType<CalendarFreeBusyAuthority>>;

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const OWNER_KEYS = "app,memberId,personId";
const OWNER_REQUEST_KEYS = "app,connectionId,e164,nonce,organizationId,purpose,userId";
const PRELOAD_REQUEST_KEYS = "app,coverage,memberId,nonce,personId,purpose";
const INTERVAL_KEYS = "end,start";
const REPLY_KEYS = "app,expiresAt,grant,issuedAt,memberId,observation,personId,purpose,requestSha256";
const GRANT_KEYS = "active,app,connectionId,expiresAt,grantedAt,memberId,provider,purpose";
const OBSERVATION_KEYS = "app,busy,connectionId,coverage,memberId,observedAt,provider,purpose";

const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value);

const e164Phone = (value: unknown): value is string =>
  typeof value === "string" && /^\+[1-9]\d{6,14}$/u.test(value);

const opaqueId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_:.-]{1,128}$/u.test(value);

const digestHex = (value: unknown): value is string =>
  typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

function readPlainDataRecord(value: unknown, expectedKeys: string): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(value);
    const names: string[] = [];
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return undefined;
      const d = Object.getOwnPropertyDescriptor(value, key);
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
      names.push(key);
      out[key] = d.value;
    }
    return names.sort().join() === expectedKeys ? out : undefined;
  } catch {
    return undefined;
  }
}

function parsePlainInterval(value: unknown): CalendarInterval | undefined {
  const record = readPlainDataRecord(value, INTERVAL_KEYS);
  if (!record || !validEpochMs(record.start) || !validEpochMs(record.end) || record.start >= record.end) {
    return undefined;
  }
  return Object.freeze({ start: record.start, end: record.end });
}

function parsePlainBusyArray(value: unknown): readonly CalendarInterval[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    if (value.length > calendarBusyIntervalLimit) return undefined;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== value.length + 1) return undefined;
    const out: CalendarInterval[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
      const item = parsePlainInterval(d.value);
      if (!item) return undefined;
      out.push(item);
    }
    return Object.freeze(out);
  } catch {
    return undefined;
  }
}

export function parseCalendarSchedulingOwner(value: unknown): CalendarSchedulingOwner | undefined {
  const record = readPlainDataRecord(value, OWNER_KEYS);
  if (!record || !isAppId(record.app) || !opaqueId(record.personId) || !opaqueId(record.memberId)) {
    return undefined;
  }
  return Object.freeze({
    app: record.app,
    personId: record.personId,
    memberId: record.memberId,
  });
}

function parseCalendarPreloadRequest(value: unknown): CalendarPreloadRequest | undefined {
  const record = readPlainDataRecord(value, PRELOAD_REQUEST_KEYS);
  if (
    !record ||
    !isAppId(record.app) ||
    !opaqueId(record.personId) ||
    !opaqueId(record.memberId) ||
    record.purpose !== calendarSchedulingPurpose ||
    !uuid(record.nonce)
  ) {
    return undefined;
  }
  const coverage = parsePlainInterval(record.coverage);
  if (!coverage || coverage.end - coverage.start > calendarCoverageMaxMs) return undefined;
  return Object.freeze({
    app: record.app,
    personId: record.personId,
    memberId: record.memberId,
    purpose: record.purpose,
    nonce: record.nonce,
    coverage,
  });
}

export function calendarOwnerRequest(value: unknown): CalendarOwnerRequest | undefined {
  const input = readPlainDataRecord(value, OWNER_REQUEST_KEYS);
  if (
    !input ||
    !isAppId(input.app) ||
    !e164Phone(input.e164) ||
    !uuid(input.organizationId) ||
    !uuid(input.userId) ||
    !uuid(input.connectionId) ||
    !uuid(input.nonce) ||
    input.purpose !== calendarSchedulingPurpose
  ) {
    return undefined;
  }
  return Object.freeze({
    app: input.app,
    e164: input.e164,
    organizationId: input.organizationId,
    userId: input.userId,
    connectionId: input.connectionId,
    purpose: input.purpose,
    nonce: input.nonce,
  });
}

export function calendarReplyObservation(
  value: unknown,
  request: CalendarPreloadRequest,
  requestSha256: string,
  now: number,
): CalendarSchedulingObservation | undefined {
  const req = parseCalendarPreloadRequest(request);
  if (!req || !digestHex(requestSha256) || !validEpochMs(now)) return undefined;
  const reply = readPlainDataRecord(value, REPLY_KEYS);
  if (!reply || !validEpochMs(reply.issuedAt) || !validEpochMs(reply.expiresAt) || !digestHex(reply.requestSha256)) {
    return undefined;
  }
  const { app, personId, memberId, purpose, coverage } = req;
  if (
    !calendarBridgeProofCurrent(
      true,
      reply.requestSha256 === requestSha256,
      reply.app === app && reply.personId === personId && reply.memberId === memberId && reply.purpose === purpose,
      reply.issuedAt,
      reply.expiresAt,
      now,
    )
  ) {
    return undefined;
  }
  const sourceGrant = readPlainDataRecord(reply.grant, GRANT_KEYS);
  if (
    !sourceGrant ||
    sourceGrant.app !== app ||
    sourceGrant.memberId !== memberId ||
    sourceGrant.purpose !== purpose ||
    sourceGrant.provider !== calendarSource ||
    !uuid(sourceGrant.connectionId) ||
    sourceGrant.active !== true ||
    !validEpochMs(sourceGrant.grantedAt) ||
    !validEpochMs(sourceGrant.expiresAt)
  ) {
    return undefined;
  }
  const sourceObservation = readPlainDataRecord(reply.observation, OBSERVATION_KEYS);
  if (!sourceObservation || !validEpochMs(sourceObservation.observedAt)) return undefined;
  const obsCoverage = parsePlainInterval(sourceObservation.coverage);
  const obsBusy = parsePlainBusyArray(sourceObservation.busy);
  if (!obsCoverage || !obsBusy) return undefined;

  const grant: CalendarFreeBusyGrant = Object.freeze({
    app,
    memberId,
    purpose,
    provider: calendarSource,
    connectionId: sourceGrant.connectionId,
    active: true,
    grantedAt: sourceGrant.grantedAt,
    expiresAt: Math.min(sourceGrant.expiresAt, reply.expiresAt),
  });
  const sanitizedObservation = {
    app: sourceObservation.app,
    memberId: sourceObservation.memberId,
    purpose: sourceObservation.purpose,
    provider: sourceObservation.provider,
    connectionId: sourceObservation.connectionId,
    observedAt: sourceObservation.observedAt,
    coverage: obsCoverage,
    busy: obsBusy,
  };
  const checked = readCalendarFreeBusy(
    { app, memberId, purpose, now },
    true,
    true,
    () => ({ grant, observation: sanitizedObservation }),
  );
  if (!checked || !calendarIntervalWithin(coverage.start, coverage.end, checked.coverage.start, checked.coverage.end)) {
    return undefined;
  }
  const frozenCoverage = Object.freeze({ start: checked.coverage.start, end: checked.coverage.end });
  const frozenBusy = Object.freeze(checked.busy.map((item) => Object.freeze({ start: item.start, end: item.end })));
  const observation = Object.freeze({
    app,
    memberId,
    purpose,
    provider: grant.provider,
    connectionId: grant.connectionId,
    observedAt: checked.observedAt,
    coverage: frozenCoverage,
    busy: frozenBusy,
  });
  return Object.freeze({ grant, observation });
}

export function calendarOwnerProof(
  owner: CalendarSchedulingOwner,
  requestSha256: string,
  now: number,
): CalendarOwnerProof | undefined {
  const parsedOwner = parseCalendarSchedulingOwner(owner);
  if (!parsedOwner || !digestHex(requestSha256) || !validEpochMs(now)) return undefined;
  const expiresAt = now + calendarAuthorityLifetimeMs;
  if (!validEpochMs(expiresAt)) return undefined;
  return Object.freeze({
    app: parsedOwner.app,
    personId: parsedOwner.personId,
    memberId: parsedOwner.memberId,
    purpose: calendarSchedulingPurpose,
    requestSha256,
    issuedAt: now,
    expiresAt,
  });
}

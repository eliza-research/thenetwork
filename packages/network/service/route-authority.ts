import { parseNetworkRouteAuthorityV1, type NetworkRouteAuthorityV1 } from "../../core/src/svc/contract.ts";

export interface NetworkRoutePolicy {
  authority: NetworkRouteAuthorityV1;
  admitUntil: number;
  drainUntil: number;
}

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const AUTHORITY_KEYS = "audience,generation,realmId,routeId,version";
const POLICY_KEYS = "admitUntil,authority,drainUntil";

const validEpochMs = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= MAX_EPOCH_MS;

function readPlainObject(value: unknown): Record<string, unknown> | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return undefined;
    const keys = Reflect.ownKeys(value);
    const out: Record<string, unknown> = Object.create(null);
    for (const key of keys) {
      if (typeof key === "symbol") return undefined;
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !descriptor.enumerable || !Object.hasOwn(descriptor, "value")) return undefined;
      out[key] = descriptor.value;
    }
    return out;
  } catch {
    return undefined;
  }
}

function readPlainDataRecord(value: unknown, expectedKeys: string): Record<string, unknown> | undefined {
  const out = readPlainObject(value);
  if (!out) return undefined;
  return Object.keys(out).sort().join() === expectedKeys ? out : undefined;
}

function parsePlainAuthority(value: unknown): NetworkRouteAuthorityV1 | undefined {
  const record = readPlainDataRecord(value, AUTHORITY_KEYS);
  if (!record) return undefined;
  return parseNetworkRouteAuthorityV1({
    version: record.version,
    routeId: record.routeId,
    generation: record.generation,
    audience: record.audience,
    realmId: record.realmId,
  });
}

function parsePlainRoutePolicy(value: unknown): NetworkRoutePolicy | undefined {
  const record = readPlainDataRecord(value, POLICY_KEYS);
  if (!record) return undefined;
  const authority = parsePlainAuthority(record.authority);
  const { admitUntil, drainUntil } = record;
  if (
    !authority ||
    !validEpochMs(admitUntil) ||
    !validEpochMs(drainUntil) ||
    admitUntil <= 0 ||
    drainUntil < admitUntil
  ) {
    return undefined;
  }
  return Object.freeze({ authority, admitUntil, drainUntil });
}

export function networkRoutePolicy(env: Record<string, string | undefined>): NetworkRoutePolicy | undefined {
  let raw: unknown;
  let platformEnv: unknown;
  try {
    if (!env || typeof env !== "object" || Array.isArray(env)) {
      throw new Error("Invalid network route authority policy");
    }
    raw = env.NETWORK_ROUTE_AUTHORITY_POLICY;
    platformEnv = env.PLATFORM_ENV;
  } catch {
    throw new Error("Invalid network route authority policy");
  }
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Error("Invalid network route authority policy");
  if (platformEnv !== "staging") throw new Error("Network route authority requires staging");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid network route authority policy");
  }
  const policy = parsePlainRoutePolicy(parsed);
  if (!policy) throw new Error("Invalid network route authority policy");
  return policy;
}

export function sameNetworkAuthority(a: unknown, b: NetworkRouteAuthorityV1): boolean {
  const left = parsePlainAuthority(a);
  const right = parsePlainAuthority(b);
  return (
    !!left &&
    !!right &&
    left.routeId === right.routeId &&
    left.generation === right.generation &&
    left.audience === right.audience &&
    left.realmId === right.realmId
  );
}

export function routeEnvelopeAllowed(
  policy: NetworkRoutePolicy | undefined,
  value: unknown,
  now: number,
): boolean {
  if (!validEpochMs(now)) return false;
  if (policy === undefined) return value === undefined;
  const checked = parsePlainRoutePolicy(policy);
  if (!checked) return false;
  return now < checked.drainUntil && sameNetworkAuthority(value, checked.authority);
}

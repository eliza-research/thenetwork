/** Explicit same-turn Google collection scope. Identity, connector ownership and consent are server-owned. */
export type NetworkCollectionSource = "gmail" | "google_calendar";
export type NetworkCollectionField = "interest" | "goal" | "availability_pattern";
export interface NetworkCollectionScope {
  sources: NetworkCollectionSource[];
  windowStart: number;
  windowEnd: number;
  timezone: string;
  fields: NetworkCollectionField[];
  retainAcceptedOnDisconnect: boolean;
}
export type NetworkCollectionCommand =
  | { kind: "help"; batchId: string }
  | { kind: "collect"; batchId: string; scope: NetworkCollectionScope };
export interface NetworkCollectionSelection extends Omit<NetworkCollectionScope, "sources"> {
  sources: { source: NetworkCollectionSource; connectionId: string }[];
  pendingExpiresAt: number;
  expiresAt: number;
}
export const NETWORK_COLLECTION_MAX_WINDOW_MS = 31 * 86_400_000;
export const NETWORK_COLLECTION_RETENTION_MS = 86_400_000;

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SELECTION_KEYS =
  "expiresAt,fields,pendingExpiresAt,retainAcceptedOnDisconnect,sources,timezone,windowEnd,windowStart";
const SOURCE_ENTRY_KEYS = "connectionId,source";

const validEpochMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= MAX_EPOCH_MS;

const isCollectionSource = (value: unknown): value is NetworkCollectionSource =>
  value === "gmail" || value === "google_calendar";

const isCollectionField = (value: unknown): value is NetworkCollectionField =>
  value === "interest" || value === "goal" || value === "availability_pattern";

function validTimezone(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 100 || /[\u0000-\u001f\u007f]/u.test(value)) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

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

function readPlainArray(value: unknown, minLen: number, maxLen: number): unknown[] | undefined {
  try {
    if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return undefined;
    if (value.length < minLen || value.length > maxLen) return undefined;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== value.length + 1) return undefined;
    const out: unknown[] = [];
    for (let i = 0; i < value.length; i += 1) {
      const d = Object.getOwnPropertyDescriptor(value, String(i));
      if (!d || !d.enumerable || !Object.hasOwn(d, "value")) return undefined;
      out.push(d.value);
    }
    return out;
  } catch {
    return undefined;
  }
}

function validateSelectionDto(value: unknown): NetworkCollectionSelection | undefined {
  const record = readPlainDataRecord(value, SELECTION_KEYS);
  if (!record) return undefined;
  const {
    sources: rawSources,
    windowStart,
    windowEnd,
    timezone,
    fields: rawFields,
    retainAcceptedOnDisconnect,
    pendingExpiresAt,
    expiresAt,
  } = record;
  if (
    !validEpochMs(windowStart) ||
    !validEpochMs(windowEnd) ||
    windowEnd <= windowStart ||
    windowEnd - windowStart > NETWORK_COLLECTION_MAX_WINDOW_MS ||
    !validTimezone(timezone) ||
    typeof retainAcceptedOnDisconnect !== "boolean" ||
    !validEpochMs(pendingExpiresAt) ||
    !validEpochMs(expiresAt)
  ) {
    return undefined;
  }
  const sourceItems = readPlainArray(rawSources, 1, 2);
  const fieldItems = readPlainArray(rawFields, 1, 3);
  if (!sourceItems || !fieldItems) return undefined;
  const seenSources = new Set<NetworkCollectionSource>();
  const sources: { source: NetworkCollectionSource; connectionId: string }[] = [];
  for (const rawEntry of sourceItems) {
    const entry = readPlainDataRecord(rawEntry, SOURCE_ENTRY_KEYS);
    if (
      !entry ||
      !isCollectionSource(entry.source) ||
      typeof entry.connectionId !== "string" ||
      !UUID.test(entry.connectionId) ||
      seenSources.has(entry.source)
    ) {
      return undefined;
    }
    seenSources.add(entry.source);
    sources.push({ source: entry.source, connectionId: entry.connectionId });
  }
  const seenFields = new Set<NetworkCollectionField>();
  const fields: NetworkCollectionField[] = [];
  for (const rawField of fieldItems) {
    if (!isCollectionField(rawField) || seenFields.has(rawField)) return undefined;
    seenFields.add(rawField);
    fields.push(rawField);
  }
  return {
    sources,
    windowStart,
    windowEnd,
    timezone,
    fields,
    retainAcceptedOnDisconnect,
    pendingExpiresAt,
    expiresAt,
  };
}

/** Date.parse alone normalizes impossible dates. Check the wall clock before applying its explicit offset. */
function absoluteTime(text: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(Z|([+-])(\d{2}):(\d{2}))$/.exec(text);
  if (!m) return undefined;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map(Number);
  if (year! < 1970 || month! < 1 || month! > 12 || day! < 1 || day! > 31 || hour! > 23 || minute! > 59 || second! > 59) return undefined;
  const wall = new Date(0);
  wall.setUTCFullYear(year!, month! - 1, day!); wall.setUTCHours(hour!, minute!, second!, 0);
  if (wall.getUTCFullYear() !== year || wall.getUTCMonth() !== month! - 1 || wall.getUTCDate() !== day) return undefined;
  const offsetHours = Number(m[9] ?? 0), offsetMinutes = Number(m[10] ?? 0);
  if (offsetHours > 23 || offsetMinutes > 59) return undefined;
  const offset = (m[8] === "-" ? -1 : 1) * (offsetHours * 60 + offsetMinutes) * 60_000;
  const value = wall.getTime() - offset;
  return validEpochMs(value) ? value : undefined;
}

/** Matches Cloud's explicit source/window/field/retention grammar; never infer a missing choice. */
export function parseNetworkCollectionScope(text: string): NetworkCollectionScope | undefined {
  if (typeof text !== "string" || text.length > 512 || /[\u0000-\u001f\u007f]/u.test(text)) return undefined;
  const m = /^(gmail|calendar|gmail,calendar) from (\S+) until (\S+) timezone (\S+) fields (\S+) retain (keep|delete)$/.exec(text);
  if (!m) return undefined;
  const windowStart = absoluteTime(m[2]!), windowEnd = absoluteTime(m[3]!);
  if (windowStart === undefined || windowEnd === undefined || windowEnd <= windowStart || windowEnd - windowStart > NETWORK_COLLECTION_MAX_WINDOW_MS) return undefined;
  const fields = m[5]!.split(",");
  if (!fields.length || fields.length > 3 || new Set(fields).size !== fields.length || fields.some(x => !isCollectionField(x))) return undefined;
  if (!validTimezone(m[4])) return undefined;
  const sources = Object.freeze(
    m[1]!.split(",").map((s): NetworkCollectionSource => (s === "calendar" ? "google_calendar" : "gmail")),
  ) as unknown as NetworkCollectionSource[];
  const frozenFields = Object.freeze(fields as NetworkCollectionField[]) as unknown as NetworkCollectionField[];
  return Object.freeze({
    sources,
    windowStart,
    windowEnd,
    timezone: m[4],
    fields: frozenFields,
    retainAcceptedOnDisconnect: m[6] === "keep",
  });
}

/** Do not trim the original text: callers hash exactly the stored inbound bytes, separately. */
export function parseNetworkCollectionCommand(text: string): NetworkCollectionCommand | undefined {
  if (typeof text !== "string" || text.length > 557 || /[\u0000-\u001f\u007f]/u.test(text)) return undefined;
  const m = /^collect ([0-9a-f-]{36})(?: (.+))?$/.exec(text);
  if (!m || !UUID.test(m[1]!)) return undefined;
  if (m[2] === undefined) return Object.freeze({ kind: "help", batchId: m[1]! });
  const scope = parseNetworkCollectionScope(m[2]);
  return scope ? Object.freeze({ kind: "collect", batchId: m[1]!, scope }) : undefined;
}

/** Fixed lifetime from the verified stored turn, never from retry/collection execution time. */
export function networkCollectionDeadline(turnReceivedAt: number, now: number): number | undefined {
  if (!validEpochMs(turnReceivedAt) || turnReceivedAt <= 0 || !validEpochMs(now) || now < turnReceivedAt) return undefined;
  const expiresAt = turnReceivedAt + NETWORK_COLLECTION_RETENTION_MS;
  return validEpochMs(expiresAt) && now < expiresAt ? expiresAt : undefined;
}

/** Stable key order, explicit source order from the command, exact connector IDs; no identity fields. */
export function serializeNetworkCollectionSelection(selection: NetworkCollectionSelection): string {
  const checked = validateSelectionDto(selection);
  if (!checked) throw new TypeError("Invalid network collection selection");
  return JSON.stringify({
    sources: checked.sources.map(s => ({ source: s.source, connectionId: s.connectionId })),
    windowStart: checked.windowStart,
    windowEnd: checked.windowEnd,
    timezone: checked.timezone,
    fields: checked.fields,
    retainAcceptedOnDisconnect: checked.retainAcceptedOnDisconnect,
    pendingExpiresAt: checked.pendingExpiresAt,
    expiresAt: checked.expiresAt,
  });
}

/** Hash the stable DTO, never a normalized replacement for commandSha256(original inbound bytes). */
export async function hashNetworkCollectionSelection(selection: NetworkCollectionSelection): Promise<string> {
  const bytes = new TextEncoder().encode(serializeNetworkCollectionSelection(selection));
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map(x => x.toString(16).padStart(2, "0")).join("");
}

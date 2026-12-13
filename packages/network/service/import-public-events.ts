import { isDeepStrictEqual } from "node:util";
import { DAY, RealClock, resolveDevLoopbackUrl, type Clock, type DevLoopbackEnv } from "@thenetwork/core";
import { publicEventAllowed, publicEventDuplicateAllowed, publicEventPublicationNewer, publicEventScanComplete, publicEventScanMaxBytes, publicEventScanResponseAllowed, publicEventScanRowLimit } from "../../core/src/generated/publicEventCatalog.ts";
import { listedEventMinimumAge } from "../../core/src/public-event-age.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { readCapped } from "../../platform/src/body.ts";
import { km, NEIGHBORHOODS, VENUES } from "../src/geo.ts";

const SOURCE = "nyc-parks";
const FEED = "https://data.cityofnewyork.us/resource/w3wp-dpdi.json";
const MAX_TIMESTAMP_MS = 253_402_300_799_999;
const CONTROL_CHAR = /[\u0000-\u001f\u007f]/u;
const LONE_SURROGATE = /(?:[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF])/;
const KNOWN_LISTING_FIELDS = ["link", "title", "location", "parknames", "starttime", "endtime", "categories", "coordinates", "description"] as const;
const validTimestamp = (at: number): boolean => Number.isSafeInteger(at) && at >= 0 && at <= MAX_TIMESTAMP_MS;
const nyOffsets = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", timeZoneName: "longOffset" });
const offsetAt = (at: number) => nyOffsets.formatToParts(at).find(part => part.type === "timeZoneName")!.value.slice(3);
const YOUTH = /\b(kids?|children|family|families|teens?|toddlers?|youth|junior|school-age|summer camps?)\b/iu;
const ONLINE = /\b(virtual|online|webinar)\b/iu;
const HOBBY = /\b(arts?|crafts?|dance|exercise|fitness|hiking|music|nature|sports?|yoga|pilates)\b/u;
const MAX_AGE_EVIDENCE_DESCRIPTION_LENGTH = 4_096;
const ALL_AGES_STATEMENT = /^(?:open to all ages(?: and abilities)?|all ages (?:are )?welcome)[.!]$/iu;
const ALL_AGES_ADMISSION = /^admission: \$\d+ per person, all ages\.$/iu;
const AGE_CONDITION = /\b(?:ages?|aged|adults?|accompan\w+|children|families|guardians?|kids?|minors?|older|over|parents?|teens?|under|underage|younger|youth)\b/iu;
const SOLO_AGE_DENIAL = /\b(?:not (?:open to |suitable for |for )?all ages|(?:adult|parent|guardian) must accompany|must be accompanied by (?:an? )?(?:adult|parent|guardian))\b/iu;
const SOLO_MINIMUM_TO_ATTEND = /\bmust be (?:at least )?(\d{1,3})(?:\s*\+)? to (?:attend|enter|participate|register)\b/giu;
const SOLO_STANDALONE_MINIMUM = /^\d{1,3}\s*\+\.$/u;
const SOLO_FRAMED_AGES = [
  /\b(?:adults?[ -]only|for adults|(?:minimum|min\.?)\s+age\s*:?\s*\d{1,3})\b/giu,
  /\b(?:ages?|aged|admission is|entry is)\s*:?\s*\d{1,3}\s*(?:(?:years?|yrs?)(?:\s+old)?\s+)?(?:\+|(?:and|or|&)\s*(?:older|up|over)\b)/giu,
  /\bages?\s*:?\s*\d{1,3}\s*(?:[-–—]|\bto\b)\s*\d{1,3}\b/giu,
];

interface ParksSoloAgeEvidence { solo_all_ages: boolean | null; solo_minimum_age: number | null }

interface PublishedParkEvent extends ParksSoloAgeEvidence {
  source_id: string; source_url: string; title: string; venue: string; area: string; latitude: number; longitude: number;
  starts_at: string; ends_at: string; category: "events" | "hobby"; tags: string[];
}

function localTime(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?$/.test(value)) return undefined;
  const timestamp = value.includes(".") ? value : `${value}.000`;
  const civilAsUtc = Date.parse(`${timestamp}Z`);
  if (!Number.isFinite(civilAsUtc) || new Date(civilAsUtc).toISOString() !== `${timestamp}Z`) return undefined;
  const offsets = new Set([offsetAt(civilAsUtc - DAY), offsetAt(civilAsUtc + DAY)]);
  const candidates = [...offsets].map(offset => Date.parse(`${timestamp}${offset}`))
    .filter(at => validTimestamp(at) && offsets.has(offsetAt(at)) && Date.parse(`${timestamp}${offsetAt(at)}`) === at);
  return candidates.length === 1 ? candidates[0] : undefined;
}

const text = (value: unknown): string => typeof value === "string" ? value.replace(/\s+/gu, " ").trim() : "";
function cleanField(value: unknown): string | undefined {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string" || LONE_SURROGATE.test(value)) return undefined;
  const normalized = value.replace(/\s+/gu, " ").trim();
  return CONTROL_CHAR.test(normalized) ? undefined : normalized;
}
function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const proto = Object.getPrototypeOf(raw);
  return proto === Object.prototype || proto === null;
}
function parksSoloAgeEvidence(value: unknown): ParksSoloAgeEvidence {
  if (typeof value !== "string" || LONE_SURROGATE.test(value) || value.length > MAX_AGE_EVIDENCE_DESCRIPTION_LENGTH) {
    return { solo_all_ages: null, solo_minimum_age: null };
  }
  const description = text(value).replaceAll("&nbsp;", " ");
  if (CONTROL_CHAR.test(description)) return { solo_all_ages: null, solo_minimum_age: null };
  const sentences = (description.match(/[^.!?]+[.!?]?/gu) ?? []).map(text);
  const agePhrases = [
    ...sentences.filter(sentence => SOLO_STANDALONE_MINIMUM.test(sentence)),
    ...SOLO_FRAMED_AGES.flatMap(pattern => description.match(pattern) ?? []),
  ];
  const minimum = Math.max(0, ...agePhrases.map(title => listedEventMinimumAge({ title, tags: [] })),
    ...Array.from(description.matchAll(SOLO_MINIMUM_TO_ATTEND), match => Number(match[1])));
  if (minimum > 0 || SOLO_AGE_DENIAL.test(description)) {
    return { solo_all_ages: false, solo_minimum_age: minimum || null };
  }
  const hasStatement = sentences.some(sentence => ALL_AGES_STATEMENT.test(sentence));
  const conflictingCondition = sentences.some(sentence => AGE_CONDITION.test(sentence) &&
    !ALL_AGES_STATEMENT.test(sentence) && !ALL_AGES_ADMISSION.test(sentence));
  return { solo_all_ages: hasStatement ? !conflictingCondition : null, solo_minimum_age: null };
}

function listingLink(raw: unknown): string | undefined {
  if (!isPlainObject(raw) || !Object.hasOwn(raw, "url") || typeof raw.url !== "string" || LONE_SURROGATE.test(raw.url) || CONTROL_CHAR.test(raw.url)) return undefined;
  const url = URL.parse(raw.url.trim());
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password || url.port
    || !["nycgovparks.org", "www.nycgovparks.org"].includes(url.hostname)
    || !/^\/events\/\d{4}\/\d{2}\/\d{2}\/[a-z0-9-]+\/?$/iu.test(url.pathname)) return undefined;
  return `https://www.nycgovparks.org${url.pathname}`;
}

function isFeedListing(raw: unknown): raw is Record<string, unknown> {
  return isPlainObject(raw) && Object.hasOwn(raw, "guid")
    && KNOWN_LISTING_FIELDS.some(field => Object.hasOwn(raw, field));
}

function parkEvent(row: Record<string, unknown>, checkedAt: number): PublishedParkEvent | undefined {
  const id = typeof row.guid === "number" && Number.isSafeInteger(row.guid) ? String(row.guid) : text(row.guid);
  const link = listingLink(row.link);
  const start = localTime(row.starttime), end = localTime(row.endtime);
  const title = cleanField(row.title), location = cleanField(row.location), parknames = cleanField(row.parknames), rawCategories = cleanField(row.categories);
  if (title === undefined || location === undefined || parknames === undefined || rawCategories === undefined) return undefined;
  const venue = [...new Set([location, parknames].filter(Boolean))].join(", ");
  const categories = rawCategories.toLowerCase();
  const tags = [...new Set(categories.split("|").map(t => t.trim()).filter(t => t && t.length <= 60))].sort().slice(0, 20);
  const [lat = NaN, lng = NaN, ...extra] = text(row.coordinates).split(",").map(value => value.trim() ? Number(value) : NaN);
  const publicPlace = !extra.length && lat >= 40.47 && lat <= 40.92 && lng >= -74.27 && lng <= -73.68 && venue.length > 0 && venue.length <= 160;
  if (!/^\d{1,18}$/.test(id) || !link || start === undefined || end === undefined || !title || title.length > 160
    || !publicEventAllowed(true, publicPlace, ONLINE.test(`${title} ${venue} ${categories}`), YOUTH.test(`${title} ${categories}`), checkedAt, start, end)) return undefined;
  const position = { lat, lng };
  const names = [location.toLowerCase(), parknames.toLowerCase()];
  const area = VENUES.find(v => names.includes(v.name.toLowerCase()))?.neighborhood
    ?? NEIGHBORHOODS.reduce((a, b) => km(a, position) <= km(b, position) ? a : b).name;
  return {
    source_id: id, source_url: link, title, venue, area, latitude: lat, longitude: lng,
    starts_at: new Date(start).toISOString(), ends_at: new Date(end).toISOString(), category: HOBBY.test(categories) ? "hobby" : "events",
    tags, ...parksSoloAgeEvidence(row.description),
  };
}
export async function importPublicEvents(sql: SQL, clock: Clock, request: typeof fetch = fetch, env: DevLoopbackEnv = process.env): Promise<{ published: boolean; events: number }> {
  const checkedAt = clock.now();
  if (!validTimestamp(checkedAt)) throw new Error("NYC Parks scan timestamp is out of range");
  const url = new URL(resolveDevLoopbackUrl(env.PUBLIC_EVENTS_FEED_URL, FEED, env));
  url.search = new URLSearchParams({
    $select: "guid,link,title,location,parknames,starttime,endtime,categories,coordinates,description",
    $limit: String(publicEventScanRowLimit), $order: "guid",
  }).toString();
  const response = await request(url, { redirect: "error", signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
  if (!publicEventScanResponseAllowed(response.status, response.headers.has("content-range"), response.redirected)) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`NYC Parks feed did not return a full response (HTTP ${response.status})`);
  }
  const bytes = await readCapped(response, publicEventScanMaxBytes);
  if (bytes === "too_large") {
    void response.body?.cancel().catch(() => {});
    throw new Error("NYC Parks feed exceeded the scan byte cap");
  }
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
  catch { throw new Error("NYC Parks feed did not return a complete UTF-8 JSON listing"); }
  if (!Array.isArray(raw)) throw new Error("NYC Parks feed did not return a complete event listing");
  const rows = raw.filter(isFeedListing);
  if (!publicEventScanComplete(bytes.length, raw.length, rows.length === raw.length)) {
    throw new Error("NYC Parks feed did not return a complete event listing");
  }
  const events = new Map<string, PublishedParkEvent>();
  for (const row of rows) {
    const event = parkEvent(row, checkedAt);
    if (!event) continue;
    const previous = events.get(event.source_id);
    if (!publicEventDuplicateAllowed(previous !== undefined, isDeepStrictEqual(previous, event))) {
      throw new Error("NYC Parks feed returned conflicting listings for one source id");
    }
    if (!previous) events.set(event.source_id, event);
  }
  return sql.begin(async tx => {
    await tx`set local role network_public_event_ingest`;
    await tx`select pg_advisory_xact_lock(hashtext('thenetwork-public-events-nyc-parks'))`;
    const [previous] = await tx<{ checked_at: Date }[]>`select checked_at from network.public_event_imports where source = ${SOURCE}`;
    if (!publicEventPublicationNewer(previous !== undefined, previous?.checked_at.getTime() ?? 0, checkedAt)) return { published: false, events: 0 };
    await tx`insert into network.public_event_imports (source, checked_at) values (${SOURCE}, ${new Date(checkedAt)})
      on conflict (source) do update set checked_at = excluded.checked_at`;
    await tx`delete from network.public_events where source = ${SOURCE}`;
    if (events.size) await tx`insert into network.public_events (source, city, source_id, source_url, title, venue, area, latitude, longitude, starts_at, ends_at, category, tags, solo_all_ages, solo_minimum_age)
      select ${SOURCE}, 'nyc', p.source_id, p.source_url, p.title, p.venue, p.area, p.latitude, p.longitude, p.starts_at, p.ends_at, p.category, p.tags, p.solo_all_ages, p.solo_minimum_age
      from jsonb_to_recordset(${tx.json([...events.values()])}::jsonb) as p(source_id text, source_url text, title text, venue text, area text,
        latitude float8, longitude float8, starts_at timestamptz, ends_at timestamptz, category text, tags text[], solo_all_ages boolean, solo_minimum_age smallint)`;
    return { published: true, events: events.size };
  });
}

if (import.meta.main) {
  const url = process.env.NETWORK_PUBLIC_EVENTS_DATABASE_URL;
  if (!url) throw new Error("Set NETWORK_PUBLIC_EVENTS_DATABASE_URL to the catalog ingest login URL");
  const sql = new SQL({ url, max: 1 });
  try { console.log(await importPublicEvents(sql, new RealClock())); }
  finally { await sql.close(); }
}

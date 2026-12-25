import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import type { Clock } from "../clock.ts";
import type { SQL } from "../runtime/postgres.ts";
import type { DekResolution, DekSubject, TrajectoryKeyRing } from "./types.ts";

const MIN_MASTER_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const DEK_BYTES = 32;
const KEK_INFO = Buffer.from("thenetwork-trajectory-kek-v1");
const SYS_KEY_PREFIX = "sys:";
const PERSON_KEY_PREFIX = "person:";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function assertKeyLength(key: Buffer, label: string): void {
  if (!Buffer.isBuffer(key) || key.length !== DEK_BYTES) {
    throw new Error(`trajectory ${label} must be ${DEK_BYTES} bytes`);
  }
}

function requirePersonId(personId: string): string {
  const normalized = normalizePersonId(personId);
  if (!normalized) {
    throw new Error("trajectory personId must be non-empty");
  }
  return normalized;
}

function normalizePersonId(personId: string): string {
  return personId.trim().toLowerCase();
}

export function trajectoryTombstoneHash(personId: string): string {
  return createHash("sha256").update(normalizePersonId(personId), "utf8").digest("hex");
}

export function deriveMasterKek(masterKey: string): Buffer {
  if (typeof masterKey !== "string" || masterKey.trim().length === 0 || Buffer.byteLength(masterKey, "utf8") < MIN_MASTER_KEY_BYTES) {
    throw new Error(`trajectory master key must be at least ${MIN_MASTER_KEY_BYTES} non-blank bytes`);
  }
  return Buffer.from(hkdfSync("sha256", Buffer.from(masterKey, "utf8"), Buffer.alloc(0), KEK_INFO, 32));
}

function deriveSystemDayKey(kek: Buffer, dayKey: string): Buffer {
  return Buffer.from(hkdfSync("sha256", kek, Buffer.alloc(0), Buffer.from(`thenetwork-trajectory-sys:${dayKey}`), 32));
}

function aesGcmEncrypt(plaintext: Buffer, key: Buffer, aad?: Buffer): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  if (aad) cipher.setAAD(aad);
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]);
}

function aesGcmDecrypt(envelope: Buffer, key: Buffer, aad?: Buffer): Buffer {
  if (envelope.length < IV_BYTES + TAG_BYTES) {
    throw new Error("encrypted trajectory envelope truncated");
  }
  const iv = envelope.subarray(0, IV_BYTES);
  const tag = envelope.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
  const ciphertext = envelope.subarray(IV_BYTES + TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export function wrapDek(dek: Buffer, kek: Buffer, personId: string): Buffer {
  assertKeyLength(dek, "DEK");
  assertKeyLength(kek, "KEK");
  return aesGcmEncrypt(dek, kek, Buffer.from(requirePersonId(personId), "utf8"));
}

export function unwrapDek(wrapped: Buffer, kek: Buffer, personId: string): Buffer {
  assertKeyLength(kek, "KEK");
  const normalized = requirePersonId(personId);
  const candidates = [normalized];
  if (personId !== normalized) candidates.push(personId);
  const upper = normalized.toUpperCase();
  if (upper !== normalized && upper !== personId) candidates.push(upper);
  let unwrapped: Buffer | undefined;
  let lastError: unknown;
  for (const aad of candidates) {
    try {
      unwrapped = aesGcmDecrypt(wrapped, kek, Buffer.from(aad, "utf8"));
      break;
    } catch (err) {
      if (wrapped.length < IV_BYTES + TAG_BYTES) throw err;
      lastError = err;
    }
  }
  if (!unwrapped) throw lastError;
  assertKeyLength(unwrapped, "unwrapped DEK");
  return unwrapped;
}

export function encryptTrajectoryPayload(payload: Record<string, unknown>, key: Buffer, dekRef: string): string {
  if (!isPlainRecord(payload)) {
    throw new Error("trajectory payload must be a JSON object");
  }
  assertKeyLength(key, "DEK");
  if (typeof dekRef !== "string" || dekRef.trim().length === 0) {
    throw new Error("trajectory dekRef must be non-empty");
  }
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  return aesGcmEncrypt(plaintext, key, Buffer.from(dekRef, "utf8")).toString("base64url");
}

export function decryptTrajectoryPayload(encoded: string, key: Buffer, dekRef: string): Record<string, unknown> {
  assertKeyLength(key, "DEK");
  if (typeof dekRef !== "string" || dekRef.trim().length === 0) {
    throw new Error("trajectory dekRef must be non-empty");
  }
  if (typeof encoded !== "string" || encoded.length === 0 || !BASE64URL_RE.test(encoded)) {
    throw new Error("encrypted trajectory payload must be non-empty base64url");
  }
  const raw = Buffer.from(encoded, "base64url");
  const plaintext = aesGcmDecrypt(raw, key, Buffer.from(dekRef, "utf8"));
  const parsed: unknown = JSON.parse(plaintext.toString("utf8"));
  if (!isPlainRecord(parsed)) {
    throw new Error("decrypted trajectory payload must be a JSON object");
  }
  return parsed;
}

function parsePersonRef(dekRef: string): { personId: string; rawPersonId: string; version: number } | undefined {
  const normalizedRef = dekRef.trim();
  if (!normalizedRef.startsWith(PERSON_KEY_PREFIX)) return undefined;
  const rest = normalizedRef.slice(PERSON_KEY_PREFIX.length);
  const sep = rest.lastIndexOf(":v");
  if (sep <= 0) return undefined;
  const rawPersonId = rest.slice(0, sep);
  const personId = normalizePersonId(rawPersonId);
  const versionText = rest.slice(sep + 2);
  if (!personId || !/^[1-9]\d*$/.test(versionText)) return undefined;
  const version = Number(versionText);
  if (!Number.isSafeInteger(version) || version < 1) return undefined;
  return { personId, rawPersonId, version };
}

export class MemoryTrajectoryKeyRing implements TrajectoryKeyRing {
  private readonly kek: Buffer;
  private readonly wrappedDeks = new Map<string, { version: number; wrapped: Buffer }>();
  private readonly shredded = new Set<string>();

  constructor(masterKey: string) {
    this.kek = deriveMasterKek(masterKey);
  }

  async getOrCreateDek(subject: DekSubject): Promise<DekResolution> {
    if (subject.isMinor) return "redacted";
    const personId = subject.personId ? normalizePersonId(subject.personId) : "";
    if (!personId) {
      const dayKey = subject.dayKey.trim();
      const dekRef = `${SYS_KEY_PREFIX}${dayKey}`;
      return { dekRef, key: deriveSystemDayKey(this.kek, dayKey) };
    }
    const hash = trajectoryTombstoneHash(personId);
    if (this.shredded.has(hash)) return "redacted";
    let entry = this.wrappedDeks.get(personId);
    if (!entry) {
      const dek = randomBytes(DEK_BYTES);
      entry = { version: 1, wrapped: wrapDek(dek, this.kek, personId) };
      this.wrappedDeks.set(personId, entry);
      return { dekRef: `${PERSON_KEY_PREFIX}${personId}:v${entry.version}`, key: dek };
    }
    return {
      dekRef: `${PERSON_KEY_PREFIX}${personId}:v${entry.version}`,
      key: unwrapDek(entry.wrapped, this.kek, subject.personId ?? personId),
    };
  }

  async resolveDek(dekRef: string): Promise<Buffer | undefined> {
    const normalizedRef = dekRef.trim();
    if (normalizedRef === "redacted") return undefined;
    if (normalizedRef.startsWith(SYS_KEY_PREFIX)) {
      const dayKey = normalizedRef.slice(SYS_KEY_PREFIX.length).trim();
      return dayKey ? deriveSystemDayKey(this.kek, dayKey) : undefined;
    }
    const parsed = parsePersonRef(normalizedRef);
    if (!parsed || this.shredded.has(trajectoryTombstoneHash(parsed.personId))) return undefined;
    const entry = this.wrappedDeks.get(parsed.personId);
    if (!entry || entry.version !== parsed.version) return undefined;
    return unwrapDek(entry.wrapped, this.kek, parsed.rawPersonId);
  }

  async shredPerson(personId: string): Promise<void> {
    const normalized = normalizePersonId(personId);
    if (!normalized) return;
    const existing = this.wrappedDeks.get(normalized);
    if (existing) existing.wrapped.fill(0);
    this.wrappedDeks.delete(normalized);
    this.shredded.add(trajectoryTombstoneHash(normalized));
  }

  isShredded(personId: string): boolean {
    const normalized = normalizePersonId(personId);
    if (!normalized) return false;
    return this.shredded.has(trajectoryTombstoneHash(normalized));
  }

  hasPersonDek(personId: string): boolean {
    const normalized = normalizePersonId(personId);
    if (!normalized) return false;
    return this.wrappedDeks.has(normalized);
  }
}

export class PgTrajectoryKeyRing implements TrajectoryKeyRing {
  private readonly sql: SQL;
  private readonly kek: Buffer;
  private readonly clock: Clock;
  private readonly shredded = new Set<string>();

  constructor(options: { sql: SQL; masterKey: string; clock: Clock }) {
    this.sql = options.sql;
    this.kek = deriveMasterKek(options.masterKey);
    this.clock = options.clock;
  }

  private async isTombstoned(personId: string): Promise<boolean> {
    const normalized = normalizePersonId(personId);
    if (!normalized) return false;
    const hash = trajectoryTombstoneHash(normalized);
    if (this.shredded.has(hash)) return true;
    try {
      const rows = await this.sql<{ hit: number }[]>`
        select 1 as hit from analytics.trajectory_dek_tombstones
        where person_id_hash = ${hash} limit 1`;
      if (rows.length > 0) {
        this.shredded.add(hash);
        return true;
      }
    } catch (err) {
      if ((err as { code?: string })?.code !== "42P01") throw err;
    }
    return false;
  }

  async isShredded(personId: string): Promise<boolean> {
    return this.isTombstoned(personId);
  }

  async getOrCreateDek(subject: DekSubject): Promise<DekResolution> {
    if (subject.isMinor) return "redacted";
    const personId = subject.personId ? normalizePersonId(subject.personId) : "";
    if (!personId) {
      const dayKey = subject.dayKey.trim();
      const dekRef = `${SYS_KEY_PREFIX}${dayKey}`;
      return { dekRef, key: deriveSystemDayKey(this.kek, dayKey) };
    }
    if (await this.isTombstoned(personId)) return "redacted";
    const existing = await this.sql<{ key_version: number; wrapped_dek: Uint8Array }[]>`
      select key_version, wrapped_dek from analytics.trajectory_deks where person_id = ${personId}::uuid`;
    const found = existing[0];
    if (found) {
      const version = Number(found.key_version);
      const key = unwrapDek(Buffer.from(found.wrapped_dek), this.kek, subject.personId ?? personId);
      return { dekRef: `${PERSON_KEY_PREFIX}${personId}:v${version}`, key };
    }
    const freshDek = randomBytes(DEK_BYTES);
    const wrapped = wrapDek(freshDek, this.kek, personId);
    const createdAt = new Date(this.clock.now());
    const inserted = await this.sql<{ key_version: number; wrapped_dek: Uint8Array }[]>`
      insert into analytics.trajectory_deks (person_id, key_version, wrapped_dek, created_at)
      values (${personId}::uuid, 1, ${wrapped}, ${createdAt})
      on conflict (person_id) do nothing
      returning key_version, wrapped_dek`;
    if (inserted.length === 1) {
      if (await this.isTombstoned(personId)) {
        freshDek.fill(0);
        await this.sql`delete from analytics.trajectory_deks where person_id = ${personId}::uuid`;
        return "redacted";
      }
      const version = Number(inserted[0]!.key_version);
      return { dekRef: `${PERSON_KEY_PREFIX}${personId}:v${version}`, key: freshDek };
    }
    freshDek.fill(0);
    if (await this.isTombstoned(personId)) return "redacted";
    const raced = await this.sql<{ key_version: number; wrapped_dek: Uint8Array }[]>`
      select key_version, wrapped_dek from analytics.trajectory_deks where person_id = ${personId}::uuid`;
    const row = raced[0];
    if (!row) return "redacted";
    const version = Number(row.key_version);
    const key = unwrapDek(Buffer.from(row.wrapped_dek), this.kek, subject.personId ?? personId);
    return { dekRef: `${PERSON_KEY_PREFIX}${personId}:v${version}`, key };
  }

  async resolveDek(dekRef: string): Promise<Buffer | undefined> {
    const normalizedRef = dekRef.trim();
    if (normalizedRef === "redacted") return undefined;
    if (normalizedRef.startsWith(SYS_KEY_PREFIX)) {
      const dayKey = normalizedRef.slice(SYS_KEY_PREFIX.length).trim();
      return dayKey ? deriveSystemDayKey(this.kek, dayKey) : undefined;
    }
    const parsed = parsePersonRef(normalizedRef);
    if (!parsed || !UUID_RE.test(parsed.personId)) return undefined;
    if (await this.isTombstoned(parsed.personId)) return undefined;
    const rows = await this.sql<{ key_version: number; wrapped_dek: Uint8Array }[]>`
      select key_version, wrapped_dek from analytics.trajectory_deks
      where person_id = ${parsed.personId}::uuid and key_version = ${parsed.version}`;
    const row = rows[0];
    if (!row) return undefined;
    return unwrapDek(Buffer.from(row.wrapped_dek), this.kek, parsed.rawPersonId);
  }

  async shredPerson(personId: string): Promise<void> {
    const normalized = normalizePersonId(personId);
    if (!normalized) return;
    const hash = trajectoryTombstoneHash(normalized);
    this.shredded.add(hash);
    const shreddedAt = new Date(this.clock.now());
    try {
      await this.sql`
        insert into analytics.trajectory_dek_tombstones (person_id_hash, shredded_at)
        values (${hash}, ${shreddedAt})
        on conflict (person_id_hash) do nothing`;
    } catch (err) {
      if ((err as { code?: string })?.code !== "42P01") throw err;
    }
    if (UUID_RE.test(normalized)) {
      await this.sql`delete from analytics.trajectory_deks where person_id = ${normalized}::uuid`;
    }
  }
}

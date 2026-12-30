import { createCipheriv, randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SimClock } from "../src/clock.ts";
import {
  decryptTrajectoryPayload,
  deriveMasterKek,
  encryptTrajectoryPayload,
  PgTrajectoryKeyRing,
  unwrapDek,
  wrapDek,
} from "../src/trajectory/keyring.ts";

const MASTER_KEY = "trajectory-keyring-hardening-master-key-0123456789";

function rawEncryptPayload(plaintext: string, key: Buffer, dekRef: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(dekRef, "utf8"));
  const encrypted = Buffer.concat([cipher.update(Buffer.from(plaintext, "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, encrypted]).toString("base64url");
}

describe("trajectory keyring validation and PgTrajectoryKeyRing UUID guards", () => {
  it("deriveMasterKek rejects whitespace-only master keys", () => {
    expect(() => deriveMasterKek(" ".repeat(48))).toThrow(/master key/i);
  });

  it("wrapDek and unwrapDek enforce 32-byte key lengths and non-empty personId", () => {
    const kek = deriveMasterKek(MASTER_KEY);
    const dek = randomBytes(32);

    expect(() => wrapDek(Buffer.alloc(16), kek, "person-1")).toThrow(/32 bytes/);
    expect(() => wrapDek(dek, Buffer.alloc(16), "person-1")).toThrow(/32 bytes/);
    expect(() => wrapDek(dek, kek, "   ")).toThrow(/non-empty/);

    const wrapped = wrapDek(dek, kek, "person-1");
    expect(() => unwrapDek(wrapped, Buffer.alloc(16), "person-1")).toThrow(/32 bytes/);
    expect(() => unwrapDek(wrapped, kek, "   ")).toThrow(/non-empty/);

    // A validly authenticated envelope containing a truncated DEK must be rejected on unwrap
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", kek, iv);
    cipher.setAAD(Buffer.from("person-1", "utf8"));
    const badCt = Buffer.concat([cipher.update(Buffer.alloc(8)), cipher.final()]);
    const badWrapped = Buffer.concat([iv, cipher.getAuthTag(), badCt]);
    expect(() => unwrapDek(badWrapped, kek, "person-1")).toThrow(/32 bytes/);
  });

  it("encryptTrajectoryPayload and decryptTrajectoryPayload require plain JSON objects, 32-byte keys, non-empty dekRef, and valid base64url", () => {
    const key = randomBytes(32);
    const dekRef = "person:55555555-5555-4555-8555-555555555555:v1";

    expect(() => encryptTrajectoryPayload(null as unknown as Record<string, unknown>, key, dekRef)).toThrow(/JSON object/);
    expect(() => encryptTrajectoryPayload([] as unknown as Record<string, unknown>, key, dekRef)).toThrow(/JSON object/);
    expect(() => encryptTrajectoryPayload({ ok: true }, Buffer.alloc(16), dekRef)).toThrow(/32 bytes/);
    expect(() => encryptTrajectoryPayload({ ok: true }, key, "   ")).toThrow(/dekRef/);

    const encoded = encryptTrajectoryPayload({ ok: true }, key, dekRef);
    expect(decryptTrajectoryPayload(encoded, key, dekRef)).toEqual({ ok: true });
    expect(() => decryptTrajectoryPayload("not!valid!base64url", key, dekRef)).toThrow(/base64url/);
    expect(() => decryptTrajectoryPayload(encoded, key, "   ")).toThrow(/dekRef/);

    // Authenticated ciphertext decoding to JSON null or array must be rejected instead of returned as Record
    const nullEncoded = rawEncryptPayload("null", key, dekRef);
    const arrayEncoded = rawEncryptPayload("[1,2,3]", key, dekRef);
    expect(() => decryptTrajectoryPayload(nullEncoded, key, dekRef)).toThrow(/JSON object/);
    expect(() => decryptTrajectoryPayload(arrayEncoded, key, dekRef)).toThrow(/JSON object/);
  });

  it("PgTrajectoryKeyRing returns undefined on non-UUID person dekRef and skips ::uuid delete for non-UUID shredPerson", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 21, 19, 0, 0));
    let uuidSqlQueries = 0;
    const fakeSql = (async (strings: TemplateStringsArray) => {
      const q = strings.join(" ").toLowerCase();
      if (q.includes("::uuid")) {
        uuidSqlQueries += 1;
        throw new Error("22P02 invalid input syntax for type uuid");
      }
      return [];
    }) as unknown as import("../src/runtime/postgres.ts").SQL;

    const ring = new PgTrajectoryKeyRing({ sql: fakeSql, masterKey: MASTER_KEY, clock });
    expect(await ring.resolveDek("person:not-a-uuid:v1")).toBeUndefined();
    await expect(ring.shredPerson("not-a-uuid")).resolves.toBeUndefined();
    expect(await ring.isShredded("not-a-uuid")).toBe(true);
    expect(uuidSqlQueries).toBe(0);
  });
});

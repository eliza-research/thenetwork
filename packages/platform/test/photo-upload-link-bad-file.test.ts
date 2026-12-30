import { afterAll, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { APPS } from "../src/apps.ts";
import { LocalDiskPhotoStorage, PgPhotoStore, PHOTO_CONSENT, PhotoService } from "../src/photos.ts";
import { PhotoUploadLinks } from "../src/photo-upload-link.ts";
import { PgPeopleStore } from "../src/pg-store.ts";
import { dropDb, migratedDb, pgAvailable } from "./pg.ts";

// A minimal JPEG the stripper accepts: SOI, a quantization table, a scan, EOI.
const jpeg = () => Uint8Array.from([
  0xff, 0xd8,
  0xff, 0xdb, 0x00, 0x43, ...new Array(65).fill(0),
  0xff, 0xda, 0x00, 0x0c, ...new Array(10).fill(0),
  0x11, 0x22, 0x33,
  0xff, 0xd9,
]);
// An HEIC header (ftyp box): a common phone photo the upload does not accept.
const heic = () => Uint8Array.from([0, 0, 0, 0x18, ...new TextEncoder().encode("ftypheic"), 0, 0, 0, 0, ...new TextEncoder().encode("mif1heic")]);

describe.skipIf(!pgAvailable)("photo upload link with an unreadable file (Postgres)", () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

  test("a batch with no readable photo is refused without spending the one-time link", async () => {
    const url = await migratedDb("photo_link_bad_file");
    const sql = new SQL(url);
    const dir = mkdtempSync(join(tmpdir(), "photo-link-bad-file-"));
    dirs.push(dir);
    const now = Date.UTC(2026, 11, 14, 12);
    try {
      const people = new PgPeopleStore(sql);
      const person = await people.createPerson({ id: crypto.randomUUID(), e164: "+12125550294", method: "otp_sms",
        at: now, lowestAge: 30, phoneHash: `photo-link-bad-file-${process.pid}` });
      await people.putMembership({ app: "slop", personId: person.id, memberId: `slop_bad_file_${process.pid}`,
        state: "active", review: null, firstName: "B", profile: {}, joinedAt: now, leftAt: null });
      const photos = new PhotoService({
        people, meta: new PgPhotoStore(sql), storage: new LocalDiskPhotoStorage(dir), signingKey: "k", now: () => now,
        eligible: async (personId, app) => app === "slop" && personId === person.id,
        banned: personId => people.isBanned("", personId),
      });
      const links = new PhotoUploadLinks({
        sql, photos, hashKey: "bad-file-test-key", now: () => now,
        origin: app => `https://${APPS[app].domain}`, held: async () => false,
      });
      const issued = await links.issue(person.id, "slop", "text");
      if (!issued.ok) throw new Error(issued.reason);
      const token = new URL(issued.url).hash.slice(1);
      const post = async (bytes: Uint8Array, name: string) => {
        const form = new FormData();
        form.append("photo", new Blob([bytes]), name);
        const res = await links.redeem(new Request("https://slop.date/api/photos/upload", {
          method: "POST",
          headers: { "x-photo-upload-link": token, "x-photo-consent": PHOTO_CONSENT.version },
          body: form,
        }), "slop");
        return { status: res.status, body: await res.json() as Record<string, unknown> };
      };
      const usedAt = async () => (await sql`select used_at from platform.photo_upload_links where person_id = ${person.id}::uuid`)[0]?.used_at;

      expect(await post(heic(), "photo.heic")).toEqual({ status: 422, body: { ok: false, stored: 0, refused: ["bad_type"] } });
      expect(await usedAt()).toBeNull();
      // The same link still works for a readable photo.
      expect(await post(jpeg(), "photo.jpg")).toEqual({ status: 200, body: { ok: true, stored: 1, refused: [] } });
      expect(await usedAt()).not.toBeNull();
    } finally {
      await sql.close();
      await dropDb(url);
    }
  }, 120_000);
});

import { describe, expect, test } from "vitest";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import { PhotoUploadLinks } from "../src/photo-upload-link.ts";
import type { PhotoService } from "../src/photos.ts";

function makeFakeSql(row: {
  person_id: string;
  app_id: string;
  issued_at: Date;
  expires_at: Date;
  used_at: Date | null;
}) {
  const updates: { used_at: Date; outcome: string }[] = [];
  const exec = (strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]> => {
    const query = strings.join(" ").toLowerCase();
    if (query.includes("select 1 from platform.photo_upload_links")) {
      const now = values[1] as Date;
      return Promise.resolve(row.used_at === null && row.expires_at > now ? [{ "?column?": 1 }] : []);
    }
    if (query.includes("from platform.photo_upload_links where id =")) {
      return Promise.resolve([{ ...row }]);
    }
    if (query.includes("from platform.memberships")) {
      return Promise.resolve([{
        person_id: row.person_id,
        app_id: row.app_id,
        state: "active",
        profile: {},
        joined_at: row.issued_at,
        updated_at: row.issued_at,
      }]);
    }
    if (query.includes("update platform.photo_upload_links")) {
      row.used_at = values[0] as Date;
      updates.push({ used_at: values[0] as Date, outcome: values[1] as string });
      return Promise.resolve([]);
    }
    return Promise.resolve([]);
  };
  const sql = Object.assign(
    (strings: TemplateStringsArray, ...values: unknown[]) => exec(strings, ...values),
    {
      begin: async <T>(fn: (tx: SQL) => Promise<T>): Promise<T> => fn(sql as unknown as SQL),
      array: (arr: unknown[]) => arr,
    },
  ) as unknown as SQL;
  return { sql, updates };
}

function makeUploadRequest(token: string): Request {
  const form = new FormData();
  form.append("photo", new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], { type: "image/jpeg" }), "a.jpg");
  return new Request("https://example.test/api/photos/upload", {
    method: "POST",
    headers: { "x-photo-upload-link": token },
    body: form,
  });
}

describe("PhotoUploadLinks.redeem usability before consent_required", () => {
  const token = "A".repeat(43);

  test("returns 410 link_unavailable instead of 400 consent_required for a wrong-app link without consent header", async () => {
    const issuedAt = Date.UTC(2026, 10, 30, 12, 0, 0);
    const expiresAt = issuedAt + 15 * 60_000;
    const row = {
      person_id: "00000000-0000-4000-8000-000000000001",
      app_id: "slop",
      issued_at: new Date(issuedAt),
      expires_at: new Date(expiresAt),
      used_at: null as Date | null,
    };
    const { sql, updates } = makeFakeSql(row);
    const links = new PhotoUploadLinks({
      sql,
      photos: { mayTake: async () => undefined } as unknown as PhotoService,
      hashKey: "test-key",
      now: () => issuedAt + 60_000,
      origin: (app) => `https://${app}.example.test`,
      held: async () => false,
    });

    const res = await links.redeem(makeUploadRequest(token), "friends");
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ ok: false, error: "link_unavailable" });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.outcome).toBe("refused");
  });

  test("returns 410 link_unavailable instead of 400 consent_required when link expires before transaction lock", async () => {
    const issuedAt = Date.UTC(2026, 10, 30, 12, 0, 0);
    const expiresAt = issuedAt + 15 * 60_000;
    let calls = 0;
    const row = {
      person_id: "00000000-0000-4000-8000-000000000001",
      app_id: "slop",
      issued_at: new Date(issuedAt),
      expires_at: new Date(expiresAt),
      used_at: null as Date | null,
    };
    const { sql, updates } = makeFakeSql(row);
    const links = new PhotoUploadLinks({
      sql,
      photos: { mayTake: async () => undefined } as unknown as PhotoService,
      hashKey: "test-key",
      now: () => (calls++ === 0 ? expiresAt - 1 : expiresAt),
      origin: (app) => `https://${app}.example.test`,
      held: async () => false,
    });

    const res = await links.redeem(makeUploadRequest(token), "slop");
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ ok: false, error: "link_unavailable" });
    expect(updates).toHaveLength(1);
    expect(updates[0]?.outcome).toBe("refused");
  });

  test("still returns 400 consent_required without burning a valid same-app unexpired link", async () => {
    const issuedAt = Date.UTC(2026, 10, 30, 12, 0, 0);
    const expiresAt = issuedAt + 15 * 60_000;
    const row = {
      person_id: "00000000-0000-4000-8000-000000000001",
      app_id: "slop",
      issued_at: new Date(issuedAt),
      expires_at: new Date(expiresAt),
      used_at: null as Date | null,
    };
    const { sql, updates } = makeFakeSql(row);
    const links = new PhotoUploadLinks({
      sql,
      photos: { mayTake: async () => undefined } as unknown as PhotoService,
      hashKey: "test-key",
      now: () => issuedAt + 60_000,
      origin: (app) => `https://${app}.example.test`,
      held: async () => false,
    });

    const res = await links.redeem(makeUploadRequest(token), "slop");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ ok: false, error: "consent_required" });
    expect(updates).toHaveLength(0);
  });
});

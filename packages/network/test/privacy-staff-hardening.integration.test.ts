import { expect, test } from "vitest";
import { MINUTE, SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { signBlooioPayload } from "../../blooio/src/blooio/webhook.ts";
import { APP_IDS } from "../../platform/src/apps.ts";
import type { OtpProvider } from "../../platform/src/otp.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { handlePrivacyStaff } from "../service/privacy-staff.ts";
import { NetworkService, WEBHOOK_PATH } from "../service/service.ts";
import { START } from "./mini.ts";

const SECRET = "whsec_privacy_staff_hardening";
const REASON = "help@ntwrk.party ticket 2026-12-13";
const ALL_NETS = [{ id: "ntwrk:nyc" }, { id: "love:nyc" }, { id: "career:nyc" }, { id: "friendship:nyc" }];

class FakeOtp implements OtpProvider {
  readonly name = "fake";
  readonly codes = new Map<string, string>();
  sent = 0;
  async send(e164: string) {
    this.sent += 1;
    const code = String(300000 + this.sent * 7919);
    this.codes.set(e164, code);
    return { code };
  }
}

async function createFixture(suffix: string, networks = ALL_NETS) {
  const url = await migratedDb(`priv_hard_${suffix}`);
  const sql = new SQL({ url, max: 4 });
  const clock = new SimClock(START);
  const otp = new FakeOtp();
  const createService = (nets = networks) => new NetworkService({
    url,
    clock,
    instance: `privacy-${suffix}`,
    log: () => {},
    env: { PLATFORM_ENV: "dev" },
    networks: nets,
    tokens: "admin:adm-tok,safety:saf-tok,admin@love:love-admin-tok",
    webhookSecret: SECRET,
    network: { seed: 1 },
    publicApi: { otp, minStartMs: 0, minVerifyMs: 0 },
    photoStorage: null,
    adapter: () => new DryRunAdapter(() => {}),
  });
  const service = createService();
  let evt = 0;
  const text = async (svc: NetworkService, from: string, body: string) => {
    const n = ++evt;
    const raw = JSON.stringify({
      id: `evt_ph_${suffix}_${n}`,
      type: "message.received",
      api_version: "2026-10-01",
      created_at: clock.now(),
      organization_id: "org_test",
      data: { message_id: `msg_ph_${suffix}_${n}`, sender: from, chat_id: from, text: body, protocol: "imessage" },
    });
    const res = await svc.fetch(new Request(`http://127.0.0.1${WEBHOOK_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-blooio-signature": signBlooioPayload(SECRET, raw, Math.floor(clock.now() / 1000)),
      },
      body: raw,
    }));
    expect(res.status).toBe(200);
    clock.advance(MINUTE);
    return ((await res.json()) as { result: string }).result;
  };
  const joinByText = async (svc: NetworkService, phone: string, app: string, name: string) => {
    expect(await text(svc, phone, app)).toBe("join_asked");
    expect(await text(svc, phone, `${name}, 31`)).toBe("joined");
  };
  const addDoorByText = async (svc: NetworkService, phone: string, app: string) => {
    expect(await text(svc, phone, app)).toBe("join_asked");
    expect(await text(svc, phone, "yes")).toBe("joined");
  };
  const postJson = async (svc: NetworkService, token: string, path: string, body: unknown) => {
    const res = await svc.fetch(new Request(`http://127.0.0.1:4848${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
  const close = async () => {
    await service.close().catch(() => {});
    await sql.close();
    await dropDb(url);
  };
  return { url, sql, clock, otp, service, createService, joinByText, addDoorByText, postJson, close };
}

test.skipIf(!pgAvailable)(
  "POST /privacy/requests rejects Object.prototype keys on operation and scope and non-string scope values on erase without creating requests or sending OTPs",
  async () => {
    const fx = await createFixture("proto");
    try {
      const phone = "+12125550401";
      await fx.joinByText(fx.service, phone, "love", "Ada");

      for (const payload of [
        { phone, operation: "constructor", scope: "all", app: "love", reason: REASON },
        { phone, operation: "toString", scope: "all", app: "love", reason: REASON },
        { phone, operation: "export", scope: "toString", app: "love", reason: REASON },
        { phone, operation: "export", scope: "constructor", app: "love", reason: REASON },
        { phone, operation: "erase", scope: false, app: "love", reason: REASON },
        { phone, operation: "erase", scope: ["app"], app: "love", reason: REASON },
      ]) {
        const res = await fx.postJson(fx.service, "adm-tok", "/privacy/requests", payload);
        expect(res).toEqual({ status: 400, body: { ok: false, error: "operation_scope_and_app_required" } });
      }

      expect(fx.otp.sent).toBe(0);
      expect(await fx.sql`select count(*)::int as n from platform.privacy_requests`).toEqual([{ n: 0 }]);
      expect(await fx.sql`select count(*)::int as n from network.staff_audit where action = 'privacy_request'`).toEqual([{ n: 0 }]);
    } finally {
      await fx.close();
    }
  },
  60_000,
);

test.skipIf(!pgAvailable)(
  "handlePrivacyStaff enforces global admin role before reading request bodies, caps request bodies at 4 KiB, and rejects malformed UTF-8",
  async () => {
    const fx = await createFixture("body");
    try {
      const unconsumedReq = new Request("http://127.0.0.1:4848/privacy/requests", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: `{"broken": "${"x".repeat(16_384)}`,
      });
      const scopedAdminRes = await handlePrivacyStaff(
        fx.service,
        unconsumedReq,
        "/privacy/requests",
        { id: "staff@example.test", roles: ["admin"], grants: [{ role: "admin", app: "love" }], via: "sso" },
      );
      expect(scopedAdminRes?.status).toBe(403);
      expect(await scopedAdminRes?.json()).toEqual({ ok: false, code: "forbidden", error: "needs role admin@*" });
      expect(unconsumedReq.bodyUsed).toBe(false);

      const oversizedForAdmin = await fx.service.fetch(new Request("http://127.0.0.1:4848/privacy/replay", {
        method: "POST",
        headers: { authorization: "Bearer adm-tok", "content-type": "application/json" },
        body: JSON.stringify({ reason: REASON, pad: "x".repeat(5_000) }),
      }));
      expect(oversizedForAdmin.status).toBe(413);
      expect(await oversizedForAdmin.json()).toEqual({ ok: false, error: "body_too_large" });

      const badUtf8Bytes = new Uint8Array([
        0x7b, 0x22, 0x72, 0x65, 0x61, 0x73, 0x6f, 0x6e, 0x22, 0x3a,
        0x22, 0x74, 0x69, 0x63, 0x6b, 0x65, 0x74, 0xff, 0x31, 0x22, 0x7d,
      ]);
      const malformedUtf8 = await fx.service.fetch(new Request("http://127.0.0.1:4848/privacy/replay", {
        method: "POST",
        headers: { authorization: "Bearer adm-tok", "content-type": "application/json" },
        body: badUtf8Bytes,
      }));
      expect(malformedUtf8.status).toBe(400);
      expect(await malformedUtf8.json()).toEqual({ ok: false, error: "invalid_body" });
      expect(await fx.sql`select count(*)::int as n from network.staff_audit where action = 'privacy_replay'`).toEqual([{ n: 0 }]);
    } finally {
      await fx.close();
    }
  },
  60_000,
);

test.skipIf(!pgAvailable)(
  "handlePrivacyStaff rejects control-character reasons before PgAudit and validates personId UUID and non-empty code on confirmation",
  async () => {
    const fx = await createFixture("hygiene");
    try {
      for (const badReason of ["ticket\u000012345", "ticket\n12345", "ticket\r12345", "ticket\u007f12345"]) {
        const res = await fx.postJson(fx.service, "adm-tok", "/privacy/replay", { reason: badReason });
        expect(res).toEqual({ status: 400, body: { ok: false, error: "reason_required" } });
      }
      expect(await fx.sql`select count(*)::int as n from network.staff_audit where action = 'privacy_replay'`).toEqual([{ n: 0 }]);

      const phone = "+12125550402";
      await fx.joinByText(fx.service, phone, "love", "Ben");
      const person = (await fx.service.accounts.personFor(phone))!;
      const started = await fx.postJson(fx.service, "adm-tok", "/privacy/requests", {
        phone,
        operation: "export",
        scope: "app",
        app: "love",
        reason: REASON,
      });
      expect(started.status).toBe(200);
      const requestId = String(started.body.requestId);
      const confirmPath = `/privacy/requests/${requestId}/confirm`;

      for (const badPersonId of ["", "not-a-uuid", person.id.toUpperCase()]) {
        const res = await fx.postJson(fx.service, "adm-tok", confirmPath, {
          phone,
          personId: badPersonId,
          code: fx.otp.codes.get(phone),
          reason: REASON,
        });
        expect(res).toEqual({ status: 400, body: { ok: false, error: "person_id_required" } });
      }

      for (const badCode of [undefined, "", "   ", 123456, "123\u000045", "9".repeat(33)]) {
        const res = await fx.postJson(fx.service, "adm-tok", confirmPath, {
          phone,
          personId: person.id,
          ...(badCode !== undefined ? { code: badCode } : {}),
          reason: REASON,
        });
        expect(res).toEqual({ status: 400, body: { ok: false, error: "code_required" } });
      }

      expect(await fx.sql`select count(*)::int as n from network.staff_audit where action = 'privacy_confirm'`).toEqual([{ n: 0 }]);
    } finally {
      await fx.close();
    }
  },
  60_000,
);

test.skipIf(!pgAvailable)(
  "concurrent POST /privacy/requests/:id/confirm calls serialize per request so a duplicate submit returns already=true instead of 403 code_refused",
  async () => {
    const fx = await createFixture("concurrent");
    try {
      const phone = "+12125550403";
      await fx.joinByText(fx.service, phone, "love", "Cora");
      await fx.addDoorByText(fx.service, phone, "friendship");
      const person = (await fx.service.accounts.personFor(phone))!;

      const started = await fx.postJson(fx.service, "adm-tok", "/privacy/requests", {
        phone,
        operation: "export",
        scope: "all",
        app: "love",
        reason: REASON,
      });
      expect(started.status).toBe(200);
      const requestId = String(started.body.requestId);
      const code = fx.otp.codes.get(phone)!;

      let exportCalls = 0;
      const origExportApp = fx.service.accounts.exportApp.bind(fx.service.accounts);
      fx.service.accounts.exportApp = async (...args) => {
        exportCalls += 1;
        await new Promise(resolve => setTimeout(resolve, 15));
        return origExportApp(...args);
      };

      const confirmPayload = { phone, personId: person.id, code, reason: REASON };
      const [first, second] = await Promise.all([
        fx.postJson(fx.service, "adm-tok", `/privacy/requests/${requestId}/confirm`, confirmPayload),
        fx.postJson(fx.service, "adm-tok", `/privacy/requests/${requestId}/confirm`, confirmPayload),
      ]);

      expect([first.status, second.status]).toEqual([200, 200]);
      const alreadyResponses = [first.body, second.body].filter(b => b.already === true);
      const freshResponses = [first.body, second.body].filter(b => b.already !== true);
      expect(freshResponses).toHaveLength(1);
      expect(alreadyResponses).toEqual([{ ok: true, outcome: "exported", already: true }]);
      expect(exportCalls).toBe(APP_IDS.length);
      expect(await fx.sql`select count(*)::int as n from network.staff_audit where action = 'privacy_confirm' and not ok`).toEqual([{ n: 0 }]);
    } finally {
      await fx.close();
    }
  },
  60_000,
);

test.skipIf(!pgAvailable)(
  "privacy ban replay keeps open bans when no member runtime is mounted and projects through a later mounted membership runtime",
  async () => {
    const fx = await createFixture("replay_ban");
    const unmountedShard = fx.createService([{ id: "career:nyc" }]);
    const loveOnlyShard = fx.createService([{ id: "love:nyc" }]);
    try {
      const phone = "+12125550404";
      await fx.joinByText(fx.service, phone, "friendship", "Dan");
      await fx.addDoorByText(fx.service, phone, "love");
      const person = (await fx.service.accounts.personFor(phone))!;

      const now = new Date(fx.clock.now());
      await fx.sql`insert into platform.bans (id, scope, person_id, phone_hash, reason, banned_by, at)
        values ('ban_multi_app_person', 'person', ${person.id}::uuid, null, 'confirmed abuse', 'staff:adm', ${now})`;
      await fx.sql`insert into platform.privacy_replay (kind, person_id, app_id, member_id, queued_at)
        values ('ban', ${person.id}::uuid, null, null, ${now})`;

      const noRuntimeRes = await fx.postJson(unmountedShard, "adm-tok", "/privacy/replay", { reason: REASON });
      expect(noRuntimeRes).toEqual({
        status: 200,
        body: { ok: true, items: [{ kind: "ban", outcome: "refused:no_runtime", done: false }] },
      });
      expect(await fx.sql`select outcome, replayed_at is not null as done from platform.privacy_replay where person_id = ${person.id}::uuid`)
        .toEqual([{ outcome: "refused:no_runtime", done: false }]);

      const loveShardRes = await fx.postJson(loveOnlyShard, "adm-tok", "/privacy/replay", { reason: REASON });
      expect(loveShardRes).toEqual({
        status: 200,
        body: { ok: true, items: [{ kind: "ban", outcome: "applied", done: true }] },
      });
      expect(await fx.sql`select outcome, replayed_at is not null as done from platform.privacy_replay where person_id = ${person.id}::uuid`)
        .toEqual([{ outcome: "applied", done: true }]);
      expect(await loveOnlyShard.accounts.banned(phone)).toBe(true);
      expect(await fx.sql`select account_status from network.members where app_id = 'love' and person_id = ${person.id}::uuid`)
        .toEqual([{ account_status: "restricted" }]);
    } finally {
      await unmountedShard.close().catch(() => {});
      await loveOnlyShard.close().catch(() => {});
      await fx.close();
    }
  },
  60_000,
);

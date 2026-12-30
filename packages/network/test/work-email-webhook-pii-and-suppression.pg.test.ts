import { afterAll, describe, expect, test } from "vitest";
import { SimClock } from "../../core/src/clock.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../db/test/pg.ts";
import { NetworkService, WORK_EMAIL_WEBHOOK_PATH } from "../service/service.ts";

const urls: string[] = [];
afterAll(async () => {
  for (const u of urls) await dropDb(u);
});

describe.skipIf(!pgAvailable)("workEmailWebhook PII audit redaction and GTM email suppression digest", () => {
  test("redacts raw email from staff_audit.target_id and records permanent GTM email suppression digest on stop/underage", async () => {
    const dbUrl = await migratedDb("workemailpii");
    urls.push(dbUrl);
    const clock = new SimClock(Date.UTC(2026, 11, 22, 14, 0, 0));
    const webhookSecret = "test-work-email-webhook-secret-32b";
    const env = {
      PLATFORM_HASH_KEY: "test-hash-key-for-work-email-pii-test-32bytes",
      GTM_SUPPRESSION_HMAC_KEY: "test-gtm-suppression-hmac-key-32bytes-strong",
      WORK_EMAIL_WEBHOOK_SECRET: webhookSecret,
    };
    const svc = new NetworkService({
      url: dbUrl,
      clock,
      env,
      networks: [{ id: "career:nyc" }],
    });
    const sql = new SQL(dbUrl);
    try {
      await svc.start();

      // 1. Stop / complaint webhook without oppId: must NOT store raw email in staff_audit.target_id
      //    and MUST persist a permanent email suppression digest in platform.gtm_suppression_digests.
      const stopEmail = "alice.private@acme.test";
      const stopBody = JSON.stringify({
        type: "email.complained",
        data: { to: [stopEmail] },
      });
      const stopRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${webhookSecret}`,
        },
        body: stopBody,
      }));
      expect(stopRes.status).toBe(200);

      // 2. Reply webhook without oppId: must also hash email instead of writing PII into staff_audit.target_id.
      const replyEmail = "bob.private@acme.test";
      const replyBody = JSON.stringify({
        type: "email.received",
        data: { from: replyEmail, text: "Sounds good, let's chat Thursday." },
      });
      const replyRes = await svc.fetch(new Request(`http://localhost${WORK_EMAIL_WEBHOOK_PATH}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${webhookSecret}`,
        },
        body: replyBody,
      }));
      expect(replyRes.status).toBe(200);

      const audits = await sql<{ action: string; target_id: string }[]>`
        select action, target_id from network.staff_audit
        where action in ('work_email_stop_signal', 'work_email_reply_received')
        order by action
      `;
      expect(audits).toHaveLength(2);
      for (const row of audits) {
        expect(row.target_id).not.toContain("@acme.test");
        expect(row.target_id).toMatch(/^email:[0-9a-f]{16}$/);
      }

      const digests = await sql<{ channel: string; source: string; reason: string; permanent: boolean }[]>`
        select channel, source, reason, permanent
        from platform.gtm_suppression_digests
        where channel = 'email'
      `;
      expect(digests).toEqual([
        { channel: "email", source: "network", reason: "stopped", permanent: true },
      ]);
    } finally {
      await svc.close();
      await sql.close();
    }
  }, 60_000);
});

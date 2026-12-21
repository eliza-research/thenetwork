import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { pgAvailable } from "../../db/test/pg.ts";
import { OutboundQueue } from "../../blooio/src/outbound-queue.ts";
import { ChannelSendError, type ChannelAdapter as ProviderAdapter, type InboundMessage, type SendRequest } from "@thenetwork/blooio/types";
import { SQL } from "@thenetwork/core/runtime/postgres";
import type { AppId } from "@thenetwork/core";
import { DELIVER_PATH } from "@thenetwork/core/svc/contract";
import type { TurnRequest, TurnResponse } from "@thenetwork/core/svc/cloud";
import { serveHttp, type HttpServer } from "@thenetwork/core/runtime/http";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { CloudChannelAdapter } from "../service/cloud-channel.ts";
import { Inbox, type InboundTurn } from "../service/inbox.ts";

const user = process.env.USER ?? "postgres";
const db = `network_inbox_cloud_hardening_${randomUUID().replaceAll("-", "")}`;
const url = `postgres://${user}@127.0.0.1:${DEV_PG_PORT}/${db}`;
const SECRET = "synthetic-inbox-cloud-hardening-secret-20261213";
const LINE = "+12125550100";

let admin: SQL;
let sql: SQL;

const turnResponse = (
  replies: { id: string; body: string; kind: "reply" | "compliance" }[] = [],
  app: AppId | null = "friendship",
  memberId: string | null = null,
): TurnResponse => ({
  outcome: "handled",
  replies: replies.map((r) => r.body),
  replyIds: replies.map((r) => r.id),
  delivery: "collected",
  replyKind: replies.length > 0 && replies.every((r) => r.kind === "compliance") ? "compliance" : "reply",
  accountEligible: memberId !== null,
  app,
  memberId,
  reason: "handled",
});

const providerOf = (adapter: CloudChannelAdapter): ProviderAdapter =>
  (adapter as unknown as { o: { provider: ProviderAdapter } }).o.provider;

describe.skipIf(!pgAvailable)("inbox and cloud-channel boundary hardening", () => {
  beforeAll(async () => {
    admin = new SQL({ url: `postgres://${user}@127.0.0.1:${DEV_PG_PORT}/postgres`, max: 1 });
    await cloneTestDb(db);
    sql = new SQL({ url, max: 2 });
  }, 120_000);

  afterAll(async () => {
    await sql?.close();
    await admin?.unsafe(`drop database if exists ${db} with (force)`).catch(() => {});
    await admin?.close();
  });

  test("CloudChannelAdapter validates constructor options, rejects bare ?/# origin delimiters and blank secrets, and snapshots env once", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 13, 0, 0));
    const baseOpts = {
      clock,
      app: "friendship" as const,
      city: "nyc" as const,
      from: LINE,
      origin: "https://cloud.example.com",
      secret: SECRET,
      env: { PLATFORM_ENV: "dev" } as Record<string, string | undefined>,
      log: () => {},
    };

    expect(() => new CloudChannelAdapter({ ...baseOpts, origin: "https://cloud.example.com/?" })).toThrow();
    expect(() => new CloudChannelAdapter({ ...baseOpts, origin: "https://cloud.example.com/#" })).toThrow();
    expect(() => new CloudChannelAdapter({ ...baseOpts, secret: " ".repeat(36) })).toThrow();
    expect(() => new CloudChannelAdapter({ ...baseOpts, secret: `${SECRET}\u0000` })).toThrow();
    expect(() => new CloudChannelAdapter({ ...baseOpts, app: "unknown_app" as AppId })).toThrow();
    expect(() => new CloudChannelAdapter({ ...baseOpts, fetch: "not-a-fn" as unknown as typeof fetch })).toThrow();

    const mutableEnv: Record<string, string | undefined> = { PLATFORM_ENV: "dev" };
    let dispatched = 0;
    const adapter = new CloudChannelAdapter({
      ...baseOpts,
      env: mutableEnv,
      fetch: async () => {
        dispatched += 1;
        return Response.json({
          ok: true,
          replayed: false,
          history: true,
          providerMessageIds: ["prov-env-1"],
          acceptedAt: new Date(clock.now()).toISOString(),
        });
      },
    });
    mutableEnv.NETWORK_ROUTE_AUTHORITY_POLICY = '{"injected":"after-construction"}';
    const provider = providerOf(adapter);
    await expect(
      provider.send({
        to: "+12125550111",
        text: "Hello from frozen env",
        idempotencyKey: "msg-env-1",
        context: { id: "msg-env-1", app: "friendship", memberId: "friends_m1", kind: "reply", createdAt: clock.now() },
      }),
    ).resolves.toMatchObject({ providerMessageId: "prov-env-1", status: "queued" });
    expect(dispatched).toBe(1);
  });

  test("CloudChannelAdapter prevents post-dispatch RangeError re-dispatch in OutboundQueue and snapshots SendRequest once", async () => {
    const baseAt = Date.UTC(2026, 11, 13, 13, 5, 0);
    let tickCount = 0;
    let injectFloatPostFetch = false;
    let injectFloatOnNextDeliver = true;
    const flakyClock = {
      now: () => {
        tickCount += 1;
        if (injectFloatPostFetch) return baseAt + 0.5;
        return baseAt;
      },
    };
    let dispatches = 0;
    const cloud: HttpServer = await serveHttp({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const path = new URL(req.url).pathname;
        if (path === DELIVER_PATH) {
          dispatches += 1;
          if (injectFloatOnNextDeliver) {
            injectFloatOnNextDeliver = false;
            injectFloatPostFetch = true;
          }
        }
        return Response.json({
          ok: true,
          replayed: path !== DELIVER_PATH,
          history: true,
          providerMessageIds: ["prov-once-1"],
          acceptedAt: new Date(baseAt).toISOString(),
        });
      },
    });

    try {
      const adapter = new CloudChannelAdapter({
        clock: flakyClock,
        app: "friendship",
        city: "nyc",
        from: LINE,
        origin: cloud.url.origin,
        secret: SECRET,
        env: { PLATFORM_ENV: "dev", BLOOIO_LIVE_APPROVED: "true" },
        log: () => {},
      });
      const provider = providerOf(adapter);
      const queue = new OutboundQueue({
        sql,
        clock: flakyClock,
        provider,
        line: LINE,
        app: "friendship",
        checks: { live: () => true },
        recipientWindowKey: (l, a) => `${l}:${a}`,
      });
      const recipient = "+12125550112";
      await queue.inbound(recipient);
      await sql.begin((tx) =>
        queue.enqueue(tx, [
          {
            id: "post-fetch-clock-fault",
            to: recipient,
            text: "Single dispatch under post-fetch clock fault",
            kind: "compliance",
          },
        ]),
      );
      await queue.drain();
      expect(dispatches).toBe(1);
      const [stored] = await sql`select status from platform.outbound where id = 'post-fetch-clock-fault'`;
      expect(stored.status).toBe("unknown_acceptance");
      expect(tickCount).toBeGreaterThan(0);

      injectFloatPostFetch = false;

      await expect(
        provider.send({
          to: recipient,
          text: "   ",
          idempotencyKey: "blank-text",
          context: { id: "blank-text", app: "friendship", memberId: null, kind: "compliance", createdAt: baseAt },
        }),
      ).rejects.toMatchObject({ failure: "invalid" });

      await expect(
        provider.send({
          to: recipient,
          text: "Control char id",
          idempotencyKey: "bad\u0000id",
          context: { id: "bad\u0000id", app: "friendship", memberId: null, kind: "compliance", createdAt: baseAt },
        }),
      ).rejects.toMatchObject({ failure: "invalid" });

      let toReads = 0;
      const toctouReq = {
        get to() {
          toReads += 1;
          return toReads === 1 ? recipient : "not-a-phone";
        },
        text: "Single read check",
        idempotencyKey: "toctou-send-1",
        context: { id: "toctou-send-1", app: "friendship", memberId: null, kind: "compliance" as const, createdAt: baseAt },
      };
      await expect(provider.send(toctouReq)).resolves.toMatchObject({ providerMessageId: "prov-once-1" });
      expect(toReads).toBe(1);
    } finally {
      await cloud.stop(true);
    }
  });

  test("CloudChannelAdapter keeps untyped or retryable error payloads unknown and rejects untrimmed or control-char providerMessageIds", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 13, 10, 0));
    let responseFactory: () => Response = () => Response.json({ ok: false }, { status: 404 });
    const adapter = new CloudChannelAdapter({
      clock,
      app: "friendship",
      city: "nyc",
      from: LINE,
      origin: "https://cloud.example.com",
      secret: SECRET,
      env: { PLATFORM_ENV: "dev" },
      log: () => {},
      fetch: async () => responseFactory(),
    });
    const provider = providerOf(adapter);
    const sendOne = (id: string) =>
      provider.send({
        to: "+12125550113",
        text: "Hello Cloud",
        idempotencyKey: id,
        context: { id, app: "friendship", memberId: "friends_m2", kind: "reply", createdAt: clock.now() },
      });

    responseFactory = () => Response.json({ ok: false }, { status: 404 });
    await expect(sendOne("untyped-404")).rejects.toEqual(
      expect.objectContaining<Partial<ChannelSendError>>({ failure: "unknown", status: 404 }),
    );

    responseFactory = () => Response.json({ ok: false, error: "unavailable", retryable: true }, { status: 404 });
    await expect(sendOne("unavailable-404")).rejects.toEqual(
      expect.objectContaining<Partial<ChannelSendError>>({ failure: "unknown", status: 404 }),
    );

    responseFactory = () =>
      Response.json({
        ok: true,
        replayed: false,
        history: true,
        providerMessageIds: [" prov-dup ", "prov-dup"],
        acceptedAt: new Date(clock.now()).toISOString(),
      });
    await expect(sendOne("padded-dup-ids")).rejects.toEqual(
      expect.objectContaining<Partial<ChannelSendError>>({ failure: "unknown", status: 200 }),
    );

    responseFactory = () =>
      Response.json({
        ok: true,
        replayed: false,
        history: true,
        providerMessageIds: ["prov-bad\u0007"],
        acceptedAt: new Date(clock.now()).toISOString(),
      });
    await expect(sendOne("control-char-provider-id")).rejects.toEqual(
      expect.objectContaining<Partial<ChannelSendError>>({ failure: "unknown", status: 200 }),
    );

    responseFactory = () => Response.json({ ok: false, error: "invalid", retryable: false }, { status: 400 });
    await expect(sendOne("explicit-invalid-400")).rejects.toEqual(
      expect.objectContaining<Partial<ChannelSendError>>({ failure: "invalid", status: 400 }),
    );
  });

  test("Inbox validates constructor leaseRenewMs, snapshots TurnRequest once, canonicalizes senderKey(from), and isolates timer faults", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 13, 15, 0));
    expect(
      () =>
        new Inbox({
          sql,
          clock,
          log: () => {},
          senderKey: (s) => `key:${s}`,
          handle: async () => "handled",
          leaseRenewMs: 0,
        }),
    ).toThrow();
    expect(
      () =>
        new Inbox({
          sql,
          clock,
          log: () => {},
          senderKey: (s) => `key:${s}`,
          handle: async () => "handled",
          leaseRenewMs: -10,
        }),
    ).toThrow();

    const handledWebhook: string[] = [];
    const box = new Inbox({
      sql,
      clock,
      log: () => {},
      senderKey: (s) => `key:${s}`,
      handle: async (ev) => {
        handledWebhook.push(ev.text);
        return "handled";
      },
    });

    const canonicalPhone = "+12125557201";
    const formattedPhone = " +1 (212) 555-7201 ";
    let fromReads = 0;
    const reqWithSingleReadCheck = {
      messageId: "canon-turn-1",
      channel: "blooio" as const,
      from: formattedPhone,
      to: LINE,
      text: "hello there",
      transport: "imessage" as const,
      receivedAt: clock.now(),
    };
    const proxyCheck = new Proxy(reqWithSingleReadCheck, {
      get(target, prop, receiver) {
        if (prop === "from") fromReads += 1;
        return Reflect.get(target, prop, receiver);
      },
    });

    const unresolved = await box.signed(proxyCheck, "hash-canon-1", async () => {
      throw new Error("synthetic unresolved failure");
    });
    expect(unresolved).toEqual({ status: 409, body: { error: "turn_unresolved", retryable: false } });
    expect(fromReads).toBe(1);

    clock.advance(1000);
    const webhookOutcome = await box.receive({
      kind: "message",
      channel: "sim",
      messageId: "canon-wh-1",
      from: canonicalPhone,
      to: LINE,
      chatId: canonicalPhone,
      isGroup: false,
      text: "ordinary message behind unresolved signed turn",
      mediaUrls: [],
      transport: "imessage",
      receivedAt: clock.now(),
    });
    expect(webhookOutcome).toBe("retry_later");
    expect(handledWebhook).toEqual([]);

    await expect(
      box.signed(
        {
          messageId: "bad\u0000turn",
          channel: "blooio",
          from: canonicalPhone,
          to: LINE,
          text: "hi",
          transport: "imessage",
          receivedAt: clock.now(),
        },
        "hash-bad-turn",
        async () => turnResponse(),
      ),
    ).rejects.toThrow();

    await expect(
      box.signed(
        {
          messageId: "nan-admit-turn",
          channel: "blooio",
          from: "+12125557299",
          to: LINE,
          text: "hi",
          transport: "imessage",
          receivedAt: clock.now(),
        },
        "hash-nan-admit",
        async () => turnResponse(),
        Number.NaN,
      ),
    ).rejects.toThrow();
  });

  test("Inbox survives malformed stored JSONB in stopCancels, handleWaiting, and rescueCompliance without wedging STOP", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 13, 20, 0));
    const handledTexts: string[] = [];
    const box = new Inbox({
      sql,
      clock,
      log: () => {},
      senderKey: (s) => `key:${s}`,
      handle: async (ev) => {
        handledTexts.push(ev.text);
        return "handled";
      },
    });

    const senderSignedStop = "+12125557202";
    const now = new Date(clock.now());
    await sql`insert into platform.inbound (id, line, sender, received_at, arrived_at, event, status, sender_hash)
      values ('msg:sim:corrupt-before-signed-stop', ${LINE}, ${senderSignedStop}, ${now}, ${now}, ${"{not-valid-json"}::jsonb, 'pending', ${`key:${senderSignedStop}`})`;

    clock.advance(1000);
    const signedStop = await box.signed(
      {
        messageId: "signed-stop-over-corrupt",
        channel: "blooio",
        from: senderSignedStop,
        to: LINE,
        text: "STOP",
        transport: "imessage",
        receivedAt: clock.now(),
      },
      "hash-signed-stop-corrupt",
      async (turn) => {
        turn.app = "friendship";
        turn.consent = { state: "opted_out", scope: "all", app: null, at: clock.now() };
        const reply = { id: "sys:signed-stop-corrupt", body: "You are unsubscribed.", kind: "compliance" as const };
        await sql.begin((tx) => box.collect(tx, [reply]));
        return { ...turnResponse([reply], "friendship"), consent: turn.consent };
      },
    );
    expect(signedStop.status).toBe(200);
    const [cancelledBySigned] = await sql`select status, outcome, event from platform.inbound where id = 'msg:sim:corrupt-before-signed-stop'`;
    expect(cancelledBySigned).toEqual({ status: "done", outcome: "cancelled_by_stop", event: null });

    const senderWebhook = "+12125557203";
    const whTime = new Date(clock.now());
    await sql`insert into platform.inbound (id, line, sender, received_at, arrived_at, event, status, sender_hash)
      values ('msg:sim:corrupt-webhook-row', ${LINE}, ${senderWebhook}, ${whTime}, ${whTime}, ${"{corrupt-webhook"}::jsonb, 'pending', ${`key:${senderWebhook}`})`;

    for (let i = 0; i < 5; i += 1) {
      await expect(box.drain()).resolves.toBe(0);
    }
    const [droppedCorrupt] = await sql`select status, outcome, attempts from platform.inbound where id = 'msg:sim:corrupt-webhook-row'`;
    expect(droppedCorrupt).toEqual({ status: "failed", outcome: "failed", attempts: 5 });

    clock.advance(1000);
    const afterDrop = await box.receive({
      kind: "message",
      channel: "sim",
      messageId: "after-corrupt-drop",
      from: senderWebhook,
      to: LINE,
      chatId: senderWebhook,
      isGroup: false,
      text: "hello after corrupt row dropped",
      mediaUrls: [],
      transport: "imessage",
      receivedAt: clock.now(),
    });
    expect(afterDrop).toBe("handled");
    expect(handledTexts).toEqual(["hello after corrupt row dropped"]);

    const senderRescue = "+12125557204";
    const rescued = await box.signed(
      {
        messageId: "rescue-corrupt-replies",
        channel: "blooio",
        from: senderRescue,
        to: LINE,
        text: "STOP",
        transport: "imessage",
        receivedAt: clock.now(),
      },
      "hash-rescue-corrupt",
      async (turn) => {
        turn.app = "friendship";
        turn.consent = { state: "opted_out", scope: "all", app: null, at: clock.now() };
        turn.confirmation = { id: "sys:rescue-corrupt", body: "Unsubscribed from all apps." };
        await sql`update platform.inbound set replies = '{}'::jsonb where id = ${turn.id}`;
        throw new Error("downstream runtime failure after consent commit");
      },
    );
    expect(rescued.status).toBe(200);
    expect(rescued.body).toMatchObject({
      outcome: "handled",
      replies: ["Unsubscribed from all apps."],
      replyIds: ["sys:rescue-corrupt"],
      replyKind: "compliance",
      consent: { state: "opted_out", scope: "all", app: null },
    });
  });

  test("Inbox hardens collect, answerOpenReplay, receive, purge, and resolve against invalid reasons, getter TOCTOU, and NUL IDs", async () => {
    const clock = new SimClock(Date.UTC(2026, 11, 13, 13, 25, 0));
    const box = new Inbox({
      sql,
      clock,
      log: () => {},
      senderKey: (s) => `key:${s}`,
      handle: async (ev) => `handled:${ev.from}`,
    });

    const badReasonOutcome = await box.signed(
      {
        messageId: "empty-reason-collect",
        channel: "blooio",
        from: "+12125557205",
        to: LINE,
        text: "check my status",
        transport: "imessage",
        receivedAt: clock.now(),
      },
      "hash-empty-reason",
      async (turn: InboundTurn) => {
        turn.app = "friendship";
        turn.memberId = "friends_member_1";
        await sql.begin((tx) =>
          box.collect(
            tx,
            [{ id: "rep-empty-reason", body: "Here is your status.", kind: "reply" }],
            "" as never,
          ),
        );
        return turnResponse([{ id: "rep-empty-reason", body: "Here is your status.", kind: "reply" }], "friendship", "friends_member_1");
      },
    );
    expect(badReasonOutcome).toEqual({ status: 409, body: { error: "turn_unresolved", retryable: false } });

    let evFromReads = 0;
    const rawEv = {
      kind: "message" as const,
      channel: "sim" as const,
      messageId: "single-read-ev-1",
      get from() {
        evFromReads += 1;
        return evFromReads === 1 ? "+12125557206" : "+12125559999";
      },
      to: LINE,
      chatId: "+12125557206",
      isGroup: false,
      text: "hello single read",
      mediaUrls: [],
      transport: "imessage" as const,
      receivedAt: clock.now(),
    };
    const evOutcome = await box.receive(rawEv as InboundMessage);
    expect(evOutcome).toBe("handled:+12125557206");
    expect(evFromReads).toBe(1);

    await expect(box.purge(Number.NaN)).rejects.toThrow(RangeError);
    await expect(box.resolve("msg:blooio:nul\u0000id")).resolves.toBe(false);
    await expect(box.resolve("not-a-msg-prefix")).resolves.toBe(false);
  });
});

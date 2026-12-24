import { randomUUID } from "node:crypto";
import { Effect, Redacted } from "effect";
import { FetchHttpClient } from "effect/http";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import {
  createNetworkEdgePlugin,
  postNetwork,
  type NetworkRouteAuthority,
  type NetworkServiceOptions,
} from "@elizaos/plugin-network";
import type { Action, IAgentRuntime, Memory } from "@elizaos/core";
import { publicAppId, DAY, MINUTE, SimClock } from "@thenetwork/core";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { SQL } from "../../core/src/runtime/postgres.ts";
import {
  DELIVER_PATH,
  RELAY_PATH,
  TURN_PATH,
  type TurnRequest,
} from "../../core/src/svc/contract.ts";
import { elizaAppTag } from "../../core/src/svc/cloud.ts";
import { svcSign, svcVerify } from "../../core/src/svc/svc-auth.ts";
import { cloneTestDb, DEV_PG_PORT } from "../../db/dev-pg.ts";
import { CloudChannelAdapter } from "../service/cloud-channel.ts";
import { NetworkService } from "../service/service.ts";
import type { NetworkState } from "../src/network.ts";

const dbName = `eliza_v4_plugin_${randomUUID().replaceAll("-", "")}`;
const adminUrl = `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/postgres`;
const dbUrl = `postgres://${process.env.USER ?? "postgres"}@127.0.0.1:${DEV_PG_PORT}/${dbName}`;
const admin = new SQL({ url: adminUrl, max: 1 });
const turnSecret = "eliza-v4-plugin-integration-secret-20261130";
const fixedNow = Date.UTC(2026, 9, 9, 16, 0, 0);
const clock = new SimClock(fixedNow);
const ariPhone = "+12125550961";
const samPhone = "+12125550962";
const routeAuthority: NetworkRouteAuthority = {
  version: 1,
  routeId: "eliza-v4-e2e-route",
  generation: "gen-1",
  audience: "network-staging-v4",
  realmId: "staging-v4",
};

let sql: SQL;
let service: NetworkService;
let backendServer: HttpServer;
let cloudServer: HttpServer;
let ariMemberId: string;
let samMemberId: string;
let ariPersonId: string;
const relayedDeliveries: Array<{ id: string; text: string; kind: string; to: string }> = [];

function isoDateOffset(daysAhead: number, timeZone: string): string {
  const localToday = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(clock.now());
  const baseMs = Date.parse(`${localToday}T00:00:00.000Z`);
  return new Date(baseMs + daysAhead * DAY).toISOString().slice(0, 10);
}

function actionByName(actions: ReadonlyArray<Action> | undefined, name: string): Action {
  const found = actions?.find((entry) => entry.name === name);
  if (!found) throw new Error(`Missing plugin action ${name}`);
  return found;
}

function memoryFor(text: string): Memory {
  return { content: { text } } as unknown as Memory;
}

async function openTurn(phone: string, messageId: string, text: string): Promise<{ memberId: string }> {
  const payload: TurnRequest = {
    networkAuthority: routeAuthority,
    messageId,
    channel: "blooio",
    from: phone,
    to: null,
    text,
    transport: "imessage",
    receivedAt: clock.now(),
    app: publicAppId("friendship"),
  };
  const body = JSON.stringify(payload);
  const response = await fetch(new URL(TURN_PATH, backendServer.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(await svcSign(turnSecret, {
        method: "POST",
        path: TURN_PATH,
        id: messageId,
        body,
        nowS: Math.floor(clock.now() / 1000),
      })),
    },
    body,
  });
  expect(response.status).toBe(200);
  const json = (await response.json()) as { outcome: string; memberId?: string };
  expect(json).toMatchObject({ outcome: "open", app: publicAppId("friendship") });
  return { memberId: json.memberId! };
}

async function sendSetupTurn(phone: string, messageId: string, text: string): Promise<void> {
  const payload: TurnRequest = {
    networkAuthority: routeAuthority,
    messageId,
    channel: "blooio",
    from: phone,
    to: null,
    text,
    transport: "imessage",
    receivedAt: clock.now(),
    app: publicAppId("friendship"),
  };
  const body = JSON.stringify(payload);
  const response = await fetch(new URL(TURN_PATH, backendServer.url), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(await svcSign(turnSecret, {
        method: "POST",
        path: TURN_PATH,
        id: messageId,
        body,
        nowS: Math.floor(clock.now() / 1000),
      })),
    },
    body,
  });
  expect(response.status).toBe(200);
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: fixedNow });
  await cloneTestDb(dbName, { skipUp: true });
  sql = new SQL({ url: dbUrl, max: 4 });
  await sql`update platform.settings set value='staging' where key='environment'`;

  cloudServer = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      const raw = await req.text();
      const verified = await svcVerify(turnSecret, {
        method: req.method,
        path,
        headers: req.headers,
        body: raw,
        nowS: Math.floor(clock.now() / 1000),
      });
      expect(verified.ok).toBe(true);
      const input = JSON.parse(raw) as { id: string; text: string; kind: string; to: string };
      if (input.kind === "relay" && path === DELIVER_PATH) {
        relayedDeliveries.push(input);
      }
      return Response.json({
        ok: true,
        replayed: path !== DELIVER_PATH,
        providerMessageIds: [`cloud:${input.id}`],
        acceptedAt: new Date(clock.now()).toISOString(),
        history: true,
      });
    },
  });

  const routePolicy = {
    authority: routeAuthority,
    admitUntil: clock.now() + 30 * MINUTE,
    drainUntil: clock.now() + 60 * MINUTE,
  };

  service = new NetworkService({
    url: dbUrl,
    clock,
    photoStorage: null,
    instance: "eliza-v4-plugin-e2e",
    env: {
      PLATFORM_ENV: "staging",
      PLATFORM_HASH_KEY: "eliza-v4-plugin-hash-key-fixture-20261130",
      SERVICE_TURN_SECRET: turnSecret,
      NETWORK_ROUTE_AUTHORITY_POLICY: JSON.stringify(routePolicy),
    },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }],
    network: { seed: 1 },
    log: () => {},
    relayClassifier: async () => ({ flags: [], source: "clef" as const }),
    adapter: (_net, rt) =>
      new CloudChannelAdapter({
        app: rt.app.id,
        clock,
        city: rt.city,
        from: "+12125550960",
        origin: cloudServer.url.origin,
        secret: turnSecret,
        env: { PLATFORM_ENV: "dev" },
      }),
  });
  await service.start();
  backendServer = await serveHttp({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => service.fetch(req),
  });

  for (const [phone, name] of [
    [ariPhone, "Ari"],
    [samPhone, "Sam"],
  ] as const) {
    for (const [index, text] of [
      "friends.help",
      `${name}, 29`,
      "I enjoy hiking and cooking",
      "Saturday afternoons work for me",
      "Small groups are good",
    ].entries()) {
      await sendSetupTurn(phone, `setup-${name}-${index}`, text);
    }
  }

  ariPersonId = (await service.accounts.personFor(ariPhone))!.id;
  ariMemberId = (await service.people.getMembership(ariPersonId, "friendship"))!.memberId;
  const samPersonId = (await service.accounts.personFor(samPhone))!.id;
  samMemberId = (await service.people.getMembership(samPersonId, "friendship"))!.memberId;

  await service.runtimeFor("friendship")!.unitOfWork((net) => {
    const state = net.exportState();
    const opp: NetworkState["opps"][number] = {
      id: "v4-relay-pair",
      origin: "engine",
      kind: "intro",
      category: "social",
      objective: "coffee",
      detail: "coffee",
      participants: [ariMemberId, samMemberId],
      alternates: [],
      primed: [],
      status: [
        [ariMemberId, "yes"],
        [samMemberId, "yes"],
      ],
      explanations: {},
      stage: "scheduled",
      deadline: clock.now() + DAY,
      createdAt: clock.now(),
      score: 0.85,
      generator: "fixture",
      components: {
        fit: 0,
        mutualBenefit: 0,
        warmPath: 0,
        novelty: 0,
        timingFit: 0,
        activationCost: 0,
        interruptionCost: 0,
        load: 0,
        repetition: 0,
        socialRisk: 0,
        confidence: 0,
      },
      exploration: false,
      review: {
        queuedAt: clock.now(),
        deadline: clock.now() + DAY,
        decision: "approve",
        approver: "staff",
        reviewer: "fixture",
      },
      sameDay: false,
      contacted: [ariMemberId, samMemberId],
      reminded: [],
      feedbackFrom: [],
      tags: [],
      replacements: 0,
    } as NetworkState["opps"][number];
    state.opps.push(opp);
    net.importState(state);
  });
}, 120_000);

afterAll(async () => {
  vi.useRealTimers();
  await backendServer?.stop(true);
  await service?.close();
  await cloudServer?.stop(true);
  await sql?.close();
  await admin.unsafe(`drop database if exists ${dbName} with (force)`);
  await admin.close();
});

test("Eliza v4 @elizaos/plugin-network SET_STATE, GET_UPDATES, and RELAY execute end-to-end against real backend with route authority", async () => {
  const serviceOptions: NetworkServiceOptions = {
    baseUrl: backendServer.url.origin,
    secret: Redacted.make(turnSecret),
  };
  const runtime = {} as IAgentRuntime;
  const timeZone = "America/New_York";

  const fromDate = isoDateOffset(1, timeZone);
  const untilDate = isoDateOffset(3, timeZone);
  const stateText = `I am traveling from ${fromDate} until ${untilDate}`;
  const stateMsgId = "eliza-v4-state-turn";
  await openTurn(ariPhone, stateMsgId, stateText);

  const statePlugin = createNetworkEdgePlugin({
    service: serviceOptions,
    authority: {
      turn: {
        memberId: ariMemberId,
        app: elizaAppTag("friendship"),
        routeGeneration: 1,
        messageId: stateMsgId,
        activeItemIds: ["v4-relay-pair"],
        messageUnits: [],
      },
      channel: "blooio",
      text: stateText,
      timeZone,
      singlePlayer: false,
      route: routeAuthority,
    },
  });
  const setStateAction = actionByName(statePlugin.actions, "SET_STATE");
  const stateParams = {
    parameters: {
      state: "traveling",
      starts: fromDate,
      until: untilDate,
      evidence: `traveling from ${fromDate} until ${untilDate}`,
      note: "conference trip",
    },
  };
  const firstState = await setStateAction.handler(runtime, memoryFor(stateText), undefined, stateParams);
  expect(firstState).toMatchObject({
    success: true,
    text: "Your availability is now traveling.",
    data: { replayed: false },
    effectReceipts: [{ operation: "network.state", resource: { id: ariMemberId } }],
  });
  const firstEventId = (firstState?.data as Record<string, unknown> | undefined)?.eventId;
  expect(typeof firstEventId).toBe("string");

  const replayedState = await setStateAction.handler(runtime, memoryFor(stateText), undefined, stateParams);
  expect(replayedState).toMatchObject({
    success: true,
    data: {
      eventId: firstEventId,
      replayed: true,
    },
  });
  const events = await sql`select id from network.events where app_id='friendship' and type='member_state_requested' and actor_id=${ariMemberId}`;
  expect(events.length).toBe(1);

  const updatesMsgId = "eliza-v4-updates-turn";
  const updatesText = "Any new updates for me?";
  await openTurn(ariPhone, updatesMsgId, updatesText);
  await service.notify!.add(
    {
      personId: ariPersonId,
      app: "friendship",
      eventType: "fixture",
      subjectId: "eliza-v4-e2e-item",
      urgency: "normal",
      summary: "Coffee plan confirmed for Saturday.",
    },
    clock.now(),
  );

  const updatesPlugin = createNetworkEdgePlugin({
    service: serviceOptions,
    authority: {
      turn: {
        memberId: ariMemberId,
        app: elizaAppTag("friendship"),
        routeGeneration: 1,
        messageId: updatesMsgId,
        activeItemIds: ["v4-relay-pair"],
        messageUnits: [],
      },
      channel: "blooio",
      text: updatesText,
      timeZone,
      singlePlayer: false,
      route: routeAuthority,
    },
  });
  const getUpdatesAction = actionByName(updatesPlugin.actions, "GET_UPDATES");
  const updatesResult = await getUpdatesAction.handler(runtime, memoryFor(updatesText), undefined, {});
  expect(updatesResult).toMatchObject({
    success: true,
    text: "Network updates:\n- Coffee plan confirmed for Saturday.",
    data: { count: 1, updateIds: [] },
    effectReceipts: [{ operation: "network.updates", resource: { id: ariMemberId } }],
  });

  const relayMsgId = "eliza-v4-relay-turn";
  const relayText = "tell Sam I am running ten minutes late";
  await openTurn(ariPhone, relayMsgId, relayText);

  const relayPlugin = createNetworkEdgePlugin({
    service: serviceOptions,
    authority: {
      turn: {
        memberId: ariMemberId,
        app: elizaAppTag("friendship"),
        routeGeneration: 1,
        messageId: relayMsgId,
        activeItemIds: ["v4-relay-pair"],
        messageUnits: [],
      },
      channel: "blooio",
      text: relayText,
      timeZone,
      singlePlayer: false,
      route: routeAuthority,
    },
  });
  const relayAction = actionByName(relayPlugin.actions, "RELAY");
  const relayResult = await relayAction.handler(runtime, memoryFor(relayText), undefined, {
    parameters: { itemId: "v4-relay-pair" },
  });
  expect(relayResult).toMatchObject({
    success: true,
    text: "Sent.",
    data: { decision: "pass", delivered: true, replayed: false },
    effectReceipts: [{ operation: "network.relay", resource: { id: relayMsgId } }],
  });
  expect(relayedDeliveries).toHaveLength(1);
  expect(relayedDeliveries[0]).toMatchObject({
    to: samPhone,
    kind: "relay",
    text: 'Ari says: "I am running ten minutes late"',
  });

  const singlePlayerPlugin = createNetworkEdgePlugin({
    service: serviceOptions,
    authority: {
      turn: {
        memberId: ariMemberId,
        app: elizaAppTag("friendship"),
        routeGeneration: 1,
        messageId: relayMsgId,
        activeItemIds: ["v4-relay-pair"],
        messageUnits: [],
      },
      channel: "blooio",
      text: relayText,
      timeZone,
      singlePlayer: true,
      route: routeAuthority,
    },
  });
  const singlePlayerRelay = await actionByName(singlePlayerPlugin.actions, "RELAY").handler(
    runtime,
    memoryFor(relayText),
    undefined,
    { parameters: { itemId: "v4-relay-pair" } },
  );
  expect(singlePlayerRelay).toEqual({
    success: false,
    text: "Relays are unavailable for this Network account.",
    error: "Relays are unavailable for this Network account.",
    continueChain: false,
  });
  expect(relayedDeliveries).toHaveLength(1);

  const wrongAuthorityMsgId = "eliza-v4-wrong-authority-turn";
  await openTurn(ariPhone, wrongAuthorityMsgId, relayText);
  const wrongAuthorityError = await Effect.runPromise(
    Effect.flip(
      Effect.provide(
        postNetwork(serviceOptions, RELAY_PATH, wrongAuthorityMsgId, {
          networkAuthority: { ...routeAuthority, routeId: "wrong-route" },
          memberId: ariMemberId,
          channel: "blooio",
          app: publicAppId("friendship"),
          messageId: wrongAuthorityMsgId,
          itemId: "v4-relay-pair",
          text: relayText,
        }),
        FetchHttpClient.layer,
      ),
    ),
  );
  expect(wrongAuthorityError).toMatchObject({
    _tag: "NetworkUnavailable",
    stage: "http",
    status: 403,
  });
}, 90_000);

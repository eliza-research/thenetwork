// spec/product/stories.md, "Story F61 — Capture and match interests, skills, and needs through the Universal Tag Graph"
import { expect, test } from "vitest";
import { publicAppId, SimClock } from "@thenetwork/core";
import type { SendRequest } from "../../blooio/src/types.ts";
import { serveHttp, type HttpServer } from "../../core/src/runtime/http.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnReceiptRequest, type TurnRequest, type TurnResponse } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { holdEveryItem } from "../../engine/src/reviewJudge.ts";
import { APPS } from "../../platform/src/apps.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { BlooioAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

test.runIf(pgAvailable)("a member who texts that they stopped an interest removes it from the next engine input", async () => {
  const url = await migratedDb("member_tag_removal");
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const secret = "synthetic-member-tag-removal-secret";
  const people = [
    { first: "Ari", e164: "+12125550491", interests: ["climbing", "hiking"] },
    { first: "Blair", e164: "+12125550492", interests: ["climbing", "hiking"] },
  ];
  const calls: SendRequest[] = [];
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550489", clock, log: () => {}, provider: {
    kind: "sim", send: async request => {
      calls.push(request);
      return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
    },
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "safety@friendship:tag-removal-safety",
  });
  let loopback: HttpServer | undefined;
  const request = (path: string, init?: RequestInit) => fetch(new URL(path, loopback!.url), init);
  const post = async (path: string, id: string, value: TurnRequest | TurnReceiptRequest) => {
    const body = JSON.stringify(value);
    const auth = await svcSign(secret, { method: "POST", path, id, body, nowS: Math.floor(clock.now() / 1000) });
    return request(path, { method: "POST", headers: { "content-type": "application/json", ...auth }, body });
  };
  const say = async (messageId: string, from: string, text: string) => {
    const input: TurnRequest = { app: publicAppId(app.id), from, messageId, text, channel: "blooio", transport: "imessage", to: null, receivedAt: clock.now() };
    const response = await post(TURN_PATH, messageId, input);
    const outcome = await response.json() as TurnResponse;
    expect(response.status, `${messageId}: ${JSON.stringify(outcome)}`).toBe(200);
    if (outcome.outcome === "handled" && outcome.replyIds.length) {
      await post(TURN_RECEIPT_PATH, `${messageId}:receipt`, {
        channel: input.channel, messageId, replyIds: outcome.replyIds,
        outcome: "accepted", providerMessageIds: outcome.replyIds.map(id => `sim:${id}`), historyRecorded: true,
      });
    }
    return outcome;
  };
  try {
    await service.start();
    loopback = await serveHttp({ hostname: "127.0.0.1", port: 0, fetch: incoming => service.fetch(incoming) });
    const rt = service.runtimes.get(networkId)!;
    const ids: string[] = [];
    for (const person of people) {
      const joined = await service.accounts.join(app, { e164: person.e164, personId: null }, {
        firstName: person.first, age: 30, homeCity: "nyc", neighborhood: "Inwood", interests: person.interests,
        consent: { sms: true, wording: app.consent.text },
      });
      if (!joined.ok) throw new Error(`Fixture join refused for ${person.first}`);
      ids.push(joined.membership.memberId);
      await adapter.engaged(person.e164);
      for (const check of ["age", "liveness"]) await request(`/apps/friendship/members/${encodeURIComponent(joined.membership.memberId)}/verify`, {
        method: "POST", headers: { authorization: "Bearer tag-removal-safety", "content-type": "application/json" },
        body: JSON.stringify({ check, result: "pass", note: "Member tag removal fixture" }),
      });
    }
    await rt.identities();
    const ari = ids[0]!;
    await rt.scoped(async tx => {
      for (const tagId of ["interest:climbing", "interest:hiking"]) {
        await tx`insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member)
          values (${app.id}, ${ari}, 'member', ${ari}, ${tagId}, 'interest', 'has', 'soft', 'matchable', 'explicit_user', 1000, true)`;
      }
    });
    await rt.unitOfWork(net => {
      const members = (net as unknown as { members: Map<string, { stage: string; learned: { interests: Set<string> } }> }).members;
      const member = members.get(ari)!;
      member.stage = "active";
      member.learned.interests.add("climbing");
      member.learned.interests.add("hiking");
      return true;
    });

    const engineTagsForAri = async () => {
      const input = await rt.unitOfWork(net => net.engineInput(clock.now()));
      return {
        facetTags: input.facets.filter(f => f.memberId === ari).flatMap(f => f.tags),
        entityTags: (input.entityTags?.[ari] ?? []).map(t => t.tagId),
      };
    };
    const before = await engineTagsForAri();
    expect(before.facetTags).toContain("climbing");
    expect(before.entityTags).toContain("interest:climbing");

    expect((await say("ari-stop-climbing", people[0]!.e164, "stopped climbing")).outcome).not.toBe("ignored");

    const stored = await rt.scoped(async tx => {
      const entityTags = await tx<{ tag_id: string }[]>`select tag_id from network.entity_tags
        where app_id = ${app.id} and member_id = ${ari} and entity_type = 'member' order by tag_id`;
      const facets = await tx<{ tags: string[] }[]>`select tags from network.facets
        where app_id = ${app.id} and member_id = ${ari} order by id`;
      const [membership] = await tx<{ interests: unknown }[]>`select profile->'interests' as interests from platform.memberships
        where app_id = ${app.id} and member_id = ${ari}`;
      const [state] = await tx<{ learned: unknown }[]>`select member->'learned'->'interests' as learned
        from network.network_state, jsonb_array_elements(state->'members') member
        where id = ${networkId} and member->>'id' = ${ari}`;
      return {
        entityTags: entityTags.map(row => row.tag_id),
        facetTags: facets.flatMap(row => row.tags),
        signupInterests: Array.isArray(membership?.interests) ? membership.interests : [],
        learnedInterests: Array.isArray(state?.learned) ? state.learned : [],
      };
    });
    expect(stored.entityTags).toEqual(["interest:hiking"]);
    expect(stored.facetTags).not.toContain("climbing");
    expect(stored.facetTags).not.toContain("interest:climbing");
    expect(stored.facetTags).toContain("hiking");
    expect(stored.signupInterests).not.toContain("climbing");
    expect(stored.learnedInterests).not.toContain("climbing");
    expect(stored.learnedInterests).toContain("hiking");

    const after = await engineTagsForAri();
    expect(after.facetTags).not.toContain("climbing");
    expect(after.facetTags).not.toContain("interest:climbing");
    expect(after.facetTags).toContain("hiking");
    expect(after.entityTags).toEqual(["interest:hiking"]);

    expect((await say("ari-add-running", people[0]!.e164, "add tag running")).outcome).not.toBe("ignored");
    const added = await engineTagsForAri();
    expect(added.entityTags).toContain("interest:running");

    for (const [tagId, interest, text] of [
      ["interest:tennis", "tennis", "I stopped playing tennis"],
      ["interest:yoga", "yoga", "I quit doing yoga"],
    ] as const) {
      await rt.scoped(async tx => {
        await tx`insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member)
          values (${app.id}, ${ari}, 'member', ${ari}, ${tagId}, 'interest', 'has', 'soft', 'matchable', 'explicit_user', 1000, true)`;
      });
      await rt.unitOfWork(net => {
        const members = (net as unknown as { members: Map<string, { learned: { interests: Set<string> } }> }).members;
        members.get(ari)!.learned.interests.add(interest);
        return true;
      });
      expect((await engineTagsForAri()).entityTags).toContain(tagId);
      expect((await say(`ari-${interest}`, people[0]!.e164, text)).outcome).not.toBe("ignored");
      const [learned] = await rt.scoped(tx => tx<{ interests: unknown }[]>`select member->'learned'->'interests' as interests
        from network.network_state, jsonb_array_elements(state->'members') member
        where id = ${networkId} and member->>'id' = ${ari}`);
      expect(Array.isArray(learned?.interests) ? learned.interests : [], text).not.toContain(interest);
      const removed = await engineTagsForAri();
      expect(removed.entityTags, text).not.toContain(tagId);
      expect(removed.facetTags, text).not.toContain(interest);
      expect(removed.entityTags, text).toContain("interest:hiking");
    }
    expect(calls.length).toBeGreaterThan(0);
  } finally {
    await loopback?.stop(true);
    await service.close();
    await dropDb(url);
  }
}, 300_000);

test.runIf(pgAvailable)("a tag removed through a connected agent's profile leaves the next engine input", async () => {
  const url = await migratedDb("member_tag_removal_agent");
  const clock = new SimClock(Date.UTC(2026, 10, 16, 15));
  const app = APPS.friendship;
  const networkId = "friendship:nyc";
  const e164 = "+12125550493";
  const adapter = new BlooioAdapter({ app: app.id, from: "+12125550489", clock, log: () => {}, provider: {
    kind: "sim", send: async request => ({ providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" }),
  } });
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => adapter, notify: false,
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: "synthetic-member-tag-removal-agent-secret" }, reviewJudge: holdEveryItem.judge,
    networks: [{ id: networkId }], devMatching: [networkId],
    network: { plans: false, growth: false, maxNewPerDay: 0 },
    tokens: "safety@friendship:tag-removal-agent-safety",
  });
  try {
    await service.start();
    const rt = service.runtimes.get(networkId)!;
    const joined = await service.accounts.join(app, { e164, personId: null }, {
      firstName: "Cass", age: 30, homeCity: "nyc", neighborhood: "Inwood", interests: ["climbing", "hiking"],
      consent: { sms: true, wording: app.consent.text },
    });
    if (!joined.ok) throw new Error("Fixture join refused for Cass");
    const cass = joined.membership.memberId;
    await adapter.engaged(e164);
    for (const check of ["age", "liveness"]) await service.fetch(new Request(`http://127.0.0.1/apps/friendship/members/${encodeURIComponent(cass)}/verify`, {
      method: "POST", headers: { authorization: "Bearer tag-removal-agent-safety", "content-type": "application/json" },
      body: JSON.stringify({ check, result: "pass", note: "Member tag removal fixture" }),
    }));
    await rt.identities();
    await rt.scoped(async tx => {
      for (const tagId of ["interest:climbing", "interest:hiking"]) {
        await tx`insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member)
          values (${app.id}, ${cass}, 'member', ${cass}, ${tagId}, 'interest', 'has', 'soft', 'matchable', 'explicit_user', 1000, true)`;
      }
    });
    await rt.unitOfWork(net => {
      const members = (net as unknown as { members: Map<string, { stage: string; learned: { interests: Set<string> } }> }).members;
      const member = members.get(cass)!;
      member.stage = "active";
      member.learned.interests.add("climbing");
      member.learned.interests.add("hiking");
      return true;
    });
    const engineTags = async () => {
      const input = await rt.unitOfWork(net => net.engineInput(clock.now()));
      return {
        facetTags: input.facets.filter(f => f.memberId === cass).flatMap(f => f.tags),
        entityTags: (input.entityTags?.[cass] ?? []).map(t => t.tagId),
      };
    };
    expect((await engineTags()).facetTags).toContain("climbing");

    expect(await service.submitProfile(joined.membership.personId, app.id, e164, "Weekends work best for me.", { extras: { removeTags: ["climbing"] } })).toBe("accepted");

    const after = await engineTags();
    expect(after.entityTags).toEqual(["interest:hiking"]);
    expect(after.facetTags).not.toContain("climbing");
    expect(after.facetTags).not.toContain("interest:climbing");
    expect(after.facetTags).toContain("hiking");
    const [membership] = await rt.scoped(tx => tx<{ interests: unknown }[]>`select profile->'interests' as interests from platform.memberships
      where app_id = ${app.id} and member_id = ${cass}`);
    expect(membership?.interests).not.toContain("climbing");
  } finally {
    await service.close();
    await dropDb(url);
  }
}, 300_000);

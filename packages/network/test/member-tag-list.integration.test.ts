import { expect, test } from "vitest";
import { publicAppId, MINUTE, SimClock, TAG_ONTOLOGY } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { TURN_PATH, type TurnRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { DryRunAdapter } from "../service/channel.ts";
import { NetworkService } from "../service/service.ts";

test.skipIf(!pgAvailable)("my tags lists every saved tag up to the member cap", async () => {
  // spec/tagPolicy.md: a member can keep at most fifty active tags.
  // spec/product/stories.md: a member can inspect or remove any saved tag in chat.
  const url = await migratedDb("member_tag_list");
  const sql = new SQL(url);
  const clock = new SimClock(Date.UTC(2026, 10, 16, 16));
  const phone = "+12125550193";
  const secret = "synthetic-member-tag-list-fixture";
  const service = new NetworkService({
    url, clock, log: () => {}, photoStorage: null, adapter: () => new DryRunAdapter(() => {}),
    env: { PLATFORM_ENV: "dev", SERVICE_TURN_SECRET: secret },
    networks: [{ id: "friendship:nyc", matchingEnabled: false }],
  });
  let turnCount = 0;
  const send = async (text: string) => {
    clock.advance(MINUTE);
    const input: TurnRequest = { app: publicAppId("friendship"), text, from: phone, messageId: `tags-${++turnCount}`, channel: "blooio", transport: "imessage", receivedAt: clock.now(), to: null };
    const body = JSON.stringify(input);
    const auth = await svcSign(secret, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(clock.now() / 1000) });
    const response = await service.fetch(new Request(`http://localhost${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...auth }, body }));
    expect(response.status).toBe(200);
    return response.json() as Promise<{ replies?: string[]; reason?: string }>;
  };
  try {
    await service.start();
    for (const message of ["friends.help", "Ari, 29", "I enjoy hiking and cooking", "Saturday afternoons work for me", "Small groups are good"]) {
      await send(message);
    }
    const [member] = await sql<{ id: string }[]>`select id from network.members where app_id = 'friendship'`;
    const interests = TAG_ONTOLOGY.filter(tag => tag.facet === "interest" && !tag.sensitive);
    const tags = interests.slice(0, 51);
    expect(tags).toHaveLength(51);
    for (const tag of tags) {
      await sql`insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
        values ('friendship', ${member!.id}, 'member', ${member!.id}, ${tag.id}, ${tag.facet}, 'has', 'soft', 'matchable', 'explicit_user', 1000, true, ${new Date(clock.now())}, ${new Date(clock.now())})
        on conflict (app_id, entity_type, entity_id, tag_id, polarity) do nothing`;
    }
    const labelOf = new Map(TAG_ONTOLOGY.map(tag => [tag.id, tag.label]));
    const savedIds = async () => (await sql<{ tag_id: string }[]>`select distinct tag_id from network.entity_tags where app_id = 'friendship' and member_id = ${member!.id} and entity_type = 'member' and privacy_scope <> 'agent_private' order by tag_id`).map(r => r.tag_id);
    const saved = await savedIds();
    expect(saved.length).toBeGreaterThan(50);
    const outcome = await send("  SHOW   MY TAGS!  ");
    expect(outcome.reason).toBe("member_tags");
    const reply = outcome.replies?.join("\n") ?? "";
    for (const id of saved.slice(0, 50)) expect(reply).toContain(labelOf.get(id) ?? id);
    expect(reply).toContain('"my tags 2"');
    const rest = await send("my tags 2");
    expect(rest.reason).toBe("member_tags");
    const restReply = rest.replies?.join("\n") ?? "";
    for (const id of saved.slice(50)) expect(restReply).toContain(labelOf.get(id) ?? id);

    const totalIds = async () => (await sql<{ tag_id: string }[]>`select distinct tag_id from network.entity_tags where app_id = 'friendship' and member_id = ${member!.id} and entity_type = 'member' order by tag_id`).map(r => r.tag_id);
    const fresh = interests.filter(tag => !saved.includes(tag.id) && !/ and /i.test(tag.label) && /^[a-z][a-z '&/+.-]*$/i.test(tag.label) && tag.label.length < 36);
    expect(fresh.length).toBeGreaterThan(1);
    const overCap = await send(`add tag ${fresh[0]!.label}`);
    expect(overCap.replies?.join("\n") ?? "").toContain("50 saved tags");
    expect(await totalIds()).not.toContain(fresh[0]!.id);

    const keep = (await totalIds()).slice(0, 49);
    for (const id of (await totalIds()).slice(49)) {
      await sql`delete from network.entity_tags where app_id = 'friendship' and member_id = ${member!.id} and entity_type = 'member' and tag_id = ${id}`;
    }
    expect(await totalIds()).toEqual(keep);
    const candidates = interests.filter(tag => !keep.includes(tag.id) && !/ and /i.test(tag.label) && /^[a-z][a-z '&/+.-]*$/i.test(tag.label) && tag.label.length < 36);
    const added = await send(`add tag ${candidates[0]!.label}`);
    expect(added.replies?.join("\n") ?? "").toContain(`Added tag: ${candidates[0]!.label}.`);
    expect(await totalIds()).toHaveLength(50);
    const atCap = await send(`into ${candidates[1]!.label}`);
    expect(atCap.replies?.join("\n") ?? "").toContain("50 saved tags");
    expect(await totalIds()).not.toContain(candidates[1]!.id);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

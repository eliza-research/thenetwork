import { expect, test } from "vitest";
import { MINUTE, SimClock, TAG_ONTOLOGY } from "@thenetwork/core";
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
    networks: [{ id: "friends:nyc", matchingEnabled: false }],
  });
  let turnCount = 0;
  const send = async (text: string) => {
    clock.advance(MINUTE);
    const input: TurnRequest = { app: "friends", text, from: phone, messageId: `tags-${++turnCount}`, channel: "blooio", transport: "imessage", receivedAt: clock.now(), to: null };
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
    const [member] = await sql<{ id: string }[]>`select id from network.members where app_id = 'friends'`;
    const tags = TAG_ONTOLOGY.filter(tag => tag.facet === "interest" && !tag.sensitive).slice(0, 30);
    expect(tags).toHaveLength(30);
    for (const tag of tags) {
      await sql`insert into network.entity_tags
          (app_id, member_id, entity_type, entity_id, tag_id, facet, polarity, filter_mode, privacy_scope, provenance, confidence_pm, confirmed_by_member, created_at, updated_at)
        values ('friends', ${member!.id}, 'member', ${member!.id}, ${tag.id}, ${tag.facet}, 'has', 'soft', 'matchable', 'explicit_user', 1000, true, ${new Date(clock.now())}, ${new Date(clock.now())})
        on conflict (app_id, entity_type, entity_id, tag_id, polarity) do nothing`;
    }
    const saved = await sql<{ tag_id: string }[]>`select tag_id from network.entity_tags where app_id = 'friends' and member_id = ${member!.id} and privacy_scope <> 'agent_private' order by tag_id`;
    expect(saved.length).toBeGreaterThan(25);
    const outcome = await send("my tags");
    expect(outcome.reason).toBe("member_tags");
    const reply = outcome.replies?.join("\n") ?? "";
    for (const tag of tags) expect(reply).toContain(tag.label);
  } finally {
    await service.close();
    await sql.close();
    await dropDb(url);
  }
}, 120_000);

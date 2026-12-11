// spec/product/stories.md Story F5: a correction applies at the next engine read.
// The engine reads facet tags (knownProfiles), so a corrected interest must carry
// the tags of its new wording, not the cleared tags of the old one.
import { afterAll, beforeAll, expect, test } from "vitest";
import { SQL } from "../../core/src/runtime/postgres.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { ProfileFactEdits, type ProfileFactChange } from "../service/profile-fact-edits.ts";

const at = Date.UTC(2026, 11, 6, 14);
const personId = "00000000-0000-0000-0000-000000000433";
const owner = { app: "ntwrk", memberId: "ntwrk-correction-owner" } as const;
let url: string;
let sql: SQL;
const store = new ProfileFactEdits("integration-profile-fact-correction-tags", () => at);

function scoped<T>(work: (tx: SQL) => Promise<T>): Promise<T> {
  return sql.begin(async tx => {
    await tx`set local role network_service`;
    await tx`select set_config('app.app_id',${owner.app},true)`;
    return work(tx);
  });
}

if (pgAvailable) {
  beforeAll(async () => {
    url = await migratedDb("profile_fact_correction_tags");
    sql = new SQL(url);
    await sql`insert into platform.people(id,lowest_age) values (${personId},32)`;
    await sql`insert into network.members (app_id,id,name,home_city,person_id) values
      (${owner.app},${owner.memberId},'Ari','nyc',${personId})`;
    await sql`insert into platform.memberships (app_id,member_id,person_id,state) values (${owner.app},${owner.memberId},${personId},'active')`;
    await sql`insert into network.facets (app_id,id,member_id,kind,value,privacy_scope,provenance,source,tags) values
      (${owner.app},'interest-1',${owner.memberId},'interest','Legacy climbing interest','shareable','said','chat',array['climbing']),
      (${owner.app},'skill-1',${owner.memberId},'skill','Chess player','shareable','said','chat',array['chess'])`;
  }, 120_000);
  afterAll(async () => {
    await sql?.close();
    if (url) await dropDb(url);
  });
}

async function correct(value: string, change: ProfileFactChange) {
  const { facts } = await scoped(tx => store.list(tx, owner));
  const fact = facts.find(row => row.value === value);
  if (!fact) throw new Error("Expected an editable profile fact");
  const draft = await scoped(tx => store.stage(tx, owner, { reference: fact.reference, change }));
  if (!draft) throw new Error("Expected an edit draft");
  return scoped(tx => store.confirm(tx, owner, draft.code));
}

test.skipIf(!pgAvailable)("a corrected interest carries the tags of its new wording", async () => {
  const applied = await correct("Legacy climbing interest", { kind: "correct", value: "Organic community gardening" });
  expect(applied).toMatchObject({ previousTags: ["climbing"], change: { kind: "correct", value: "Organic community gardening" } });
  const [row] = await sql<{ value: string; tags: string[] }[]>`select value,tags from network.facets where app_id=${owner.app} and member_id=${owner.memberId} and kind='interest'`;
  expect(row?.value).toBe("Organic community gardening");
  expect(row?.tags).toContain("gardening");
  expect(row?.tags).not.toContain("climbing");
});

test.skipIf(!pgAvailable)("a corrected skill carries the tags of its new wording", async () => {
  const applied = await correct("Chess player", { kind: "correct", value: "I am a chess coach" });
  expect(applied).toMatchObject({ previousTags: ["chess"] });
  const [row] = await sql<{ value: string; tags: string[] }[]>`select value,tags from network.facets where app_id=${owner.app} and member_id=${owner.memberId} and kind='skill'`;
  expect(row?.value).toBe("I am a chess coach");
  expect(row?.tags).toContain("chess_strong");
});

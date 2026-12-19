import { createHash, randomUUID } from "node:crypto";
import { expect, onTestFinished, test } from "vitest";
import { SimClock } from "@thenetwork/core";
import { SQL } from "../../core/src/runtime/postgres.ts";
import type { NetworkRouteAuthorityV1 } from "../../core/src/svc/contract.ts";
import { parseProfileReviewOwnerRequest } from "../../core/src/svc/profile-review-owner.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { dropDb, migratedDb, pgAvailable } from "../../platform/test/pg.ts";
import { cloudProfileReviewOwner } from "../service/cloud-profile-review-owner.ts";
import type { SuggestionTurnIdentity } from "../service/profile-suggestion-endpoint.ts";

const NOW_MS = Date.UTC(2026, 11, 13, 8, 30, 0);
const SECRET = "profile-review-hardening-fixture-secret-012345";
const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex");

test.skipIf(!pgAvailable && process.env.REQUIRE_PG !== "1")("spec/models/profile_learning.md PARENT: the Cloud owner binding ends with the 5-minute parent turn", async () => {
  const authority: NetworkRouteAuthorityV1 = { version: 1, routeId: "route-review-hardening", generation: "gen-review-1", audience: "network-review-staging", realmId: "staging" };
  const identity = { userId: randomUUID(), organizationId: randomUUID(), chatId: `personal:${randomUUID()}` };
  const personId = randomUUID(), batchId = randomUUID();
  const commandText = `accept ${batchId}.1 1 private`;
  const arrivedAt = NOW_MS - 299_500;
  let clock = new SimClock(NOW_MS);
  let advanceDuringOwnerMs = 0;

  const resolveOwner = cloudProfileReviewOwner({
    origin: "https://cloud.example",
    secret: SECRET,
    routePolicy: { authority, admitUntil: NOW_MS + 180_000, drainUntil: NOW_MS + 240_000 },
    now: () => clock.now(),
    fetch: async (input, init) => {
      const raw = String(init?.body);
      const request = parseProfileReviewOwnerRequest(JSON.parse(raw))!;
      clock.advance(advanceDuringOwnerMs);
      const issuedAt = clock.now();
      const body = JSON.stringify({ ...request, purpose: "network-profile-review-owner-v1", selectorSha256: sha256Hex(raw),
        ...identity, issuedAt, expiresAt: issuedAt + 30_000 });
      const id = new Headers(init?.headers).get("x-ntwrk-svc-id")!;
      return new Response(body, { status: 200, headers: await svcSign(SECRET, { method: "POST", path: new URL(String(input)).pathname, id: `${id}:proof`, body, nowS: Math.floor(issuedAt / 1000) }) });
    },
  });

  const url = await migratedDb("profile_review_hardening");
  const sql = new SQL(url);
  onTestFinished(async () => {
    await sql.close();
    await dropDb(url);
  });
  await sql`insert into platform.people(id,lowest_age,phone_hash) values(${personId},30,'hardening-phone-hash')`;
  await sql`insert into platform.memberships(person_id,app_id,member_id,state,first_name,profile) values(${personId},'ntwrk','owned-member','active','Alex','{}')`;
  await sql`insert into network.members(id,app_id,person_id,name,age,home_city,account_status) values('owned-member','ntwrk',${personId},'Alex',30,'nyc','active')`;
  await sql`insert into platform.inbound(id,received_at,arrived_at,status,sender_hash,response,request_hash,network_authority)
    values('msg:blooio:near-expiry',${new Date(arrivedAt)},${new Date(arrivedAt)},'done','hardening-phone-hash',
      ${{ outcome: "open", app: "ntwrk", memberId: "owned-member" }}::jsonb,${"f".repeat(64)},${authority}::jsonb)`;
  await sql`insert into network.messages(id,app_id,member_id,direction,body,ts)
    values('in:blooio:near-expiry','ntwrk','owned-member','inbound',${commandText},${new Date(arrivedAt)})`;

  const context: SuggestionTurnIdentity = {
    personId, memberId: "owned-member", app: "ntwrk", channel: "blooio", messageId: "near-expiry",
    action: "decide", batchId, commandSha256: sha256Hex(commandText), networkAuthority: authority,
  };

  advanceDuringOwnerMs = 600;
  expect(await sql.begin((tx) => resolveOwner(context, tx))).toBeNull();

  clock = new SimClock(NOW_MS);
  advanceDuringOwnerMs = 0;
  expect(await sql.begin((tx) => resolveOwner(context, tx))).toEqual({ ...identity, validUntil: arrivedAt + 300_000 });
});

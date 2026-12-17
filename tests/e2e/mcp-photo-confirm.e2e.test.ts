import { publicAppId } from "../../packages/core/src/types.ts";
import { expect, test } from "vitest";
import { ChannelSendError } from "../../packages/blooio/src/types.ts";
import { SQL } from "../../packages/core/src/runtime/postgres.ts";
import { svcSign } from "../../packages/core/src/svc/svc-auth.ts";
import { TURN_PATH, type TurnRequest } from "../../packages/core/src/svc/contract.ts";
import type { NetworkState } from "../../packages/network/src/network.ts";
import { PHOTO_CONSENT } from "../../packages/platform/src/photos.ts";
import { connectMcp, newPhone, pgAvailable, rpc, startStack, toolData, TURN_SECRET, webJoin, type Stack } from "./harness.ts";

const T = 180_000;
const DAY = 86_400_000;

const member = async (sql: SQL, phone: string) => {
  const [row] = await sql`select p.person_id, m.member_id from platform.phone_identities p join platform.memberships m on m.person_id = p.person_id and m.app_id = 'love' where p.e164 = ${phone}`;
  return { personId: row!.person_id as string, memberId: row!.member_id as string };
};

const pair = async (st: Stack, threadId: string, ids: string[]) => st.svc.runtimeFor("love")!.unitOfWork(n => {
  const s = n.exportState(), now = st.clock.now();
  s.opps = s.opps.filter(op => op.id !== threadId);
  s.opps.push({ id: threadId, origin: "engine", kind: "intro", category: "romance", objective: "drinks", detail: "drinks", participants: ids, alternates: [], primed: [], status: ids.map(id => [id, "yes"]), explanations: {}, stage: "scheduled", deadline: now + 30 * DAY, createdAt: now, score: .8, generator: "fixture", components: { fit: 0, mutualBenefit: 0, warmPath: 0, novelty: 0, timingFit: 0, activationCost: 0, interruptionCost: 0, load: 0, repetition: 0, socialRisk: 0, confidence: 0 }, exploration: false, review: { queuedAt: now, deadline: now + 30 * DAY, decision: "approve", reviewer: "fixture" }, sameDay: false, contacted: ids, reminded: [], feedbackFrom: [], tags: [], replacements: 0 } as NetworkState["opps"][number]);
  n.importState(s);
});

test.skipIf(!pgAvailable).each([
  { case: "shown before YES", outage: false, timely: true },
  { case: "provider temporarily unavailable", outage: true, timely: true },
  { case: "YES arrived late but predates delivery", outage: false, timely: false },
])("a signed YES requires the connector photo proposal to have been shown ($case)", async ({ outage, timely }) => {
  let unavailable = outage;
  let attempts = 0;
  const accepted: string[] = [];
  const st = await startStack({ simulatedOutbound: { line: "+12125550175", provider: { kind: "sim", async send(request) {
    if (request.idempotencyKey.startsWith("tn:photo-draft:")) {
      attempts++;
      if (unavailable) throw new ChannelSendError("Synthetic temporary provider outage", "retryable", 503);
    }
    accepted.push(request.idempotencyKey);
    return { providerMessageId: `sim:${request.idempotencyKey}`, status: "sent" };
  } } } });
  const sql = new SQL({ url: st.url, max: 2 });
  try {
    st.clock.set(Date.UTC(2026, 9, 8, 16));
    const ari = newPhone(), maya = newPhone();
    const joined = await webJoin(st, "love", ari, { age: 29, firstName: "Ari" });
    expect(joined.res.status).toBe(200);
    expect((await webJoin(st, "love", maya, { age: 30, firstName: "Maya" })).res.status).toBe(200);
    const [sender, recipient] = await Promise.all([member(sql, ari), member(sql, maya)]);
    await pair(st, "e2e-mcp-photo-pair", [sender.memberId, recipient.memberId]);
    const jpeg = Uint8Array.from([255, 216, 255, 218, 0, 2, 1, 255, 217]);
    const upload = await st.svc.photos.upload(sender.personId, "love", jpeg, PHOTO_CONSENT.version);
    if (!upload.ok) throw new Error("The fixture photo was not stored");
    const grant = await connectMcp(st, "love", ari, { browser: joined.b, scope: "photos:use" });
    const token = grant.token?.access_token;
    expect(token).toBeTypeOf("string");
    const call = (name: string, args: Record<string, unknown>) => rpc(st, "love", "/mcp", "tools/call", { name, arguments: args }, token);
    const listed = await call("my_photos", {});
    expect(listed.res.status).toBe(200);
    expect(toolData(listed)).toEqual({ app: "love", text: expect.any(String),
      photos: [{ number: 1, name: null, addedOn: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), sharedWith: [] }] });
    expect(JSON.stringify(listed.body)).not.toContain(upload.value.id);
    expect(JSON.stringify(listed.body)).not.toMatch(/https?:|\/photos\/(?:check|view)|data:image\//i);
    const beforeProposal = st.clock.now() - 1;
    const proposed = await call("photo_request", { words: "send Maya my first photo" });
    expect(proposed.res.status).toBe(200);
    expect(toolData(proposed)).toMatchObject({ app: "love", status: "texted", text: expect.stringContaining("Reply YES") });
    expect(JSON.stringify(proposed.body)).not.toMatch(/https?:|\/photos\/check/);
    const [queued] = await sql<{ id: string; status: string; sent_at: Date | null; body: string }[]>`select id,status,sent_at,body from platform.outbound
      where app_id='love' and member_id=${sender.memberId} and id like 'photo-draft:%'`;
    expect(attempts).toBe(1);
    expect(queued).toMatchObject({ status: outage ? "retry_scheduled" : "sent", sent_at: outage ? null : expect.any(Date),
      body: expect.stringMatching(/\/photos\/check#[A-Za-z0-9_-]{43}/) });
    const promptKey = `tn:${queued!.id}`;
    expect(accepted.includes(promptKey)).toBe(!outage);
    const offers = () => sql`select phase from platform.photo_offers where sender_person_id=${sender.personId}::uuid`;
    expect(await offers()).toEqual([]);
    expect(toolData(await call("photo_request", { words: "YES" }))).toMatchObject({ status: "refused" });
    expect(await offers()).toEqual([]);
    const sayYes = async (messageId: string, receivedAt: number) => {
      const input: TurnRequest = { app: publicAppId("love"), channel: "blooio", from: ari, to: null, text: "YES", messageId, transport: "sms", receivedAt };
      const body = JSON.stringify(input);
      const headers = await svcSign(TURN_SECRET, { method: "POST", path: TURN_PATH, id: input.messageId, body, nowS: Math.floor(st.clock.now() / 1000) });
      const reply = await fetch(`${st.backendOrigin}${TURN_PATH}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });
      expect(reply.status).toBe(200);
    };
    st.clock.advance(60_000);
    await sayYes("e2e-mcp-photo-yes", timely ? st.clock.now() : beforeProposal);
    expect(await offers()).toEqual(!outage && timely ? [{ phase: "asking" }] : []);
    if (outage) {
      const [waiting] = await sql<{ next_attempt_at: Date }[]>`select next_attempt_at from platform.outbound where id=${queued!.id}`;
      unavailable = false;
      st.clock.set(Math.max(st.clock.now() + 1, waiting!.next_attempt_at.getTime()));
      await st.svc.runtimeFor("love")!.deliver();
      expect(accepted.filter(key => key === promptKey)).toHaveLength(1);
      expect(await sql`select status,sent_at from platform.outbound where id=${queued!.id}`)
        .toEqual([{ status: "sent", sent_at: new Date(st.clock.now()) }]);
      expect(await offers()).toEqual([]);
      st.clock.advance(60_000);
      await sayYes("e2e-mcp-photo-yes-after-delivery", st.clock.now());
      expect(await offers()).toEqual([{ phase: "asking" }]);
    }
  } finally {
    await sql.close();
    await st.close();
  }
}, T);

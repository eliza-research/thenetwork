// spec/mutualConsentJourney.md, "Story: Book the introduction only after both members agree"
// spec/soloConciergeJourney.md, "Story: Get current public ideas without involving other members"
import { expect, test } from "vitest";
import { HOUR, MINUTE } from "../../core/src/clock.ts";
import { localParts } from "../../core/src/time.ts";
import { TURN_PATH, TURN_RECEIPT_PATH, type TurnRequest, type TurnResponse, type TurnReceiptRequest } from "../../core/src/svc/contract.ts";
import { svcSign } from "../../core/src/svc/svc-auth.ts";
import { REVIEW_JUDGE_PROMPT_VERSION, SIM_REVIEW_JUDGE } from "../../engine/src/reviewJudge.ts";
import { importPublicEvents } from "../../network/service/import-public-events.ts";
import { newPhone, pgAvailable, startStack, TURN_SECRET, webJoin } from "./harness.ts";

test.skipIf(!pgAvailable).each(["accept", "decline"] as const)(
  "a returning member can ask for a climbing partner without disclosing either name before mutual consent (%s)", async decision => {
  const casey = newPhone(), riley = newPhone();
  const line = "+12125550199";
  const sent: { to: string; text: string; providerId: string }[] = [];
  const st = await startStack({
    simulatedOutbound: { line, provider: {
      kind: "sim",
      async send(req) {
        expect([casey, riley]).toContain(req.to);
        sent.push({ to: req.to, text: req.text, providerId: req.idempotencyKey });
        return { providerMessageId: req.idempotencyKey, chatId: req.to, status: "sent", transport: "sim", historyRecorded: true };
      },
    } },
    reviewJudge: { reviewer: SIM_REVIEW_JUDGE, judge: async () => ({
      verdict: "approve", reason: "none", explanation: "Synthetic review", model: "simulated", promptVersion: REVIEW_JUDGE_PROMPT_VERSION,
    }) },
  });
  try {
    const rt = st.svc.runtimeFor("ntwrk");
    if (!rt) throw new Error("No Network runtime");
    const post = async (path: string, id: string, payload: TurnRequest | TurnReceiptRequest) => {
      const body = JSON.stringify(payload);
      const result = await fetch(new URL(path, st.backendOrigin), { method: "POST", body,
        headers: { "content-type": "application/json", ...await svcSign(TURN_SECRET,
          { method: "POST", path, id, body, nowS: Math.floor(st.clock.now() / 1000) }) } });
      expect(result.status).toBe(200);
      return result.json();
    };
    const say = async (from: string, messageId: string, text: string, parent?: string) => {
      st.clock.advance(MINUTE);
      const response: TurnResponse = await post(TURN_PATH, messageId, {
        channel: "blooio", transport: "imessage", app: "ntwrk", from, to: parent ? line : null, receivedAt: st.clock.now(), messageId, text,
        ...(parent ? { replyToMessageId: parent } : {}),
      });
      if (response.outcome !== "handled") throw new Error("Unresolved signed turn: " + messageId);
      if (response.replyIds.length) {
        expect(await post(TURN_RECEIPT_PATH, messageId + ":receipt", {
          channel: "blooio", messageId, replyIds: response.replyIds, outcome: "accepted", historyRecorded: true,
          providerMessageIds: response.replyIds.map((_, i) => messageId + "-" + i),
        })).toMatchObject({ ok: true });
      }
      return response.replies.join("\n");
    };
    expect((await st.staff("/apps/ntwrk/matching", { on: false })).status).toBe(200);
    const joinClimber = async (phone: string, firstName: string) => {
      expect((await st.staff("/apps/ntwrk/invite", { phone })).status).toBe(200);
      const join = await webJoin(st, "ntwrk", phone, {
        age: 30, firstName, homeCity: "nyc", neighborhood: "Greenpoint", interests: ["climbing", "bouldering"],
      });
      expect(join.res.status).toBe(200);
      await say(phone, firstName + "-area", "I like climbing in Greenpoint. I'm free Tuesday evenings.");
      await say(phone, firstName + "-format", "One-on-one is good.");
    };
    await joinClimber(casey, "Casey");
    expect(await say(casey, "status", "join network")).toMatch(/introductions.*paused/i);
    const listing = "https://www.nycgovparks.org/events/2026/10/13/practice-night";
    expect(await importPublicEvents(st.svc.sql, st.clock, async () => Response.json([{
      guid: "9410", title: "Beginner climbing night", categories: "Climbing | All ages", location: "McCarren Park",
      coordinates: "40.7206,-73.9518", starttime: "2026-10-13T19:00:00", endtime: "2026-10-13T20:00:00", link: { url: listing },
    }]))).toMatchObject({ published: true, events: 1 });
    const solo = await say(casey, "public-option", "Anything fun?");
    expect(solo).toContain(listing);
    expect(solo).toContain("Beginner climbing night");
    expect((await rt.pg.load())?.opps).toHaveLength(0);
    await joinClimber(riley, "Riley");
    await say(riley, "interest", "Find me a climbing partner.");
    expect((await st.staff("/apps/ntwrk/matching", { on: true })).status).toBe(200);
    st.clock.advance(4 * HOUR);
    const marker = sent.length;
    const active = await say(casey, "active", "join network");
    expect(active).toMatch(/already.*joined/i);
    expect(active).not.toMatch(/paused/i);
    await say(casey, "ask", "Find me a climbing partner.");
    await rt.tick();
    const state = await rt.pg.load();
    const candidate = state?.opps.find(o => o.stage === "review" && o.category === "hobby");
    if (!candidate) throw new Error("No climbing proposal to review");
    const read = async () => (await rt.pg.load())?.opps.find(o => o.id === candidate.id);
    expect(sent.slice(marker)).toEqual([]);
    await st.svc.reviewJudgeTick();
    expect((await read())?.review?.decision).toBe("approve");
    st.clock.advance(HOUR);
    await rt.tick();
    expect((await read())?.stage).toBe("probing");
    expect(sent[marker]?.text).toMatch(/Tuesday/i);
    expect(sent.slice(marker).map(m => m.to)).toEqual([casey]);
    expect(sent[marker]?.text).not.toMatch(/Casey|Riley/);
    // spec/probeDispatch.md, "A threaded reply stays with the invitation it answers"
    const replyElsewhere = async (from: string, messageId: string, parent: string) => {
      st.clock.advance(MINUTE);
      const answer: TurnResponse = await post(TURN_PATH, messageId, {
        channel: "blooio", transport: "imessage", app: "ntwrk", from, to: line, receivedAt: st.clock.now(),
        messageId, text: "Yes, Tuesday at 7pm works for me.", replyToMessageId: parent,
      });
      expect(answer.outcome).toBe("open");
      expect((await read())?.meetingAt).toBeUndefined();
    };
    await replyElsewhere(casey, "old-thread", "public-option-0");
    expect(sent.slice(marker).map(m => m.to)).toEqual([casey]);
    const invitation = sent[marker]!.providerId;
    const question = await say(casey, "clarify", "See you there.", invitation);
    expect(question).not.toContain("Riley");
    expect(question.length).toBeGreaterThan(0);
    expect(await say(casey, "first-yes", "Yes, Tuesday at 7pm works for me.", "clarify-0")).not.toContain("Riley");
    await rt.tick();
    expect(sent.slice(marker).map(m => m.to)).toEqual([casey, riley]);
    expect(sent.slice(marker).map(m => m.text).join(" ")).not.toMatch(/Casey|Riley/);
    expect((await read())?.meetingAt).toBeUndefined();
    await replyElsewhere(riley, "someone-elses-thread", invitation);
    if (decision === "decline") {
      const answer = await say(riley, "second-no", "No thanks", sent[marker + 1]!.providerId);
      expect(answer).not.toMatch(/Casey|another service/i);
      await rt.tick();
      expect((await read())?.stage).toBe("closed");
      expect((await read())?.meetingAt).toBeUndefined();
      expect(sent.slice(marker).map(m => m.text).join(" ")).not.toMatch(/Casey|Riley/);
      return;
    }
    expect(await say(riley, "second-yes", "Yes, Tuesday at 7pm works for me.", sent[marker + 1]!.providerId)).toContain("Casey");
    await rt.tick();
    const booked = await read();
    expect(booked?.stage).toBe("scheduled");
    if (!booked?.meetingAt) throw new Error("No scheduled time");
    expect(sent.slice(marker).some(m => m.to === casey && m.text.includes("Riley"))).toBe(true);
    expect(localParts(booked.meetingAt, "America/New_York")).toMatchObject({ weekday: 1, hour: 19 });
    const bookingMarker = sent.length;
    st.clock.set(booked.meetingAt + 15 * HOUR);
    await rt.tick();
    expect(sent.slice(bookingMarker).map(m => m.to).sort()).toEqual([casey, riley].sort());
    expect(sent.slice(bookingMarker).every(m => /again/i.test(m.text))).toBe(true);
    await say(casey, "casey-rsvp", "Yes, we both went. It was great and I would meet again.");
    await say(riley, "riley-rsvp", "Yes, we both went. It was great and I would meet again.");
    await rt.tick();
    const completed = await read();
    expect(completed?.finalized).toBe(true);
    const answers = Object.values(completed?.post ?? {});
    expect(answers).toHaveLength(2);
    expect(answers.every(answer => answer.came && answer.again)).toBe(true);
    await say(casey, "personal-pause", "Pause matching for two days");
    expect(await say(casey, "paused-status", "join network")).toMatch(/resume matching/i);
    await say(casey, "resume", "Resume matching");
    expect(await say(casey, "resumed-status", "join network")).not.toMatch(/paused/i);
    expect(await say(casey, "opt-out", "STOP")).toMatch(/unsubscribed/i);
    const stoppedAt = sent.length;
    st.clock.advance(24 * HOUR);
    await rt.tick();
    expect(sent.slice(stoppedAt).some(m => m.to === casey)).toBe(false);
  } finally {
    await st.close();
  }
}, 240_000);

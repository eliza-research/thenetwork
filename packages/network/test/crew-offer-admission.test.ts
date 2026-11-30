import { expect, test } from "vitest";
import { DAY, HOUR, SimClock } from "@thenetwork/core";
import { crewOfferWindowMs } from "../../core/src/generated/crewOffer.ts";
import type { SQL } from "../../core/src/runtime/postgres.ts";
import type { QueueOptions, QueueRow } from "../../blooio/src/outbound-queue.ts";
import { BlooioAdapter } from "../service/channel.ts";
import type { NetworkRuntime } from "../service/runtime.ts";
import { copy } from "../src/copy.ts";
import type { NetworkState } from "../src/network.ts";
import { Mini } from "./mini.ts";

async function buildCrewOfferFixture(mutate?: (state: NetworkState, ids: [string, string, string, string]) => void, opts?: { sqlRestricted?: boolean; claimDelayMs?: number }) {
  const ids: [string, string, string, string] = ["c1", "c2", "c3", "c4"];
  const sim = new Mini([
    { id: "c1", name: "Ari Cole", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
    { id: "c2", name: "Bren Diaz", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
    { id: "c3", name: "Cory Park", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
    { id: "c4", name: "Dee Rao", age: 30, area: "Greenpoint", interests: ["climbing", "coffee"] },
  ], { app: "friends", city: "nyc", plans: false, growth: false, arrivalBriefs: false });

  const now = sim.clock.now();
  sim.verify(...ids);
  await sim.onboard(...ids);
  const state = sim.net.exportState();
  const crewId = "crew_adm01";
  const recipient = "c2";
  state.plans!.crewOffers = [{
    crew: {
      id: crewId, activityId: "climbing", city: "nyc", members: [...ids], cadenceDays: 7,
      hostRotation: [...ids], sessions: [], handedOff: false, slot: { start: now },
    },
    planId: "plan_adm01", at: now, offered: [...ids], yes: [], no: [],
  }];
  mutate?.(state, ids);

  const clock = new SimClock(now + (opts?.claimDelayMs ?? HOUR));
  const adapter = new BlooioAdapter({
    app: "friends",
    from: "+12125550980",
    clock,
    log: () => {},
    provider: { kind: "sim", send: async r => ({ providerMessageId: `sim:${r.idempotencyKey}`, status: "sent" }) },
  });
  const tx = ((parts: TemplateStringsArray | readonly string[]) => {
    if (!("raw" in parts)) return parts;
    const sqlText = parts.join("?").replace(/\s+/g, " ").trim().toLowerCase();
    if (sqlText.includes("from network.messages") && sqlText.includes("network.network_state")) {
      if (sqlText.includes("select offer.value")) {
        const offer = state.plans?.crewOffers.find(o => o.crew.id === crewId);
        return Promise.resolve(offer ? [{ offer }] : []);
      }
      return Promise.resolve([{ state }]);
    }
    if (sqlText.includes("network.edges") || sqlText.includes("person_blocks") || sqlText.includes("matching_ages")) {
      return Promise.resolve([{ restricted: opts?.sqlRestricted === true }]);
    }
    return Promise.resolve([]);
  }) as unknown as SQL;
  (tx as unknown as { array?: unknown }).array = () => [];
  adapter.attach({
    db: tx,
    pg: { id: "friends:nyc" },
    city: "nyc",
    instance: "crew-offer-admission-test",
    outboundRecipientKey: (r: QueueRow) => r.to,
    view: { isCurrent: async () => true },
    capTake: () => true,
    capRelease: () => {},
  } as unknown as NetworkRuntime);

  const admit = (adapter.queue as unknown as { o: QueueOptions }).o.checks.admit!;
  const row = {
    id: `crew-offer:${crewId}:${recipient}:1`,
    app: "friends",
    memberId: recipient,
    to: "+12125550982",
    kind: "transactional",
    text: copy.crewOffer("climbing"),
    city: "nyc",
  } as unknown as QueueRow;
  return { admit, row, tx };
}

test("queued crew offer is admitted while open, clean, and within window", async () => {
  const { admit, row, tx } = await buildCrewOfferFixture(undefined, { claimDelayMs: crewOfferWindowMs });
  expect(await admit(row, tx)).toEqual({ ok: true });
});

test.each([
  ["expired past 3-day window", undefined, { claimDelayMs: crewOfferWindowMs + 1 }],
  ["peer blocked recipient in state", (s: NetworkState) => { s.blocks.push("c1|c2"); }, undefined],
  ["recipient avoided peer in state", (s: NetworkState) => { s.avoid.push("c2|c3"); }, undefined],
  ["recipient on trust watch", (s: NetworkState) => {
    s.trust.push({ id: "c2", score: 3, level: "watch", events: [], reportsFrom: [], blocksMade: [] });
  }, undefined],
  ["recipient on trust hold", (s: NetworkState) => {
    s.trust.push({ id: "c2", score: 6, level: "hold", events: [], reportsFrom: [], blocksMade: [] });
  }, undefined],
  ["recipient under pending urgent report hold", (s: NetworkState) => {
    s.reports = [{ id: "r1", reporterId: "c1", subjectId: "c2", kind: "harassment", source: "message", at: Date.now(), status: "open", met: true }];
  }, undefined],
  ["crew member flagged as minor", (s: NetworkState) => {
    s.members.find(m => m.id === "c4")!.minor = true;
  }, undefined],
  ["crew member has minor signal", (s: NetworkState) => {
    s.members.find(m => m.id === "c3")!.minorSignal = true;
  }, undefined],
  ["source plan chain marked minorKnew", (s: NetworkState) => {
    s.opps.push({
      id: "plan_adm01", origin: "planner", kind: "group", category: "hobby", objective: "climbing",
      participants: ["c1", "c2", "c3", "c4"], alternates: [], primed: [], contacted: ["c1", "c2", "c3", "c4"],
      reminded: [], stage: "done", status: [["c1", "yes"], ["c2", "yes"], ["c3", "yes"], ["c4", "yes"]],
      feedbackFrom: [], score: 0.8, generator: "planner", tags: [], createdAt: Date.now() - 2 * DAY, minorKnew: true,
    } as unknown as NetworkState["opps"][number]);
  }, undefined],
  ["recipient opted out", (s: NetworkState) => {
    s.members.find(m => m.id === "c2")!.optedOut = true;
  }, undefined],
  ["Postgres edge block or safety authority restriction", undefined, { sqlRestricted: true }],
])("queued crew offer is refused when %s", async (_label, mutate, opts) => {
  const { admit, row, tx } = await buildCrewOfferFixture(mutate, opts);
  expect(await admit(row, tx)).toEqual({ ok: false, reason: "crew_offer_changed" });
});

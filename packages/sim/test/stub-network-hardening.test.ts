import { describe, expect, it } from "vitest";
import { DAY, HOUR, type Proposal, type WorldSnapshot } from "@thenetwork/core";
import { StubNetwork } from "../src/stubNetwork.ts";
import type { NetworkContext } from "../src/network.ts";

function makeHarness(members: WorldSnapshot["members"], now = Date.UTC(2026, 9, 5, 18, 0, 0)) {
  let t = now;
  const sent: Array<{ to: string; body: string; meta: Record<string, unknown> }> = [];
  const logs: Array<{ kind: string; data: Record<string, unknown> }> = [];
  const meetings: Array<{ proposalId: string; participants: string[] }> = [];
  const blocks: Array<[string, string]> = [];
  const ctx: NetworkContext = {
    clock: { now: () => t },
    snapshot: () => ({
      now: t,
      members,
      facets: [],
      intents: [],
      presence: [],
      edges: [],
      recentProposals: [],
      events: [],
      safetyHolds: [],
      feedback: [],
      interactions: [],
      idAliases: {},
    }),
    send: (to: string, body: string, opts?: { meta?: Record<string, unknown> }) => {
      sent.push({ to, body, meta: (opts?.meta ?? {}) as Record<string, unknown> });
      return "msg-1";
    },
    log: (kind: string, data: unknown) => { logs.push({ kind, data: data as Record<string, unknown> }); },
    recordProposal: () => {},
    recordMeeting: (m: { proposalId: string; participants: readonly string[] }) => { meetings.push({ proposalId: m.proposalId, participants: [...m.participants] }); },
    recordBlock: (a: string, b: string) => { blocks.push([a, b]); },
  } as unknown as NetworkContext;
  return { ctx, sent, logs, meetings, blocks, setTime: (next: number) => { t = next; } };
}

function makeMember(id: string, name: string, age: number | undefined = 28): WorldSnapshot["members"][number] {
  return {
    id,
    name,
    homeCity: "sf" as const,
    state: "open" as const,
    joinedAt: Date.UTC(2026, 0, 1),
    age,
    unansweredProactive: 0,
    prefs: { categoriesOptIn: ["social"] as const, quietHours: [22, 8] as [number, number], romanceOptIn: false, formats: ["one_to_one", "small_group"] as const, maxTravelMinutes: 45, onlyWhenAsked: false },
  } as unknown as WorldSnapshot["members"][number];
}

describe("StubNetwork hardening", () => {
  it("deduplicates duplicate participants in dispatch and guards prototype explanation keys", async () => {
    const h = makeHarness([
      makeMember("toString", "Tom Smith", 30),
      makeMember("bob", "Bob Jones", 30),
    ]);
    const net = new StubNetwork({ randomIntros: false, runHour: 10 });
    net.init(h.ctx);

    // Self-duplicate proposal must be skipped instead of crashing on others[0]!.display
    net.submitProposal({
      id: "dup-1", kind: "intro", participants: ["bob", "bob"], alternates: [], objective: "coffee",
      city: "sf", score: 1, components: {} as never, exploration: false, explanations: {}, generator: "test", createdAt: h.ctx.clock.now(),
    } as Proposal);
    // Prototype memberId "toString" must not interpolate Object.prototype.toString into message body
    net.submitProposal({
      id: "proto-1", kind: "intro", participants: ["toString", "bob"], alternates: [], objective: "coffee",
      city: "sf", score: 1, components: {} as never, exploration: false, explanations: {}, generator: "test", createdAt: h.ctx.clock.now(),
    } as Proposal);

    await net.tick(h.ctx.clock.now());
    expect(h.logs.some(l => l.kind === "proposal_skipped" && l.data.proposalId === "dup-1")).toBe(true);
    const protoMsg = h.sent.find(m => m.to === "toString");
    expect(protoMsg).toBeDefined();
    expect(protoMsg!.body).toContain("it seemed like a good fit");
    expect(protoMsg!.body).not.toContain("[native code]");
  });

  it("refuses a late group yes when the member has blocked an already-scheduled attendee", async () => {
    const h = makeHarness([
      makeMember("m1", "Alice A", 28),
      makeMember("m2", "Bob B", 29),
      makeMember("m3", "Cara C", 30),
      makeMember("m4", "Dan D", 31),
    ]);
    const net = new StubNetwork({ randomIntros: false, runHour: 10 });
    net.init(h.ctx);

    // Move all members past initial "new" stage so subsequent replies reach invite/block handlers
    for (const id of ["m1", "m2", "m3", "m4"]) {
      await net.onInbound({ memberId: id, body: "hello", at: h.ctx.clock.now() } as never);
    }

    net.submitProposal({
      id: "grp-1", kind: "group", participants: ["m1", "m2", "m3", "m4"], alternates: [], objective: "dinner",
      city: "sf", score: 1, components: {} as never, exploration: false, explanations: {}, generator: "test", createdAt: h.ctx.clock.now(),
    } as Proposal);
    await net.tick(h.ctx.clock.now());

    for (const id of ["m1", "m2", "m3"]) {
      await net.onInbound({ memberId: id, body: "yes", at: h.ctx.clock.now() } as never);
    }
    expect(h.meetings).toHaveLength(1);

    // m4 blocks Alice (m1), then attempts a late "yes" — must not be added to the meeting
    await net.onInbound({ memberId: "m4", body: "block Alice", at: h.ctx.clock.now() } as never);
    expect(h.blocks.length).toBe(1);
    await net.onInbound({ memberId: "m4", body: "yes", at: h.ctx.clock.now() } as never);
    expect(h.meetings).toHaveLength(1);
  });

  it("handleBlock ignores members with empty first names and treats non-finite age as minor", async () => {
    const h = makeHarness([
      makeMember("blank", "", 30),
      makeMember("inf", "Ian Infinity", Number.POSITIVE_INFINITY),
      makeMember("alice", "Alice Able", 30),
    ]);
    const net = new StubNetwork({ randomIntros: false, runHour: 10 });
    net.init(h.ctx);

    await net.onInbound({ memberId: "blank", body: "hi", at: h.ctx.clock.now() } as never);
    await net.onInbound({ memberId: "alice", body: "hi", at: h.ctx.clock.now() } as never);
    await net.onInbound({ memberId: "alice", body: "block SomeoneElse", at: h.ctx.clock.now() } as never);
    expect(h.blocks).toHaveLength(0);

    // Non-finite age member must be treated as minor and refused in dispatch
    net.submitProposal({
      id: "inf-1", kind: "intro", participants: ["inf", "alice"], alternates: [], objective: "coffee",
      city: "sf", score: 1, components: {} as never, exploration: false, explanations: {}, generator: "test", createdAt: h.ctx.clock.now(),
    } as Proposal);
    await net.tick(h.ctx.clock.now() + DAY);
    expect(h.logs.some(l => l.kind === "proposal_skipped" && l.data.proposalId === "inf-1" && l.data.reason === "minors_policy")).toBe(true);
    expect(HOUR).toBeGreaterThan(0);
  });
});

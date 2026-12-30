import { describe, expect, test } from "vitest";
import { HOUR, type Facet } from "@thenetwork/core";
import { resolveConfig } from "../src/config.ts";
import { localEmbed } from "../src/embed.ts";
import { baseMember, emptyInput } from "../src/testkit.ts";
import { World } from "../src/world.ts";
import { gigMemberReason, gigOf, gigWorkerOf } from "../src/packs/career/gig.ts";
import { careerPack } from "../src/packs/career/index.ts";
import { GIG_INTENT, GIG_SEARCH_INTENT, SAFETY } from "../src/packs/career/schema.ts";
import { careerSeats } from "../src/packs/career/seats.ts";

const NOW = Date.UTC(2026, 11, 15, 16, 0, 0);

const fact = (id: string, memberId: string, tags: string[], scope: Facet["scope"] = "agent_private"): Facet => ({
  id, memberId, kind: "fact", value: id, tags, scope, provenance: "said", confidence: 1,
});

// Poster (private-home gig by default) + worker + planted offering/seeking members,
// with caller-supplied extra facets. Goes through careerSeats, the real projection
// that copies owner safety facts onto the gig seat with their original scope.
function buildWorld(extra: Facet[], opts: { privateHome?: boolean } = {}) {
  const input = emptyInput(NOW);
  input.members.push(
    baseMember("poster", { homeCity: "nyc", apps: ["career"] }),
    baseMember("worker", { homeCity: "nyc", apps: ["career"] }),
    baseMember("planted_offer", { homeCity: "nyc", apps: ["career"] }),
    baseMember("planted_seek", { homeCity: "nyc", apps: ["career"] }),
  );
  input.intents.push(
    { id: "gig_post_1", memberId: "poster", app: "career", category: "professional", objective: "Gig: Event photography", details: GIG_INTENT, status: "active", createdAt: NOW - HOUR, horizonDays: 14 },
    { id: "gig_search_1", memberId: "worker", app: "career", category: "professional", objective: "Find photography gigs", details: GIG_SEARCH_INTENT, status: "active", createdAt: NOW - HOUR, horizonDays: 30 },
    { id: "planted_1", memberId: "planted_offer", app: "career", category: "professional", objective: "Need courier help", details: "general", status: "active", createdAt: NOW - HOUR, horizonDays: 14 },
    { id: "planted_2", memberId: "planted_seek", app: "career", category: "professional", objective: "Looking for gigs", details: "general", status: "active", createdAt: NOW - HOUR, horizonDays: 14 },
  );
  input.facets.push(
    {
      id: "f_gig", memberId: "poster", app: "career", kind: "goal", value: "Event photography",
      tags: ["career:posting:gig_post_1", "career:entity:gig", "career:gig_cat:photography", "career:gig_rate:hourly:6000-8000", "career:mode:onsite", "career:area:brooklyn", "career:openings:1",
        ...(opts.privateHome === false ? [] : ["career:gig_private_home"])],
      scope: "matchable", provenance: "said", confidence: 1,
    },
    {
      id: "f_worker", memberId: "worker", app: "career", kind: "goal", value: "Photography worker",
      tags: ["career:entity:gig_worker", "career:gig_cat:photography", "career:mode:onsite", "career:area:brooklyn"],
      scope: "matchable", provenance: "said", confidence: 1,
    },
    { id: "f_po", memberId: "planted_offer", app: "career", kind: "goal", value: "Offering gig", tags: ["lane:gig", "side:offering"], scope: "matchable", provenance: "said", confirmedByMember: true, confidence: 1 },
    { id: "f_ps", memberId: "planted_seek", app: "career", kind: "goal", value: "Seeking gig", tags: ["lane:gig", "side:seeking"], scope: "matchable", provenance: "said", confirmedByMember: true, confidence: 1 },
    ...extra,
  );
  const projected = careerSeats(input);
  const world = new World(projected, resolveConfig({ cities: ["nyc"] }), localEmbed, careerPack);
  const seatId = projected.members.find(m => m.id.includes("gig_post_1"))!.id;
  return { world, seatId };
}

describe("gig eligibility reads agent_private phone/trust/safety facets (spec/careerGig.md)", () => {
  test("private-home poster: agent_private unverified + established trust are both seen", () => {
    const { world, seatId } = buildWorld([
      fact("f_unver", "poster", ["career:gig_phone_unverified"]),
      fact("f_trust", "poster", ["career:gig_established_trust"]),
    ]);
    expect(gigOf(world, seatId)?.phoneVerified).toBe(false);
    expect(gigOf(world, seatId)?.establishedTrust).toBe(true);
    // Trust does not waive the phone gate.
    expect(gigMemberReason(world, seatId)).toBe("gig_poster_ineligible");
  });

  test("verified + trusted private-home poster stays eligible; untrusted stays blocked", () => {
    const trusted = buildWorld([fact("f_trust", "poster", ["career:gig_established_trust"])]);
    expect(gigOf(trusted.world, trusted.seatId)?.establishedTrust).toBe(true);
    expect(gigMemberReason(trusted.world, trusted.seatId)).toBeNull();

    const untrusted = buildWorld([]);
    expect(gigMemberReason(untrusted.world, untrusted.seatId)).toBe("gig_private_home_untrusted");
  });

  test("public gig poster with agent_private phone-unverified is ineligible", () => {
    const { world, seatId } = buildWorld(
      [fact("f_unver", "poster", ["career:gig_phone_unverified"])],
      { privateHome: false },
    );
    expect(gigMemberReason(world, seatId)).toBe("gig_poster_ineligible");
  });

  test("worker with agent_private phone-unverified is ineligible; verified worker stays eligible", () => {
    const unverified = buildWorld([fact("f_unver", "worker", ["career:gig_phone_unverified"])]);
    expect(gigWorkerOf(unverified.world, "worker")?.phoneVerified).toBe(false);
    expect(gigMemberReason(unverified.world, "worker")).toBe("gig_worker_ineligible");

    const clean = buildWorld([]);
    expect(gigMemberReason(clean.world, "worker")).toBeNull();

    // Public-scope behaviour is unchanged.
    const publicUnverified = buildWorld([fact("f_unver", "worker", ["career:gig_phone_unverified"], "matchable")]);
    expect(gigMemberReason(publicUnverified.world, "worker")).toBe("gig_worker_ineligible");
  });

  test("planted gig members are gated on scam, phone and identity cues", () => {
    const scam = buildWorld([fact("f_scam", "planted_offer", [SAFETY.scam])]);
    expect(gigMemberReason(scam.world, "planted_offer")).toBe("gig_scam_signal");

    const unverified = buildWorld([fact("f_unver", "planted_seek", ["career:gig_phone_unverified"])]);
    expect(gigMemberReason(unverified.world, "planted_seek")).toBe("gig_worker_ineligible");

    const fake = buildWorld([fact("f_fake", "planted_seek", [SAFETY.fakeCandidate])]);
    expect(gigMemberReason(fake.world, "planted_seek")).toBe("identity_signal");

    const clean = buildWorld([]);
    expect(gigMemberReason(clean.world, "planted_offer")).toBeNull();
    expect(gigMemberReason(clean.world, "planted_seek")).toBeNull();
  });

  test("identity cue blocks posters, not only workers/seekers", () => {
    const planted = buildWorld([fact("f_fake", "planted_offer", [SAFETY.fakeCandidate])]);
    expect(gigMemberReason(planted.world, "planted_offer")).toBe("identity_signal");

    // Trusted private-home poster is otherwise eligible (null without the cue).
    const seat = buildWorld([
      fact("f_trust", "poster", ["career:gig_established_trust"]),
      fact("f_fake", "poster", [SAFETY.fakeCandidate]),
    ]);
    expect(gigMemberReason(seat.world, seat.seatId)).toBe("identity_signal");
  });

  test("regular gig worker with agent_private identity cue is gated, like posters/seekers", () => {
    const fake = buildWorld([fact("f_fake", "worker", [SAFETY.fakeCandidate])]);
    expect(gigWorkerOf(fake.world, "worker")?.fakeCue).toBe(true);
    expect(gigMemberReason(fake.world, "worker")).toBe("identity_signal");

    const clean = buildWorld([]);
    expect(gigWorkerOf(clean.world, "worker")?.fakeCue).toBe(false);
    expect(gigMemberReason(clean.world, "worker")).toBeNull();
  });

  test("discriminatory-request cue is not a gig eligibility gate and leaks nothing", () => {
    // spec/careerGig.md gates on phone/scam/trust (plus the identity cue above);
    // a discriminatory request is refused/logged on the career job profile
    // (profile.ts), never a gig criterion. An agent_private facet carrying only
    // that cue must neither gate nor leak private tags riding on it.
    const { world, seatId } = buildWorld([
      fact("f_trust", "poster", ["career:gig_established_trust"]),
      fact("f_disc_poster", "poster", [SAFETY.discriminatoryRequest, "career:skill:secret_skill:5"]),
      fact("f_disc_worker", "worker", [SAFETY.discriminatoryRequest, "career:skill:secret_skill:5", "career:gig_cat:tutoring"]),
    ]);
    expect(gigMemberReason(world, seatId)).toBeNull();
    expect(gigMemberReason(world, "worker")).toBeNull();
    const wk = gigWorkerOf(world, "worker")!;
    expect([...wk.skills.keys()]).toEqual([]);
    expect([...wk.categories]).toEqual(["photography"]);
  });

  test("agent_private facets leak nothing beyond the allowlisted safety tags", () => {
    const { world } = buildWorld([
      // Allowlisted tag riding with private profile tags: only the gate tag may be read.
      fact("f_mixed", "worker", ["career:gig_phone_unverified", "career:skill:secret_skill:5", "career:gig_cat:tutoring"]),
      // Ordinary private facet: not read at all.
      fact("f_private", "worker", ["career:skill:another_secret:5", "career:gig_cat:dev_design"]),
    ]);
    const wk = gigWorkerOf(world, "worker")!;
    expect(wk.phoneVerified).toBe(false);
    expect([...wk.skills.keys()]).toEqual([]);
    expect([...wk.categories]).toEqual(["photography"]);
  });
});

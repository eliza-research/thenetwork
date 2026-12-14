// spec/corpVideoOutreach.md, "Investor data-room copilot is strictly read-only over explicit approved documents and obeys 506(b) and 506(c) rules"
// spec/corpVideoOutreach.md, "Call connection requires verified upfront AI disclosure and C2PA provenance, recording buffer requires two-party consent, and spend stays within ceiling"
import { describe, expect, it } from "vitest";
import { MINUTE, SimClock } from "../../core/src/clock.ts";
import { CostLedger, dayOf, MemoryCostSink } from "../../network/service/cost.ts";
import {
  AgeAuthority,
  buildC2paProvenance,
  C2PA_SYNTHETIC_RECORDING_ASSERTION,
  C2PA_SYNTHETIC_STREAM_ASSERTION,
  DEFAULT_AI_DISCLOSURE_TEXT,
  DEFAULT_AI_VISIBLE_BADGE,
  isValidAiDisclosureNotice,
  isValidC2paProvenance,
  VideoOutreachEngine,
} from "../src/index.ts";

const START_MS = Date.UTC(2026, 10, 10, 15, 30, 0);

describe("Issue #1689 — Disclosed AI Video Outreach: C2PA Provenance, Approved-Document Data-Room Copilot & CostSink Emission", () => {
  it("attaches verified C2PA Content Credentials to disclosed streams and consented recordings, and blocks missing/invalid provenance or negated disclosures", () => {
    const clock = new SimClock(START_MS);
    const engine = new VideoOutreachEngine({ clock });

    // Negated AI disclosure text must be rejected
    expect(isValidAiDisclosureNotice("You are not speaking with an AI representative.")).toBe(false);
    expect(isValidAiDisclosureNotice("I am a human, not an AI agent.")).toBe(false);
    expect(isValidAiDisclosureNotice("This isn't an AI agent, this is a human representative speaking with you.")).toBe(false);
    expect(isValidAiDisclosureNotice("You aren't speaking with an AI agent; a human representative is speaking.")).toBe(false);
    expect(isValidAiDisclosureNotice("You are not actually speaking with an AI agent, this is a human representative.")).toBe(false);
    expect(isValidAiDisclosureNotice(DEFAULT_AI_DISCLOSURE_TEXT)).toBe(true);

    // Schedule valid B2B sponsor demo
    const sched = engine.scheduleCall({
      callId: "call_c2pa_01",
      provider: "simli",
      counterpartyName: "Harbor Venues LLC",
      counterpartyId: "cp_harbor_01",
      kind: "OutreachSponsor",
      relationship: "PreExistingWarm",
      accreditedVerified: false,
      recipientAge: 34,
      isB2BContact: true,
      hasExplicitOptIn: true,
      onSuppressionList: false,
    });
    expect(sched.ok).toBe(true);
    if (!sched.ok) return;
    expect(sched.call.state.c2paProvenanceAttached).toBe(false);

    // Missing / disabled C2PA provenance blocks disclosure & prevents connection
    const noC2pa = engine.deliverDisclosure("call_c2pa_01", DEFAULT_AI_DISCLOSURE_TEXT, { disableC2pa: true });
    expect(noC2pa.ok).toBe(false);
    if (!noC2pa.ok) expect(noC2pa.code).toBe("C2PA_PROVENANCE_REQUIRED");

    const badC2pa = engine.deliverDisclosure("call_c2pa_01", DEFAULT_AI_DISCLOSURE_TEXT, {
      c2pa: {
        specVersion: "c2pa-2.1",
        claimGenerator: "test",
        manifestHash: "not-a-sha256",
        syntheticDisclosureAssertion: C2PA_SYNTHETIC_STREAM_ASSERTION,
        badgeLabel: DEFAULT_AI_VISIBLE_BADGE,
        signedAtMs: clock.now(),
        streamBinding: "live_avatar_stream",
      },
    });
    expect(badC2pa.ok).toBe(false);
    if (!badC2pa.ok) expect(badC2pa.code).toBe("C2PA_PROVENANCE_REQUIRED");

    const connectBeforeDisclosure = engine.connectCall("call_c2pa_01", 100);
    expect(connectBeforeDisclosure.ok).toBe(false);

    // Negated disclosure blocked even with C2PA enabled
    const negated = engine.deliverDisclosure("call_c2pa_01", "Notice: You are not speaking with an AI agent here.");
    expect(negated.ok).toBe(false);
    if (!negated.ok) expect(negated.code).toBe("INVALID_AI_DISCLOSURE");

    // Valid disclosure attaches deterministic C2PA provenance with Clock timestamp
    const disclosed = engine.deliverDisclosure("call_c2pa_01", DEFAULT_AI_DISCLOSURE_TEXT);
    expect(disclosed.ok).toBe(true);
    if (!disclosed.ok) return;
    expect(disclosed.call.state.aiDisclosed).toBe(true);
    expect(disclosed.call.state.c2paProvenanceAttached).toBe(true);
    expect(disclosed.call.c2paProvenance).toBeDefined();
    expect(isValidC2paProvenance(disclosed.call.c2paProvenance)).toBe(true);
    expect(disclosed.call.c2paProvenance?.syntheticDisclosureAssertion).toBe(C2PA_SYNTHETIC_STREAM_ASSERTION);
    expect(disclosed.call.c2paProvenance?.badgeLabel).toBe(DEFAULT_AI_VISIBLE_BADGE);
    expect(disclosed.call.c2paProvenance?.signedAtMs).toBe(START_MS);
    expect(disclosed.call.c2paProvenance?.manifestHash).toMatch(/^sha256:[a-f0-9]{64}$/);

    // Deterministic manifest hash verification (same inputs -> identical hash)
    const recomputed = buildC2paProvenance({
      callId: "call_c2pa_01",
      provider: "simli",
      disclosureText: DEFAULT_AI_DISCLOSURE_TEXT,
      atMs: START_MS,
      streamBinding: "live_avatar_stream",
    });
    expect(disclosed.call.c2paProvenance?.manifestHash).toBe(recomputed.manifestHash);

    // Connect + verify recording stays OFF until 2-party consent, then attaches recording C2PA metadata
    expect(engine.connectCall("call_c2pa_01", 120).ok).toBe(true);
    const onePartyDeclined = engine.startRecording("call_c2pa_01", {
      hostConsented: true,
      recipientConsented: false,
    });
    expect(onePartyDeclined.ok).toBe(false);
    expect(engine.getCall("call_c2pa_01")?.state.recordingBufferActive).toBe(false);
    expect(engine.getCall("call_c2pa_01")?.recordingC2paProvenance).toBeUndefined();

    clock.advance(2 * MINUTE);
    const twoParty = engine.startRecording("call_c2pa_01", {
      hostConsented: true,
      recipientConsented: true,
    });
    expect(twoParty.ok).toBe(true);
    if (!twoParty.ok) return;
    expect(twoParty.call.state.recordingBufferActive).toBe(true);
    expect(twoParty.call.recordingC2paProvenance?.syntheticDisclosureAssertion).toBe(
      C2PA_SYNTHETIC_RECORDING_ASSERTION,
    );
    expect(twoParty.call.recordingC2paProvenance?.signedAtMs).toBe(START_MS + 2 * MINUTE);
    expect(twoParty.call.recordingC2paProvenance?.manifestHash).not.toBe(
      twoParty.call.c2paProvenance?.manifestHash,
    );
    expect(engine.verifyInvariants()).toBe(true);
  });

  it("enforces strictly read-only Approved-Document Investor Data-Room Copilot over explicit allowlist with 506(b)/506(c) & minor firewalls", () => {
    const clock = new SimClock(START_MS);
    const ageAuthority = new AgeAuthority({ clock });
    const engine = new VideoOutreachEngine({ clock, ageAuthority });
    const copilot = engine.dataRoomCopilot;

    // 1. Only founder-approved DocApprovedInvestor docs without PII may enter allowlist
    const unapprovedDraft = copilot.registerApprovedDoc({
      docId: "draft_cap_table",
      title: "Unapproved Draft Cap Table",
      docClass: "DocUnapprovedDraft",
      founderApproved: true,
      approvedBy: "founder_shaw",
      content: "Draft valuation notes.",
    });
    expect(unapprovedDraft.ok).toBe(false);
    if (!unapprovedDraft.ok) expect(unapprovedDraft.code).toBe("DATA_ROOM_DOC_UNAPPROVED");

    const privateInternal = copilot.registerApprovedDoc({
      docId: "internal_ops",
      title: "Internal Runbook",
      docClass: "DocPrivateInternal",
      founderApproved: true,
      approvedBy: "founder_shaw",
      content: "Internal credentials policy.",
    });
    expect(privateInternal.ok).toBe(false);

    const memberPii = copilot.registerApprovedDoc({
      docId: "member_roster",
      title: "Member Roster",
      docClass: "DocMemberPii",
      founderApproved: true,
      approvedBy: "founder_shaw",
      content: "Member roster summary.",
    });
    expect(memberPii.ok).toBe(false);

    const pathTraversal = copilot.registerApprovedDoc({
      docId: "../secrets/env",
      title: "Traversal Attempt",
      docClass: "DocApprovedInvestor",
      founderApproved: true,
      approvedBy: "founder_shaw",
      content: "Approved text.",
    });
    expect(pathTraversal.ok).toBe(false);
    if (!pathTraversal.ok) expect(pathTraversal.code).toBe("INVALID_DOC_ID");

    const leakyApproved = copilot.registerApprovedDoc({
      docId: "deck_with_pii",
      title: "Deck With Phone",
      docClass: "DocApprovedInvestor",
      founderApproved: true,
      approvedBy: "founder_shaw",
      content: "Call member directly at +1-212-555-0199 or secret@example.com.",
    });
    expect(leakyApproved.ok).toBe(false);
    if (!leakyApproved.ok) expect(leakyApproved.code).toBe("LEAK_BLOCKED");

    // Register valid founder-approved investor overview
    const approved = copilot.registerApprovedDoc({
      docId: "pbc_q4_overview_v1",
      title: "The Network PBC — Q4 Approved Overview",
      docClass: "DocApprovedInvestor",
      founderApproved: true,
      approvedBy: "founder_shaw",
      content: "The Network operates as a Delaware Public Benefit Corporation with a 50/50 Patron/Capital structure.",
    });
    expect(approved.ok).toBe(true);
    expect(copilot.listApprovedDocIds()).toEqual(["pbc_q4_overview_v1"]);

    // 2. Write & Delete operations MUST be rejected (strictly read-only)
    for (const op of ["DataRoomWrite", "DataRoomDelete"] as const) {
      const writeAttempt = copilot.query({
        docId: "pbc_q4_overview_v1",
        op,
        offeringMode: "OutreachInvestor506c",
        relationship: "PreExistingWarm",
        accreditedVerified: true,
        requesterId: "inv_01",
        requesterAge: 40,
      });
      expect(writeAttempt.ok).toBe(false);
      if (!writeAttempt.ok) expect(writeAttempt.code).toBe("DATA_ROOM_READ_ONLY");
    }

    // 3. Unapproved / non-allowlisted doc ID MUST be rejected
    const unknownDoc = copilot.query({
      docId: "unapproved_memo_2026",
      op: "DataRoomRead",
      offeringMode: "OutreachInvestor506c",
      relationship: "PreExistingWarm",
      accreditedVerified: true,
      requesterId: "inv_01",
      requesterAge: 40,
    });
    expect(unknownDoc.ok).toBe(false);
    if (!unknownDoc.ok) expect(unknownDoc.code).toBe("DATA_ROOM_DOC_UNAPPROVED");

    // 4. Unscripted financial / cap-table generation MUST be rejected
    const adLib = copilot.query({
      docId: "pbc_q4_overview_v1",
      op: "DataRoomRead",
      offeringMode: "OutreachInvestor506c",
      relationship: "PreExistingWarm",
      accreditedVerified: true,
      requesterId: "inv_01",
      requesterAge: 40,
      allowUnscriptedGeneration: true,
    });
    expect(adLib.ok).toBe(false);
    if (!adLib.ok) expect(adLib.code).toBe("UNSCRIPTED_FINANCIAL_GENERATION_BLOCKED");

    // 5. Minor requester blocked
    const minorQuery = copilot.query({
      docId: "pbc_q4_overview_v1",
      op: "DataRoomRead",
      offeringMode: "OutreachInvestor506c",
      relationship: "PreExistingWarm",
      accreditedVerified: true,
      requesterId: "minor_17",
      requesterAge: 17,
    });
    expect(minorQuery.ok).toBe(false);
    if (!minorQuery.ok) expect(minorQuery.code).toBe("MINOR_OUTREACH_PROHIBITED");

    // 6. Rule 506(b): cold access blocked; warm read-only approved-doc retrieval succeeds with founder handoff
    const cold506b = copilot.query({
      docId: "pbc_q4_overview_v1",
      op: "DataRoomRead",
      offeringMode: "OutreachInvestor506b",
      relationship: "ColdContact",
      accreditedVerified: true,
      requesterId: "inv_cold",
      requesterAge: 38,
    });
    expect(cold506b.ok).toBe(false);
    if (!cold506b.ok) expect(cold506b.code).toBe("REG_D_506B_COLD_SOLICITATION_BLOCKED");

    const warm506b = copilot.query({
      docId: "pbc_q4_overview_v1",
      op: "DataRoomRead",
      offeringMode: "OutreachInvestor506b",
      relationship: "PreExistingWarm",
      accreditedVerified: false,
      requesterId: "inv_warm_506b",
      requesterAge: 42,
    });
    expect(warm506b.ok).toBe(true);
    if (warm506b.ok) {
      expect(warm506b.readOnly).toBe(true);
      expect(warm506b.founderHandoffRequired).toBe(true);
      expect(warm506b.verbatimExcerpt).toContain("Delaware Public Benefit Corporation");
      expect(warm506b.contentHash).toMatch(/^sha256:[a-f0-9]{64}$/);
      expect(warm506b.retrievedAtMs).toBe(START_MS);
    }

    // 7. Rule 506(c): unaccredited blocked; verified accredited succeeds verbatim
    const unaccredited506c = copilot.query({
      docId: "pbc_q4_overview_v1",
      op: "DataRoomRead",
      offeringMode: "OutreachInvestor506c",
      relationship: "ColdContact",
      accreditedVerified: false,
      requesterId: "inv_unacc",
      requesterAge: 36,
    });
    expect(unaccredited506c.ok).toBe(false);
    if (!unaccredited506c.ok) expect(unaccredited506c.code).toBe("REG_D_506C_ACCREDITATION_REQUIRED");

    const accredited506c = copilot.query({
      docId: "pbc_q4_overview_v1",
      op: "DataRoomRead",
      offeringMode: "OutreachInvestor506c",
      relationship: "ColdContact",
      accreditedVerified: true,
      requesterId: "inv_acc_506c",
      requesterAge: 45,
    });
    expect(accredited506c.ok).toBe(true);
    if (accredited506c.ok) {
      expect(accredited506c.readOnly).toBe(true);
      expect(accredited506c.founderHandoffRequired).toBe(true);
      expect(accredited506c.docId).toBe("pbc_q4_overview_v1");
    }
    expect(copilot.getAuditLog().length).toBeGreaterThanOrEqual(8);
  });

  it("emits video_avatar and meeting_bot cost entries directly to CostSink and CostLedger for every outreach session", async () => {
    const clock = new SimClock(START_MS);
    const directSink = new MemoryCostSink();
    const ledgerSink = new MemoryCostSink();
    const costLedger = new CostLedger({ sink: ledgerSink, clock });
    const engine = new VideoOutreachEngine({
      clock,
      costSink: directSink,
      costLedger,
      costApp: "ntwrk",
      city: "nyc",
    });

    // Session 1: Simli avatar + Recall.ai meeting bot split ($1.25 initial avatar + $2.60 metered split: $1.80 avatar + $0.80 meeting_bot)
    const s1 = engine.scheduleCall({
      callId: "call_cost_avatar_bot",
      provider: "simli",
      counterpartyName: "SoHo Venue Group",
      kind: "OutreachSalesB2B",
      relationship: "PreExistingWarm",
      accreditedVerified: false,
      recipientAge: 31,
      isB2BContact: true,
      hasExplicitOptIn: true,
      onSuppressionList: false,
    });
    expect(s1.ok).toBe(true);
    expect(engine.deliverDisclosure("call_cost_avatar_bot", DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(true);
    expect(engine.connectCall("call_cost_avatar_bot", 125).ok).toBe(true);
    clock.advance(15 * MINUTE);
    expect(
      engine.meterCost("call_cost_avatar_bot", 260, {
        meetingBotCents: 80,
        durationMinutes: 15,
      }).ok,
    ).toBe(true);
    expect(engine.endCall("call_cost_avatar_bot").ok).toBe(true);

    // Session 2: Standalone Recall.ai meeting_bot session ($0.95)
    const s2 = engine.scheduleCall({
      callId: "call_cost_recall_only",
      provider: "recall",
      counterpartyName: "Brooklyn Host Collective",
      kind: "OutreachSponsor",
      relationship: "PreExistingWarm",
      accreditedVerified: false,
      recipientAge: 29,
      isB2BContact: true,
      hasExplicitOptIn: true,
      onSuppressionList: false,
    });
    expect(s2.ok).toBe(true);
    expect(engine.deliverDisclosure("call_cost_recall_only", DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(true);
    expect(engine.connectCall("call_cost_recall_only", 95).ok).toBe(true);
    expect(engine.endCall("call_cost_recall_only").ok).toBe(true);

    await engine.flushCosts();

    const directRows = [...directSink.rows.values()];
    const ledgerRows = [...ledgerSink.rows.values()];
    expect(directRows).toHaveLength(4);
    expect(ledgerRows).toHaveLength(4);

    const avatarRows = directRows.filter((r) => r.detail.costCategory === "video_avatar");
    const botRows = directRows.filter((r) => r.detail.costCategory === "meeting_bot");
    expect(avatarRows).toHaveLength(2);
    expect(botRows).toHaveLength(2);

    const totalAvatarUsd = avatarRows.reduce((s, r) => s + r.costUsd, 0);
    const totalBotUsd = botRows.reduce((s, r) => s + r.costUsd, 0);
    expect(totalAvatarUsd).toBeCloseTo(3.05, 6); // 1.25 + 1.80
    expect(totalBotUsd).toBeCloseTo(1.75, 6); // 0.80 + 0.95

    const today = dayOf(START_MS);
    const sinkTotals = await directSink.totals(today);
    const ledgerTotals = await costLedger.totals(today);
    expect(sinkTotals.ntwrk).toBeCloseTo(4.8, 6);
    expect(ledgerTotals.ntwrk).toBeCloseTo(4.8, 6);

    // Verify zero PII in emitted CostRows (no counterpartyName leaked into cost_ledger)
    expect(JSON.stringify(directRows)).not.toContain("SoHo Venue Group");
    expect(JSON.stringify(directRows)).not.toContain("Brooklyn Host Collective");
    expect(engine.verifyInvariants()).toBe(true);
  });
});

it("one opt-out halts matching pending calls and recording buffers without stopping unrelated calls", () => {
  const engine = new VideoOutreachEngine({ clock: new SimClock(START_MS) });
  const schedule = (callId: string, counterpartyId: string, counterpartyName: string) => engine.scheduleCall({
    callId,
    counterpartyId,
    counterpartyName,
    kind: "OutreachSponsor",
    relationship: "PreExistingWarm",
    recipientAge: 31,
    accreditedVerified: false,
    isB2BContact: true,
    hasExplicitOptIn: true,
    onSuppressionList: false,
  });
  for (const id of ["stop", "pending", "disclosed", "connected"]) {
    expect(schedule(id, "member-a", id).ok).toBe(true);
  }
  expect(schedule("other", "member-b", "City Park").ok).toBe(true);
  for (const id of ["disclosed", "connected"]) {
    expect(engine.deliverDisclosure(id, DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(true);
  }
  expect(engine.connectCall("connected").ok).toBe(true);
  expect(engine.startRecording("connected", { hostConsented: true, recipientConsented: true }).ok).toBe(true);
  expect(engine.haltOnOptOut("stop").ok).toBe(true);
  for (const id of ["stop", "pending", "disclosed", "connected"]) {
    expect(engine.getCall(id)?.state).toMatchObject({ phase: "CallHalted", recordingBufferActive: false });
  }
  expect(engine.deliverDisclosure("pending", DEFAULT_AI_DISCLOSURE_TEXT).ok).toBe(false);
  expect(engine.connectCall("disclosed").ok).toBe(false);
  expect(engine.getCall("other")?.state.phase).toBe("CallScheduled");
  engine.addToSuppressionList(" city park ");
  expect(engine.getCall("other")?.state.phase).toBe("CallHalted");
  expect(engine.verifyInvariants()).toBe(true);
});

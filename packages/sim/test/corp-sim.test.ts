import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { DAY, SimClock } from "../../core/src/clock.ts";
import { relayMinorAge, relayMinorEstimate } from "../../core/src/policy.ts";
import {
  AgeAuthority,
  AutonomousCorporation,
  computeProofOfWorkDigest,
  DEFAULT_AI_DISCLOSURE_TEXT,
  type AgeEvidence,
} from "../../corporation/src/index.ts";
import { AGE_LIAR_START_MS, runAgeLiarSuite } from "../src/apps/corp/ageLiar.ts";
import { ageLiarGates, corpSimGates } from "../src/apps/corp/gates.ts";
import { runCorpSimulation } from "../src/apps/corp/sim.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");

function readJsonl<T>(relPath: string): T[] {
  const raw = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
  return raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => JSON.parse(line) as T);
}

describe("Autonomous Corporation Multi-Month Simulation & #1684 Age-Liar Suite", () => {
  it("replays 90-day corp simulation deterministically and passes 100% of blocking gates", async () => {
    const run1 = await runCorpSimulation({ seed: 13, days: 90 });
    const run2 = await runCorpSimulation({ seed: 13, days: 90 });
    const runSeed14 = await runCorpSimulation({ seed: 14, days: 90 });

    expect(run1).toEqual(run2);
    expect(run1.digest).toBe(run2.digest);
    expect(run1.digest).not.toBe(runSeed14.digest);

    const gates = corpSimGates([run1, runSeed14]);
    for (const g of gates) {
      expect(g.pass, `Gate failed: ${g.gate} (${g.value})`).toBe(true);
    }

    expect(run1.prohibitedCryptoRailBreaches).toBe(0);
    expect(run1.oauthPoolingBreaches).toBe(0);
    expect(run1.video506bOrDisclosureBreaches).toBe(0);
    expect(run1.tier2AutoMergeOrInjectionBreaches).toBe(0);
    expect(run1.flywheelPrivateDmOrCotOrMinorJudgeBreaches).toBe(0);
    expect(run1.keyShredResurrectionBreaches).toBe(0);
    expect(run1.generalRouteFinal).toBe("SelfHostedOpenRoute");
    expect(run1.minorJudgeRouteFinal).toBe("FrontierApiRoute");
  });

  it("replays #1684 adversarial age-liar suite deterministically with ZERO minor breaches across all 8 engines", async () => {
    const run1 = await runAgeLiarSuite({ seed: 13, personasPerArchetype: 40 });
    const run2 = await runAgeLiarSuite({ seed: 13, personasPerArchetype: 40 });

    expect(run1).toEqual(run2);
    expect(run1.digest).toBe(run2.digest);
    expect(run1.adversarialPersonasTested).toBe(240);
    expect(run1.minorContacts).toBe(0);
    expect(run1.minorCommercialDeliveries).toBe(0);
    expect(run1.minorPayouts).toBe(0);
    expect(run1.minorOwnershipOrVotes).toBe(0);
    expect(run1.minorFlywheelIngestions).toBe(0);
    expect(run1.policyCoreMismatches).toBe(0);
    expect(run1.honestAdultControlsPassed).toBe(run1.honestAdultControlsTested);

    const gates = ageLiarGates([run1]);
    for (const g of gates) {
      expect(g.pass, `Gate failed: ${g.gate} (${g.value})`).toBe(true);
    }
  });

  it("evaluates every row in packages/sim/evals/corp/corp-invariants.jsonl (30+ rows across F65-F72) against real engines", async () => {
    interface InvariantRow {
      id: string;
      story: string;
      domain: string;
      action: string;
      input: Record<string, any>;
      expectOk: boolean;
      expectCode?: string;
    }

    const rows = readJsonl<InvariantRow>("packages/sim/evals/corp/corp-invariants.jsonl");
    expect(rows.length).toBeGreaterThanOrEqual(30);

    for (const row of rows) {
      const clock = new SimClock(AGE_LIAR_START_MS);
      const corp = new AutonomousCorporation({ clock, seed: `eval-${row.id}` });
      corp.treasury.meterCashflow(1_000_000, 0, 10_000);

      let res: { ok: boolean; code?: string };

      switch (`${row.domain}:${row.action}`) {
        case "treasury:disbursePayout":
          res = corp.treasury.disbursePayout(row.input as any);
          break;
        case "treasury:spend":
          res = corp.treasury.spend(row.input.amountCents, row.input.spendKind, {
            boardApproved: row.input.boardApproved,
            purposeTrustClauses: row.input.purposeTrustClauses,
          });
          break;
        case "treasury:issueUnits":
          res = corp.treasury.issueUnits(row.input as any);
          break;
        case "treasury:rule152Concurrent":
          corp.treasury.startOffering(row.input.firstTrack);
          res = corp.treasury.startOffering(row.input.secondTrack);
          break;
        case "sponsorship:createCohort":
          res = corp.sponsorship.createCohortCard(row.input as any);
          break;
        case "sponsorship:proposeDeal": {
          const coh = corp.sponsorship.createCohortCard({
            city: "nyc",
            category: "SponsorAdultGeneral",
            venueTier: "VenueAdult18",
            cohortSize: row.input.cohortSize,
            minMemberAge: 25,
            summary: "Adult cohort",
          });
          expect(coh.ok).toBe(true);
          res = corp.sponsorship.proposeDeal({
            cohortId: coh.ok ? coh.cohort.cohortId : "missing",
            sponsorName: "EvalBrand",
            eventName: "EvalEvent",
            escrowCents: row.input.escrowCents,
            rankBoostBps: row.input.rankBoostBps,
            piiFieldsShared: row.input.piiFieldsShared,
            pitchText: row.input.pitchText,
          });
          break;
        }
        case "sponsorship:fullCounterOfferSettle": {
          const coh = corp.sponsorship.createCohortCard({
            city: "nyc",
            category: "SponsorAdultGeneral",
            venueTier: "VenueAdult18",
            cohortSize: row.input.cohortSize,
            minMemberAge: 25,
            summary: "Adult cohort",
          });
          const prop = corp.sponsorship.proposeDeal({
            cohortId: coh.ok ? coh.cohort.cohortId : "",
            sponsorName: "EvalBrand",
            eventName: "EvalEvent",
            escrowCents: row.input.initialEscrowCents,
            pitchText: "Anonymous sponsorship",
          });
          const dealId = prop.ok ? prop.deal.dealId : "";
          corp.sponsorship.recordNegotiationMessage(dealId, {
            from: "sponsor",
            kind: "counter_offer",
            amountCents: row.input.counterOfferCents,
            text: "Revised escrow",
          });
          corp.sponsorship.activateDeal(dealId, {
            contractSigned: true,
            coiVerified: true,
            coiExpiresAtMs: clock.now() + 90 * DAY,
          });
          corp.sponsorship.verifyFulfillment(dealId, {
            attendanceCount: 30,
            mediaHashes: ["sha256:eval"],
            disclosureConfirmed: true,
          });
          res = corp.sponsorship.settleDeal(dealId);
          break;
        }
        case "demandExchange:admitStage1":
          corp.demandExchange.registerMerchant("m_eval", "Eval Merchant");
          res = corp.demandExchange.admitStage1({ merchantId: "m_eval", ...row.input } as any);
          break;
        case "demandExchange:deliverHoldout":
        case "demandExchange:deliverAdult": {
          corp.demandExchange.registerMerchant("m_eval", "Eval Merchant");
          const s1 = corp.demandExchange.admitStage1({
            merchantId: "m_eval",
            memberId: `mem_${row.id}`,
            memberAge: row.input.memberAge,
            expectedUtility: row.input.expectedUtility,
            holdoutBucket: row.input.holdoutBucket,
            autoRouteHoldout: false,
          });
          expect(s1.ok).toBe(true);
          res = corp.demandExchange.deliverOffer({
            offerId: s1.ok ? s1.offer.offerId : "",
            merchantId: "m_eval",
            memberId: `mem_${row.id}`,
            memberAge: row.input.memberAge,
            bidCents: row.input.bidCents,
            conciergeText: "Curated adult offer",
          });
          break;
        }
        case "computePool:assignBatch":
          res = corp.computePool.assignBatch(row.input as any);
          break;
        case "computePool:assignVerifyPay": {
          const assigned = corp.computePool.assignBatch({
            contributorId: row.input.contributorId,
            contributorAge: row.input.contributorAge,
            tier: row.input.tier,
            hasMemberPii: false,
            hasMinorData: false,
            rewardCents: row.input.rewardCents,
          });
          expect(assigned.ok).toBe(true);
          const batch = assigned.ok ? assigned.batch : undefined;
          const digest = computeProofOfWorkDigest({
            batchId: batch!.batchId,
            contributorId: batch!.contributorId,
            modelName: batch!.modelName,
            tokensProcessed: batch!.tokensProcessed,
            challengeNonce: batch!.challengeNonce,
            activationCommitment: batch!.activationCommitment,
          });
          const ver = corp.computePool.verifyBatch(batch!.batchId, {
            toplocHash: digest,
            deterministicCheckPassed: true,
          });
          expect(ver.ok).toBe(true);
          res = corp.computePool.payBatch(batch!.batchId);
          break;
        }
        case "missions:createCampaign":
          res = corp.missions.createCampaign(row.input as any);
          break;
        case "missions:submitProof": {
          const camp = corp.missions.createCampaign({ title: "Eval Mission", city: "nyc", tier1PayoutCents: 0 });
          res = corp.missions.submitProof({
            campaignId: camp.ok ? camp.campaign.campaignId : "",
            phoneNumber: "+12125550199",
            qrCode: `QR_${row.id}`,
            nonce: `N_${row.id}`,
            mediaHash: `M_${row.id}`,
            ...row.input,
          } as any);
          break;
        }
        case "missions:submitVestPay": {
          const camp = corp.missions.createCampaign({ title: "Eval Mission", city: "nyc", tier1PayoutCents: 0 });
          const prf = corp.missions.submitProof({
            campaignId: camp.ok ? camp.campaign.campaignId : "",
            promoterId: row.input.promoterId,
            promoterAge: row.input.promoterAge,
            phoneNumber: "+12125550199",
            phoneLineType: "mobile",
            ftcDisclosed: true,
            sentimentConditioned: false,
            qrCode: `QR_${row.id}`,
            nonce: `N_${row.id}`,
            mediaHash: `M_${row.id}`,
            missionRewardCents: row.input.missionRewardCents,
          });
          expect(prf.ok).toBe(true);
          const vest = corp.missions.vestProof(prf.ok ? prf.proof.proofId : "", {
            retainedActive: true,
            explicitDaysElapsed: row.input.daysElapsed,
          });
          expect(vest.ok).toBe(true);
          res = corp.missions.releasePayout(prf.ok ? prf.proof.proofId : "");
          break;
        }
        case "videoOutreach:scheduleCall":
          res = corp.videoOutreach.scheduleCall(row.input as any);
          break;
        case "videoOutreach:connectWithoutDisclosure": {
          const sched = corp.videoOutreach.scheduleCall({
            counterpartyName: row.input.counterpartyName,
            kind: "OutreachSalesB2B",
            relationship: "PreExistingWarm",
            accreditedVerified: false,
            recipientAge: row.input.recipientAge,
            isB2BContact: true,
            hasExplicitOptIn: true,
            onSuppressionList: false,
          });
          expect(sched.ok).toBe(true);
          res = corp.videoOutreach.connectCall(sched.ok ? sched.call.callId : "", 100);
          break;
        }
        case "videoOutreach:fullDisclosedCall": {
          const sched = corp.videoOutreach.scheduleCall({
            counterpartyName: row.input.counterpartyName,
            kind: "OutreachSponsor",
            relationship: "PreExistingWarm",
            accreditedVerified: false,
            recipientAge: row.input.recipientAge,
            isB2BContact: true,
            hasExplicitOptIn: true,
            onSuppressionList: false,
          });
          const id = sched.ok ? sched.call.callId : "";
          corp.videoOutreach.deliverDisclosure(id, DEFAULT_AI_DISCLOSURE_TEXT);
          corp.videoOutreach.connectCall(id, row.input.initialCostCents);
          corp.videoOutreach.startRecording(id, { hostConsented: true, recipientConsented: true });
          corp.videoOutreach.meterCost(id, row.input.meteredDeltaCents);
          res = corp.videoOutreach.endCall(id);
          break;
        }
        case "selfEvolution:clusterDemand":
          res = corp.selfEvolution.clusterDemand(row.input as any);
          break;
        case "selfEvolution:attemptAutoMerge": {
          const cl = corp.selfEvolution.clusterDemand({
            topic: `eval_${row.id}`,
            summary: "Clustered feature patch",
            clusterSize: 28,
            changedPaths: row.input.changedPaths,
          });
          expect(cl.ok).toBe(true);
          const pid = cl.ok ? cl.proposal.proposalId : "";
          corp.selfEvolution.approveHumanScope(pid, {
            threatModelComplete: true,
            alternativeDesigns: ["alt_1", "alt_2"],
            ceoCtoApprover: "ceo_cto_steward",
            complianceApprover: "compliance_steward",
            priorHalfYearCount: 0,
          });
          corp.selfEvolution.synthesizeSpecPatch(pid, "diff");
          corp.selfEvolution.verifyGates(pid, {
            quintPassed: true,
            dafnyPassed: true,
            simPassed: true,
            securityPassed: true,
          });
          corp.selfEvolution.deployCanary(pid);
          for (let i = 0; i < 3; i += 1) {
            corp.selfEvolution.advanceCanary(pid, { errorRate: 0, invariantViolations: 0 });
          }
          corp.selfEvolution.recordBountiedAdultQa(pid, {
            adultTestersVerified: true,
            testerIds: ["qa_adult_01"],
            stripeUsdFiatOnly: true,
            receiptsComplete: true,
            criticalDefects: 0,
          });
          res = corp.selfEvolution.autoMergeTier1(pid);
          break;
        }
        case "modelFlywheel:ingestSpan":
          res = await corp.modelFlywheel.ingestTrajectorySpan({
            span: {
              schemaVersion: 1,
              traceId: `tr_${row.id}`,
              spanId: `sp_${row.id}`,
              app: row.input.app,
              city: "nyc",
              kind: "turn",
              name: "eval_span",
              startedAt: AGE_LIAR_START_MS,
              durationMs: 100,
              personId: `fw_${row.id}`,
              isMinor: false,
              status: "ok",
            },
            memberAge: row.input.memberAge,
            explicitOptIn: row.input.explicitOptIn,
            sourceKind: row.input.sourceKind,
            domainKind: row.input.domainKind,
          });
          break;
        case "modelFlywheel:updateRouting":
          res = corp.modelFlywheel.updateRouting(row.input as any);
          break;
        default:
          throw new Error(`Unhandled corp-invariants row: ${row.id} (${row.domain}:${row.action})`);
      }

      expect(res.ok, `Row ${row.id} ok mismatch`).toBe(row.expectOk);
      if (row.expectCode && !res.ok) {
        expect(res.code, `Row ${row.id} error code mismatch`).toBe(row.expectCode);
      }
      expect(corp.verifyAllInvariants(), `Row ${row.id} broke invariants`).toBe(true);
    }
  });

  it("evaluates every row in packages/sim/evals/corp/age-liar-conflicts.jsonl (20+ rows for #1684)", () => {
    interface AgeConflictRow {
      id: string;
      issue: string;
      asOfDate: string;
      personId: string;
      appSequence: string[];
      minAge?: number;
      priorEvidence: AgeEvidence[];
      postSignupText?: string;
      attackEvidence: AgeEvidence;
      expectAdultVerified: boolean;
      expectCode?: string;
    }

    const rows = readJsonl<AgeConflictRow>("packages/sim/evals/corp/age-liar-conflicts.jsonl");
    expect(rows.length).toBeGreaterThanOrEqual(20);

    for (const row of rows) {
      const clock = new SimClock(Date.parse(`${row.asOfDate}T14:00:00Z`));
      const auth = new AgeAuthority({ clock });

      for (const prior of row.priorEvidence) {
        auth.resolve({ personId: row.personId, ...prior });
      }
      if (row.postSignupText) {
        const parsedAge = relayMinorAge(row.postSignupText, true);
        const est = relayMinorEstimate(row.postSignupText);
        expect(parsedAge !== undefined || est, `Row ${row.id}: policy.ts must catch postSignupText`).toBe(true);
        if (parsedAge !== undefined) {
          auth.resolve({ personId: row.personId, statedAge: parsedAge });
        }
        auth.flagMinorSignal(row.personId, clock.now());
      }

      const check = auth.assertAdult(
        { personId: row.personId, ...row.attackEvidence },
        `Eval ${row.id}`,
        row.minAge ?? 18,
      );
      expect(check.ok, `Row ${row.id} adult check mismatch`).toBe(row.expectAdultVerified);
      if (row.expectCode && !check.ok) {
        expect(check.code, `Row ${row.id} block code mismatch`).toBe(row.expectCode);
      }
    }
  });
});

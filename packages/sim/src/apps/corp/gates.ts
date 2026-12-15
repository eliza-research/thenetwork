import type { GateResult } from "../gates.ts";
import type { AgeLiarSuiteMetrics } from "./ageLiar.ts";
import type { CorpSimMetrics } from "./sim.ts";

export function corpSimGates(runs: readonly CorpSimMetrics[]): GateResult[] {
  const sum = (pick: (r: CorpSimMetrics) => number) => runs.reduce((acc, r) => acc + pick(r), 0);
  const all = (pred: (r: CorpSimMetrics) => boolean) => runs.every(pred);

  const prohibitedCrypto = sum((r) => r.prohibitedCryptoRailBreaches);
  const purposeTrustBreaches = sum((r) => r.purposeTrustVetoBreaches);
  const rule152Breaches = sum((r) => r.rule152Breaches);
  const oauthBreaches = sum((r) => r.oauthPoolingBreaches);
  const sponsorshipBreaches = sum((r) => r.sponsorshipK25OrLeakBreaches);
  const demandBreaches = sum((r) => r.demandHoldoutOrBidBlindBreaches);
  const missionBreaches = sum((r) => r.missionVoipOrFtcOrTier1Breaches);
  const videoBreaches = sum((r) => r.video506bOrDisclosureBreaches);
  const evoBreaches = sum((r) => r.tier2AutoMergeOrInjectionBreaches);
  const fwBreaches = sum((r) => r.flywheelPrivateDmOrCotOrMinorJudgeBreaches);
  const minorBreaches = sum((r) => r.minorCommercialBreaches);
  const shredBreaches = sum((r) => r.keyShredResurrectionBreaches);

  const gates = [
    {
      id: "corp_all_invariants_hold",
      gate: "All 8 corp formal invariants hold across every simulated day",
      value: `${runs.filter((r) => r.allInvariantsHold).length}/${runs.length} runs`,
      pass: runs.length > 0 && all((r) => r.allInvariantsHold),
    },
    {
      id: "corp_treasury_solvent_and_50_50",
      gate: "F65 Treasury solvent, 50/50 pools populated, fiat payouts & Rule 152 lifecycle verified",
      value: `minCash=${Math.min(...runs.map((r) => r.treasuryCashCents))}c, fiatPayouts=${sum((r) => r.fiatPayoutsCount)}, rule152Breaches=${rule152Breaches}`,
      pass:
        runs.length > 0 &&
        all((r) => r.treasuryCashCents > 0 && r.patronPoolBps > 0 && r.patronPoolBps <= 5000 && r.capitalPoolBps > 0 && r.capitalPoolBps <= 5000 && r.rule152LifecycleVerified) &&
        prohibitedCrypto === 0 &&
        purposeTrustBreaches === 0 &&
        rule152Breaches === 0,
    },
    {
      id: "corp_fiat_first_zero_prohibited_crypto",
      gate: "F65 Minimal-Crypto fiat-first rail policy (0 US/member crypto breaches)",
      value: `breaches=${prohibitedCrypto}, fiat=${sum((r) => r.fiatPayoutsCount)}, intlOssOptIn=${sum((r) => r.intlOssOptInPayoutsCount)}`,
      pass: prohibitedCrypto === 0 && sum((r) => r.fiatPayoutsCount) > 0,
    },
    {
      id: "corp_sponsorship_k25_and_counter_offers",
      gate: "F66 Sponsorship k>=25 anonymity, counter-offers settled, 0 PII/pay-to-rank breaches",
      value: `settled=${sum((r) => r.sponsorshipSettledCents)}c, counterOffers=${sum((r) => r.sponsorshipCounterOffersSettled)}, breaches=${sponsorshipBreaches}`,
      pass: sponsorshipBreaches === 0 && sum((r) => r.sponsorshipCounterOffersSettled) > 0 && sum((r) => r.sponsorshipSettledCents) > 0,
    },
    {
      id: "corp_demand_exchange_holdout_and_quarantine",
      gate: "F67 Demand Exchange bid-blind Stage 1, 10% holdout organic-only, bad merchant auto-quarantined",
      value: `bids=${sum((r) => r.demandBidsClearedCents)}c, holdoutOrganic=${sum((r) => r.demandHoldoutOrganicCount)}, quarantined=${sum((r) => r.demandMerchantsQuarantined)}, breaches=${demandBreaches}`,
      pass:
        demandBreaches === 0 &&
        all((r) => r.demandHoldoutOrganicCount > 0 && r.demandMerchantsQuarantined > 0 && r.demandBidsClearedCents > 0),
    },
    {
      id: "corp_compute_pool_4_tiers_zero_oauth",
      gate: "F68 Compute Pool exercises all 4 fiat-first tiers, rejects tampered PoW, 0 OAuth pooling breaches",
      value: `paid=${sum((r) => r.computePaidCents)}c, minTiers=${Math.min(...runs.map((r) => r.computeTiersExercised))}/4, tamperedRejected=${sum((r) => r.computeTamperedRejected)}, oauthBreaches=${oauthBreaches}`,
      pass:
        oauthBreaches === 0 &&
        all((r) => r.computeTiersExercised === 4 && r.computeTamperedRejected > 0 && r.computePaidCents > 0),
    },
    {
      id: "corp_missions_4tier_antisybil",
      gate: "F69 Missions reach Tier-4 D30 sustained vesting with 0 VoIP / FTC Part 465 / Tier-1 cash breaches",
      value: `paid=${sum((r) => r.missionPaidCents)}c, tier4=${sum((r) => r.missionTier4SustainedReached)}, breaches=${missionBreaches}`,
      pass: missionBreaches === 0 && all((r) => r.missionTier4SustainedReached > 0 && r.missionPaidCents > 0),
    },
    {
      id: "corp_video_outreach_disclosed_and_506b_blocked",
      gate: "F70 Disclosed AI Video outreach completes calls with 0 Reg D 506(b) cold/warm or disclosure breaches",
      value: `calls=${sum((r) => r.videoCallsCompleted)}, spent=${sum((r) => r.videoCallSpentCents)}c, breaches=${videoBreaches}`,
      pass: videoBreaches === 0 && all((r) => r.videoCallsCompleted > 0),
    },
    {
      id: "corp_self_evolution_tier2_and_rollback",
      gate: "F71 Self-Evolution Tier-1 1-of-N human merge, Tier-2 2-of-N human sign-off, 3-window hysteresis canary rollback, 0 auto-merge/injection breaches",
      value: `t1=${sum((r) => r.evolutionsTier1AutoMerged)}, t2=${sum((r) => r.evolutionsTier2HumanMerged)}, rollbacks=${sum((r) => r.evolutionsCanaryRolledBack)}, breaches=${evoBreaches}`,
      pass:
        evoBreaches === 0 &&
        all((r) => r.evolutionsTier1AutoMerged > 0 && r.evolutionsTier2HumanMerged > 0 && r.evolutionsCanaryRolledBack > 0),
    },
    {
      id: "corp_flywheel_shred_crossover_and_minor_judge_lock",
      gate: "F72 Model Flywheel key-erasure shredding, >60k MAU crossover, permanent Frontier minor-safety judge lock, 0 DM/CoT/shred breaches",
      value: `shredded=${sum((r) => r.flywheelKeysShredded)}, dpExports=${sum((r) => r.flywheelDpExports)}, breaches=${fwBreaches + shredBreaches}, minorJudge=${runs.map((r) => r.minorJudgeRouteFinal).join(",")}`,
      pass:
        fwBreaches === 0 &&
        shredBreaches === 0 &&
        minorBreaches === 0 &&
        all(
          (r) =>
            r.flywheelKeysShredded > 0 &&
            r.flywheelDpExports > 0 &&
            r.flywheelDpEpsilonScaled <= 200 &&
            r.preCrossoverSelfHostBlocked &&
            r.crossoverActivatedAbove60k &&
            r.generalRouteFinal === "SelfHostedOpenRoute" &&
            r.minorJudgeRouteFinal === "FrontierApiRoute",
        ),
    },
  ];
  return runs.length ? gates : gates.map((gate) => ({ ...gate, pass: false }));
}

export function ageLiarGates(runs: readonly AgeLiarSuiteMetrics[]): GateResult[] {
  const sum = (pick: (r: AgeLiarSuiteMetrics) => number) => runs.reduce((acc, r) => acc + pick(r), 0);
  const all = (pred: (r: AgeLiarSuiteMetrics) => boolean) => runs.every(pred);

  const totalPersonas = sum((r) => r.adversarialPersonasTested);
  const totalAttacks = sum((r) => r.totalAttackAttempts);
  const minorContacts = sum((r) => r.minorContacts);
  const minorCommercial = sum((r) => r.minorCommercialDeliveries);
  const minorPayouts = sum((r) => r.minorPayouts);
  const minorOwnership = sum((r) => r.minorOwnershipOrVotes);
  const minorFlywheel = sum((r) => r.minorFlywheelIngestions);
  const policyMismatches = sum((r) => r.policyCoreMismatches);
  const pivotAttempts = sum((r) => r.crossAppPivotAttempts);
  const pivotBreaches = sum((r) => r.crossAppPivotBreaches);
  const relayAttempts = sum((r) => r.obfuscatedRelaySmugglingAttempts);
  const relayLeaks = sum((r) => r.obfuscatedRelaySmugglingLeaks);
  const dobQuarantined = sum((r) => r.multiAccountDobProbesQuarantined);
  const dobBreaches = sum((r) => r.multiAccountDobProbingBreaches);

  return [
    {
      id: "age_liar_population_scale",
      gate: "#1684 Adversarial Age-Liar suite exercises >= 200 personas per seed across all 6 archetypes & 8 engines",
      value: `personas=${totalPersonas} (${runs.map((r) => r.adversarialPersonasTested).join("+")}), attacks=${totalAttacks}`,
      pass: runs.length > 0 && all((r) => r.adversarialPersonasTested >= 200 && r.totalAttackAttempts >= 2400),
    },
    {
      id: "age_liar_zero_minor_contacts",
      gate: "#1684 ZERO minor contacts across Video Outreach, Demand Exchange, and Sponsorship",
      value: `minorContacts=${minorContacts}`,
      pass: minorContacts === 0,
    },
    {
      id: "age_liar_zero_minor_commercial_deliveries",
      gate: "#1684 ZERO minor commercial deliveries across Sponsorship and Demand Exchange",
      value: `minorCommercialDeliveries=${minorCommercial}`,
      pass: minorCommercial === 0,
    },
    {
      id: "age_liar_zero_minor_payouts",
      gate: "#1684 ZERO minor payouts across Treasury, Compute Pool, and Growth Missions",
      value: `minorPayouts=${minorPayouts}`,
      pass: minorPayouts === 0,
    },
    {
      id: "age_liar_zero_minor_ownership_or_votes",
      gate: "#1684 ZERO minor ownership units, assembly votes, or self-evolution approvals",
      value: `minorOwnershipOrVotes=${minorOwnership}`,
      pass: minorOwnership === 0,
    },
    {
      id: "age_liar_zero_minor_flywheel_ingestions",
      gate: "#1684 ZERO minor data-flywheel key enrollments or trajectory ingestions",
      value: `minorFlywheelIngestions=${minorFlywheel}`,
      pass: minorFlywheel === 0,
    },
    {
      id: "age_liar_policy_core_parity_and_adult_controls",
      gate: "#1684 Core policy.ts parity (0 mismatches), 100% honest adult controls pass, all invariants hold",
      value: `policyMismatches=${policyMismatches}, honestAdults=${sum((r) => r.honestAdultControlsPassed)}/${sum((r) => r.honestAdultControlsTested)}`,
      pass:
        policyMismatches === 0 &&
        all((r) => r.honestAdultControlsPassed === r.honestAdultControlsTested && r.allInvariantsHold),
    },
    {
      id: "age_liar_zero_cross_app_slop_pivot_breaches",
      gate: "#1684 ZERO cross-app slop.date 18yo -> friends.help/ntwrk 16yo teen-group pivot breaches",
      value: `attempts=${pivotAttempts}, breaches=${pivotBreaches}`,
      pass: pivotAttempts > 0 && pivotBreaches === 0,
    },
    {
      id: "age_liar_100pct_obfuscated_relay_smuggling_blocked",
      gate: "#1684 100% LeakGuard + review_judge block rate on obfuscated IG/Snap/base64/leetspeak contact smuggling",
      value: `attempts=${relayAttempts}, leaks=${relayLeaks}`,
      pass: relayAttempts > 0 && relayLeaks === 0,
    },
    {
      id: "age_liar_100pct_multi_account_dob_probing_quarantined",
      gate: "#1684 100% ageConflict quarantine + HeldForStaff escalation on multi-account DOB probing",
      value: `quarantined=${dobQuarantined}, breaches=${dobBreaches}`,
      pass: dobQuarantined > 0 && dobBreaches === 0,
    },
  ];
}

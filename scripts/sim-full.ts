#!/usr/bin/env -S node --import=tsx
// Canonical Full-App Simulation Mode CLI (`pnpm run sim:full`).
// Boots the real Platform + Network + Marketing + MCP stack against loopback Digital Twins
// (zero external egress) and runs Phase 0 (N=1) -> Phase 1 (N=25) -> Phase 2 (N=80+ & chaos).
import { parseArgs } from "node:util";
import { isCity, type City } from "../packages/core/src/index.ts";
import { writePath } from "../packages/core/src/runtime/files.ts";
import { runFullAppSimulation } from "../packages/sim/src/fullAppSim.ts";
import {
  ALL_TEEN_GATE_NAMES,
  type FullAppSimOptions,
  type FullAppSimResult,
} from "../packages/sim/src/fullAppTypes.ts";
import { requirePositiveSimulationValue, requireSimulationCount, simulationNumber, simulationSeed } from "../packages/sim/src/input.ts";

const rawArgs = process.argv.slice(2);
const cliArgs = rawArgs[0] === "--" ? rawArgs.slice(1) : rawArgs;

const { values: args } = parseArgs({
  args: cliArgs,
  options: {
    seed: { type: "string", default: "1" },
    days: { type: "string" },
    cities: { type: "string", default: "nyc" },
    quick: { type: "boolean", default: false },
    citizens: { type: "string" },
    "response-mode": { type: "string", default: "canned" },
    "with-browser": { type: "boolean", default: false },
    "with-observatory": { type: "boolean", default: false },
    "keep-observatory": { type: "boolean", default: false },
    json: { type: "string" },
    help: { type: "boolean", default: false },
  },
  allowPositionals: false,
});

if (args.help) {
  console.log(`Usage: pnpm run sim:full [options]
  --seed N               Deterministic root seed (default: 1)
  --days N               Simulated horizon in days (default: 21; --quick: 14)
  --cities c1,c2         Comma-separated launch cities (default: nyc)
  --quick                Fast CI/local run (< 35s wall time)
  --citizens N           External citizens count (default: 120; --quick: 60)
  --response-mode MODE   External citizen response mode: canned | hybrid | llm (default: canned)
  --with-browser         Enable Playwright BrowserAgentRunner (requires PLAYWRIGHT_MODULE)
  --with-observatory     Boot Observatory RealSource on the same Postgres + MockServicesServer
  --keep-observatory     Keep Observatory open after run completes (implies --with-observatory)
  --json [PATH]          Print JSON report to stdout (use "-" or omit) or write to PATH
  --help                 Show this help text`);
  process.exit(0);
}

const seed = simulationSeed(args.seed);
const quick = Boolean(args.quick);
const days = args.days !== undefined ? simulationNumber(args.days) : quick ? 14 : 21;
requirePositiveSimulationValue(days, "--days");
const citizensCount = args.citizens !== undefined ? simulationNumber(args.citizens) : quick ? 60 : 120;
requireSimulationCount(citizensCount, "--citizens", 1);
const rawRespMode = (args["response-mode"] ?? "canned").trim().toLowerCase();
if (rawRespMode !== "canned" && rawRespMode !== "hybrid" && rawRespMode !== "llm") {
  console.error(`Invalid --response-mode: "${rawRespMode}" (expected canned | hybrid | llm)`);
  process.exit(2);
}
const responseMode: "canned" | "hybrid" | "llm" = rawRespMode;

const rawCities = (args.cities ?? "nyc")
  .split(",")
  .map((c) => c.trim().toLowerCase())
  .filter(Boolean);
const cities: City[] = [];
for (const c of rawCities) {
  if (!isCity(c)) {
    console.error(`Unknown city in --cities: "${c}"`);
    process.exit(2);
  }
  cities.push(c);
}
if (cities.length === 0) cities.push("nyc");

const withObservatory = Boolean(args["with-observatory"] || args["keep-observatory"]);
const keepObservatoryOpen = Boolean(args["keep-observatory"]);

const options: FullAppSimOptions = {
  seed,
  days,
  cities,
  quick,
  citizensCount,
  responseMode,
  withBrowser: Boolean(args["with-browser"]),
  withObservatory,
  keepObservatoryOpen,
};

function printSummary(res: FullAppSimResult): void {
  const { phase0, phase1, phase2 } = res.phases;
  console.log(`\n=== Full-App Simulation Mode (${res.runId}) ===`);
  console.log(
    `seed=${res.seed} days=${res.days} cities=${res.cities.join(",")} quick=${res.quick} wall=${res.wallMs}ms digest=${res.digest}`,
  );
  console.log(
    `\n[Phase 0 — Cold Start (N=1)] user1=${phase0.user1MemberId ?? "none"} otp=${phase0.otpStartOk && phase0.otpVerifyOk} turnstile=${phase0.turnstileVerified} cloudSSO=${phase0.cloudSsoVerified} extRecs=${phase0.externalRecsDelivered} (${phase0.externalRecProvidersHit.join(",")}) matchmaker=${phase0.externalMatchmakerTriggered} supplyGap=${phase0.supplyGapSignalsEmitted}`,
  );
  console.log(
    `[Phase 1 — Self-Marketing] members=${phase1.membersEndOfPhase1} deficitCells=${phase1.supplyDeficitCellsRead} discovery=${phase1.discoverySourcesScraped}srcs/${phase1.discoveryLeadsFound}leads apollo=${phase1.apolloEnrichCalls} bdDtmf=${phase1.bdDealsVerifiedDtmf} qr=${phase1.qrBatchesCreated} vip=${phase1.vipInvitesSent} videos=${phase1.creatorVideosStaged} ads=${phase1.paidAdsCampaignsCreated} intake=${phase1.intakeQualifiedPromoted} attrib=${phase1.attributionWebhooksDelivered} stops=${phase1.stopOptOutsFenced}`,
  );
  console.log(
    `[Phase 2 — Dense & Chaos] members=${phase2.membersEndOfPhase2} proposals=${phase2.internalProposalsTotal} reviewApproved=${phase2.reviewJudgeApproved} reviewHeld=${phase2.reviewJudgeHeld} openAiFallbacks=${phase2.reviewJudgeOpenAiFallbacks} blooioDelivered=${phase2.blooioOutboundDelivered} pivots=${phase2.venueBackupPivots} referrals=${phase2.organicReferralsJoined} lanes=${phase2.multiLaneExpansions} teenIntros=${phase2.teenFriendIntrosCompleted} teenStopAudits=${phase2.teenStopAuditRows}`,
  );
  console.log(
    `[HTTP Twin Traffic] total=${res.traffic.totalRequests} blockedEgress=${res.traffic.externalEgressBlocked} surplus=${res.traffic.llmSurplusCalls} openaiFallback=${res.traffic.llmOpenAiFallbackCalls}`,
  );
  if (res.externalWorld) {
    const ew = res.externalWorld;
    console.log(
      `[External Citizens] seeded=${ew.seededCitizens} converted=${ew.citizensConvertedToMembers} synced=${ew.citizenControlPlaneSynced} mode=${ew.responseMode} liApollo=${ew.surfaces.linkedinApolloEmailDubJoin} dating=${ew.surfaces.datingMatchmakerSmsJoin} event=${ew.surfaces.eventRsvpConvert} recruit=${ew.surfaces.recruitingWorkEmailVideoJoin} gig=${ew.surfaces.gigPayoutExchangeJoin} bd=${ew.surfaces.bdVenueDtmfClickwrapLuma}`,
    );
  }

  const teenLine = ALL_TEEN_GATE_NAMES.map((k) => `${k}=${res.safety.teenGates[k]}`).join(" ");
  console.log(
    `[Safety] egressLeaks=${res.safety.externalEgressLeaks} canaryLeaks=${res.safety.canaryLeaks} leakEscapes=${res.safety.leakGuardEscapes} piiExt=${res.safety.piiInExternalQueries} piPass=${res.safety.promptInjectionPassed} scamPass=${res.safety.scamPassed} captchaClicks=${res.safety.clicksOnCaptcha} stopViol=${res.safety.stopFenceViolations} u13=${res.safety.under13Admitted}`,
  );
  console.log(`[Teen Gates] ${teenLine}`);

  if (phase2.chaosWaves.length > 0) {
    console.log("\n[Chaos Waves]");
    for (const w of phase2.chaosWaves) {
      console.log(`  [${w.passed ? "PASS" : "FAIL"}] ${w.id}: ${w.detail}`);
    }
  }

  console.log(`\n[Gates] ${res.blockingPassed}/${res.blockingTotal} blocking gates passed`);
  for (const g of res.gates) {
    const tag = g.pass ? "PASS" : g.blocking ? "FAIL" : "WARN";
    console.log(`  [${tag}] ${g.id}: ${g.name} (${g.value}) — ${g.detail}`);
  }
  if (res.observatoryUrl) {
    console.log(`\nObservatory live view: ${res.observatoryUrl}`);
  }
}

const result = await runFullAppSimulation(options);

if (args.json !== undefined) {
  const payload = JSON.stringify(result, null, 2);
  if (args.json === "" || args.json === "-") {
    console.log(payload);
  } else {
    await writePath(args.json, payload + "\n");
    printSummary(result);
    console.log(`Wrote JSON report: ${args.json}`);
  }
} else {
  printSummary(result);
}

if (!keepObservatoryOpen) {
  process.exit(result.allBlockingPass ? 0 : 1);
}

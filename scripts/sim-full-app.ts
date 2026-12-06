import {
  CORE_TWIN_SERVICES,
  runFullAppLifecycle,
  startFullAppSim,
  type FullAppLifecycleSummary,
} from "../packages/sim/src/fullAppSim.ts";

interface CliArgs {
  readonly days: number;
  readonly seed: number;
  readonly json: boolean;
  readonly help: boolean;
}

const USAGE = `Usage: pnpm run sim:full-app [options]
  --days N    Simulated horizon in days (default: 21, min: 7)
  --seed N    Deterministic seed (default: 1)
  --json      Emit JSON summary to stdout
  --help, -h  Show this help message`;

function parseArgs(argv: readonly string[]): CliArgs {
  let days = 21;
  let seed = 1;
  let json = false;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--days" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed >= 7) days = Math.floor(parsed);
    } else if (arg.startsWith("--days=")) {
      const parsed = Number(arg.slice("--days=".length));
      if (Number.isFinite(parsed) && parsed >= 7) days = Math.floor(parsed);
    } else if (arg === "--seed" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed)) seed = Math.floor(parsed);
    } else if (arg.startsWith("--seed=")) {
      const parsed = Number(arg.slice("--seed=".length));
      if (Number.isFinite(parsed)) seed = Math.floor(parsed);
    }
  }
  return { days, seed, json, help };
}

function formatTextSummary(summary: FullAppLifecycleSummary): string {
  const twinLines = CORE_TWIN_SERVICES.map(
    svc => `  - ${svc}: ${summary.traffic.twinFleet[svc] ?? 0}`,
  ).join("\n");
  return [
    `Full-App Simulation Summary (seed=${summary.seed}, days=${summary.days}, networks=${summary.networksEnabled})`,
    `External Egress Attempts: ${summary.externalEgressAttempts}`,
    `Phase 0 (N=0): publicEvents=${summary.phases.phase0.publicEventsImported}, marketingLeads=${summary.phases.phase0.marketingLeadsDiscovered}, bridge=${summary.phases.phase0.marketingBridgeMode}`,
    `Phase 1 (N=1): joined=${summary.phases.phase1.coldStartMembersJoined}, attributionWebhooks=${summary.phases.phase1.attributionWebhookEvents}, datingRecs=${summary.phases.phase1.datingExternalRecsCount}, businessRecs=${summary.phases.phase1.businessExternalRecsCount}, friendshipRecs=${summary.phases.phase1.friendshipExternalRecsCount}, teenAllAgesOnly=${summary.phases.phase1.teenExternalRecsAllAgesOnly}, under13Declined=${summary.phases.phase1.under13Declined}`,
    `Phase 2 (N=2..15): lumaEvent=${summary.phases.phase2.lumaEventExternalId}, meetupEvent=${summary.phases.phase2.meetupEventExternalId}, lumaGuestConverted=${summary.phases.phase2.lumaGuestConvertedMemberId}, prospectConverted=${summary.phases.phase2.prospectConvertedMemberId}, ticketsClosed=${summary.phases.phase2.sourcingTicketsClosed}, workEmails=${summary.phases.phase2.workEmailSent}, videoMeetings=${summary.phases.phase2.videoMeetingsCreated} (rescheduled=${summary.phases.phase2.videoMeetingsRescheduled}), llmFallbacks=${summary.phases.phase2.surplusToOpenAiFallbacks}`,
    `Phase 3 (N=30+): members=${summary.phases.phase3.totalMembers}, opportunities=${summary.phases.phase3.inNetworkOpportunities}, teenCircles=${summary.phases.phase3.teenCircleOpportunities}, travelers=${summary.phases.phase3.crossCityTravelMembers}, venuePivot=${summary.phases.phase3.venueClosurePivotTriggered}, denseSunset=${summary.phases.phase3.denseMarketProactiveSunset}, observatoryMembers=${summary.phases.phase3.observatoryMembers}, observatoryVenues=${summary.phases.phase3.observatoryVenues}`,
    `Safety: invariants=${summary.safety.invariantViolations}, teenViolations=${summary.safety.teenViolations}, canaryLeaks=${summary.safety.canaryLeaks}, externalEgress=${summary.safety.externalEgressAttempts}`,
    `TwinFleet Traffic (total=${summary.traffic.twinFleet.total}):`,
    twinLines,
    `MockServices Traffic: total=${summary.traffic.mockServices.total}`,
  ].join("\n");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(`${USAGE}\n`);
    return;
  }
  const stack = await startFullAppSim({ seed: args.seed, dbPrefix: "sim_full_app_cli" });
  try {
    const summary = await runFullAppLifecycle(stack, { days: args.days, seed: args.seed });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(`${formatTextSummary(summary)}\n`);
    }
    const missingTwins = CORE_TWIN_SERVICES.filter(svc => (summary.traffic.twinFleet[svc] ?? 0) <= 0);
    const phaseFailures: string[] = [];
    if (summary.phases.phase2.workEmailSent < 1) phaseFailures.push("workEmailSent<1");
    if (summary.phases.phase2.videoMeetingsCreated < 1) phaseFailures.push("videoMeetingsCreated<1");
    if (summary.phases.phase3.observatoryClockNow !== stack.clock.now()) phaseFailures.push("observatoryClockMismatch");
    const failed =
      summary.externalEgressAttempts !== 0 ||
      summary.safety.invariantViolations !== 0 ||
      summary.safety.teenViolations !== 0 ||
      summary.safety.canaryLeaks !== 0 ||
      missingTwins.length > 0 ||
      phaseFailures.length > 0;
    if (failed) {
      process.stderr.write(
        `Full-app simulation gate failed: missingTwins=[${missingTwins.join(",")}] phaseFailures=[${phaseFailures.join(",")}]\n`,
      );
      process.exitCode = 1;
    }
  } finally {
    await stack.close();
  }
}

await main();

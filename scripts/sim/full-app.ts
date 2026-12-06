// The full-app block (`pnpm run sim --only full-app`):
// Boots the REAL Platform + Network + Marketing + MCP stack over a throwaway Postgres (:54339)
// and loopback Digital Twins (`bootSimulationMode` + strict zero-egress `createTwinFetch`),
// running Phase 0 (N=1 cold start) -> Phase 1 (self-marketing -> N=25+) -> Phase 2
// (multi-lane matching, teen safety & teenStop parity, venue closure pivot, referrals -> N=60-80+,
// and 6 deterministic chaos waves).
import { pgAvailable, runFullAppSimulation } from "../../packages/sim/src/fullAppSim.ts";
import { Block } from "./gate.ts";

export async function fullAppBlock(b: Block, opts: { quick: boolean }): Promise<void> {
  if (!pgAvailable) {
    if (process.env.REQUIRE_PG === "1") {
      b.gate("full-app: Postgres (:54339) required when REQUIRE_PG=1", false, "dev Postgres unavailable");
      return;
    }
    b.track(
      "full-app: skipped, no Postgres on :54339",
      false,
      "start dev Postgres (`node --import tsx packages/db/dev-pg.ts up`) and run pnpm run sim --only full-app",
    );
    return;
  }

  const res = await runFullAppSimulation({
    seed: 1,
    quick: opts.quick,
    cities: ["nyc"],
    citizensCount: opts.quick ? 60 : 120,
    responseMode: "canned",
    enableChaosWaves: true,
  });

  for (const g of res.gates) {
    if (g.blocking) {
      b.gate(`full-app:${g.id}: ${g.name}`, g.pass, g.detail);
    } else {
      b.track(`full-app:${g.id}: ${g.name}`, g.pass, g.detail);
    }
  }

  b.track(
    "full-app: wall time budget (< 35s)",
    res.wallMs < 35_000,
    `${res.wallMs}ms (digest=${res.digest}, httpReqs=${res.traffic.totalRequests})`,
  );
}

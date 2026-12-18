import { test } from "vitest";
import { LAUNCH_CITIES } from "@thenetwork/core";
import { pgAvailable } from "../../platform/test/pg.ts";
import { earlierScenarios, verifyCityCatalog, verifySignedProbe } from "./probe-offered-slots-fixture.ts";

// spec/probeReply.md, "A model reading cannot replace a definite or qualified answer"
test.skipIf(!pgAvailable).each(earlierScenarios)("a signed probe books only accepted offered times when $scene", verifySignedProbe, 60_000);

test.skipIf(!pgAvailable).each(LAUNCH_CITIES)("signed Friendship venue ranks the local %s catalog", city => verifyCityCatalog(city, "accepted"), 60_000);

if (process.env.LIVE_TEST_SIGNED_VENUE_RERANK === "1") {
  for (const city of LAUNCH_CITIES) {
    test.skipIf(!pgAvailable)(`live provider ranks the local ${city} catalog`, () => verifyCityCatalog(city, "live"), 60_000);
  }
}

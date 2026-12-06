import { test } from "vitest";
import { pgAvailable } from "../../platform/test/pg.ts";
import { laterScenarios, verifySignedProbe } from "./probe-offered-slots-fixture.ts";

// spec/probeReply.md, "A model reading cannot replace a definite or qualified answer"
test.skipIf(!pgAvailable).each(laterScenarios)("a signed probe books only accepted offered times when $scene", verifySignedProbe, 60_000);

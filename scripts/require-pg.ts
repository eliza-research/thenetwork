// CI requires the local Postgres binaries so database tests cannot silently skip.
import { pgAvailable } from "../packages/db/test/pg.ts";

if (import.meta.main) {
  if (process.env.REQUIRE_PG !== "1") {
    console.log("REQUIRE_PG is not 1: nothing to check");
  } else if (!pgAvailable) {
    console.error("Postgres unavailable (pgAvailable is false) with REQUIRE_PG=1");
    process.exitCode = 1;
  } else {
    console.log("Postgres available to test helpers");
  }
}

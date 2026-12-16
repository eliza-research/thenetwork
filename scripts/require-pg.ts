// CI guard for REQUIRE_PG=1 (audit sites-infra-5): every Postgres test helper must see a Postgres,
// so no Postgres suite can skip silently. Exits 1 when one cannot.
//   REQUIRE_PG=1 node --import tsx --env-file-if-exists=.env scripts/require-pg.ts
import { existsSync } from "node:fs";
import { findExecutable } from "../packages/core/src/runtime/process.ts";

const HELPERS = ["../apps/observatory/test/pg.ts", "../packages/platform/test/pg.ts"];
const NETWORK_SUITES = "packages/network/test suites";

/**
 * Whether the network suites can see a Postgres: they decide locally (Homebrew or PATH) and
 * do not honor PG_BIN_DIR, unlike the helpers above.
 */
export function networkSuitesSeePg(
  exists: (path: string) => boolean = existsSync,
  find: (name: string) => string | null = findExecutable,
): boolean {
  return (
    ["16", "17", "18"].some(v => exists(`/opt/homebrew/opt/postgresql@${v}/bin/pg_ctl`)) ||
    find("pg_ctl") !== null
  );
}

export async function missingPg(
  helpers = HELPERS,
  networkVisible = networkSuitesSeePg(),
): Promise<string[]> {
  const missing: string[] = [];
  for (const h of helpers) {
    const m = (await import(h)) as { pgAvailable?: boolean };
    if (m.pgAvailable !== true) missing.push(h);
  }
  if (!networkVisible) missing.push(NETWORK_SUITES);
  return missing;
}

if (import.meta.main) {
  if (process.env.REQUIRE_PG !== "1") {
    console.log("REQUIRE_PG is not 1: nothing to check");
    process.exit(0);
  }
  const missing = await missingPg();
  for (const h of missing) console.error(`${h}: no Postgres (pgAvailable is false) with REQUIRE_PG=1`);
  if (missing.length) process.exit(1);
  console.log(`Postgres available to ${HELPERS.length} test helpers and the network suites`);
}

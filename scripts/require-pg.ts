// CI guard for REQUIRE_PG=1 (audit sites-infra-5): every Postgres test helper must see a Postgres,
// so no Postgres suite can skip silently. Exits 1 when one cannot.
//   REQUIRE_PG=1 node --import tsx --env-file-if-exists=.env scripts/require-pg.ts
const HELPERS = ["../apps/observatory/test/pg.ts", "../packages/platform/test/pg.ts"];

/** True when REQUIRE_PG asks for the guard. Only an explicit off spelling disables it:
 * a padded or differently-cased "true" must not silently skip the Postgres check. */
export function requirePgEnabled(value: string | undefined = process.env.REQUIRE_PG): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized !== undefined && normalized !== "" && normalized !== "0" && normalized !== "false" && normalized !== "no" && normalized !== "off";
}

export async function missingPg(helpers = HELPERS): Promise<string[]> {
  const missing: string[] = [];
  for (const h of helpers) {
    const m = (await import(h)) as { pgAvailable?: boolean };
    if (m.pgAvailable !== true) missing.push(h);
  }
  return missing;
}

if (import.meta.main) {
  if (!requirePgEnabled()) {
    console.log("REQUIRE_PG is not set: nothing to check");
    process.exit(0);
  }
  const missing = await missingPg();
  for (const h of missing) console.error(`${h}: no Postgres (pgAvailable is false) with REQUIRE_PG=1`);
  if (missing.length) process.exit(1);
  console.log(`Postgres available to ${HELPERS.length} test helpers`);
}

import { smoke } from "../../../apps/site/deploy/smoke.ts";
import { NETWORK_FRESH_PERSON_SITES } from "../../core/src/svc/network-delegation.ts";
import type { ProbeHandler } from "./probes.ts";
import { readStagingSiteMatrix } from "./safety.ts";
import type { EnvMap } from "./types.ts";

const freshPersonHosts = new Set(Object.values(NETWORK_FRESH_PERSON_SITES).map(origin => new URL(origin).hostname));

export function readOrdinaryStagingSites(env: EnvMap): ReturnType<typeof readStagingSiteMatrix> {
  const matrix = readStagingSiteMatrix(env);
  if (matrix.kind === "ready" && matrix.sites.some(site => freshPersonHosts.has(new URL(site.origin).hostname))) {
    return { kind: "blocked", reason: "Set STAGING_SITE_ORIGINS to the four ordinary staging sites." };
  }
  return matrix;
}

export const stagedSiteSmoke: ProbeHandler = async ({ env }) => {
  const matrix = readOrdinaryStagingSites(env);
  if (matrix.kind === "blocked") return { status: "blocked", summary: matrix.reason };

  const sites = await Promise.all(matrix.sites.map(async ({ app, origin }) => ({
    app,
    origin,
    checks: await smoke(origin, app, { api: true, expectedAppDomain: new URL(origin).host }),
  })));
  const checkCount = sites.reduce((count, site) => count + site.checks.length, 0);
  const failures = sites.flatMap(({ app, checks }) => checks.filter(check => !check.ok).map(check => `${app}: ${check.name}`));
  return {
    status: failures.length ? "failed" : "passed",
    summary: failures.length
      ? `Staging site smoke failed ${failures.length}/${checkCount} checks: ${failures.join(", ")}`
      : `Staging site smoke passed ${checkCount} checks on all four sites.`,
    needsScriptReview: failures.length > 0,
    details: { sites },
  };
};

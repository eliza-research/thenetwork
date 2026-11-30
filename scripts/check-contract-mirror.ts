import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { pinProblems, prepared } from "@thenetwork/eliza-harness";
import { RELAY_PATH, SET_STATE_PATH, UPDATES_PATH } from "../packages/core/src/svc/contract.ts";
import {
  SVC_ID_HEADER,
  SVC_MIN_SECRET,
  SVC_SIG_HEADER,
  SVC_TS_HEADER,
} from "../packages/core/src/svc/svc-auth.ts";

const args = process.argv.slice(2);
const offline = args.includes("--offline");
const unknown = args.filter((arg) => arg !== "--offline");
if (unknown.length > 0) {
  process.stderr.write(`usage: pnpm run check:mirror [--offline]\nunknown arguments: ${unknown.join(" ")}\n`);
  process.exit(2);
}

const failures: string[] = [];

const problems = pinProblems({ offline });
for (const problem of problems) {
  failures.push(`pin: ${problem}`);
}

if (failures.length === 0) {
  const at = prepared();
  const vibePath = path.join(at.linkPath, "packages", "plugin-network", "src", "index.vibe");
  const vibeSource = readFileSync(vibePath, "utf8");

  for (const endpoint of [SET_STATE_PATH, RELAY_PATH, UPDATES_PATH]) {
    if (!vibeSource.includes(`"${endpoint}"`)) {
      failures.push(`contract path missing in ${vibePath}: ${endpoint}`);
    }
  }

  for (const header of [SVC_TS_HEADER, SVC_ID_HEADER, SVC_SIG_HEADER]) {
    if (!vibeSource.includes(`"${header}"`)) {
      failures.push(`signing header missing in ${vibePath}: ${header}`);
    }
  }

  const canonicalPattern = /POST\\n\$\{[^}]+\}\\n\$\{[^}]+\}\\n\$\{[^}]+\}\\n\$\{[^}]+\}/;
  if (!canonicalPattern.test(vibeSource)) {
    failures.push(`canonical signing string (POST\\npath\\nts\\nid\\ndigest) mismatch in ${vibePath}`);
  }
  if (!vibeSource.includes('"sha256"') || !vibeSource.includes("createHmac")) {
    failures.push(`SHA-256 / HMAC-SHA256 signing primitives missing in ${vibePath}`);
  }

  const routeMatch = vibeSource.match(/interface\s+NetworkRouteAuthority\s*\{([\s\S]*?)\}/);
  if (!routeMatch) {
    failures.push(`interface NetworkRouteAuthority missing in ${vibePath}`);
  } else {
    const body = routeMatch[1] ?? "";
    const expectedFields: ReadonlyArray<[string, RegExp]> = [
      ["version: 1", /\bversion\s*:\s*1\b/],
      ["routeId: string", /\brouteId\s*:\s*string\b/],
      ["generation: string", /\bgeneration\s*:\s*string\b/],
      ["audience: string", /\baudience\s*:\s*string\b/],
      ["realmId: string", /\brealmId\s*:\s*string\b/],
    ];
    for (const [label, pattern] of expectedFields) {
      if (!pattern.test(body)) {
        failures.push(`NetworkRouteAuthority field missing in ${vibePath}: ${label}`);
      }
    }
  }

  const secretLengthPattern = new RegExp(`(?:<|>=)\\s*${SVC_MIN_SECRET}\\b`);
  if (!secretLengthPattern.test(vibeSource)) {
    failures.push(`minimum secret length ${SVC_MIN_SECRET} check missing in ${vibePath}`);
  }

  try {
    const mod = (await import("@elizaos/plugin-network")) as Record<string, unknown>;
    for (const name of ["createNetworkEdgePlugin", "postNetwork", "NetworkUnavailable"] as const) {
      if (typeof mod[name] !== "function") {
        failures.push(`@elizaos/plugin-network export "${name}" is not a function (got ${typeof mod[name]})`);
      }
    }
    const datesUrl = pathToFileURL(
      path.join(at.linkPath, "packages", "plugin-network", "dist", "src", "dates.js"),
    ).href;
    const datesMod = (await import(datesUrl)) as Record<string, unknown>;
    for (const name of ["statedNetworkWindow", "isoEpochDay"] as const) {
      if (typeof datesMod[name] !== "function") {
        failures.push(`@elizaos/plugin-network dates export "${name}" is not a function (got ${typeof datesMod[name]})`);
      }
    }
  } catch (error) {
    failures.push(
      `failed to import compiled @elizaos/plugin-network: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write(`FAIL  ${failure}\n`);
  }
  process.exit(1);
}

const at = prepared();
process.stdout.write(
  `OK    Eliza v4 (${at.commit.slice(0, 12)}) pin, wire contract parity, and @elizaos/plugin-network exports verified.\n`,
);

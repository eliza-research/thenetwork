#!/usr/bin/env -S node --import=tsx
import { parseArgs } from "node:util";
import { bootEmulateStack } from "./lib/emulate-stack.ts";

const { values } = parseArgs({
  options: {
    seed: { type: "string", default: process.env.MOCK_SERVICES_SEED ?? "1" },
    "mock-port": { type: "string", default: process.env.MOCK_SERVICES_PORT ?? "4999" },
    "api-port": { type: "string", default: process.env.PLATFORM_API_PORT ?? "8790" },
    "staff-port": { type: "string", default: process.env.NETWORK_SERVICE_PORT ?? "4848" },
    "marketing-port": { type: "string", default: process.env.MARKETING_PORT ?? "4949" },
    "observatory-port": { type: "string", default: process.env.OBSERVATORY_PORT ?? "4747" },
    "no-sites": { type: "boolean", default: false },
    "no-marketing": { type: "boolean", default: false },
    "no-observatory": { type: "boolean", default: false },
    verbose: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
  allowPositionals: false,
});

if (values.help) {
  console.log([
    "Usage: pnpm run dev:emulate [options]",
    "  --seed N               Deterministic world seed (default: 1)",
    "  --mock-port N          Shared MockServicesServer port (default: 4999)",
    "  --api-port N           Platform public API / MCP port (default: 8790)",
    "  --staff-port N         Network Service staff API port (default: 4848)",
    "  --marketing-port N     Marketing Engine port (default: 4949)",
    "  --observatory-port N   Observatory port (default: 4747)",
    "  --no-sites             Skip the four public app sites",
    "  --no-marketing         Skip the Marketing Engine",
    "  --no-observatory       Skip the Observatory",
    "  --verbose              Log every HTTP request",
  ].join("\n"));
  process.exit(0);
}

const seed = Number.parseInt(values.seed ?? "1", 10);
const stack = await bootEmulateStack({
  ephemeral: false,
  seed: Number.isFinite(seed) ? seed : 1,
  mockPort: Number(values["mock-port"] ?? 4999),
  apiPort: Number(values["api-port"] ?? 8790),
  staffPort: Number(values["staff-port"] ?? 4848),
  marketingPort: Number(values["marketing-port"] ?? 4949),
  observatoryPort: Number(values["observatory-port"] ?? 4747),
  withSites: !values["no-sites"],
  withMarketing: !values["no-marketing"],
  withObservatory: !values["no-observatory"],
  verbose: Boolean(values.verbose),
});

const siteLines = Object.values(stack.sites).map(
  (s) => `  ${s.domain.padEnd(13)} ${s.origin}   MCP: ${s.origin}/mcp`,
);

console.log(
  [
    "",
    "dev:emulate is up (zero external egress, zero live API keys)",
    `  mock services ${stack.mockUrl}  (citizens: /__control/citizens, health: /_mock/health)`,
    `  platform API  ${stack.apiUrl}  (/api/*, /webhooks/*, /mcp, /oauth/*, /healthz)`,
    `  staff API     ${stack.staffUrl}  (Authorization: Bearer ${stack.tokens.admin})`,
    ...(stack.marketingUrl ? [`  marketing     ${stack.marketingUrl}/#token=${encodeURIComponent(stack.tokens.marketing)}`] : []),
    ...(stack.observatoryOpenUrl ? [`  observatory   ${stack.observatoryOpenUrl}`] : []),
    ...siteLines,
    "",
  ].join("\n"),
);

let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await stack.stop();
  process.exit(0);
};

process.on("SIGINT", () => void stop());
process.on("SIGTERM", () => void stop());

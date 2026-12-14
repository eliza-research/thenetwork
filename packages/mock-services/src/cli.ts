#!/usr/bin/env -S node --import=tsx
import { parseArgs } from "node:util";
import { getLayer2State } from "./seeds/index.ts";
import { getCitizensRegistry } from "./services/citizens.ts";
import { bootSimulationMode } from "./sim-mode.ts";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: process.env.MOCK_SERVICES_PORT ?? "4900" },
    host: { type: "string", default: process.env.MOCK_SERVICES_HOST ?? "127.0.0.1" },
    seed: { type: "string", default: process.env.MOCK_SERVICES_SEED ?? "1" },
    "s3-dir": { type: "string" },
  },
});

const whole = (raw: string, name: string) => {
  if (!/^\d+$/.test(raw.trim())) throw new Error(`--${name} must be a whole number, got ${raw}`);
  return Number(raw);
};
const port = whole(values.port ?? "4900", "port");
if (port > 65535) throw new Error(`--port must be at most 65535, got ${port}`);
const seed = whole(values.seed ?? "1", "seed");
const hostname = values.host ?? "127.0.0.1";

const sim = await bootSimulationMode({
  hostname,
  port: Number.isFinite(port) ? port : 4900,
  seed: Number.isFinite(seed) ? seed : 1,
  s3Dir: values["s3-dir"],
  rootListeners: true,
  installGlobalFetch: false,
});

const defaultState = sim.mock.registry.session("default");
getLayer2State(defaultState);
const citizensReg = getCitizensRegistry(defaultState);

console.log(
  `[mock-services] listening on ${sim.mock.url} (seed=${seed}, citizens=${citizensReg.citizens.size}, r2=${sim.r2Endpoint}, cloud=${sim.cloudOrigin}, control plane: ${sim.mock.url}/_mock/health)`,
);

const shutdown = async () => {
  await sim.stop(true);
  process.exit(0);
};

process.on("SIGINT", () => {
  void shutdown();
});
process.on("SIGTERM", () => {
  void shutdown();
});

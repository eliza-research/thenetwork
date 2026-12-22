import { join } from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { nodeJourney } from "./nodeJourney.ts";

const root = join(import.meta.dirname, "..", "..", "..");
let previous: string | undefined;

beforeEach(() => {
  previous = process.env.THENETWORK_VIBESTACK_REPO;
  process.env.THENETWORK_VIBESTACK_REPO = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.THENETWORK_VIBESTACK_REPO;
  else process.env.THENETWORK_VIBESTACK_REPO = previous;
});

test("reset after dispose starts a fresh worker", async () => {
  const journey = nodeJourney<{ readonly type: string }, string, string>("echoJourneyWorker.ts");
  await journey.reset();
  expect(await journey.observe("k")).toBe("alive");
  await journey[Symbol.asyncDispose]();
  await journey.reset();
  expect(await journey.observe("k")).toBe("alive");
  await journey[Symbol.asyncDispose]();
});

test("reset after a worker crash starts a fresh worker", async () => {
  const journey = nodeJourney<{ readonly type: string }, string, string>("echoJourneyWorker.ts");
  await journey.reset();
  await expect(journey.dispatch("k", { type: "crash" })).rejects.toThrow(/closed before it replied/);
  await journey.reset();
  expect(await journey.observe("k")).toBe("alive");
  await journey[Symbol.asyncDispose]();
});

import { describe, expect, test } from "vitest";
import { EngineRunDue, preparedEngine } from "../src/tick-engine.ts";

const input = { members: [] } as never;
const config = {} as never;
const result = { proposals: [], asks: [], runLog: { emptyStates: [], exposureDebt: {} } } as never;

describe("preparedEngine deps", () => {
  test("a result prepared under other deps is due again, not reused", async () => {
    const deps = { pack: { id: "a" } } as never;
    const step = preparedEngine({ request: { key: "k", input, config, deps }, result });
    await expect(step({ key: "k", input, config, deps: { pack: { id: "b" } } as never })).rejects.toBeInstanceOf(EngineRunDue);
  });
  test("the same deps still reuse the prepared result", async () => {
    const deps = { pack: { id: "a" } } as never;
    const step = preparedEngine({ request: { key: "k", input, config, deps }, result });
    await expect(step({ key: "k", input, config, deps })).resolves.toMatchObject({ proposals: [] });
  });
});

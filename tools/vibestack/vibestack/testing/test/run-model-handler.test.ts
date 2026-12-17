import { describe, expect, it } from "@effect/vitest";
import type { Oracle } from "../../conformance.ts";
import { runModel, type ModelAdapter } from "../mbt.ts";

type State = { opens: number };
type Event = { type: "open" } | { type: "toString" };

const oracle: Oracle<State, Event> = {
  initial: { opens: 0 },
  enabled: () => true,
  step: (state) => state,
  parseState: (raw) => (raw !== null && typeof raw === "object" && "opens" in raw ? (raw as State) : undefined),
  parseEvent: (raw) =>
    raw !== null && typeof raw === "object" && "type" in raw && (raw.type === "open" || raw.type === "toString")
      ? (raw as Event)
      : undefined,
};

describe("runModel", () => {
  it("reports no handler for an event type named like an Object.prototype member", async () => {
    const adapter: ModelAdapter<State, Event, undefined, Record<string, never>> = {
      setup: () => ({}),
      events: { open: () => {} } as never,
      assertState: () => {},
    };
    await expect(runModel(oracle, adapter, { events: [{ type: "toString" }] })).rejects.toThrow(
      'No handler registered for event type "toString"',
    );
  });
});

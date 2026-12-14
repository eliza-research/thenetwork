import { describe, expect, test } from "vitest";
import { keywordEvent } from "../src/consent.ts";

describe("plat-keyword-event-blank-e164", () => {
  test("plat-keyword-event-blank-e164", () => {
    const app = { id: "ntwrk", brand: { stop: "stopped", start: "started", help: "help" } }; expect(() => keywordEvent("stop", "  ", app as never, 10)).toThrow(); expect(() => keywordEvent("stop", "+12125550101", app as never, Number.NaN)).toThrow();
    const app2 = { id: "ntwrk", brand: { stop: "stopped", start: "started", help: "help" } }; expect(keywordEvent("stop", "+12125550101", app2 as never, 10).event?.state).toBe("opted_out");
  });
});

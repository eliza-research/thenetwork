import { describe, expect, it } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("eventAsk boolean spelling", () => {
  it("reads a string boolean instead of discarding the whole reply", () => {
    expect(validateUnderstood({ eventAsk: "true" }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: " True " }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: "false" }).eventAsk).toBeUndefined();
    expect(validateUnderstood({ eventAsk: true }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: false }).eventAsk).toBeUndefined();
    expect(validateUnderstood({ eventAsk: null }).eventAsk).toBeUndefined();
    expect(() => validateUnderstood({ eventAsk: "yes" })).toThrow("bad_event_ask");
    expect(() => validateUnderstood({ eventAsk: 1 })).toThrow("bad_event_ask");
  });
});

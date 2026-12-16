import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-event-ask-snake", () => {
  test("net-extract-event-ask-snake", () => {
    expect(validateUnderstood({ event_ask: true }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: true }).eventAsk).toBe(true);
    expect(() => validateUnderstood({ eventAsk: true, event_ask: false })).toThrow("bad_event_ask");
    expect(() => validateUnderstood({ eventAsk: false, event_ask: true })).toThrow("bad_event_ask");
    expect(validateUnderstood({ eventAsk: true, event_ask: true }).eventAsk).toBe(true);
  });
});

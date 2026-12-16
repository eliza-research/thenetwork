import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-event-ask-snake", () => {
  test("net-extract-event-ask-snake", () => {
    expect(validateUnderstood({ event_ask: true }).eventAsk).toBe(true);
    expect(validateUnderstood({ eventAsk: true }).eventAsk).toBe(true);
  });
});

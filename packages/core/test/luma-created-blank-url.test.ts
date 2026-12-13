import { describe, expect, test } from "vitest";
import { parseLumaCreatedEvent } from "../src/externalEvents.ts";
describe("parseLumaCreatedEvent blank url", () => {
  test("blank top-level url falls back to nested, padded url trims", () => {
    expect(parseLumaCreatedEvent({ id: "e1", url: "  ", event: { url: " https://lu.ma/x " } })).toEqual({ id: "e1", url: "https://lu.ma/x" });
    expect(parseLumaCreatedEvent({ id: "e1", url: "  ", event: { url: " " } })).toEqual({ id: "e1" });
  });
});

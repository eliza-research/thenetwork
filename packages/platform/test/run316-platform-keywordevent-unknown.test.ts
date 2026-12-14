import { describe, expect, test } from "vitest";
import { keywordEvent, lastEvents } from "../src/consent.ts";

describe("platform-keywordevent-unknown", () => {
  test("platform-keywordevent-unknown", () => {
    const app = { id: "slop", brand: { stop: "s", start: "s", help: "h" } } as never;
    expect(() => keywordEvent("pause" as never, "+12125550101", app, 1)).toThrow();
  });
});

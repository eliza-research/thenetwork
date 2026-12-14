import { describe, expect, test } from "vitest";
import { temporaryPresenceWindow } from "../src/travel-presence.ts";

describe("core-travel-presence-negative", () => {
  test("core-travel-presence-negative", () => {
    expect(temporaryPresenceWindow({ type: "temporary", from: -100, to: -50 } as never)).toBeUndefined();
    expect(temporaryPresenceWindow({ type: "temporary", from: 100, to: 200 } as never)).toEqual({ from: 100, to: 200 });
  });
});

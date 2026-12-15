import { describe, expect, test } from "vitest";
import { temporaryPresenceWindow } from "../src/travel-presence.ts";

describe("core-travel-presence-null", () => {
  test("core-travel-presence-null", () => {
    { expect(temporaryPresenceWindow(null as never)).toBeUndefined(); expect(temporaryPresenceWindow(undefined as never)).toBeUndefined(); }
    { expect(temporaryPresenceWindow({ type: "temporary", from: 10, to: 20 } as never)).toEqual({ from: 10, to: 20 }); expect(temporaryPresenceWindow({ type: "home" } as never)).toBeUndefined(); }
  });
});

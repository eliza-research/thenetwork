import { describe, expect, test } from "vitest";
import { temporaryPresenceWindow } from "../src/travel-presence.ts";

describe("core-temporary-presence-missing", () => {
  test("core-temporary-presence-missing", () => {
    { expect(temporaryPresenceWindow(null as never)).toBeUndefined(); expect(temporaryPresenceWindow(undefined as never)).toBeUndefined(); }
    { expect(temporaryPresenceWindow({ type: "temporary", from: 0, to: 1000 } as never)).toEqual({ from: 0, to: 1000 }); expect(temporaryPresenceWindow({ type: "temporary", from: 1000, to: 0 } as never)).toBeUndefined(); }
  });
});

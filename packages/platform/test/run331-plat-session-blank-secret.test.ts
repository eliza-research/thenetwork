import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";

describe("plat-session-blank-secret", () => {
  test("plat-session-blank-secret", () => {
    expect(() => new SessionService({} as never, { secret: " ", phoneHash: (e: string) => e })).toThrow(RangeError);
    expect(new SessionService({} as never, { secret: "secret", phoneHash: (e: string) => e })).toBeInstanceOf(SessionService);
  });
});

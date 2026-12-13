import { describe, expect, test } from "vitest";
import { SessionService } from "../src/sessions.ts";

describe("web sessions blank secret", () => {
  test("construction refuses an empty or whitespace secret", () => {
    const store = {} as never;
    const phoneHash = (e164: string) => e164;
    expect(() => new SessionService(store, { secret: "", phoneHash })).toThrow(/non-blank secret/);
    expect(() => new SessionService(store, { secret: "  ", phoneHash })).toThrow(/non-blank secret/);
    expect(() => new SessionService(store, { secret: "synthetic-unit-secret", phoneHash })).not.toThrow();
  });
});

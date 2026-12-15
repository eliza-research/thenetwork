import { describe, expect, test } from "vitest";
import { lastEvents } from "../src/consent.ts";

describe("plat-last-events-corrupt-time", () => {
  test("plat-last-events-corrupt-time", () => {
    const good = { e164: "+12125550101", app: "slop", state: "opted_in", source: "join", at: 100 } as never;
    const corrupt = { e164: "+12125550101", app: "slop", state: "opted_out", source: "keyword:stop", at: Number.NaN } as never;
    expect(lastEvents([good, corrupt], "+12125550101", "slop").app).toBe(good);
    expect(lastEvents([good], "  ", "slop")).toEqual({});
  });
});

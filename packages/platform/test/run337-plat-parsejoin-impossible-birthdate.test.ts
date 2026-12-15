import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-parsejoin-impossible-birthdate", () => {
  test("plat-parsejoin-impossible-birthdate", () => {
    const join = (birthdate: string) => ({ firstName: "Ada", birthdate, consent: { sms: true, wording: "Text me", version: "v1" } });
    expect(parseJoin(join("2000-02-31"))).toBeUndefined();
    expect(parseJoin(join("2000-02-29"))).toBeDefined();
    expect(parseJoin(join("0099-01-01"))).toBeDefined(); expect(parseJoin(join("0099-02-29"))).toBeUndefined();
  });
});

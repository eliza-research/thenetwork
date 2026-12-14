import { describe, expect, test } from "vitest";
import { parseJoin } from "../src/accounts.ts";

describe("plat-parse-join-duplicate-interests", () => {
  test("plat-parse-join-duplicate-interests", () => {
    const joined = parseJoin({ firstName: "Sam", age: 28, consent: { sms: true, version: "v1" }, interests: ["Chess", "chess", "Hiking", "Chess"] }); expect(joined?.interests).toEqual(["Chess", "Hiking"]);
    const joined2 = parseJoin({ firstName: "Sam", age: 28, consent: { sms: true, version: "v1" }, interests: ["Chess", "Hiking"] }); expect(joined2?.interests).toEqual(["Chess", "Hiking"]);
  });
});

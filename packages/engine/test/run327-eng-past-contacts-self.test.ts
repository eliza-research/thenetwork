import { describe, expect, test } from "vitest";
import { pastContacts } from "../src/relay.ts";

describe("eng-past-contacts-self", () => {
  test("eng-past-contacts-self", () => {
    expect(pastContacts([{ from: "m1", to: "m1", decision: "pass" } as never], "m1" as never)).toEqual([]);
    expect(pastContacts([{ from: "m1", to: "m2", decision: "pass" } as never], "m1" as never)).toEqual(["m2"]);
  });
});

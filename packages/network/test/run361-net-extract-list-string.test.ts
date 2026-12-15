import { describe, expect, test } from "vitest";
import { validateUnderstood } from "../src/extract.ts";

describe("net-extract-list-string", () => {
  test("net-extract-list-string", () => {
    expect(validateUnderstood({ consent: "yes", times: "morning" }, { options: [{ key: "morning" }] as never }).times).toEqual(["morning"]);
  });
});

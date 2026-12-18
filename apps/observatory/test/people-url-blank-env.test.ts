import { describe, expect, test } from "vitest";
import { peopleUrl } from "../src/people.ts";

describe("peopleUrl", () => {
  test("a blank platform URL does not shadow the fallback URLs", () => {
    expect(peopleUrl({ OBSERVATORY_PLATFORM_DATABASE_URL: "", NETWORK_DATABASE_URL: "postgres://net/db" }))
      .toBe("postgres://net/db");
    expect(peopleUrl({ OBSERVATORY_PLATFORM_DATABASE_URL: "  ", NETWORK_DATABASE_URL: "", DATABASE_URL: "postgres://db/db" }))
      .toBe("postgres://db/db");
    expect(peopleUrl({ OBSERVATORY_PLATFORM_DATABASE_URL: "", NETWORK_DATABASE_URL: " ", DATABASE_URL: "" }))
      .toBeUndefined();
  });

  test("the first set URL wins, without its padding", () => {
    expect(peopleUrl({ OBSERVATORY_PLATFORM_DATABASE_URL: " postgres://platform/db ", NETWORK_DATABASE_URL: "postgres://net/db" }))
      .toBe("postgres://platform/db");
    expect(peopleUrl({})).toBeUndefined();
  });
});

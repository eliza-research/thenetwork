import { describe, expect, test } from "vitest";
import { arr } from "../src/pg-store.ts";

describe("pg text array literal reading", () => {
  test("a quoted element keeps its comma, brace, and quote", () => {
    expect(arr('{"https://app.example/cb?a=1,b=2","profile:write"}')).toEqual([
      "https://app.example/cb?a=1,b=2",
      "profile:write",
    ]);
    expect(arr('{"a}b","c\\"d","e\\\\f"}')).toEqual(["a}b", 'c"d', "e\\f"]);
  });

  test("plain elements and array values keep reading as before", () => {
    expect(arr("{profile:read,profile:write}")).toEqual(["profile:read", "profile:write"]);
    expect(arr("{}")).toEqual([]);
    expect(arr(["profile:read"])).toEqual(["profile:read"]);
    expect(arr(null)).toEqual([]);
  });
});

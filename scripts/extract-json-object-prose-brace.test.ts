import { describe, expect, test } from "vitest";
import { extractJsonObject } from "./live-test/probes.ts";

describe("extractJsonObject after prose braces", () => {
  test("a placeholder brace before the object does not hide it", () => {
    expect(extractJsonObject('fill {name} then {"ok":true,"n":2}')).toEqual({ ok: true, n: 2 });
    expect(extractJsonObject('broken {nope} and {"ok":false}')).toEqual({ ok: false });
  });

  test("plain, nested and string-brace objects still read, and no object reads as none", () => {
    expect(extractJsonObject('{"a":{"b":1},"s":"} {"}')).toEqual({ a: { b: 1 }, s: "} {" });
    expect(extractJsonObject("no object here")).toBeUndefined();
    expect(extractJsonObject("{not json}")).toBeUndefined();
  });
});

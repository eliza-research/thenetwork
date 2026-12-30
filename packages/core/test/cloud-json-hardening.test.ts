import { describe, expect, test } from "vitest";
import { cloudJson, elizaAppTag, parseCloudJson } from "../src/svc/cloud.ts";

describe("svc/cloud hardening", () => {
  test("elizaAppTag rejects unknown and prototype-inherited app ids", () => {
    expect(elizaAppTag("friendship")).toMatch(/App$/);
    expect(() => elizaAppTag("unknown_app" as never)).toThrow(RangeError);
    expect(() => elizaAppTag("toString" as never)).toThrow(RangeError);
  });

  test("cloudJson rejects non-object/null/array payloads and non-finite numbers", () => {
    expect(() => cloudJson(null as never)).toThrow(RangeError);
    expect(() => cloudJson(undefined as never)).toThrow(RangeError);
    expect(() => cloudJson(["a"] as never)).toThrow(RangeError);
    expect(() => cloudJson({ app: "ntwrk", at: Number.NaN })).toThrow(RangeError);
    expect(() => cloudJson({ app: "ntwrk", at: Number.POSITIVE_INFINITY })).toThrow(RangeError);
    expect(JSON.parse(cloudJson({ app: "ntwrk", ok: true }))).toMatchObject({ ok: true });
  });

  test("parseCloudJson rejects non-string inputs and __proto__ keys while mapping known app ids", () => {
    expect(() => parseCloudJson(123 as never)).toThrow(TypeError);
    expect(() => parseCloudJson(null as never)).toThrow(TypeError);
    expect(() => parseCloudJson('{"__proto__":{"polluted":true},"app":"ntwrk"}')).toThrow(SyntaxError);
    const parsed = parseCloudJson(cloudJson({ app: "ntwrk", nested: { app: "friendship" } })) as {
      app: string;
      nested: { app: string };
    };
    expect(parsed).toEqual({ app: "ntwrk", nested: { app: "friendship" } });
  });
});

import { describe, expect, test } from "vitest";
import { parseFormBody } from "../src/http-helpers.ts";

describe("mock-parseform-proto-key", () => {
  test("mock-parseform-proto-key", () => {
    const body = await parseFormBody(new Request("http://x.test/", { method: "POST", body: "__proto__=polluted&a=1", headers: { "content-type": "application/x-www-form-urlencoded" } }));
    expect(body["__proto__"]).toBe("polluted");
    expect(body.a).toBe("1");
  });
});

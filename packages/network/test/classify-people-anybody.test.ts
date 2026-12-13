import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify people anybody", () => {
  test("anybody forms read as people requests like anyone forms", () => {
    expect(classify("anybody around this weekend?").kind).toBe("people_request");
    expect(classify("know anybody who climbs?").kind).toBe("people_request");
    expect(classify("anyone around this weekend?").kind).toBe("people_request");
  });
});

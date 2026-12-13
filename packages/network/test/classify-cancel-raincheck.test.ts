import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify raincheck cancel", () => {
  test("raincheck forms read as cancel", () => {
    expect(classify("sorry, need a raincheck").kind).toBe("cancel");
    expect(classify("can I take a rain check?").kind).toBe("cancel");
    expect(classify("see you Saturday").kind).not.toBe("cancel");
  });
});

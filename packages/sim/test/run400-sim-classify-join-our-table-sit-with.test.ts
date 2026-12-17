import { describe, expect, test } from "vitest";
import { classifyMessage } from "../src/agent/policy.ts";

describe("sim-classify-join-our-table-sit-with", () => {
  test("sim-classify-join-our-table-sit-with", () => {
    expect(classifyMessage("join our table Saturday?")).toBe("proposal"); expect(classifyMessage("sit with us saturday Saturday?")).toBe("proposal"); expect(classifyMessage("from Casey: join our table Saturday?")).toBe("relay");
    expect(classifyMessage("don't join our table")).toBe("info"); expect(classifyMessage("don't want to join our table")).toBe("info"); expect(classifyMessage("can't wait to sit with us saturday")).toBe("proposal"); expect(classifyMessage("won't ever sit with us saturday")).toBe("info"); expect(classifyMessage("can't really join our table")).toBe("info"); expect(classifyMessage("coffee is at noon")).toBe("info");
  });
});

import { describe, expect, test } from "vitest";
import { stateGroupOf } from "../web/store.ts";

describe("stateGroupOf case variants", () => {
  test("a lower-case, mixed-case or padded state keeps its group", () => {
    expect(stateGroupOf("completed")).toBe("met");
    expect(stateGroupOf("Expired")).toBe("closed");
    expect(stateGroupOf(" in_review ")).toBe("review");
    expect(stateGroupOf("proposed")).toBe("review");
  });

  test("the plain states and an unknown state keep their reading", () => {
    expect(stateGroupOf("COMPLETED")).toBe("met");
    expect(stateGroupOf("EXPIRED")).toBe("closed");
    expect(stateGroupOf("SCHEDULED")).toBe("open");
    expect(stateGroupOf("something_new")).toBe("open");
  });
});

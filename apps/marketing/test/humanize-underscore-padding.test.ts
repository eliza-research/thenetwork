import { describe, expect, test } from "vitest";
import { humanize } from "../web/format.ts";

describe("humanize underscore padding", () => {
  test("leading, trailing and doubled underscores collapse", () => {
    expect(humanize("_follow_up_")).toBe("Follow Up");
    expect(humanize("follow__up")).toBe("Follow Up");
    expect(humanize("follow_up")).toBe("Follow Up");
  });
});

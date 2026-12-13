import { describe, expect, it } from "vitest";
import { normalizeReplyText } from "../src/replies.ts";

describe("normalizeReplyText missing apostrophes", () => {
  it("restores haven/hasn/hadn/weren like can", () => {
    expect(normalizeReplyText("I havent decided")).toBe("i haven't decided");
    expect(normalizeReplyText("she hasnt replied")).toBe("she hasn't replied");
    expect(normalizeReplyText("we werent sure")).toBe("we weren't sure");
    expect(normalizeReplyText("cant make it")).toBe("can't make it");
  });
});

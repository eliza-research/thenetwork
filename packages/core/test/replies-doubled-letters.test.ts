import { describe, expect, test } from "vitest";
import { parseReply } from "../src/replies.ts";

describe("parseReply doubled final letters", () => {
  const yeses = ["yepp", "yupp", "yeahh", "suree", "yepp!", "yupp.", "yeahh, sounds good", "suree thing"];
  for (const text of yeses) {
    test(`"${text}" reads as a yes, like its single-letter form`, () => {
      expect(parseReply(text).answer).toBe("yes");
    });
  }
  const noes = ["nahh", "nopee", "nahh thanks", "nopee sorry", "nahh, can't"];
  for (const text of noes) {
    test(`"${text}" reads as a no, like its single-letter form`, () => {
      expect(parseReply(text).answer).toBe("no");
    });
  }
  test("single-letter and triple-letter forms are unchanged", () => {
    expect(parseReply("yep").answer).toBe("yes");
    expect(parseReply("sure thing").answer).toBe("yes");
    expect(parseReply("surely").answer).toBe("yes");
    expect(parseReply("yeppp").answer).toBe("yes");
    expect(parseReply("nah").answer).toBe("no");
    expect(parseReply("nope").answer).toBe("no");
  });
  test("doubled letters do not swallow other words", () => {
    expect(parseReply("yepper").answer).toBe("unsure");
    expect(parseReply("surelyy").answer).toBe("unsure");
    expect(parseReply("noper").answer).toBe("unsure");
    expect(parseReply("yeah no").answer).toBe("no");
    expect(parseReply("surely not").answer).toBe("no");
  });
});

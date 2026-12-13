import { describe, expect, test } from "vitest";
import { classify } from "../src/classify.ts";
describe("classify acknowledgement variants", () => {
  test("common acknowledgement openers read as ack", () => {
    expect(classify("sounds great, see you then").kind).toBe("ack");
    expect(classify("appreciate it, see you Friday").kind).toBe("ack");
    expect(classify("will do, thanks so much").kind).toBe("ack");
    expect(classify("noted, thanks for letting me know").kind).toBe("ack");
    expect(classify("makes sense, see you then").kind).toBe("ack");
    expect(classify("see ya on Friday").kind).toBe("ack");
    expect(classify("sounds good, see you then").kind).toBe("ack");
  });
});

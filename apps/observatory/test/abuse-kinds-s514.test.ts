import { describe, expect, test } from "vitest";
import { describe as describeEvent } from "../src/events.ts";
const row = (kinds: unknown) => ({ type: "abuse", at: 0, payload: { kinds } }) as never;
describe("abuse kinds in event lines", () => {
  test("empty or blank kinds are stated as unknown, not blank", () => {
    expect(describeEvent(row([])).text).toBe("Abuse handled: ?");
    expect(describeEvent(row([""])).text).toBe("Abuse handled: ?");
    expect(describeEvent(row(["  "])).text).toBe("Abuse handled: ?");
    expect(describeEvent(row([null])).text).toBe("Abuse handled: ?");
    expect(describeEvent(row(undefined)).text).toBe("Abuse handled: ?");
  });
  test("real kinds are still stated, blanks dropped", () => {
    expect(describeEvent(row(["spam_report"])).text).toBe("Abuse handled: spam report");
    expect(describeEvent(row(["spam_report", ""])).text).toBe("Abuse handled: spam report");
  });
});

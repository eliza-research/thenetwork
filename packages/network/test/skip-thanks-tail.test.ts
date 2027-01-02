import { describe, expect, it } from "vitest";
import { memberQuestion } from "../service/member-command.ts";

describe("a polite thanks after skipping", () => {
  it("still reads as skipping the service choice", () => {
    expect(memberQuestion("skip, thanks")?.kind).toBe("skip");
    expect(memberQuestion("pass, thank you")?.kind).toBe("skip");
    expect(memberQuestion("not interested, thanks")?.kind).toBe("skip");
    expect(memberQuestion("none of those, thanks")?.kind).toBe("skip");
  });

  it("keeps the bare and non-skip readings", () => {
    expect(memberQuestion("skip")?.kind).toBe("skip");
    expect(memberQuestion("no thanks")?.kind).toBe("skip");
    expect(memberQuestion("thanks")).toBeUndefined();
    expect(memberQuestion("skip thanks for the invite")).toBeUndefined();
  });
});

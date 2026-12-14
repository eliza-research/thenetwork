import { describe, expect, test } from "vitest";
import { firstOf } from "../src/packs/dating/generators.ts";

describe("eng-firstof-future-ask", () => {
  test("eng-firstof-future-ask", () => {
    const now = 100 * 86400000; const p = (id: string, lastAskAt?: number) => ({ id, history: { lastAskAt, yes: 0, no: 0, silent: 0 } }) as never;
    expect(firstOf(p("a", now + 86400000), p("b", now - 86400000), now)[0].id).toBe("b");
    expect(firstOf(p("a", now - 86400000), p("b"), now)[0].id).toBe("a");
  });
});

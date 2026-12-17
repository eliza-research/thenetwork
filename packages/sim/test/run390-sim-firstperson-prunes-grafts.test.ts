import { describe, expect, test } from "vitest";
import { firstPerson } from "../src/agent/policy.ts";

describe("sim-firstperson-prunes-grafts", () => {
  test("sim-firstperson-prunes-grafts", () => {
    expect(firstPerson("prunes on weekends")).toBe("prune on weekends"); expect(firstPerson("is calm and grafts daily")).toBe("I'm calm and graft daily"); expect(firstPerson("grafts the branch, prunes the hedge")).toBe("graft the branch, prune the hedge");
    expect(firstPerson("avoids crowds")).toBe("avoid crowds"); expect(firstPerson("sells prunes and grafts")).toBe("sells prunes and grafts"); expect(firstPerson("keeps two prunes")).toBe("keeps two prunes");
    expect(firstPerson("has prunes and grafts")).toBe("I have prunes and grafts"); expect(firstPerson("prunes are on sale")).toBe("prunes are on sale"); expect(firstPerson("grafts are on sale")).toBe("grafts are on sale");
  });
});

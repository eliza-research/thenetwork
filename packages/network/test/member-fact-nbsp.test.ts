import { describe, expect, test } from "vitest";
import { memberFactCommand } from "../service/member-fact-command.ts";

describe("member-fact non-breaking spaces", () => {
  test("a copied fact command whose spaces became non-breaking still reads", () => {
    expect(memberFactCommand("SHOW\u00a0MY\u00a0FACTS")).toEqual({ kind: "list", page: 1 });
    expect(memberFactCommand("SHOW MY FACTS\u202fPAGE 2")).toEqual({ kind: "list", page: 2 });
    expect(memberFactCommand("SHOW MY FACTS")).toEqual({ kind: "list", page: 1 });
  });
});

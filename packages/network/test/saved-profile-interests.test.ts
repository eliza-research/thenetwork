import { describe, expect, test } from "vitest";
import { savedProfileText } from "../service/profile-read.ts";

const app = { name: "Friendship" } as never;
const member = (interests: unknown) => ({ firstName: "Ada", profile: { interests } }) as never;

describe("savedProfileText interests", () => {
  test("blank and repeated stored interests are listed once, as the real interests they name", () => {
    const text = savedProfileText(app, member([" chess ", "", "  ", "Chess", "running", "running"]));
    expect(text).toContain("Interests: chess, running");
    expect(text).not.toContain("Interests: ,");
  });

  test("a profile whose stored interests are all blank has no interests line", () => {
    expect(savedProfileText(app, member(["", "   "]))).not.toContain("Interests:");
  });
});

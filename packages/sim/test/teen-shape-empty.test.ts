import { expect, it } from "vitest";
import { teenShape } from "../src/teen.ts";

it("an empty roster is not a teen lane shape", () => {
  const shape = { category: "social", generator: "plan", format: "small_group", roles: { a: "peer" } };
  expect(teenShape("friendship", [], shape).laneOk).toBe(false);
  expect(teenShape("friendship", ["a"], shape).laneOk).toBe(true);
});

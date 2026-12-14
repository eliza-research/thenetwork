import { expect, test } from "vitest";
import { Mini } from "./mini.ts";

// findByName is the non-counterpart fallback for "block X" / "report X".
// The counterpart path (resolveTarget) asks "Who do you mean?" when two
// counterparts share a name; the fallback must not silently pick the
// first of several members who share a full name or a "First L."
// display name — that blocks/reports a namesake the member never met.
test("findByName does not pick one of several members who share a name", async () => {
  const world = new Mini([
    { id: "ana", name: "Ana A", age: 30 },
    { id: "sam1", name: "Sam Lee", age: 30 },
    { id: "sam2", name: "Sam Lee", age: 31 },
    { id: "jo", name: "Jo Kim", age: 30 },
  ], { plans: false, growth: false });
  await world.onboard("ana", "sam1", "sam2", "jo");

  expect(world.net.findByName("Sam Lee", "ana")).toBeUndefined();
  expect(world.net.findByName("Sam L.", "ana")).toBeUndefined();
  expect(world.net.findByName("Jo Kim", "ana")?.id).toBe("jo");
});

// A uniquely named member whose full name extends another member's full
// name is unambiguous: the longest match in the tier wins.
test("findByName prefers the longest prefix namesake", async () => {
  const world = new Mini([
    { id: "ana", name: "Ana A", age: 30 },
    { id: "sam", name: "Sam Lee", age: 30 },
    { id: "park", name: "Sam Lee Park", age: 31 },
  ], { plans: false, growth: false });
  await world.onboard("ana", "sam", "park");

  expect(world.net.findByName("Sam Lee Park", "ana")?.id).toBe("park");
  expect(world.net.findByName("Sam Lee", "ana")?.id).toBe("sam");
});

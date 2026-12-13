import { describe, expect, test } from "vitest";
import { directInviteVouch } from "../src/invitation.ts";

describe("direct invite two-word names", () => {
  test("Mary Jane reads whole", () => {
    expect(directInviteVouch("invite my friend Mary Jane")).toEqual({ firstName: "Mary Jane", relationship: "friend" });
    expect(directInviteVouch("invite my friend Maya")).toEqual({ firstName: "Maya", relationship: "friend" });
    expect(directInviteVouch("invite my friend Maya please")).toEqual({ firstName: "Maya", relationship: "friend" });
  });
});

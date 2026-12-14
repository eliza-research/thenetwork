import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stop category", () => {
  test("a bare stop reads like stop sending me for a named category", () => {
    expect(participationCommand("stop sending me dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stop dating suggestions")).toEqual({ kind: "category", category: "romance", enable: false });
    expect(participationCommand("stop work offers")).toEqual({ kind: "category", category: "professional", enable: false });
    expect(participationCommand("allow dating")).toEqual({ kind: "category", category: "romance", enable: true });
  });

  test("a stop with no named category is not a category command", () => {
    expect(participationCommand("stop")).toBeUndefined();
    expect(participationCommand("stop matching")).toBeUndefined();
    expect(participationCommand("stop texting me")).toBeUndefined();
  });
});

import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ramp up suggestions", () => {
  test("ramp up reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ramp up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ramp up work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("ramp up without a category opens nothing", () => {
    expect(participationCommand("ramp up my photos")).toBeUndefined();
    expect(participationCommand("ramp up sam")).toBeUndefined();
  });
});

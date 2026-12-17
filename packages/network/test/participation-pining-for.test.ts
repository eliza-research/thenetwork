import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pining for suggestions", () => {
  test("pining for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pining for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pining for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("pining for without a category opens nothing", () => {
    expect(participationCommand("pining for my photos")).toBeUndefined();
    expect(participationCommand("pining for sam")).toBeUndefined();
  });
});

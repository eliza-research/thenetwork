import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand permit suggestions", () => {
  test("permit reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("permit dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("permit work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("permit without a category opens nothing", () => {
    expect(participationCommand("permit my photos")).toBeUndefined();
    expect(participationCommand("permit sam")).toBeUndefined();
  });
});

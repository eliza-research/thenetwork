import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand want suggestions", () => {
  test("want reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("want dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("want work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("want without a category opens nothing", () => {
    expect(participationCommand("want my photos")).toBeUndefined();
    expect(participationCommand("want sam")).toBeUndefined();
  });
});

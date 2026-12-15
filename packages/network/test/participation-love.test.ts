import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand love suggestions", () => {
  test("love reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("love dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("love work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("love without a category opens nothing", () => {
    expect(participationCommand("love my photos")).toBeUndefined();
    expect(participationCommand("love sam")).toBeUndefined();
  });
});

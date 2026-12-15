import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rally for suggestions", () => {
  test("rally for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rally for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rally for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("rally for without a category opens nothing", () => {
    expect(participationCommand("rally for my photos")).toBeUndefined();
    expect(participationCommand("rally for sam")).toBeUndefined();
  });
});

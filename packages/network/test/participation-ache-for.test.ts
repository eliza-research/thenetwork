import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand ache for suggestions", () => {
  test("ache for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ache for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("ache for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("ache for without a category opens nothing", () => {
    expect(participationCommand("ache for my photos")).toBeUndefined();
    expect(participationCommand("ache for sam")).toBeUndefined();
  });
});

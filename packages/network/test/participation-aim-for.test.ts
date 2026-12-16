import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand aim for suggestions", () => {
  test("aim for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("aim for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("aim for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("aim for without a category opens nothing", () => {
    expect(participationCommand("aim for my photos")).toBeUndefined();
    expect(participationCommand("aim for sam")).toBeUndefined();
  });
});

import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand chase for suggestions", () => {
  test("chase for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("chase for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("chase for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("chase for without a category opens nothing", () => {
    expect(participationCommand("chase for my photos")).toBeUndefined();
    expect(participationCommand("chase for sam")).toBeUndefined();
  });
});

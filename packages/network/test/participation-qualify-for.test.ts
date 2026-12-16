import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand qualify for suggestions", () => {
  test("qualify for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("qualify for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("qualify for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("qualify for without a category opens nothing", () => {
    expect(participationCommand("qualify for my photos")).toBeUndefined();
    expect(participationCommand("qualify for sam")).toBeUndefined();
  });
});

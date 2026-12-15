import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand yearn for suggestions", () => {
  test("yearn for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("yearn for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("yearn for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("yearn for without a category opens nothing", () => {
    expect(participationCommand("yearn for my photos")).toBeUndefined();
    expect(participationCommand("yearn for sam")).toBeUndefined();
  });
});

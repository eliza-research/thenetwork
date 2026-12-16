import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand prepare for suggestions", () => {
  test("prepare for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prepare for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("prepare for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("prepare for without a category opens nothing", () => {
    expect(participationCommand("prepare for my photos")).toBeUndefined();
    expect(participationCommand("prepare for sam")).toBeUndefined();
  });
});

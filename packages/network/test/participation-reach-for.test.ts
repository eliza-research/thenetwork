import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand reach for suggestions", () => {
  test("reach for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reach for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("reach for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("reach for without a category opens nothing", () => {
    expect(participationCommand("reach for my photos")).toBeUndefined();
    expect(participationCommand("reach for sam")).toBeUndefined();
  });
});

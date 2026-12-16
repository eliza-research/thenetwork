import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand stand for suggestions", () => {
  test("stand for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stand for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("stand for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("stand for without a category opens nothing", () => {
    expect(participationCommand("stand for my photos")).toBeUndefined();
    expect(participationCommand("stand for sam")).toBeUndefined();
  });
});

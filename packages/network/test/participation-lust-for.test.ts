import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand lust for suggestions", () => {
  test("lust for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lust for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("lust for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("lust for without a category opens nothing", () => {
    expect(participationCommand("lust for my photos")).toBeUndefined();
    expect(participationCommand("lust for sam")).toBeUndefined();
  });
});

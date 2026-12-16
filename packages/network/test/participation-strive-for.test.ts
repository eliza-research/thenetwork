import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand strive for suggestions", () => {
  test("strive for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("strive for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("strive for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("strive for without a category opens nothing", () => {
    expect(participationCommand("strive for my photos")).toBeUndefined();
    expect(participationCommand("strive for sam")).toBeUndefined();
  });
});

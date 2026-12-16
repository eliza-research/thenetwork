import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand volunteer for suggestions", () => {
  test("volunteer for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("volunteer for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("volunteer for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("volunteer for without a category opens nothing", () => {
    expect(participationCommand("volunteer for my photos")).toBeUndefined();
    expect(participationCommand("volunteer for sam")).toBeUndefined();
  });
});

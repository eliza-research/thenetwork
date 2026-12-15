import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand pant for suggestions", () => {
  test("pant for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pant for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("pant for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("pant for without a category opens nothing", () => {
    expect(participationCommand("pant for my photos")).toBeUndefined();
    expect(participationCommand("pant for sam")).toBeUndefined();
  });
});

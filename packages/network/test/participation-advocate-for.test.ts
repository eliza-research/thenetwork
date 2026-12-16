import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand advocate for suggestions", () => {
  test("advocate for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("advocate for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("advocate for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("advocate for without a category opens nothing", () => {
    expect(participationCommand("advocate for my photos")).toBeUndefined();
    expect(participationCommand("advocate for sam")).toBeUndefined();
  });
});

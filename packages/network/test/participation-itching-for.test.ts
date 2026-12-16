import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand itching for suggestions", () => {
  test("itching for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("itching for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("itching for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("itching for without a category opens nothing", () => {
    expect(participationCommand("itching for my photos")).toBeUndefined();
    expect(participationCommand("itching for sam")).toBeUndefined();
  });
});

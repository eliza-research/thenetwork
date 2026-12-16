import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand cry for suggestions", () => {
  test("cry for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cry for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("cry for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("cry for without a category opens nothing", () => {
    expect(participationCommand("cry for my photos")).toBeUndefined();
    expect(participationCommand("cry for sam")).toBeUndefined();
  });
});

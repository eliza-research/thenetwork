import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wish for suggestions", () => {
  test("wish for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wish for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wish for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("wish for without a category opens nothing", () => {
    expect(participationCommand("wish for my photos")).toBeUndefined();
    expect(participationCommand("wish for sam")).toBeUndefined();
  });
});

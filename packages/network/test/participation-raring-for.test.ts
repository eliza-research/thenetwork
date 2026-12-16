import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand raring for suggestions", () => {
  test("raring for reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("raring for dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("raring for work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("raring for without a category opens nothing", () => {
    expect(participationCommand("raring for my photos")).toBeUndefined();
    expect(participationCommand("raring for sam")).toBeUndefined();
  });
});

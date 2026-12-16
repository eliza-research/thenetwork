import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand toast suggestions", () => {
  test("toast reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("toast dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("toast work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("toast without a category opens nothing", () => {
    expect(participationCommand("toast my photos")).toBeUndefined();
    expect(participationCommand("toast sam")).toBeUndefined();
  });
});

import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand delight in suggestions", () => {
  test("delight in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("delight in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("delight in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("delight in without a category opens nothing", () => {
    expect(participationCommand("delight in my photos")).toBeUndefined();
    expect(participationCommand("delight in sam")).toBeUndefined();
  });
});

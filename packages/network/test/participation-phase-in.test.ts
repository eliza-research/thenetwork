import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand phase in suggestions", () => {
  test("phase in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("phase in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("phase in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("phase in without a category opens nothing", () => {
    expect(participationCommand("phase in my photos")).toBeUndefined();
    expect(participationCommand("phase in sam")).toBeUndefined();
  });
});

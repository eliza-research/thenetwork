import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand immersed in suggestions", () => {
  test("immersed in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("immersed in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("immersed in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("immersed in without a category opens nothing", () => {
    expect(participationCommand("immersed in my photos")).toBeUndefined();
    expect(participationCommand("immersed in sam")).toBeUndefined();
  });
});

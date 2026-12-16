import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand get back to suggestions", () => {
  test("get back to reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get back to dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("get back to work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("get back to without a category opens nothing", () => {
    expect(participationCommand("get back to my photos")).toBeUndefined();
    expect(participationCommand("get back to sam")).toBeUndefined();
  });
});

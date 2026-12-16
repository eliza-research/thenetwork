import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand rev up suggestions", () => {
  test("rev up reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rev up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("rev up work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("rev up without a category opens nothing", () => {
    expect(participationCommand("rev up my photos")).toBeUndefined();
    expect(participationCommand("rev up sam")).toBeUndefined();
  });
});

import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand wrapped up in suggestions", () => {
  test("wrapped up in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wrapped up in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("wrapped up in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("wrapped up in without a category opens nothing", () => {
    expect(participationCommand("wrapped up in my photos")).toBeUndefined();
    expect(participationCommand("wrapped up in sam")).toBeUndefined();
  });
});

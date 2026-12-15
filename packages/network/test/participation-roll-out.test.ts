import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand roll out suggestions", () => {
  test("roll out reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("roll out dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("roll out work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("roll out without a category opens nothing", () => {
    expect(participationCommand("roll out my photos")).toBeUndefined();
    expect(participationCommand("roll out sam")).toBeUndefined();
  });
});

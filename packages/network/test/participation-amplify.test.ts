import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand amplify suggestions", () => {
  test("amplify reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("amplify dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("amplify work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("amplify without a category opens nothing", () => {
    expect(participationCommand("amplify my photos")).toBeUndefined();
    expect(participationCommand("amplify sam")).toBeUndefined();
  });
});

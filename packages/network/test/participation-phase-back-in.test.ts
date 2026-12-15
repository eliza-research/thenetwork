import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand phase back in suggestions", () => {
  test("phase back in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("phase back in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("phase back in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("phase back in without a category opens nothing", () => {
    expect(participationCommand("phase back in my photos")).toBeUndefined();
    expect(participationCommand("phase back in sam")).toBeUndefined();
  });
});

import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand grow suggestions", () => {
  test("grow reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grow dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("grow work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("grow without a category opens nothing", () => {
    expect(participationCommand("grow my photos")).toBeUndefined();
    expect(participationCommand("grow sam")).toBeUndefined();
  });
});

import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand engrossed in suggestions", () => {
  test("engrossed in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("engrossed in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("engrossed in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("engrossed in without a category opens nothing", () => {
    expect(participationCommand("engrossed in my photos")).toBeUndefined();
    expect(participationCommand("engrossed in sam")).toBeUndefined();
  });
});

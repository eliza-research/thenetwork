import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand accept suggestions", () => {
  test("accept reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("accept dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("accept work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("accept without a category opens nothing", () => {
    expect(participationCommand("accept my photos")).toBeUndefined();
    expect(participationCommand("accept sam")).toBeUndefined();
  });
});

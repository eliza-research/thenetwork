import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand sign back on suggestions", () => {
  test("sign back on reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign back on dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("sign back on work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("sign back on without a category opens nothing", () => {
    expect(participationCommand("sign back on my photos")).toBeUndefined();
    expect(participationCommand("sign back on sam")).toBeUndefined();
  });
});

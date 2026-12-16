import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand turn up suggestions", () => {
  test("turn up reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn up dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("turn up work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("turn up without a category opens nothing", () => {
    expect(participationCommand("turn up my photos")).toBeUndefined();
    expect(participationCommand("turn up sam")).toBeUndefined();
  });
});

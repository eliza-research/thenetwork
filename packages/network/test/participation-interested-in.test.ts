import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand interested in suggestions", () => {
  test("interested in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("interested in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("interested in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("interested in without a category opens nothing", () => {
    expect(participationCommand("interested in my photos")).toBeUndefined();
    expect(participationCommand("interested in sam")).toBeUndefined();
  });
});

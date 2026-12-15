import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand unblock suggestions", () => {
  test("unblock reads like allow for two categories", () => {
    expect(participationCommand("allow dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("unblock dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("unblock work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("unblock without a category opens nothing", () => {
    expect(participationCommand("unblock my photos")).toBeUndefined();
    expect(participationCommand("unblock sam")).toBeUndefined();
  });
});

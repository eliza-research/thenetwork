import { describe, expect, test } from "vitest";
import { participationCommand } from "../service/participation-controls.ts";

describe("participationCommand caught up in suggestions", () => {
  test("caught up in reads like enable for two categories", () => {
    expect(participationCommand("enable dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("caught up in dating suggestions")).toEqual({ kind: "category", category: "romance", enable: true });
    expect(participationCommand("caught up in work offers")).toEqual({ kind: "category", category: "professional", enable: true });
  });

  test("caught up in without a category opens nothing", () => {
    expect(participationCommand("caught up in my photos")).toBeUndefined();
    expect(participationCommand("caught up in sam")).toBeUndefined();
  });
});

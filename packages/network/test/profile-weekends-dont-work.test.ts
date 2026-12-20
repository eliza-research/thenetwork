import { describe, expect, it } from "vitest";
import { extractProfile } from "../src/classify.ts";

describe("profile weekends don't work", () => {
  it("reads a weekend refusal as weekends false, like evenings false", () => {
    expect(extractProfile("weekends don't work for me").weekends).toBe(false);
    expect(extractProfile("no weekends for me").weekends).toBe(false);
    expect(extractProfile("I'm busy on weekends").weekends).toBe(false);
    expect(extractProfile("my weekends are busy").weekends).toBe(false);
  });

  it("keeps the weekend offer true and other forms undefined", () => {
    expect(extractProfile("weekends are best").weekends).toBe(true);
    expect(extractProfile("prefer weekends").weekends).toBe(true);
    expect(extractProfile("weekends work for me").weekends).toBe(true);
    expect(extractProfile("my sister is busy on weekends").weekends).toBeUndefined();
  });
});

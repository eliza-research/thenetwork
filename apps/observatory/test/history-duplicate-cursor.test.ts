import { describe, expect, test } from "vitest";
import { historyQuery } from "../src/sources/source.ts";

const cursor = (at: string, id: string) => Buffer.from(JSON.stringify([at, id])).toString("base64url");
const first = cursor("2026-12-14T00:00:00.000000Z", "7");
const second = cursor("2026-12-13T00:00:00.000000Z", "3");

describe("history cursor parameters", () => {
  test("a repeated cursor parameter is refused instead of first-wins", () => {
    expect(historyQuery(`https://obs.example/api/member/m1?eventsBefore=${first}&eventsBefore=${second}`)).toBeNull();
    expect(historyQuery(`https://obs.example/api/member/m1?messagesBefore=${first}&messagesBefore=${first}`)).toBeNull();
  });

  test("single cursors still parse", () => {
    expect(historyQuery(`https://obs.example/api/member/m1?eventsBefore=${first}`))
      .toEqual({ messages: undefined, events: { at: "2026-12-14T00:00:00.000000Z", id: "7" } });
    expect(historyQuery("https://obs.example/api/member/m1")).toEqual({ messages: undefined, events: undefined });
  });
});

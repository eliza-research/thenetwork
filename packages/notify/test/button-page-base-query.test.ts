import { describe, expect, test } from "vitest";
import { buttonPageLink } from "../src/links.ts";

describe("buttonPageLink", () => {
  test("the token lands in the path even when the base carries a query or fragment", () => {
    expect(buttonPageLink("T-234567", "https://ntwrk.party?ref=sms")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", "https://ntwrk.party#top")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", "https://ntwrk.party/app/?ref=sms#top")).toBe("https://ntwrk.party/app/t/T-234567");
  });

  test("several trailing slashes do not double the path separator", () => {
    expect(buttonPageLink("T-234567", "https://ntwrk.party///")).toBe("https://ntwrk.party/t/T-234567");
  });

  test("the default and plain bases are unchanged", () => {
    expect(buttonPageLink("T-234567")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", "https://ntwrk.party")).toBe("https://ntwrk.party/t/T-234567");
    expect(buttonPageLink("T-234567", "https://ntwrk.party/")).toBe("https://ntwrk.party/t/T-234567");
  });
});

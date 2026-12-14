import { describe, expect, test } from "vitest";
import { isFrontierProvider, parseProvider } from "../src/llm.ts";

describe("parseProvider separator spellings", () => {
  test("hyphen, space and fullwidth spellings of self_hosted are accepted", () => {
    expect(parseProvider("self-hosted")).toBe("self_hosted");
    expect(parseProvider("self hosted")).toBe("self_hosted");
    expect(parseProvider(" Self_Hosted ")).toBe("self_hosted");
    expect(parseProvider("ｓｅｌｆ－ｈｏｓｔｅｄ")).toBe("self_hosted");
  });

  test("canonical names still parse and an unknown name still throws", () => {
    expect(parseProvider("surplus")).toBe("surplus");
    expect(parseProvider("OpenAI")).toBe("openai");
    expect(isFrontierProvider("self-hosted")).toBe(false);
    expect(() => parseProvider("selfhosted")).toThrow(/Unknown LLM provider/);
    expect(() => parseProvider("other")).toThrow(/Unknown LLM provider/);
  });
});

import { describe, expect, it } from "vitest";
import { maskPii } from "../src/pii.ts";

describe("maskPii year lists", () => {
  it("preserves a single-space list of three or more years whole", () => {
    expect(maskPii("worked 2020 2021 2022 there")).toBe("worked 2020 2021 2022 there");
    expect(maskPii("Years 1996 2000 2004 2008")).toBe("Years 1996 2000 2004 2008");
    expect(maskPii("class of 2020 2021 2022!")).toBe("class of 2020 2021 2022!");
  });

  it("leaves no dangling digit when the list outgrows the phone pattern", () => {
    // The greedy phone pattern takes at most 15 digits, so four years used to
    // mask as "[phone]3" and seven as "[phone][phone]".
    expect(maskPii("years 2020 2021 2022 2023")).toBe("years 2020 2021 2022 2023");
    expect(maskPii("years 2020 2021 2022 2023 2024")).toBe("years 2020 2021 2022 2023 2024");
    expect(maskPii("worked 2019 2020 2021 2022 2023 2024 2025")).toBe("worked 2019 2020 2021 2022 2023 2024 2025");
    expect(maskPii("worked 2018 2019 2020 2021 2022 2023 2024 2025")).toBe("worked 2018 2019 2020 2021 2022 2023 2024 2025");
  });

  it("preserves year lists across sentence boundaries, dashes and a second list", () => {
    expect(maskPii("I lived there in 2019. 2020 2021 2022 were remote")).toBe("I lived there in 2019. 2020 2021 2022 were remote");
    expect(maskPii("2020-2021-2022")).toBe("2020-2021-2022");
    expect(maskPii("2020 2021 2022 and 2024 2025 2026")).toBe("2020 2021 2022 and 2024 2025 2026");
  });

  it("still masks a real phone next to a year list", () => {
    expect(maskPii("2020 2021 2022 call 4155550132")).toBe("2020 2021 2022 call [phone]");
    expect(maskPii("call 4155550132 since 2020 2021 2022")).toBe("call [phone] since 2020 2021 2022");
    expect(maskPii("since 2020 call 4155550132")).toBe("since 2020 call [phone]");
  });

  it("still masks digit groups that are not years", () => {
    expect(maskPii("call 202 555 2020")).toBe("call [phone]");
    expect(maskPii("code 1234 5678 9012")).toBe("code [phone]");
    expect(maskPii("call 415-555-0132")).toBe("call [phone]");
    expect(maskPii("call 555-0132")).toBe("call [phone]");
    expect(maskPii("card 4111 1111 1111 1111")).toBe("card [number]");
    expect(maskPii("ssn 123-45-6789")).toBe("ssn [REDACTED_SSN]");
  });
});

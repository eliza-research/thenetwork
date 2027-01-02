import { expect, test } from "vitest";
import { parsePosting } from "../src/jobs.ts";

test("a title starting with a dot or naming a #-language is kept whole", () => {
  expect(parsePosting("We're hiring a .NET developer, $90k-$120k, remote").title).toBe(".net developer");
  expect(parsePosting("We're hiring a C# developer, $90k-$120k, remote").title).toBe("c# developer");
  expect(parsePosting("We're hiring an F# engineer, $90k-$120k, remote").title).toBe("f# engineer");
  expect(parsePosting("We're hiring a node.js developer, $90k-$120k, remote").title).toBe("node.js developer");
});

test("a trailing hashtag is not part of the title", () => {
  expect(parsePosting("We're hiring a data analyst #remote, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("We're hiring a .NET developer #dotnet, $90k-$120k, remote").title).toBe(".net developer");
});

test("plain titles are unchanged", () => {
  expect(parsePosting("We're hiring a data analyst, $90k-$120k, remote").title).toBe("data analyst");
  expect(parsePosting("We're hiring a C++ engineer, $90k-$120k, remote").title).toBe("c++ engineer");
  expect(parsePosting("We're hiring a data analyst. $90k-$120k, remote").title).toBe("data analyst");
});

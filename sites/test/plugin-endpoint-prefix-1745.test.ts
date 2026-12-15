import { expect, test } from "vitest";
import { namesEndpoint } from "../../plugins/build.ts";

const url = "https://ntwrk.party/mcp";

test("a skill naming a longer path that starts with the endpoint does not name the endpoint", () => {
  expect(namesEndpoint(`Connect to ${url}-evil instead.`, url)).toBe(false);
  expect(namesEndpoint(`Connect to ${url}.json instead.`, url)).toBe(false);
  expect(namesEndpoint(`Connect to ${url}/extra instead.`, url)).toBe(false);
  expect(namesEndpoint(`Connect to ${url}_evil instead.`, url)).toBe(false);
});

test("a skill naming the endpoint itself still passes", () => {
  expect(namesEndpoint(`Connect to ${url}.`, url)).toBe(true);
  expect(namesEndpoint(`Connect to (${url}) now.`, url)).toBe(true);
  expect(namesEndpoint(`Connect to "${url}" now.`, url)).toBe(true);
});

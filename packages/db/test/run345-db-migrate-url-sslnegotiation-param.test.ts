import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-url-sslnegotiation-param", () => {
  test("db-migrate-url-sslnegotiation-param", async () => {
    { await expect(migrate("postgres://u@localhost:1/db?sslnegotiation=direct")).rejects.toThrow(/sslnegotiation/); }
    { await expect(migrate("postgres://u@localhost:1/db?SSLNEGOTIATION=x")).rejects.toThrow(/sslnegotiation/); }
    { await expect(migrate("host=localhost sslnegotiation=x")).rejects.toThrow(/sslnegotiation/); }
    { await expect(migrate("postgres://u@localhost:1/db")).rejects.not.toThrow(/parameter/); }
  });
});

import { describe, expect, test } from "vitest";
import { migrate } from "../migrate.ts";

describe("db-migrate-load-balance-hosts-param", () => {
  test("db-migrate-load-balance-hosts-param", async () => {
    { await expect(migrate("postgres://u@localhost:5432/db?load_balance_hosts=random")).rejects.toThrow(/load_balance_hosts/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x")).rejects.not.toThrow(/load_balance_hosts/); }
    { await expect(migrate("postgres://u@localhost:5432/db?%6coad_balance_hosts=random")).rejects.toThrow(/load_balance_hosts/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x;load_balance_hosts=random")).rejects.toThrow(/load_balance_hosts/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=x%3Fload_balance_hosts%3Drandom")).rejects.not.toThrow(/load_balance_hosts/); }
    { await expect(migrate("postgres://u@localhost:5432/db?application_name=foo%26load_balance_hosts%3Drandom")).rejects.not.toThrow(/load_balance_hosts/); }
  });
});

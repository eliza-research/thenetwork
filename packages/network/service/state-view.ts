import type { SQL } from "../../core/src/runtime/postgres.ts";
import { viewPolicy } from "../../core/src/generated/outboundAdmission.ts";

const CONTROL_OR_SURROGATE = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;

function validStateId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value && !CONTROL_OR_SURROGATE.test(value);
}

export class StateView {
  private loaded = "";
  private current = "";

  constructor(private readonly id: string) {}

  private async stored(db: SQL): Promise<string> {
    if (!validStateId(this.id)) return "";
    const [row] = await db`select xmin::text as version from network.network_state where id = ${this.id}`;
    return row ? String(row.version).trim() : "none";
  }

  async load(db: SQL): Promise<void> {
    this.current = "";
    this.loaded = "";
    this.loaded = await this.stored(db);
  }

  imported(): void {
    if (this.loaded === "") return;
    this.current = this.loaded;
  }

  async saved(db: SQL): Promise<void> {
    this.current = "";
    this.loaded = "";
    this.current = await this.stored(db);
  }

  async isCurrent(db: SQL): Promise<boolean> {
    if (!validStateId(this.id)) return false;
    return viewPolicy(await this.stored(db), this.current) === "ViewCurrent";
  }
}

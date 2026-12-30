import type { SQL } from "@thenetwork/core/runtime/postgres";
import { viewPolicy } from "@thenetwork/core/rules/outboundAdmission";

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

  load(version: string | undefined): void;
  load(db: SQL): Promise<void>;
  load(source: SQL | string | undefined): void | Promise<void> {
    this.current = "";
    this.loaded = "";
    if (typeof source === "function") {
      return this.stored(source).then(version => {
        this.loaded = version;
      });
    }
    if (!validStateId(this.id)) return;
    if (source === undefined) {
      this.loaded = "none";
      return;
    }
    const trimmed = String(source).trim();
    if (!trimmed || CONTROL_OR_SURROGATE.test(trimmed)) return;
    this.loaded = trimmed;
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

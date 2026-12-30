import postgres from "postgres";

type ConnectionOptions = Omit<postgres.Options<{}>, "connection"> & {
  url?: string;
  idleTimeout?: number;
  connectionTimeout?: number;
  connection?: Record<string, string | number | boolean>;
};
type Driver = postgres.Sql | postgres.TransactionSql | postgres.ReservedSql;
type ArrayElement = "TEXT" | "text" | "int8";

export interface SQL extends Omit<postgres.Sql, "array" | "begin" | "reserve"> {
  <T extends readonly (object | undefined)[] = any[]>(strings: TemplateStringsArray, ...values: any[]): postgres.PendingQuery<T>;
  (values: unknown, ...keys: readonly unknown[]): any;
  array(values: readonly unknown[], element: ArrayElement): ReturnType<postgres.Sql["typed"]>;
  begin<T>(action: (transaction: SQL) => T | Promise<T>): Promise<T>;
  reserve(): Promise<SQL & { release(): void }>;
}

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

function assertValidUrl(url: unknown): string {
  if (typeof url !== "string" || url.trim().length === 0 || CONTROL_CHAR_RE.test(url)) {
    throw new TypeError("PostgreSQL connection URL must be a non-empty string without control characters");
  }
  return url;
}

function assertNonNegativeFiniteTimeout(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`${name} must be a finite non-negative number`);
  }
  return value;
}

function arrayOid(element: ArrayElement): number {
  if (element === "int8") return 1016;
  if (element === "TEXT" || element === "text") return 1009;
  throw new RangeError(`Unsupported SQL.array element type: ${String(element)}`);
}

function connection(handle: Driver): SQL {
  return new Proxy(handle, {
    get(target, property, receiver) {
      if (property === "array") {
        return (values: readonly unknown[], element: ArrayElement) => {
          if (!Array.isArray(values)) {
            throw new TypeError("SQL.array values must be an array");
          }
          return target.typed(values, arrayOid(element));
        };
      }
      if (property === "begin" && "begin" in target) {
        return <T>(action: (transaction: SQL) => T | Promise<T>) => target.begin(tx => action(connection(tx)));
      }
      if (property === "reserve" && "reserve" in target) {
        return async () => connection(await target.reserve());
      }
      if (property === "close" && "end" in target) return () => target.end();
      return Reflect.get(target, property, receiver);
    },
  }) as unknown as SQL;
}

/** Open a PostgreSQL pool for the shared tagged-template queries. */
function open(input: string | ConnectionOptions): SQL {
  const defaultOnNotice = () => {};
  if (typeof input === "string") {
    return connection(postgres(assertValidUrl(input), { onnotice: defaultOnNotice }));
  }
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new TypeError("PostgreSQL connection input must be a connection URL string or options object");
  }
  const { url, idleTimeout, connectionTimeout, onnotice, ...options } = input;
  if (url !== undefined) assertValidUrl(url);
  if (onnotice !== undefined && typeof onnotice !== "function") {
    throw new TypeError("PostgreSQL onnotice option must be a function");
  }
  const settings = {
    ...options,
    onnotice: onnotice ?? defaultOnNotice,
    ...(idleTimeout !== undefined ? { idle_timeout: assertNonNegativeFiniteTimeout(idleTimeout, "idleTimeout") } : {}),
    ...(connectionTimeout !== undefined ? { connect_timeout: assertNonNegativeFiniteTimeout(connectionTimeout, "connectionTimeout") } : {}),
  } as postgres.Options<{}>;
  return connection(url === undefined ? postgres(settings) : postgres(url, settings));
}

export const SQL = function SQL(input: string | ConnectionOptions) { return open(input); } as unknown as {
  new (input: string | ConnectionOptions): SQL;
};

export async function lockDatabaseMigrations(tx: SQL): Promise<void> {
  if (typeof tx !== "function") {
    throw new TypeError("lockDatabaseMigrations requires a valid SQL transaction handle");
  }
  await tx`select pg_advisory_xact_lock(hashtext('thenetwork-migrate'))`;
}

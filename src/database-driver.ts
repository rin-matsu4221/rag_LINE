import pg from "pg";
import { Pool as NeonPool, Client as NeonClient } from "@neondatabase/serverless";
import type { Config } from "./config";

// Neon Client/Pool preserve node-postgres sessions and interactive transactions.
// Do not substitute the stateless HTTP query interface for these connections.
export function databasePool(c: Config): pg.Pool {
  const options = { connectionString: c.databaseUrl, max: 6, connectionTimeoutMillis: 10000, idleTimeoutMillis: 30000 };
  return c.databaseTransport === "neon-ws" ? new NeonPool(options) as unknown as pg.Pool : new pg.Pool(options);
}
export function migrationClient(c: Config): pg.Client {
  const options = { connectionString: c.databaseUrl, connectionTimeoutMillis: 10000 };
  return c.databaseTransport === "neon-ws" ? new NeonClient(options) as unknown as pg.Client : new pg.Client(options);
}

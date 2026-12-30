import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolClient } from 'pg';
import * as schema from './schema';
import { SUPABASE_ROOT_2021_CA } from './supabase-ca';

const connectionString = process.env.DATABASE_URL?.trim();
const isSupabaseHost = Boolean(connectionString && /supabase\.(?:co|com)/i.test(connectionString));
const caCert =
  process.env.DATABASE_CA_CERT?.replace(/\\n/g, '\n') ||
  (isSupabaseHost ? SUPABASE_ROOT_2021_CA : undefined);

if (
  process.env.NODE_ENV === 'production' &&
  !connectionString &&
  process.env.NEXT_PHASE !== 'phase-production-build'
) {
  throw new Error('[DB] DATABASE_URL is required in production.');
}

function sanitizeConnectionString(raw: string | undefined, hasExplicitCa: boolean): string | undefined {
  if (!raw) return undefined;
  if (!hasExplicitCa) return raw;
  try {
    const parsed = new URL(raw);
    parsed.searchParams.delete('sslmode');
    parsed.searchParams.delete('sslrootcert');
    return parsed.toString();
  } catch {
    return raw;
  }
}

const pool = new Pool({
  connectionString:
    sanitizeConnectionString(connectionString, Boolean(caCert)) ||
    (process.env.NODE_ENV === 'production'
      ? undefined
      : 'postgresql://postgres:postgres@127.0.0.1:5432/postgres'),
  ssl: caCert
    ? { ca: caCert, rejectUnauthorized: true }
    : process.env.NODE_ENV === 'production'
      ? { rejectUnauthorized: true }
      : false,
  max: Number(process.env.PG_POOL_MAX ?? (process.env.NODE_ENV === 'production' ? 2 : 5)) || 2,
  idleTimeoutMillis: 5_000,
  connectionTimeoutMillis: 4_000,
  statement_timeout: 8_000,
});

// Prevent idle pooled socket drops (e.g. Supavisor restarts) from crashing Node as uncaughtException
pool.on('error', (err) => {
  console.error('[DB Pool] Idle client error:', err?.message || err);
});

export const db = drizzle(pool, { schema });

export type DB = typeof db;

// Helper to execute raw SQL safely using bounded pool connections
export async function executeRawSQL(sql: string, params: unknown[] = []) {
  const client = await pool.connect();
  try {
    return await client.query(sql, params);
  } finally {
    client.release();
  }
}

// Helper to run multi-step raw SQL operations inside a single database transaction
export async function withTransaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => null);
    throw err;
  } finally {
    client.release();
  }
}

// Health check
export async function checkDatabaseConnection(): Promise<boolean> {
  try {
    await pool.query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

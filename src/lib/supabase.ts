import { createClient } from '@supabase/supabase-js';

const DEV_FALLBACK_URL = 'http://127.0.0.1:54321';
const DEV_FALLBACK_ANON_KEY = 'anon-dev-placeholder';

function isLocalBrowser(): boolean {
  if (typeof window === 'undefined') return true;
  const h = window.location.hostname;
  return h === 'localhost' || h === '127.0.0.1' || h === '::1';
}

function resolveSupabaseUrl(strictRuntime = false): string {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || process.env.SUPABASE_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return raw;
      }
    } catch {
      // fall through
    }
    if (strictRuntime && process.env.NODE_ENV === 'production') {
      throw new Error('[Supabase] NEXT_PUBLIC_SUPABASE_URL must be a valid HTTP or HTTPS URL.');
    }
    console.warn('[Supabase] Invalid NEXT_PUBLIC_SUPABASE_URL in env.');
  } else if (strictRuntime && process.env.NODE_ENV === 'production') {
    throw new Error('[Supabase] NEXT_PUBLIC_SUPABASE_URL is required in production.');
  }
  if (!isLocalBrowser()) {
    console.error('[Supabase] NEXT_PUBLIC_SUPABASE_URL is missing in the client bundle.');
    return 'https://invalid-supabase-config.invalid';
  }
  return DEV_FALLBACK_URL;
}

// Never throw at module-import time so Next.js build-time "Collecting page data" succeeds
const supabaseUrl = resolveSupabaseUrl(false);
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() || DEV_FALLBACK_ANON_KEY;

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: true,
  },
});

// Server-side client with service role key (for server-verified API & admin operations)
export function createServerClient() {
  const url = resolveSupabaseUrl(true);
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!serviceKey || serviceKey.includes('placeholder')) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[Supabase] SUPABASE_SERVICE_ROLE_KEY must be configured in production.');
    }
    console.warn('[Supabase] SUPABASE_SERVICE_ROLE_KEY is missing or placeholder; server mutations may fail RLS.');
  }
  const key = serviceKey || supabaseAnonKey;

  return createClient(url, key, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
}

export type SupabaseClient = ReturnType<typeof createClient>;

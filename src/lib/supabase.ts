import { createClient } from '@supabase/supabase-js';

const DEFAULT_SUPABASE_URL = 'https://yabkgewlphzovqdwuihd.supabase.co';
const DEFAULT_SUPABASE_ANON_KEY = 'sb_publishable_yqWU2uJREvONK_Mr8yX-1Q_kVp659fE';

function resolveSupabaseUrl(): string {
  const raw = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim();
  if (raw) {
    try {
      const parsed = new URL(raw);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        return raw;
      }
    } catch {
      // fall through
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error('[Supabase] NEXT_PUBLIC_SUPABASE_URL must be a valid HTTP or HTTPS URL in production.');
    }
    console.warn('[Supabase] Invalid NEXT_PUBLIC_SUPABASE_URL in env; using development fallback.');
  } else if (process.env.NODE_ENV === 'production') {
    throw new Error('[Supabase] NEXT_PUBLIC_SUPABASE_URL is required in production.');
  }
  return DEFAULT_SUPABASE_URL;
}

const supabaseUrl = resolveSupabaseUrl();
const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() || DEFAULT_SUPABASE_ANON_KEY;

export const supabase = createClient(supabaseUrl, supabaseAnonKey, {
  auth: {
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: true,
  },
});

// Server-side client with service role key (for server-verified API & admin operations)
export function createServerClient() {
  const url = resolveSupabaseUrl();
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

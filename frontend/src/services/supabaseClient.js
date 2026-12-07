import { createClient } from '@supabase/supabase-js';

// Browser-safe values only: the project URL and the publishable (anon) key. Never put a service-role key or any
// R2/database credential in a VITE_ variable: everything prefixed VITE_ is shipped to the browser.
const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL || '';
const SUPABASE_PUBLISHABLE_KEY = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || '';

export const supabaseConfigured = Boolean(SUPABASE_URL && SUPABASE_PUBLISHABLE_KEY);

// Session persistence, session restoration after reload, and automatic access-token refresh are handled by the SDK.
export const supabase = supabaseConfigured
  ? createClient(SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;

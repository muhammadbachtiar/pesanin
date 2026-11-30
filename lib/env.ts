/**
 * lib/env.ts — Resolver Environment Variable Supabase yang kompatibel dengan:
 * 1. Konvensi standar Next.js (NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY)
 * 2. Konvensi Vercel-Supabase Integration (SUPABASE_URL, SUPABASE_ANON_KEY, NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY, SUPABASE_SECRET_KEY)
 * 3. Runtime Injection dari Server Component RootLayout (window.__PESANIN_ENV__)
 * 4. Fallback Public URL & Public Anon Key (aman di browser karena dilindungi RLS Supabase)
 *    agar deploy Vercel tidak pernah crash jika env var belum sempat di-redeploy.
 */

const FALLBACK_PUBLIC_SUPABASE_URL = "https://uenyhqnuhduxdthvxqqy.supabase.co";
const FALLBACK_PUBLIC_SUPABASE_ANON_KEY =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InVlbnlocW51aGR1eGR0aHZ4cXF5Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzI4NjYzMTAsImV4cCI6MjA4ODQ0MjMxMH0.Z-l3jzif7V9cg32ccTq7Y9pSoZqEUhuRmYo2keqepiU";

declare global {
  interface Window {
    __PESANIN_ENV__?: {
      SUPABASE_URL?: string;
      SUPABASE_ANON_KEY?: string;
    };
  }
}

export function getSupabaseUrl(): string {
  const fromBuildOrServer =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    process.env.SUPABASE_URL ||
    "";
  if (fromBuildOrServer && fromBuildOrServer.trim()) return fromBuildOrServer.trim();

  if (typeof window !== "undefined" && window.__PESANIN_ENV__?.SUPABASE_URL?.trim()) {
    return window.__PESANIN_ENV__.SUPABASE_URL.trim();
  }
  return FALLBACK_PUBLIC_SUPABASE_URL;
}

export function getSupabaseAnonKey(): string {
  const fromBuildOrServer =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.SUPABASE_ANON_KEY ||
    "";
  if (fromBuildOrServer && fromBuildOrServer.trim()) return fromBuildOrServer.trim();

  if (typeof window !== "undefined" && window.__PESANIN_ENV__?.SUPABASE_ANON_KEY?.trim()) {
    return window.__PESANIN_ENV__.SUPABASE_ANON_KEY.trim();
  }
  return FALLBACK_PUBLIC_SUPABASE_ANON_KEY;
}

export function getSupabaseServiceRoleKey(): string {
  return (
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SECRET_KEY ||
    getSupabaseAnonKey()
  ).trim();
}

export function isSupabaseConfigured(): boolean {
  return Boolean(getSupabaseUrl() && getSupabaseAnonKey());
}

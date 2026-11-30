import { createServerClient } from "@supabase/ssr";
import { createClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { getSupabaseUrl, getSupabaseAnonKey, getSupabaseServiceRoleKey } from "@/lib/env";
import type { Profile } from "@/types";

/** Server client yang membaca cookies dari request — respects RLS */
export async function createSupabaseServerClient() {
    const cookieStore = await cookies();
    return createServerClient(
        getSupabaseUrl(),
        getSupabaseAnonKey(),
        {
            cookies: {
                getAll() { return cookieStore.getAll(); },
                setAll(toSet) {
                    try {
                        toSet.forEach(({ name, value, options }) => cookieStore.set(name, value, options));
                    } catch { }
                },
            },
        }
    );
}

/** Admin client — bypass RLS sepenuhnya */
export function createSupabaseAdminClient() {
    return createClient(
        getSupabaseUrl(),
        getSupabaseServiceRoleKey(),
        { auth: { autoRefreshToken: false, persistSession: false } }
    );
}

/** Ambil profile dari session cookie. Return null jika belum login. */
export async function getServerProfile(): Promise<Profile | null> {
    try {
        const sb = await createSupabaseServerClient();
        const { data: { user }, error } = await sb.auth.getUser();
        if (error || !user) return null;

        // 1. Coba baca melalui admin client (bypass RLS)
        const admin = createSupabaseAdminClient();
        const { data: adminProfile } = await admin
            .from("profiles")
            .select("*")
            .eq("user_id", user.id)
            .eq("is_active", true)
            .maybeSingle();

        if (adminProfile) return adminProfile as Profile;

        // 2. Fallback: baca menggunakan authenticated server client (via RLS policy self_read_profile)
        const { data: selfProfile } = await sb
            .from("profiles")
            .select("*")
            .eq("user_id", user.id)
            .eq("is_active", true)
            .maybeSingle();

        return (selfProfile as Profile) ?? null;
    } catch {
        return null;
    }
}

type AuthGuardResult =
    | { profile: Profile; error: null }
    | { profile: null; error: Response };

/** Wajib login sebagai SUPER_ADMIN. Kembalikan error Response jika tidak. */
export async function requireSuperAdmin(): Promise<AuthGuardResult> {
    const profile = await getServerProfile();
    if (!profile) {
        return { profile: null, error: new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }) };
    }
    if (profile.role !== "SUPER_ADMIN") {
        return { profile: null, error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) };
    }
    return { profile, error: null };
}

/** Wajib login. Staff hanya bisa akses tenant mereka sendiri. Super admin boleh semua. */
export async function requireTenantAccess(tenantId: string): Promise<AuthGuardResult> {
    const profile = await getServerProfile();
    if (!profile) {
        return { profile: null, error: new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }) };
    }
    if (profile.role === "SUPER_ADMIN") {
        return { profile, error: null };
    }
    if (profile.tenant_id !== tenantId) {
        return { profile: null, error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) };
    }
    return { profile, error: null };
}

/**
 * Wajib login sebagai pengelola outlet: OWNER dari tenant tersebut, atau SUPER_ADMIN.
 * Dipakai untuk CRUD menu/kategori & pengaturan keuangan outlet oleh Owner.
 */
export async function requireTenantManager(tenantId: string): Promise<AuthGuardResult> {
    const result = await requireTenantAccess(tenantId);
    if (result.error) return result;
    if (result.profile.role !== "SUPER_ADMIN" && result.profile.role !== "OWNER") {
        return { profile: null, error: new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }) };
    }
    return result;
}

/**
 * staffService.ts — Client-side service untuk manajemen akun staf.
 *
 * Semua operasi diteruskan ke /api/admin/staff (server route)
 * agar SUPABASE_SERVICE_ROLE_KEY tidak pernah bocor ke browser.
 */

import { dedupeInFlight } from "@/lib/idempotency";
import type { Profile, UserRole } from "@/types";

export interface CreateStaffPayload {
  email: string;
  password: string;
  fullName: string;
  role: UserRole;
  tenantId: string | null;
  /** Opsional: PIN 4–6 digit untuk Quick Login (hanya CASHIER/KITCHEN/RUNNER) */
  pin?: string;
}

export interface StaffListItem extends Profile {
  // Profile sudah punya: id, user_id, tenant_id, full_name, role, is_active
  created_at?: string;
  /** True jika staf sudah punya PIN Quick Login (hash tidak pernah dikirim ke client) */
  has_pin?: boolean;
}

/** Buat akun staf baru (auth + profile) */
export async function createStaffAccount(
  payload: CreateStaffPayload
): Promise<{ success: boolean; profileId?: string; warning?: string; error?: string }> {
  const key = `createStaff:${payload.email.trim().toLowerCase()}:${payload.tenantId ?? ""}`;
  return dedupeInFlight(
    key,
    async () => {
      const res = await fetch("/api/admin/staff", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { success: false, error: data.error ?? `Gagal membuat akun (HTTP ${res.status})` };
      return { success: true, profileId: data.profileId, warning: data.warning };
    },
    5_000
  );
}

/** Ambil daftar staf per tenant */
export async function getStaffByTenant(tenantId: string): Promise<StaffListItem[]> {
  const res = await fetch(`/api/admin/staff?tenantId=${encodeURIComponent(tenantId)}`);
  if (!res.ok) return [];
  const data = await res.json();
  return data.staff ?? [];
}

/** Ambil semua staf semua tenant (hanya Super Admin) */
export async function getAllStaff(): Promise<StaffListItem[]> {
  const res = await fetch("/api/admin/staff");
  if (!res.ok) return [];
  const data = await res.json();
  return data.staff ?? [];
}

/** Toggle aktif/nonaktif akun staf */
export async function toggleStaffActive(profileId: string, isActive: boolean): Promise<boolean> {
  return dedupeInFlight(`toggleStaff:${profileId}:${isActive}`, async () => {
    const res = await fetch("/api/admin/staff", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId, isActive }),
    });
    return res.ok;
  });
}

/** Atur/ganti PIN Quick Login staf. Kirim null untuk menghapus PIN. */
export async function setStaffPin(profileId: string, pin: string | null): Promise<{ success: boolean; error?: string }> {
  return dedupeInFlight(`setStaffPin:${profileId}:${pin ?? "null"}`, async () => {
    const res = await fetch("/api/admin/staff", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ profileId, pin }),
    });
    if (res.ok) return { success: true };
    const data = await res.json().catch(() => ({}));
    return { success: false, error: data.error ?? "Gagal menyimpan PIN" };
  });
}

/** Hapus akun staf permanen (profiles + auth.users) */
export async function deleteStaffAccount(profileId: string): Promise<boolean> {
  return dedupeInFlight(`deleteStaff:${profileId}`, async () => {
    const res = await fetch(`/api/admin/staff?profileId=${encodeURIComponent(profileId)}`, {
      method: "DELETE",
    });
    return res.ok;
  });
}

/** Label display per role */
export const ROLE_LABEL: Record<UserRole, string> = {
  SUPER_ADMIN: "Super Admin",
  OWNER:       "Admin Outlet",
  CASHIER:     "Kasir",
  KITCHEN:     "Dapur",
  RUNNER:      "Runner",
};

/** Badge color per role */
export const ROLE_COLOR: Record<UserRole, { bg: string; text: string }> = {
  SUPER_ADMIN: { bg: "#ede9fe", text: "#6d28d9" },
  OWNER:       { bg: "#dbeafe", text: "#1e40af" },
  CASHIER:     { bg: "#d1fae5", text: "#065f46" },
  KITCHEN:     { bg: "#fef3c7", text: "#92400e" },
  RUNNER:      { bg: "#e0f2fe", text: "#0369a1" },
};

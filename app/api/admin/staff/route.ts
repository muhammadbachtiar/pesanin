/**
 * API Route: /api/admin/staff
 *
 * Endpoint untuk membuat akun staf baru (auth.users + profiles).
 * Memerlukan SUPABASE_SERVICE_ROLE_KEY (tidak pernah di-expose ke client).
 *
 * Hak akses:
 *   - SUPER_ADMIN: bisa buat semua role (OWNER, CASHIER, KITCHEN, RUNNER)
 *   - OWNER      : hanya bisa buat CASHIER, KITCHEN, RUNNER di tenant sendiri
 *
 * Body (POST):
 *   { email, password, fullName, role, tenantId, pin? }   // pin: 4–6 digit (CASHIER/KITCHEN/RUNNER)
 *
 * PATCH: { profileId, isActive? , pin? (string | null) }  — OWNER hanya untuk staf tenant-nya
 * DELETE: ?profileId=...                                   — OWNER hanya untuk staf tenant-nya
 *
 * Response:
 *   { success: true, profileId: "..." }
 *   { error: "..." }
 */

import { NextRequest, NextResponse } from "next/server";
import type { BusinessLogic, UserRole } from "@/types";
import { hashPin, isValidPin } from "@/lib/pin";
import { PIN_ELIGIBLE_ROLES } from "@/lib/rolePaths";
import { createSupabaseAdminClient, getServerProfile } from "@/lib/serverAuth";
import { normalizeBusinessLogic, validateStaffAssignment } from "@/lib/businessRules";

// Role yang boleh dikelola oleh OWNER (tidak termasuk OWNER/SUPER_ADMIN)
const OWNER_ALLOWED_ROLES: UserRole[] = ["CASHIER", "KITCHEN", "RUNNER"];

/**
 * Otorisasi operasi pada akun staf yang sudah ada (PATCH/DELETE).
 * - SUPER_ADMIN : boleh semua profil
 * - OWNER       : hanya profil CASHIER/KITCHEN/RUNNER di tenant-nya sendiri
 * Mengembalikan admin client jika lolos, atau NextResponse error.
 */
async function authorizeStaffTarget(
  _req: NextRequest,
  profileId: string
): Promise<{ adminSb: ReturnType<typeof createSupabaseAdminClient>; targetRole: UserRole } | NextResponse> {
  const requester = await getServerProfile();
  if (!requester) {
    return NextResponse.json({ error: "Unauthorized atau akun pemohon tidak aktif" }, { status: 401 });
  }
  if (!requester.is_active) {
    return NextResponse.json({ error: "Profile pemohon tidak ditemukan atau nonaktif" }, { status: 403 });
  }

  const adminSb = createSupabaseAdminClient();
  const { data: target, error: targetErr } = await adminSb
    .from("profiles")
    .select("id, tenant_id, role")
    .eq("id", profileId)
    .maybeSingle();
  if (targetErr || !target) {
    return NextResponse.json({ error: "Akun profil tidak ditemukan" }, { status: 404 });
  }

  if (requester.role === "SUPER_ADMIN") {
    return { adminSb, targetRole: target.role as UserRole };
  }
  if (
    requester.role === "OWNER" &&
    target.tenant_id === requester.tenant_id &&
    OWNER_ALLOWED_ROLES.includes(target.role as UserRole)
  ) {
    return { adminSb, targetRole: target.role as UserRole };
  }
  return NextResponse.json({ error: "Anda tidak berhak mengelola akun ini" }, { status: 403 });
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as {
      email?: string;
      password?: string;
      fullName?: string;
      role?: UserRole;
      tenantId?: string | null;
      pin?: string;
    };

    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    const password = typeof body.password === "string" ? body.password : "";
    const fullName = typeof body.fullName === "string" ? body.fullName.trim() : "";
    const role = body.role as UserRole;
    const rawTenantId =
      typeof body.tenantId === "string" && body.tenantId.trim().length > 0
        ? body.tenantId.trim()
        : null;
    const pin = typeof body.pin === "string" ? body.pin.trim() : "";

    // ── Validasi input dasar ──────────────────────────────────────────
    if (!email || !password || !role) {
      return NextResponse.json({ error: "email, password, dan role wajib diisi" }, { status: 400 });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ error: "Format email tidak valid" }, { status: 400 });
    }
    if (password.length < 8) {
      return NextResponse.json({ error: "Password minimal 8 karakter" }, { status: 400 });
    }
    if (pin) {
      if (!isValidPin(pin)) {
        return NextResponse.json({ error: "PIN harus 4–6 digit angka" }, { status: 400 });
      }
      if (!PIN_ELIGIBLE_ROLES.includes(role)) {
        return NextResponse.json({ error: `Role ${role} tidak memakai PIN login` }, { status: 400 });
      }
    }

    // ── Verifikasi session & profile pemohon via serverAuth (tanpa NextResponse.next) ──
    const requesterProfile = await getServerProfile();
    if (!requesterProfile) {
      return NextResponse.json({ error: "Unauthorized — silakan login terlebih dahulu" }, { status: 401 });
    }
    if (!requesterProfile.is_active) {
      return NextResponse.json({ error: "Profile pemohon nonaktif" }, { status: 403 });
    }

    const requesterRole = requesterProfile.role as UserRole;
    const requesterTenantId = (requesterProfile.tenant_id as string | null) ?? null;

    if (requesterRole !== "SUPER_ADMIN" && requesterRole !== "OWNER") {
      return NextResponse.json({ error: "Anda tidak memiliki hak untuk membuat akun staf" }, { status: 403 });
    }

    // Untuk OWNER yang tidak mengirim tenantId eksplisit, default ke tenant sendiri;
    // bila mengirim tenantId berbeda, validateStaffAssignment tetap menolak dengan 403.
    const candidateTenantId =
      requesterRole === "OWNER" ? (rawTenantId ?? requesterTenantId) : rawTenantId;

    const adminSb = createSupabaseAdminClient();

    // ── Ambil info tenant target bila bukan Platform (validasi pos_only & FK) ──
    let targetTenantPosOnly = false;
    if (candidateTenantId) {
      const { data: targetTenant, error: tenantErr } = await adminSb
        .from("tenants")
        .select("id, business_logic")
        .eq("id", candidateTenantId)
        .maybeSingle();

      if (tenantErr) {
        return NextResponse.json(
          { error: `Outlet/tenant tidak valid: ${tenantErr.message}` },
          { status: 400 }
        );
      }
      if (!targetTenant) {
        return NextResponse.json({ error: "Outlet/tenant tujuan tidak ditemukan" }, { status: 400 });
      }
      targetTenantPosOnly = Boolean(
        normalizeBusinessLogic(
          targetTenant.business_logic as Partial<BusinessLogic> | null
        ).pos_only
      );
    }

    // ── Validasi aturan role vs target tenant (Full Mode / POS-Only / Platform) ──
    const assignmentCheck = validateStaffAssignment({
      requesterRole,
      requesterTenantId,
      targetRole: role,
      targetTenantId: candidateTenantId,
      targetTenantPosOnly,
    });
    if (!assignmentCheck.ok) {
      return NextResponse.json({ error: assignmentCheck.error }, { status: assignmentCheck.status });
    }

    // Buat akun Auth
    const { data: newUser, error: createError } = await adminSb.auth.admin.createUser({
      email,
      password,
      email_confirm: true, // Langsung aktif tanpa perlu klik email konfirmasi
    });

    if (createError || !newUser?.user) {
      const msg = createError?.message ?? "Gagal membuat akun";
      const friendly = msg.toLowerCase().includes("already")
        ? "Email ini sudah terdaftar di sistem Auth"
        : msg;
      return NextResponse.json({ error: friendly }, { status: 400 });
    }

    // Insert profile
    const { data: newProfile, error: profileError } = await adminSb
      .from("profiles")
      .insert({
        user_id: newUser.user.id,
        tenant_id: assignmentCheck.normalizedTenantId,
        full_name: fullName || null,
        role,
        is_active: true,
      })
      .select("id")
      .single();

    if (profileError || !newProfile) {
      console.error("[API /admin/staff POST] profile insert failed:", profileError);
      // Rollback: hapus user auth jika profile gagal dibuat
      await adminSb.auth.admin.deleteUser(newUser.user.id);
      const errMsg = profileError?.message ?? "";
      if (errMsg.toLowerCase().includes("user_role") && errMsg.includes("RUNNER")) {
        return NextResponse.json(
          {
            error:
              "Role RUNNER belum terdaftar di enum user_role database Supabase. Jalankan PATCH 1 pada schema.sql (ALTER TYPE public.user_role ADD VALUE IF NOT EXISTS 'RUNNER').",
          },
          { status: 400 }
        );
      }
      return NextResponse.json(
        {
          error: errMsg ? `Gagal menyimpan profil staf: ${errMsg}` : "Gagal menyimpan profil staf",
        },
        { status: 500 }
      );
    }

    if (pin) {
      const { error: pinError } = await adminSb
        .from("staff_pins")
        .upsert(
          {
            profile_id: newProfile.id,
            pin_hash: hashPin(pin),
            failed_attempts: 0,
            locked_until: null,
            updated_at: new Date().toISOString(),
          },
          { onConflict: "profile_id" }
        );
      if (pinError) {
        // Akun tetap dibuat; owner/super-admin bisa atur ulang PIN dari tabel staf
        console.error("[API /admin/staff POST] simpan PIN gagal:", pinError);
        return NextResponse.json({
          success: true,
          profileId: newProfile.id,
          warning: "Akun dibuat, tetapi PIN gagal disimpan. Atur ulang PIN dari daftar staf.",
        });
      }
    }

    return NextResponse.json({ success: true, profileId: newProfile.id });
  } catch (err) {
    console.error("[API /admin/staff POST]", err);
    const msg = err instanceof Error ? err.message : "Internal server error";
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

/** GET — Ambil daftar staf berdasarkan tenantId (query param) */
export async function GET(req: NextRequest) {
  try {
    const tenantId = req.nextUrl.searchParams.get("tenantId");

    const requesterProfile = await getServerProfile();
    if (!requesterProfile) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!requesterProfile.is_active) {
      return NextResponse.json({ error: "Profile tidak ditemukan atau nonaktif" }, { status: 403 });
    }

    const requesterRole = requesterProfile.role as UserRole;
    const requesterTenantId = (requesterProfile.tenant_id as string | null) ?? null;

    // Validasi: OWNER hanya bisa lihat staf tenant sendiri
    if (requesterRole === "OWNER") {
      if (!tenantId || tenantId !== requesterTenantId) {
        return NextResponse.json({ error: "Tidak diizinkan melihat staf tenant lain" }, { status: 403 });
      }
    } else if (requesterRole !== "SUPER_ADMIN") {
      return NextResponse.json({ error: "Tidak diizinkan" }, { status: 403 });
    }

    const adminSb = createSupabaseAdminClient();

    let query = adminSb.from("profiles").select("*");
    if (tenantId) query = query.eq("tenant_id", tenantId);
    if (requesterRole === "OWNER") {
      // OWNER hanya lihat staf-nya, bukan akun OWNER/SA
      query = query.in("role", OWNER_ALLOWED_ROLES);
    }

    const { data, error } = await query.order("created_at");
    if (error) return NextResponse.json({ error: error.message }, { status: 500 });

    // Tandai staf yang sudah punya PIN (hash tidak pernah dikirim ke client)
    const rows = data ?? [];
    const ids = rows.map((r) => r.id);
    const { data: pinRows } = ids.length
      ? await adminSb.from("staff_pins").select("profile_id").in("profile_id", ids)
      : { data: [] as { profile_id: string }[] };
    const hasPin = new Set((pinRows ?? []).map((p) => p.profile_id));

    return NextResponse.json({
      staff: rows.map((r) => ({ ...r, has_pin: hasPin.has(r.id) })),
    });
  } catch (err) {
    console.error("[API /admin/staff GET]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/**
 * PATCH — Ubah akun staf.
 *   { profileId, isActive }  → aktifkan/nonaktifkan
 *   { profileId, pin }       → atur/ganti PIN (string 4–6 digit) atau hapus (null)
 */
export async function PATCH(req: NextRequest) {
  try {
    const { profileId, isActive, pin } = await req.json() as {
      profileId: string;
      isActive?: boolean;
      pin?: string | null;
    };
    if (!profileId) return NextResponse.json({ error: "profileId wajib diisi" }, { status: 400 });

    const auth = await authorizeStaffTarget(req, profileId);
    if (auth instanceof NextResponse) return auth;
    const { adminSb, targetRole } = auth;

    if (typeof isActive === "boolean") {
      const { error } = await adminSb.from("profiles").update({ is_active: isActive }).eq("id", profileId);
      if (error) return NextResponse.json({ error: error.message }, { status: 500 });
    }

    if (pin !== undefined) {
      if (pin === null) {
        await adminSb.from("staff_pins").delete().eq("profile_id", profileId);
      } else {
        if (!isValidPin(pin)) {
          return NextResponse.json({ error: "PIN harus 4–6 digit angka" }, { status: 400 });
        }
        if (!PIN_ELIGIBLE_ROLES.includes(targetRole)) {
          return NextResponse.json({ error: `Role ${targetRole} tidak memakai PIN login` }, { status: 400 });
        }
        const { error } = await adminSb.from("staff_pins").upsert({
          profile_id: profileId,
          pin_hash: hashPin(pin),
          failed_attempts: 0,
          locked_until: null,
          updated_at: new Date().toISOString(),
        });
        if (error) {
          const isMissingTable = error.message.toLowerCase().includes("staff_pins") && error.message.toLowerCase().includes("schema cache");
          if (isMissingTable) {
            return NextResponse.json(
              { error: "Fitur Quick PIN belum aktif: tabel staff_pins belum dimigrasikan dari schema.sql (PATCH 8)." },
              { status: 400 }
            );
          }
          return NextResponse.json({ error: error.message }, { status: 500 });
        }
      }
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[API /admin/staff PATCH]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

/** DELETE — Hapus akun staf permanen (profiles + auth.users) */
export async function DELETE(req: NextRequest) {
  try {
    const profileId = req.nextUrl.searchParams.get("profileId");
    if (!profileId) return NextResponse.json({ error: "profileId wajib disertakan" }, { status: 400 });

    const auth = await authorizeStaffTarget(req, profileId);
    if (auth instanceof NextResponse) return auth;
    const { adminSb } = auth;

    // Ambil user_id auth dari profile
    const { data: prof, error: getErr } = await adminSb
      .from("profiles")
      .select("id, user_id, role")
      .eq("id", profileId)
      .single();

    if (getErr || !prof) {
      return NextResponse.json({ error: "Akun profil tidak ditemukan" }, { status: 404 });
    }

    // Hapus dari profiles (staff_pins ikut terhapus via ON DELETE CASCADE)
    await adminSb.from("profiles").delete().eq("id", profileId);

    // Hapus dari auth.users
    if (prof.user_id) {
      await adminSb.auth.admin.deleteUser(prof.user_id);
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    console.error("[API /admin/staff DELETE]", err);
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

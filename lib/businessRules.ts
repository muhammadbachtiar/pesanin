import type { BusinessLogic, OrderType, UserRole } from "@/types";

export const VALID_USER_ROLES: UserRole[] = [
  "SUPER_ADMIN",
  "OWNER",
  "CASHIER",
  "KITCHEN",
  "RUNNER",
];

/**
 * Resolves which staff roles can be registered depending on the requester's role
 * and the selected target (Platform vs Tenant Full Mode vs Tenant POS-Only Mode).
 */
export function getAssignableRolesForTarget(params: {
  requesterRole: UserRole;
  isPlatform?: boolean;
  isPosOnly?: boolean;
}): UserRole[] {
  const { requesterRole, isPlatform = false, isPosOnly = false } = params;

  if (requesterRole === "SUPER_ADMIN") {
    if (isPlatform) return ["SUPER_ADMIN"];
    return isPosOnly
      ? ["OWNER", "CASHIER"]
      : ["OWNER", "CASHIER", "KITCHEN", "RUNNER"];
  }

  if (requesterRole === "OWNER") {
    if (isPlatform) return [];
    return isPosOnly ? ["CASHIER"] : ["CASHIER", "KITCHEN", "RUNNER"];
  }

  return [];
}

export type StaffAssignmentValidationResult =
  | { ok: true; normalizedTenantId: string | null }
  | { ok: false; status: number; error: string };

/**
 * Validates staff registration/role assignment rules across Super Admin & Owner Tenant,
 * ensuring POS-Only tenants never receive KITCHEN/RUNNER accounts and Platform never
 * receives outlet-scoped roles.
 */
export function validateStaffAssignment(params: {
  requesterRole: UserRole;
  requesterTenantId: string | null;
  targetRole: UserRole;
  targetTenantId: string | null | undefined;
  targetTenantPosOnly?: boolean;
}): StaffAssignmentValidationResult {
  const { requesterRole, requesterTenantId, targetRole, targetTenantId, targetTenantPosOnly = false } = params;

  if (requesterRole !== "SUPER_ADMIN" && requesterRole !== "OWNER") {
    return {
      ok: false,
      status: 403,
      error: "Akses ditolak: hanya Super Admin atau Owner yang dapat mengelola akun staf",
    };
  }

  if (!VALID_USER_ROLES.includes(targetRole)) {
    return { ok: false, status: 400, error: "Role akun tidak valid" };
  }

  const normalizedTenantId =
    typeof targetTenantId === "string" && targetTenantId.trim().length > 0
      ? targetTenantId.trim()
      : null;

  if (requesterRole === "OWNER") {
    if (!requesterTenantId) {
      return { ok: false, status: 403, error: "Akun Owner tidak terikat dengan outlet mana pun" };
    }
    if (!normalizedTenantId || normalizedTenantId !== requesterTenantId) {
      return {
        ok: false,
        status: 403,
        error: "Owner hanya boleh mendaftarkan akun staf di outlet sendiri",
      };
    }
    if (targetRole === "SUPER_ADMIN" || targetRole === "OWNER") {
      return {
        ok: false,
        status: 403,
        error: "Owner hanya dapat membuat akun staf operasional (Kasir/Dapur/Runner)",
      };
    }
    const allowed = getAssignableRolesForTarget({
      requesterRole: "OWNER",
      isPlatform: false,
      isPosOnly: Boolean(targetTenantPosOnly),
    });
    if (!allowed.includes(targetRole)) {
      return {
        ok: false,
        status: 400,
        error: "Outlet mode POS-Only hanya mendukung akun CASHIER (tanpa Dapur/Runner)",
      };
    }
    return { ok: true, normalizedTenantId: requesterTenantId };
  }

  // SUPER_ADMIN
  if (!normalizedTenantId) {
    if (targetRole !== "SUPER_ADMIN") {
      return {
        ok: false,
        status: 400,
        error: "Akun dengan role outlet (Owner/Kasir/Dapur/Runner) wajib memilih outlet/tenant tujuan",
      };
    }
    return { ok: true, normalizedTenantId: null };
  }

  if (targetRole === "SUPER_ADMIN") {
    return {
      ok: false,
      status: 400,
      error: "Role SUPER_ADMIN hanya dapat didaftarkan pada target Platform, bukan di dalam outlet",
    };
  }

  const allowed = getAssignableRolesForTarget({
    requesterRole: "SUPER_ADMIN",
    isPlatform: false,
    isPosOnly: Boolean(targetTenantPosOnly),
  });
  if (!allowed.includes(targetRole)) {
    return {
      ok: false,
      status: 400,
      error: "Outlet mode POS-Only hanya mendukung akun OWNER dan CASHIER (tanpa Dapur/Runner)",
    };
  }

  return { ok: true, normalizedTenantId };
}

/**
 * Normalizes tenant business rules so POS-Only outlets are strictly locked
 * to queue numbering, pre-paid timing, and no manual cashier verification.
 */
export function normalizeBusinessLogic(
  raw?: Partial<BusinessLogic> | null
): BusinessLogic {
  const posOnly = Boolean(raw?.pos_only);
  return {
    payment_timing: posOnly ? "prepaid" : raw?.payment_timing === "postpaid" ? "postpaid" : "prepaid",
    payment_mode: raw?.payment_mode === "gateway" ? "gateway" : "manual",
    numbering: posOnly ? "queue" : raw?.numbering === "table" ? "table" : "queue",
    require_cashier_verification: posOnly ? false : Boolean(raw?.require_cashier_verification),
    pos_only: posOnly,
  };
}

/**
 * Table numbering only applies to Full Mode outlets with `numbering === "table"`
 * on Dine-In orders. POS-Only outlets always operate with queue + customer name.
 */
export function isTableOrderMode(
  logic?: Partial<BusinessLogic> | null,
  orderType?: OrderType | null
): boolean {
  if (!logic || logic.pos_only) return false;
  if (orderType === "takeaway") return false;
  return logic.numbering === "table";
}

/**
 * Normalizes table numbers for conflict detection so "05", "005", and "5"
 * resolve to the same physical table identity.
 */
export function normalizeTableNumber(raw?: string | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  if (/^\d+$/.test(trimmed)) {
    return trimmed.replace(/^0+(?=\d)/, "");
  }
  return trimmed.toLowerCase();
}

export function isSameTableNumber(a?: string | null, b?: string | null): boolean {
  const normA = normalizeTableNumber(a);
  const normB = normalizeTableNumber(b);
  return Boolean(normA && normB && normA === normB);
}

"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion, AnimatePresence } from "framer-motion";
import { signIn, signOut, getCurrentProfile } from "@/services/authService";
import { getSupabaseClient } from "@/lib/supabase";
import { getRoleHome } from "@/lib/rolePaths";
import { TenantFinder } from "@/components/auth/TenantFinder";
import {
  EyeOutlined,
  EyeInvisibleOutlined,
  ShopOutlined,
  CloseOutlined,
  MailOutlined,
  LockOutlined,
  ArrowRightOutlined
} from "@ant-design/icons";

export default function LoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [showFinderModal, setShowFinderModal] = useState(false);

  /** Cari slug outlet dari tenant_id */
  const resolveSlug = async (tenantId: string) => {
    const { data: tenant } = await getSupabaseClient()
      .from("tenants")
      .select("slug")
      .eq("id", tenantId)
      .single();
    return (tenant?.slug as string | undefined) ?? null;
  };

  // Sudah punya sesi aktif → langsung ke halaman role-nya
  useEffect(() => {
    let alive = true;
    getCurrentProfile().then(async (p) => {
      if (!alive || !p) return;
      if (p.role === "SUPER_ADMIN") {
        router.replace("/super-admin");
        return;
      }
      if (p.tenant_id) {
        const slug = await resolveSlug(p.tenant_id);
        if (alive && slug) router.replace(getRoleHome(p.role, slug));
      }
    });
    return () => { alive = false; };
  }, [router]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError("");
    try {
      const { error: authError } = await signIn(email, password);
      if (authError) {
        setError("Email atau password yang Anda masukkan salah.");
        setLoading(false);
        return;
      }
      const profile = await getCurrentProfile();
      if (!profile) {
        await signOut();
        setError("Akun tidak ditemukan atau tidak aktif.");
        setLoading(false);
        return;
      }
      if (profile.role === "SUPER_ADMIN") {
        await signOut();
        setError("Akun Super Admin masuk melalui halaman khusus: /admin-login.");
        setLoading(false);
        return;
      }
      if (!profile.tenant_id) {
        await signOut();
        setError("Akun belum terhubung ke outlet mana pun. Hubungi administrator.");
        setLoading(false);
        return;
      }
      const slug = await resolveSlug(profile.tenant_id);
      if (!slug) {
        await signOut();
        setError("Konfigurasi outlet tidak ditemukan.");
        setLoading(false);
        return;
      }
      router.push(getRoleHome(profile.role, slug));
    } catch (err) {
      console.error(err);
      setError("Terjadi kesalahan sistem. Silakan coba lagi.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="theme-admin min-h-screen bg-[#F8FAFC] relative overflow-hidden flex flex-col justify-between selection:bg-[#0F172A] selection:text-white text-[#0F172A]">

      {/* ── Crisp Executive Architectural Grid Backdrop ── */}
      <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,#E2E8F0_1px,transparent_1px),linear-gradient(to_bottom,#E2E8F0_1px,transparent_1px)] bg-[size:3.5rem_3.5rem] [mask-image:radial-gradient(ellipse_75%_65%_at_50%_40%,#000_50%,transparent_100%)] opacity-45" />

      {/* ── Main Centered Container ── */}
      <div className="relative flex-1 flex items-center justify-center px-4 sm:px-6 py-12 lg:py-20">
        <div className="max-w-5xl w-full grid grid-cols-1 lg:grid-cols-12 gap-10 lg:gap-16 items-center">

          {/* ── Left Column: Brand & Clear Tagline ── */}
          <div className="lg:col-span-7 text-center lg:text-left space-y-4 lg:pr-8">
            <div className="inline-flex items-center gap-3">
              <div className="w-12 h-12 rounded-[8px] bg-[#0F172A] flex items-center justify-center shadow-admin-md">
                <ShopOutlined className="text-white text-xl font-bold" />
              </div>
              <span className="font-headline text-3xl sm:text-4xl font-extrabold text-[#0F172A] tracking-tight">
                pesanin
              </span>
            </div>

            <h1 className="font-headline text-3xl sm:text-4xl lg:text-[44px] font-bold text-[#0F172A] tracking-tight leading-[1.15]">
              Sistem Kiosk &amp; POS Pintar untuk <span className="text-[#059669]">Outlet Modern.</span>
            </h1>

            <p className="text-base sm:text-lg text-[#64748B] font-normal leading-relaxed max-w-lg mx-auto lg:mx-0">
              Kelola transaksi kasir, monitor pesanan dapur, dan kiosk mandiri dalam satu ekosistem realtime yang terintegrasi.
            </p>
          </div>

          {/* ── Right Column: Executive Auth Card ── */}
          <div className="lg:col-span-5 w-full max-w-[430px] mx-auto">
            <div className="bg-white rounded-[12px] shadow-admin-lg border border-[#E2E8F0] p-7 sm:p-8 space-y-6">

              <div>
                <h2 className="font-headline text-xl font-bold text-[#0F172A] tracking-tight">
                  Selamat Datang
                </h2>
                <p className="text-xs text-[#64748B] mt-1">
                  Masuk menggunakan email outlet atau akun manajemen Anda.
                </p>
              </div>

              <form onSubmit={handleLogin} className="space-y-4">

                {/* Email Input */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-semibold text-[#64748B] uppercase tracking-wider block">
                    Alamat Email
                  </label>
                  <div className="relative group">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#64748B] group-focus-within:text-[#0F172A] transition-colors pointer-events-none">
                      <MailOutlined className="text-sm" />
                    </span>
                    <input
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      required
                      autoComplete="email"
                      placeholder="kasir@restoran.com"
                      className="w-full h-[42px] pl-10 pr-4 rounded-[8px] border border-[#E2E8F0] bg-[#F8FAFC] text-[#0F172A] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#0F172A] focus:ring-2 focus:ring-[#0F172A]/10 outline-none transition-all font-medium text-sm"
                    />
                  </div>
                </div>

                {/* Password Input */}
                <div className="space-y-1.5">
                  <label className="text-[11px] font-semibold text-[#64748B] uppercase tracking-wider block">
                    Kata Sandi
                  </label>
                  <div className="relative group">
                    <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#64748B] group-focus-within:text-[#0F172A] transition-colors pointer-events-none">
                      <LockOutlined className="text-sm" />
                    </span>
                    <input
                      type={showPassword ? "text" : "password"}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      required
                      autoComplete="current-password"
                      placeholder="••••••••"
                      className="w-full h-[42px] pl-10 pr-11 rounded-[8px] border border-[#E2E8F0] bg-[#F8FAFC] text-[#0F172A] placeholder:text-[#94A3B8] focus:bg-white focus:border-[#0F172A] focus:ring-2 focus:ring-[#0F172A]/10 outline-none transition-all font-medium text-sm"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#0F172A] transition-colors p-1 cursor-pointer"
                      aria-label={showPassword ? "Sembunyikan kata sandi" : "Tampilkan kata sandi"}
                    >
                      {showPassword ? (
                        <EyeInvisibleOutlined className="text-base" />
                      ) : (
                        <EyeOutlined className="text-base" />
                      )}
                    </button>
                  </div>
                </div>

                {/* Error Banner */}
                <AnimatePresence mode="wait">
                  {error && (
                    <motion.div
                      initial={{ opacity: 0, y: -6, scale: 0.98 }}
                      animate={{ opacity: 1, y: 0, scale: 1 }}
                      exit={{ opacity: 0, y: -6, scale: 0.98 }}
                      className="p-3 rounded-[8px] border border-red-200 bg-red-50 text-[#EF4444] text-xs font-semibold flex items-center gap-2"
                    >
                      <span>⚠️</span>
                      <span>{error}</span>
                    </motion.div>
                  )}
                </AnimatePresence>

                {/* Submit Button */}
                <button
                  type="submit"
                  disabled={loading}
                  className="w-full h-[46px] rounded-[8px] bg-[#0F172A] hover:bg-[#020617] text-white font-semibold text-sm shadow-admin-md transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed flex items-center justify-center gap-2 mt-2"
                >
                  {loading ? (
                    <>
                      <svg className="animate-spin h-4 w-4 text-white" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                      </svg>
                      <span>Memverifikasi Akun...</span>
                    </>
                  ) : (
                    <>
                      <span>Masuk ke Dashboard</span>
                      <ArrowRightOutlined className="text-xs" />
                    </>
                  )}
                </button>
              </form>

              {/* Divider */}
              <div className="relative my-5">
                <div className="absolute inset-0 flex items-center">
                  <div className="w-full border-t border-[#E2E8F0]" />
                </div>
                <div className="relative flex justify-center text-[11px] font-semibold uppercase tracking-wider text-[#64748B]">
                  <span className="bg-white px-3">atau</span>
                </div>
              </div>

              {/* Secondary Button: Modal Cari Outlet */}
              <div>
                <button
                  type="button"
                  onClick={() => setShowFinderModal(true)}
                  className="w-full h-[44px] rounded-[8px] bg-[#059669]/10 hover:bg-[#059669]/15 text-[#059669] font-semibold text-sm border border-[#059669]/25 transition-all flex items-center justify-center gap-2 cursor-pointer"
                >
                  <span>🔍 Cari Outlet Saya (PIN Cepat)</span>
                </button>
              </div>

            </div>

            {/* Platform Admin Note below card */}
            <div className="text-center text-xs text-[#64748B] mt-6">
              Pengelola platform?{" "}
              <Link href="/admin-login" className="font-semibold text-[#0F172A] hover:text-[#059669] hover:underline transition-colors">
                Masuk Admin Platform &rarr;
              </Link>
            </div>

          </div>

        </div>
      </div>

      {/* ── Modal Cari Outlet ── */}
      <AnimatePresence>
        {showFinderModal && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowFinderModal(false)}
              className="absolute inset-0 bg-[#0F172A]/40 backdrop-blur-xs"
            />
            <motion.div
              initial={{ opacity: 0, scale: 0.95, y: 12 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.95, y: 12 }}
              className="relative bg-white rounded-[12px] shadow-admin-lg border border-[#E2E8F0] max-w-lg w-full p-6 sm:p-7 z-10 space-y-4"
            >
              <div className="flex items-center justify-between border-b border-[#E2E8F0] pb-4">
                <div>
                  <h3 className="font-headline text-lg font-bold text-[#0F172A] tracking-tight">Cari Outlet Restoran</h3>
                  <p className="text-xs text-[#64748B] mt-0.5">Pilih outlet Anda untuk login via PIN Cepat atau Kiosk</p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowFinderModal(false)}
                  className="w-8 h-8 rounded-[8px] bg-[#F8FAFC] hover:bg-[#E2E8F0] flex items-center justify-center text-[#64748B] hover:text-[#0F172A] transition-colors cursor-pointer text-xs font-bold"
                  aria-label="Tutup dialog"
                >
                  <CloseOutlined />
                </button>
              </div>

              <TenantFinder theme="light" />
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* ── Simple Minimal Footer ── */}
      <footer className="py-5 px-4 text-center text-xs text-[#64748B] border-t border-[#E2E8F0] bg-white">
        Pesanin F&amp;B Platform &copy; 2026. All rights reserved.
      </footer>

    </div>
  );
}

"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AnimatePresence, motion } from "framer-motion";
import {
  ArrowRightOutlined,
  EyeInvisibleOutlined,
  EyeOutlined,
  LockOutlined,
  MailOutlined,
  SafetyCertificateOutlined,
} from "@ant-design/icons";
import { getCurrentProfile, signIn, signOut } from "@/services/authService";

export default function AdminLoginPage() {
  const router = useRouter();
  const [checking, setChecking] = useState(true);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const submittingRef = useRef(false);

  // Sudah login sebagai Super Admin → langsung ke dashboard
  useEffect(() => {
    let alive = true;
    getCurrentProfile().then((p) => {
      if (!alive) return;
      if (p?.role === "SUPER_ADMIN") router.replace("/super-admin");
      else setChecking(false);
    });
    return () => {
      alive = false;
    };
  }, [router]);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (loading || submittingRef.current) return;
    submittingRef.current = true;
    setLoading(true);
    setError("");
    try {
      const { error: authError } = await signIn(email, password);
      if (authError) {
        setError("Email atau password yang Anda masukkan salah.");
        return;
      }
      const profile = await getCurrentProfile();
      if (!profile || profile.role !== "SUPER_ADMIN") {
        await signOut();
        setError("Akun ini tidak memiliki akses Super Admin.");
        return;
      }
      router.replace("/super-admin");
    } catch (err) {
      console.error(err);
      setError("Terjadi kesalahan sistem. Silakan coba lagi.");
    } finally {
      submittingRef.current = false;
      setLoading(false);
    }
  };

  if (checking) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#F8FAFC]">
        <div className="w-10 h-10 border-4 border-[#0F172A] border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  return (
    <main className="theme-admin relative min-h-screen overflow-hidden bg-[#F8FAFC] flex items-center justify-center p-6">
      <div className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,#E2E8F0_1px,transparent_1px),linear-gradient(to_bottom,#E2E8F0_1px,transparent_1px)] bg-[size:3.5rem_3.5rem] [mask-image:radial-gradient(ellipse_60%_60%_at_50%_40%,#000_55%,transparent_100%)] opacity-45" />

      <motion.div
        initial={{ opacity: 0, y: 20, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: "spring", stiffness: 120, damping: 18 }}
        className="relative w-full max-w-md"
      >
        <div className="flex flex-col items-center text-center mb-7">
          <div className="w-14 h-14 rounded-[8px] bg-[#0F172A] flex items-center justify-center shadow-admin-md">
            <SafetyCertificateOutlined className="text-white text-2xl" />
          </div>
          <span className="mt-4 chip-admin inline-flex items-center gap-1.5 bg-[#059669]/10 text-[#059669] border border-[#059669]/25 px-3 py-1">
            Platform Control
          </span>
          <h1 className="mt-3 text-3xl font-headline font-bold text-[#0F172A] tracking-tight">
            Admin Pesanin
          </h1>
          <p className="text-sm text-[#64748B] mt-1.5 max-w-xs">
            Akses khusus pengelola platform: tenant, billing, dan konfigurasi sistem.
          </p>
        </div>

        <form
          onSubmit={handleLogin}
          className="rounded-[12px] bg-white border border-[#E2E8F0] shadow-admin-lg p-6 sm:p-7 space-y-5"
        >
          <div className="space-y-1.5">
            <label htmlFor="admin-login-email" className="text-[11px] font-semibold text-[#64748B] uppercase tracking-wider block">
              Email Super Admin
            </label>
            <div className="relative group">
              <MailOutlined className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#64748B] group-focus-within:text-[#0F172A] text-sm transition-colors" />
              <input
                id="admin-login-email"
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="admin@pesanin.id"
                className="w-full h-[42px] pl-10 pr-4 rounded-[8px] bg-[#F8FAFC] border border-[#E2E8F0] text-[#0F172A] placeholder-[#94A3B8] text-sm font-medium outline-none focus:bg-white focus:border-[#0F172A] focus:ring-2 focus:ring-[#0F172A]/10 transition-all"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="admin-login-password" className="text-[11px] font-semibold text-[#64748B] uppercase tracking-wider block">
              Password
            </label>
            <div className="relative group">
              <LockOutlined className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#64748B] group-focus-within:text-[#0F172A] text-sm transition-colors" />
              <input
                id="admin-login-password"
                type={showPassword ? "text" : "password"}
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="••••••••"
                className="w-full h-[42px] pl-10 pr-11 rounded-[8px] bg-[#F8FAFC] border border-[#E2E8F0] text-[#0F172A] placeholder-[#94A3B8] text-sm font-medium outline-none focus:bg-white focus:border-[#0F172A] focus:ring-2 focus:ring-[#0F172A]/10 transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPassword((s) => !s)}
                className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#0F172A] transition-colors cursor-pointer"
                aria-label={showPassword ? "Sembunyikan password" : "Tampilkan password"}
              >
                {showPassword ? <EyeInvisibleOutlined /> : <EyeOutlined />}
              </button>
            </div>
          </div>

          <AnimatePresence mode="wait">
            {error && (
              <motion.p
                role="alert"
                initial={{ opacity: 0, y: -8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: -8 }}
                className="text-xs font-semibold text-[#EF4444] bg-red-50 border border-red-200 rounded-[8px] py-2.5 px-3"
              >
                ⚠️ {error}
              </motion.p>
            )}
          </AnimatePresence>

          <motion.button
            id="admin-login-submit"
            type="submit"
            disabled={loading}
            whileTap={{ scale: 0.98 }}
            className="w-full h-[46px] flex items-center justify-center gap-2 rounded-[8px] bg-[#0F172A] hover:bg-[#020617] text-white text-sm font-semibold shadow-admin-md transition-all cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {loading ? (
              "Memverifikasi..."
            ) : (
              <>
                Masuk ke Platform <ArrowRightOutlined className="text-xs" />
              </>
            )}
          </motion.button>
        </form>

        <div className="mt-6 text-center space-y-2">
          <Link href="/login" className="text-xs font-medium text-[#64748B] hover:text-[#059669] transition-colors">
            Staf atau pemilik outlet? Masuk di sini →
          </Link>
          <p className="text-[11px] text-[#94A3B8]">Pesanin F&amp;B Platform © 2026</p>
        </div>
      </motion.div>
    </main>
  );
}

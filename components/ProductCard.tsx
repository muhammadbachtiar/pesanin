"use client";

import React from "react";
import { motion } from "framer-motion";
import type { Product } from "@/types";

export interface ProductCardProps {
  product: Product;
  role: "cashier" | "kiosk";
  quantity: number;
  primaryColor?: string;
  secondaryColor?: string;
  /** Jika true, tampilkan badge "Sisa N" di card (khusus Kasir). Kiosk tidak perlu tahu angka stok. */
  showStockBadge?: boolean;
  onAddToCart: (product: Product) => void;
  onUpdateQuantity?: (product: Product, newQty: number) => void;
  onOpenDetail?: (product: Product) => void;
}

/** Label key → display config */
const LABEL_CONFIG: Record<string, { emoji: string; text: string; bg: string; color: string }> = {
  spicy:         { emoji: "🌶️", text: "Pedas",      bg: "#fee2e2", color: "#b91c1c" },
  vegetarian:    { emoji: "🥦", text: "Vegetarian", bg: "#dcfce7", color: "#15803d" },
  vegan:         { emoji: "🌱", text: "Vegan",       bg: "#d1fae5", color: "#065f46" },
  best_seller:   { emoji: "🔥", text: "Terlaris",   bg: "#fef3c7", color: "#b45309" },
  new:           { emoji: "", text: "Baru",         bg: "#ede9fe", color: "#6d28d9" },
  halal:         { emoji: "☪️", text: "Halal",        bg: "#d1fae5", color: "#047857" },
  contains_nuts: { emoji: "🥜", text: "Kacang",     bg: "#fef3c7", color: "#92400e" },
  gluten_free:   { emoji: "🌾", text: "Non-Gluten", bg: "#e0f2fe", color: "#0369a1" },
};

function getLabelCfg(label: string) {
  return LABEL_CONFIG[label] ?? {
    emoji: "",
    text: label.replace(/_/g, " "),
    bg: "#f1f5f9",
    color: "#475569",
  };
}

export const ProductCard: React.FC<ProductCardProps> = ({
  product,
  role,
  quantity,
  primaryColor = "#6366f1",
  secondaryColor = "var(--tenant-secondary, #ec4899)",
  showStockBadge = false,
  onAddToCart,
  onUpdateQuantity,
  onOpenDetail,
}) => {
  const isCashier = role === "cashier";
  const isKiosk   = role === "kiosk";

  // Produk dianggap habis jika is_available = false ATAU stock_count sudah 0
  const isOutOfStock =
    !product.is_available ||
    (product.stock_count !== null && product.stock_count <= 0);

  // Badge "Sisa N" hanya muncul di Kasir, ketika stok <= 5 dan belum habis
  const showLowStock =
    showStockBadge &&
    product.stock_count !== null &&
    product.stock_count > 0 &&
    product.stock_count <= 5;

  // Hitung diskon promo jika discount_price valid & lebih murah dari base_price
  const hasPromo =
    product.discount_price !== null &&
    product.discount_price !== undefined &&
    product.discount_price > 0 &&
    product.discount_price < product.base_price;

  const effectivePrice = hasPromo ? product.discount_price! : product.base_price;
  const discountPct = hasPromo
    ? Math.round(((product.base_price - product.discount_price!) / product.base_price) * 100)
    : 0;

  const handleDecrease = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onUpdateQuantity) onUpdateQuantity(product, Math.max(0, quantity - 1));
  };

  const handleIncrease = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (onUpdateQuantity) onUpdateQuantity(product, quantity + 1);
    else onAddToCart(product);
  };

  const rawLabels = Array.from(
    new Set(
      [...(product.is_featured ? ["best_seller"] : []), ...(product.labels ?? [])]
        .map((l) => (typeof l === "string" ? l.trim() : ""))
        .filter(Boolean)
    )
  ).slice(0, 3);

  return (
    <motion.div
      whileTap={isOutOfStock ? undefined : { scale: 0.97 }}
      // ── Root card: NO onClick — each zone handles its own click ──
      className="relative text-left rounded-[12px] bg-white transition-all flex flex-col select-none group overflow-hidden"
      style={{
        border: isOutOfStock
          ? "1px solid #E2E8F0"
          : quantity > 0
          ? `2px solid ${primaryColor}`
          : "1px solid rgba(15, 23, 42, 0.06)",
        boxShadow: isOutOfStock
          ? "0 1px 3px rgba(15, 23, 42, 0.04)"
          : quantity > 0
          ? `0 4px 16px rgba(15, 23, 42, 0.1), 0 0 0 3px ${primaryColor}20`
          : hasPromo
          ? "0 4px 14px rgba(234, 88, 12, 0.1)"
          : "0 2px 6px rgba(15, 23, 42, 0.06)",
        opacity: isOutOfStock ? 0.55 : 1,
        pointerEvents: isOutOfStock ? "none" : "auto",
      }}
    >
      {/* ═══════════ IMAGE ZONE (1:1 Ratio — Tema 2) ═══════════
          Cashier → tap adds to cart
          Kiosk   → tap opens detail modal
      ════════════════════════════════════════════════════════ */}
      <div
        className="relative w-full aspect-square flex-shrink-0 overflow-hidden bg-[#F8FAFC] cursor-pointer"
        onClick={() => {
          if (isCashier) onAddToCart(product);
          else if (isKiosk && onOpenDetail) onOpenDetail(product);
        }}
      >
        {product.image_urls[0] ? (
          <img
            src={product.image_urls[0]}
            alt={product.name}
            className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-300"
          />
        ) : (
          <div className="w-full h-full flex items-center justify-center text-4xl bg-[#F8FAFC]">
            🍽️
          </div>
        )}

        {/* Qty badge – top right over image */}
        {quantity > 0 && !isOutOfStock && (
          <span
            className="absolute top-2 right-2 min-w-[26px] h-[26px] px-1.5 rounded-full text-white text-[11px] font-mono-num font-bold flex items-center justify-center shadow-pos-md border-2 border-white z-10"
            style={{ background: primaryColor }}
          >
            {quantity}×
          </span>
        )}

        {/* Badge Promo Diskon – top left over image (#EA580C → #DC2626) */}
        {hasPromo && !isOutOfStock && (
          <span className="absolute top-2 left-2 bg-gradient-to-r from-[#EA580C] to-[#DC2626] text-white text-[10px] font-mono-num font-bold px-2.5 py-0.5 rounded-full z-10 shadow-md flex items-center gap-0.5 border border-white/40">
            <span>🔥</span> -{discountPct}%
          </span>
        )}

        {/* Badge HABIS — tampil di semua role ketika out of stock */}
        {isOutOfStock && (
          <div className="absolute inset-0 flex items-center justify-center z-20 bg-[#0F172A]/45 backdrop-blur-[1px]">
            <span className="bg-[#0F172A]/95 text-white text-[10px] font-display font-bold px-3 py-1 rounded-full tracking-wider uppercase shadow-md">
              Habis
            </span>
          </div>
        )}

        {/* Badge "Sisa N" — hanya di Kasir (showStockBadge) */}
        {showLowStock && !isOutOfStock && (
          <span
            className={`absolute ${hasPromo ? "top-8" : "top-2"} left-2 bg-[#FEF3C7] text-[#D97706] border border-[#D97706]/30 text-[9px] font-mono-num font-bold px-2 py-0.5 rounded-full z-10 shadow-xs`}
          >
            Sisa {product.stock_count}
          </span>
        )}

        {/* Kiosk: label overlay strip at bottom of image */}
        {isKiosk && rawLabels.length > 0 && (
          <div
            className="absolute bottom-0 left-0 right-0 px-2 py-1.5 flex flex-wrap gap-1"
            style={{ background: "linear-gradient(to top, rgba(0,0,0,0.55) 0%, transparent 100%)" }}
          >
            {rawLabels.map((label) => {
              const cfg = getLabelCfg(label);
              return (
                <span
                  key={label}
                  className="text-[8px] font-bold px-1.5 py-0.5 rounded-full text-white leading-none backdrop-blur-xs"
                  style={{ background: "rgba(0,0,0,0.55)" }}
                >
                  {cfg.emoji} {cfg.text}
                </span>
              );
            })}
          </div>
        )}
      </div>

      {/* ═══════════ INFO ZONE ═══════════
          Cashier → tap adds to cart
          Kiosk   → tap adds to cart (gambar yang buka modal)
      ══════════════════════════════════ */}
      <div
        className="p-2.5 sm:p-3 flex-1 flex flex-col justify-between cursor-pointer"
        onClick={() => onAddToCart(product)}
      >
        {/* Product Name */}
        <h3
          className="font-display font-semibold text-[#0F172A] line-clamp-2 leading-snug group-hover:text-[var(--tenant-primary)] transition-colors"
          style={{ fontSize: isCashier ? 12 : 14.5 }}
          title={product.name}
        >
          {product.name}
        </h3>

        {/* Description / Subtitle */}
        {product.description && (
          <p
            className="text-[#64748B] line-clamp-1 mt-0.5 leading-snug"
            style={{ fontSize: isCashier ? 10 : 11 }}
          >
            {product.description}
          </p>
        )}

        {/* Cashier: inline pill labels */}
        {isCashier && rawLabels.length > 0 && (
          <div className="flex flex-wrap gap-1 mt-1.5">
            {rawLabels.map((label) => {
              const cfg = getLabelCfg(label);
              return (
                <span
                  key={label}
                  className="text-[8px] font-bold px-1 py-0.5 rounded-full leading-none whitespace-nowrap"
                  style={{ background: cfg.bg, color: cfg.color }}
                >
                  {cfg.emoji} {cfg.text}
                </span>
              );
            })}
          </div>
        )}

        {/* Spacer */}
        <div className="flex-1" />

        {/* ═══════════ FOOTER: Price + Action ═══════════ */}
        <div
          className="flex items-center justify-between gap-1.5 border-t border-[#F5F5F5] flex-shrink-0"
          style={{ paddingTop: 8, marginTop: 6 }}
          // Prevent info-zone click from bubbling when interacting with buttons
          onClick={(e) => e.stopPropagation()}
        >
          {/* Price with strike-through for promo */}
          <div className="flex flex-col min-w-0 cursor-pointer" onClick={() => onAddToCart(product)}>
            {hasPromo && (
              <span className="text-[10px] text-[#94A3B8] line-through font-mono-num font-medium leading-none mb-0.5">
                Rp {Number(product.base_price).toLocaleString("id-ID")}
              </span>
            )}
            <p
              className="font-mono-num font-bold whitespace-nowrap leading-none flex-shrink-0 truncate"
              style={{ color: hasPromo ? "#DC2626" : primaryColor, fontSize: isCashier ? 11.5 : 13.5 }}
            >
              Rp {Number(effectivePrice).toLocaleString("id-ID")}
            </p>
          </div>

          {/* ── CASHIER footer action ──
              • qty = 0 : no button (tap card/price to add)
              • qty > 0 : show "−" only to decrease quantity
          ─────────────────────────────── */}
          {isCashier && quantity > 0 && (
            <button
              type="button"
              onClick={handleDecrease}
              className="flex-shrink-0 w-7 h-7 rounded-full font-bold flex items-center justify-center shadow-pos-sm active:scale-90 transition-all cursor-pointer"
              style={{ background: "#FEE2E2", color: "#EF4444", fontSize: 16 }}
              title="Kurangi dari keranjang"
            >
              −
            </button>
          )}

          {/* ── KIOSK footer action ──
              • qty = 0 : "+" pill button
              • qty > 0 : full pill stepper "− n +"
          ─────────────────────────────── */}
          {isKiosk && (
            quantity > 0 && onUpdateQuantity ? (
              <div
                className="flex items-center gap-0.5 bg-[#F8FAFC] p-0.5 rounded-full border border-[#E2E8F0] flex-shrink-0"
                onClick={(e) => e.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={handleDecrease}
                  className="w-6 h-6 rounded-full bg-white hover:bg-[#FEE2E2] hover:text-[#EF4444] font-bold text-[#0F172A] flex items-center justify-center shadow-2xs transition-colors cursor-pointer active:scale-95"
                  style={{ fontSize: 14 }}
                  title="Kurangi"
                >
                  −
                </button>
                <span
                  className="font-mono-num font-bold px-1.5 min-w-[18px] text-center text-[#0F172A] leading-none"
                  style={{ fontSize: 11.5 }}
                >
                  {quantity}
                </span>
                <button
                  type="button"
                  onClick={handleIncrease}
                  className="w-6 h-6 rounded-full text-white font-bold flex items-center justify-center shadow-2xs transition-transform active:scale-95 cursor-pointer"
                  style={{ background: primaryColor, fontSize: 14 }}
                  title="Tambah"
                >
                  +
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); onAddToCart(product); }}
                className="w-7 h-7 rounded-full text-white font-bold flex items-center justify-center shadow-pos-sm active:scale-90 transition-transform flex-shrink-0 cursor-pointer"
                style={{ background: primaryColor, fontSize: 16 }}
                title="Tambah ke Keranjang"
              >
                +
              </button>
            )
          )}
        </div>
      </div>
    </motion.div>
  );
};

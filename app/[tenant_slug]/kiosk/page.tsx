"use client";

import { useEffect, useState, useCallback, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { getTenantBySlug } from "@/services/tenantService";
import { getCategoriesWithProducts, getProductsByTenant } from "@/services/productService";
import { createOrder, generateQueueNumber, getActiveOrderByTable, buildCustomerNotes, autoCancelStalePendingOrders } from "@/services/orderService";
import { validateTableToken } from "@/services/tableService";
import { getSupabaseClient } from "@/lib/supabase";
import { generateIdempotencyKey } from "@/lib/idempotency";
import type { Tenant, Category, Product, CartItem, OrderType, TableRecord } from "@/types";
import { ProductCard } from "@/components/ProductCard";
import { QuickNoteInput } from "@/components/QuickNoteChips";

/** Tablet dianggap ditinggal bila tidak ada sentuhan selama 2 menit */
const IDLE_TIMEOUT_MS = 120_000;
/** Waktu jawab pada pop-up "Masih di sana?" sebelum sesi direset otomatis */
const IDLE_PROMPT_SECONDS = 30;

/** Harga jual efektif (harga promo bila valid, selain itu harga dasar) */
function getEffectivePrice(p: Pick<Product, "base_price" | "discount_price">) {
  const hasPromo =
    p.discount_price !== null &&
    p.discount_price !== undefined &&
    p.discount_price > 0 &&
    p.discount_price < p.base_price;
  return hasPromo ? (p.discount_price as number) : p.base_price;
}

/**
 * Selaraskan item keranjang dengan data produk terbaru (harga baru langsung berlaku).
 * Mengembalikan array baru + flag apakah ada perubahan.
 */
function syncCartPrices(
  cart: CartItem[],
  latest: Map<string, Pick<Product, "id" | "base_price" | "discount_price"> & Partial<Product>>
): { next: CartItem[]; changed: boolean } {
  let changed = false;
  const next = cart.map((item) => {
    const fresh = latest.get(item.product.id);
    if (!fresh) return item;
    const variantExtra = item.selected_variants.reduce((s, v) => s + (v.additional_price || 0), 0);
    const newUnit = getEffectivePrice(fresh) + variantExtra;
    const priceChanged =
      newUnit !== item.unit_price ||
      fresh.base_price !== item.product.base_price ||
      (fresh.discount_price ?? null) !== (item.product.discount_price ?? null);
    if (!priceChanged) return item;
    changed = true;
    return { ...item, unit_price: newUnit, product: { ...item.product, ...fresh } as Product };
  });
  return { next, changed };
}

type KioskScreen =
  | "splash"
  | "order_type"
  | "menu"
  | "cart"
  | "customer_info"
  | "table_input"
  | "summary"
  | "payment"
  | "success";

export default function KioskPage({
  params,
  searchParams,
}: {
  params: Promise<{ tenant_slug: string }>;
  searchParams: Promise<{ table?: string; token?: string }>;
}) {
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [cart, setCart] = useState<CartItem[]>([]);
  const [screen, setScreen] = useState<KioskScreen>("splash");
  const [orderType, setOrderType] = useState<OrderType>("dine_in");
  const [tableRecord, setTableRecord] = useState<TableRecord | null>(null);
  const [tableInputValue, setTableInputValue] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [activeProduct, setActiveProduct] = useState<Product | null>(null);
  const [modalQuantity, setModalQuantity] = useState(1);
  const [modalNotes, setModalNotes] = useState("");
  const [confirmDeleteIndex, setConfirmDeleteIndex] = useState<number | null>(null);
  const [createdOrderId, setCreatedOrderId] = useState<string | null>(null);
  const [queueNumber, setQueueNumber] = useState<string>("");
  const [isCheckingOut, setIsCheckingOut] = useState(false);
  const [tableInputError, setTableInputError] = useState<string | null>(null);
  const [isCheckingTable, setIsCheckingTable] = useState(false);
  const slugRef = useRef<string>("");
  const checkoutLockRef = useRef(false);
  const tableCheckLockRef = useRef(false);
  const checkoutIdemKeyRef = useRef<string>("");
  // Idle watcher (tablet ditinggal pelanggan)
  const [idlePromptOpen, setIdlePromptOpen] = useState(false);
  const [idleCountdown, setIdleCountdown] = useState(IDLE_PROMPT_SECONDS);
  const lastActivityRef = useRef<number>(Date.now());
  // Pesan netral di layar ringkasan bila total belanja diperbarui saat checkout
  const [summaryNotice, setSummaryNotice] = useState<string | null>(null);
  // Ref untuk cleanup realtime channel produk saat unmount
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const productChannelRef = useRef<any>(null);

  useEffect(() => {
    async function init() {
      const { tenant_slug } = await params;
      const { table, token } = await searchParams;
      slugRef.current = tenant_slug;

      const t = await getTenantBySlug(tenant_slug);
      if (!t) return;
      setTenant(t);

      // Bersihkan otomatis pesanan pending > 30 menit yang belum lunas agar stok & meja kembali tersedia
      await autoCancelStalePendingOrders(t.id).catch(console.error);

      const [cats, prods] = await Promise.all([
        getCategoriesWithProducts(t.id),
        getProductsByTenant(t.id),
      ]);
      setCategories(cats);
      setProducts(prods);
      if (cats.length) setSelectedCategory(cats[0].id);

      if (table && token) {
        const rec = await validateTableToken(t.id, table, token);
        if (rec) setTableRecord(rec);
      }

      const saved = sessionStorage.getItem(`cart:${tenant_slug}`);
      if (saved) {
        try {
          const parsed = JSON.parse(saved) as CartItem[];
          const prodMap = new Map(prods.map((p) => [p.id, p]));
          const { next } = syncCartPrices(parsed, prodMap);
          setCart(next);
          sessionStorage.setItem(`cart:${tenant_slug}`, JSON.stringify(next));
        } catch {
          setCart([]);
        }
      }

      setTimeout(() => setScreen("order_type"), 2200);

      // ── REALTIME: Subscribe products table — Kiosk auto-disables card saat stok habis ──
      // Info stok (angka) TIDAK ditampilkan di Kiosk, hanya status aktif/nonaktif.
      // Harga baru (harga dasar / promo) juga langsung diterapkan ke kartu menu & keranjang aktif.
      const supabase = getSupabaseClient();
      const productChannel = supabase
        .channel(`kiosk-products-${t.id}`)
        .on(
          "postgres_changes",
          { event: "UPDATE", schema: "public", table: "products", filter: `tenant_id=eq.${t.id}` },
          (payload: { new: Partial<Product> & { id: string } }) => {
            const fresh = payload.new;
            const patch: Partial<Product> = {};
            if (fresh.is_available !== undefined) patch.is_available = fresh.is_available;
            if (fresh.stock_count !== undefined) patch.stock_count = fresh.stock_count;
            if (fresh.base_price !== undefined) patch.base_price = Number(fresh.base_price);
            if (fresh.discount_price !== undefined) patch.discount_price = fresh.discount_price === null ? null : Number(fresh.discount_price);
            if (fresh.name !== undefined) patch.name = fresh.name;
            if (fresh.image_urls !== undefined) patch.image_urls = fresh.image_urls;

            setProducts((prev) => prev.map((p) => (p.id === fresh.id ? { ...p, ...patch } : p)));

            if (patch.base_price !== undefined) {
              setCart((prev) => {
                const { next, changed } = syncCartPrices(
                  prev,
                  new Map([[fresh.id, { id: fresh.id, base_price: patch.base_price!, discount_price: patch.discount_price ?? null }]])
                );
                if (!changed) return prev;
                checkoutIdemKeyRef.current = "";
                sessionStorage.setItem(`cart:${slugRef.current}`, JSON.stringify(next));
                return next;
              });
            }
          }
        )
        .subscribe();
      productChannelRef.current = productChannel;
    }
    init();
    return () => {
      const supabase = getSupabaseClient();
      if (productChannelRef.current) supabase.removeChannel(productChannelRef.current);
    };
  }, [params, searchParams]);

  const saveCart = (items: CartItem[]) => {
    setCart(items);
    checkoutIdemKeyRef.current = "";
    sessionStorage.setItem(`cart:${slugRef.current}`, JSON.stringify(items));
  };

  const addToCart = (product: Product, quantity = 1, notes = "") => {
    if (quantity <= 0) return;
    const hasPromo =
      product.discount_price !== null &&
      product.discount_price !== undefined &&
      product.discount_price > 0 &&
      product.discount_price < product.base_price;
    const unit_price = hasPromo ? product.discount_price! : product.base_price;

    const existingIndex = cart.findIndex(
      (c) => c.product.id === product.id && c.selected_variants.length === 0 && (c.notes || "") === notes
    );
    const updated = [...cart];
    if (existingIndex >= 0) {
      updated[existingIndex].quantity += quantity;
    } else {
      updated.push({ product, quantity, selected_variants: [], notes, unit_price });
    }
    saveCart(updated);
  };

  const decreaseProductQuantity = (productId: string) => {
    let idx = cart.findIndex(c => c.product.id === productId && !c.notes);
    if (idx === -1) idx = cart.findIndex(c => c.product.id === productId);
    if (idx !== -1) {
      const updated = [...cart];
      if (updated[idx].quantity > 1) {
        updated[idx].quantity -= 1;
      } else {
        updated.splice(idx, 1);
      }
      saveCart(updated);
    }
  };

  const updateCartItemQuantity = (index: number, quantity: number) => {
    if (quantity <= 0) {
      setConfirmDeleteIndex(index);
      return;
    }
    const updated = [...cart];
    updated[index].quantity = quantity;
    saveCart(updated);
  };

  const updateCartItemNotes = (index: number, notes: string) => {
    const updated = [...cart];
    updated[index].notes = notes;
    saveCart(updated);
  };

  const removeFromCart = (index: number) => {
    setConfirmDeleteIndex(index);
  };

  const confirmRemoveAction = () => {
    if (confirmDeleteIndex !== null) {
      saveCart(cart.filter((_, i) => i !== confirmDeleteIndex));
      setConfirmDeleteIndex(null);
    }
  };

  const totalItems = cart.reduce((s, c) => s + c.quantity, 0);
  const subtotal = cart.reduce((s, c) => s + c.unit_price * c.quantity, 0);
  const totalSavings = cart.reduce((sum, c) => {
    const hasPromo =
      c.product.discount_price !== null &&
      c.product.discount_price !== undefined &&
      c.product.discount_price > 0 &&
      c.product.discount_price < c.product.base_price;
    return sum + (hasPromo ? (c.product.base_price - c.product.discount_price!) * c.quantity : 0);
  }, 0);

  const handleCheckout = async () => {
    if (!tenant || isCheckingOut || checkoutLockRef.current) return;
    checkoutLockRef.current = true;
    setIsCheckingOut(true);

    try {
      const isTableMode = tenant.business_logic.numbering === "table" && orderType !== "takeaway";
      const targetTableNum = (tableRecord?.display_name ?? tableRecord?.table_number ?? tableInputValue).trim();

      if (isTableMode) {
        if (!targetTableNum) {
          alert("Nomor Meja wajib diisi untuk pesanan Dine-In!");
          setScreen("table_input");
          return;
        }
        if (!tableRecord && !/^\d+$/.test(targetTableNum)) {
          alert("Nomor Meja harus berupa angka! (Contoh: 05)");
          setScreen("table_input");
          return;
        }
        const activeExisting = await getActiveOrderByTable(tenant.id, targetTableNum);
        if (activeExisting) {
          alert(`⚠️ Meja "${targetTableNum}" sedang terisi oleh pesanan aktif yang belum selesai. Harap gunakan nomor meja lain!`);
          setScreen("table_input");
          return;
        }
      }

      if (!checkoutIdemKeyRef.current) {
        checkoutIdemKeyRef.current = generateIdempotencyKey("kiosk");
      }

      const fc = tenant.finance_config;
      const tax = Math.round(subtotal * fc.tax_percentage / 100);
      const svc = Math.round(subtotal * fc.service_charge_percentage / 100);
      const tkwy = orderType === "takeaway" ? fc.takeaway_fee : 0;
      const total = subtotal + tax + svc + tkwy;
      const qn = await generateQueueNumber(tenant.id);
      setQueueNumber(qn);

      const notesWithCustomerName = buildCustomerNotes("", false, [], customerName.trim());
      const order = await createOrder(
        {
          tenant_id: tenant.id,
          queue_number: qn,
          customer_name: customerName.trim() || undefined,
          customer_notes: notesWithCustomerName || undefined,
          table_number: isTableMode ? targetTableNum : undefined,
          table_id: orderType !== "takeaway" ? tableRecord?.id : undefined,
          order_type: orderType,
          subtotal,
          tax_amount: tax,
          service_charge_amount: svc,
          takeaway_fee_amount: tkwy,
          total_amount: total,
          finance_snapshot: {
            tax_percentage: fc.tax_percentage,
            service_charge_percentage: fc.service_charge_percentage,
            takeaway_fee: fc.takeaway_fee,
          },
        },
        cart.map((c) => ({
          product_id: c.product.id,
          product_name_snapshot: c.product.name,
          base_price_snapshot: c.product.base_price,
          selected_variants: c.selected_variants,
          quantity: c.quantity,
          unit_price: c.unit_price,
          subtotal: c.unit_price * c.quantity,
          notes: c.notes || undefined,
        })),
        checkoutIdemKeyRef.current
      );

      if (order) {
        checkoutIdemKeyRef.current = "";
        setCreatedOrderId(order.id);
        sessionStorage.removeItem(`cart:${slugRef.current}`);
        saveCart([]);
        // Kasir yang akan mengkonfirmasi metode pembayaran pelanggan
        setScreen("success");
      }
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : "Terjadi kesalahan saat memproses pesanan.";
      setCheckoutError(errMsg);
    } finally {
      checkoutLockRef.current = false;
      setIsCheckingOut(false);
    }
  };

  const resetSession = useCallback(() => {
    setScreen("order_type");
    setCart([]);
    if (slugRef.current) {
      sessionStorage.removeItem(`cart:${slugRef.current}`);
    }
    checkoutIdemKeyRef.current = "";
    setTableInputValue("");
    setCustomerName("");
    setTableRecord(null);
    setActiveProduct(null);
    setConfirmDeleteIndex(null);
    setCheckoutError(null);
    setIdlePromptOpen(false);
    setSummaryNotice(null);
    lastActivityRef.current = Date.now();
  }, []);

  // ── IDLE WATCHER: Tanyakan konfirmasi jika tidak ada interaksi selama 2 menit ──
  useEffect(() => {
    const isIdleExempt = screen === "splash" || screen === "success" || (screen === "order_type" && cart.length === 0);
    if (isIdleExempt) {
      setIdlePromptOpen(false);
      lastActivityRef.current = Date.now();
      return;
    }

    const markActivity = () => {
      if (!idlePromptOpen) {
        lastActivityRef.current = Date.now();
      }
    };

    const events = ["pointerdown", "touchstart", "keydown", "wheel", "scroll"] as const;
    events.forEach((ev) => window.addEventListener(ev, markActivity, { passive: true }));

    const checkInterval = setInterval(() => {
      if (!idlePromptOpen && Date.now() - lastActivityRef.current >= IDLE_TIMEOUT_MS) {
        setIdleCountdown(IDLE_PROMPT_SECONDS);
        setIdlePromptOpen(true);
      }
    }, 1000);

    return () => {
      events.forEach((ev) => window.removeEventListener(ev, markActivity));
      clearInterval(checkInterval);
    };
  }, [screen, cart.length, idlePromptOpen]);

  // Countdown saat pop-up konfirmasi idle sedang terbuka
  useEffect(() => {
    if (!idlePromptOpen) return;
    const timer = setInterval(() => {
      setIdleCountdown((prev) => {
        if (prev <= 1) {
          clearInterval(timer);
          resetSession();
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => clearInterval(timer);
  }, [idlePromptOpen, resetSession]);

  const filteredProducts = products.filter((p) =>
    selectedCategory ? p.category_id === selectedCategory : true
  );

  // Auto redirect setelah sukses
  useEffect(() => {
    let timeout: NodeJS.Timeout;
    if (
      screen === "success" ||
      (screen === "payment" && tenant?.business_logic.payment_timing === "postpaid")
    ) {
      timeout = setTimeout(() => {
        resetSession();
      }, 30000);
    }
    return () => clearTimeout(timeout);
  }, [screen, tenant?.business_logic.payment_timing]);

  if (!tenant) return null;

  const bl = tenant.business_logic;

  return (
    <div className="theme-pos min-h-screen bg-[#F8FAFC]">
      <AnimatePresence mode="wait">

        {/* SPLASH */}
        {screen === "splash" && (
          <motion.div
            key="splash"
            className="fixed inset-0 flex flex-col items-center justify-center"
          style={{ background: "var(--tenant-primary)" }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0, scale: 1.05 }}
            transition={{ duration: 0.4 }}
          >
            {tenant.logo_url && (
              <motion.img
                src={tenant.logo_url}
                alt={tenant.name}
                className="w-24 h-24 rounded-2xl mb-6 shadow-lg"
                initial={{ scale: 0.6, opacity: 0 }}
                animate={{ scale: 1, opacity: 1 }}
                transition={{ delay: 0.2, type: "spring" }}
              />
            )}
            <motion.h1
              className="font-display text-4xl font-bold text-white text-center"
              initial={{ y: 20, opacity: 0 }}
              animate={{ y: 0, opacity: 1 }}
              transition={{ delay: 0.35 }}
            >
              {tenant.name}
            </motion.h1>
            {tenant.subtitle && (
              <motion.p
                className="text-white/80 mt-3 text-lg text-center px-8 max-w-md mx-auto leading-relaxed"
                initial={{ y: 10, opacity: 0 }}
                animate={{ y: 0, opacity: 1 }}
                transition={{ delay: 0.5 }}
              >
                {tenant.subtitle}
              </motion.p>
            )}
            <motion.div
              className="mt-10 w-8 h-8 border-4 border-white/30 border-t-white rounded-full"
              animate={{ rotate: 360 }}
              transition={{ repeat: Infinity, duration: 0.9, ease: "linear" }}
            />
          </motion.div>
        )}

        {/* ORDER TYPE */}
        {screen === "order_type" && (
          <motion.div
            key="order_type"
            className="fixed inset-0 flex flex-col items-center justify-center gap-6 p-8"
            style={{ background: "var(--color-surface-2)" }}
            initial={{ opacity: 0, y: 30 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -20 }}
          >
            <h2 className="font-display text-3xl font-bold text-[#0F172A]">
              Selamat Datang 👋
            </h2>
            <p className="text-[#64748B] text-lg">Pilih tipe pesanan Anda</p>
            <div className="flex gap-6 mt-4">
              {(["dine_in", "takeaway"] as OrderType[]).map((type) => (
                <motion.button
                  key={type}
                  whileHover={{ scale: 1.04 }}
                  whileTap={{ scale: 0.97 }}
                  onClick={() => {
                    setOrderType(type);
                    setScreen("menu");
                  }}
                  className="w-44 h-44 rounded-[16px] flex flex-col items-center justify-center gap-3 text-white font-display font-semibold text-xl shadow-pos-lg cursor-pointer"
                  style={{ background: "var(--tenant-primary)" }}
                >
                  <span className="text-5xl">{type === "dine_in" ? "🍽️" : "🛍️"}</span>
                  {type === "dine_in" ? "Makan di Sini" : "Bawa Pulang"}
                </motion.button>
              ))}
            </div>
          </motion.div>
        )}

        {/* MENU */}
        {screen === "menu" && (
          <motion.div
            key="menu"
            className="min-h-screen flex flex-col"
            style={{ background: "#f8fafc" }}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
          >
            {/* Header */}
            <header
              className="sticky top-0 z-20 px-4 py-3 flex items-center justify-between"
              style={{ background: "var(--tenant-primary)", boxShadow: "0 2px 12px rgba(0,0,0,.15)" }}
            >
              <div className="flex items-center gap-3">
                {tenant.logo_url && (
                  <img src={tenant.logo_url} alt={tenant.name} className="w-9 h-9 rounded-xl object-cover" />
                )}
                <div>
                  <h1 className="font-display text-white font-bold text-base leading-none">{tenant.name}</h1>
                  <p className="text-white/80 text-xs mt-0.5">
                    {orderType === "dine_in" ? "🍽️ Makan di Sini" : "🛍️ Bawa Pulang"}
                    {tableRecord && ` · Meja ${tableRecord.display_name ?? tableRecord.table_number}`}
                  </p>
                </div>
              </div>
              <motion.button
                whileTap={{ scale: 0.93 }}
                onClick={() => setScreen("cart")}
                className="flex items-center gap-2 px-4 py-2 rounded-full font-display font-semibold text-sm shadow-pos-sm cursor-pointer"
                style={{
                  background: totalItems > 0 ? "#fff" : "rgba(255,255,255,0.2)",
                  color: totalItems > 0 ? "var(--tenant-primary)" : "#fff",
                }}
              >
                🛒 {totalItems > 0
                  ? <span className="font-mono-num font-bold">{totalItems} · Rp {subtotal.toLocaleString("id-ID")}</span>
                  : <span>Keranjang</span>}
              </motion.button>
            </header>

            {/* Category tabs */}
            <div
              className="sticky top-[60px] z-10 flex gap-2 px-3 py-2.5 overflow-x-auto border-b border-[#E2E8F0]"
              style={{ background: "#fff" }}
            >
              <button
                onClick={() => setSelectedCategory(null)}
                className="whitespace-nowrap px-4 py-1.5 rounded-full font-display text-xs font-semibold flex-shrink-0 transition-all cursor-pointer active:scale-95"
                style={!selectedCategory ? { background: "var(--tenant-primary)", color: "#fff" } : { background: "#F1F5F9", color: "#64748B" }}
              >
                Semua
              </button>
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  onClick={() => setSelectedCategory(cat.id)}
                  className="whitespace-nowrap px-4 py-1.5 rounded-full font-display text-xs font-semibold flex-shrink-0 transition-all inline-flex items-center gap-1.5 cursor-pointer active:scale-95"
                  style={selectedCategory === cat.id ? { background: "var(--tenant-primary)", color: "#fff" } : { background: "#F1F5F9", color: "#64748B" }}
                >
                  {cat.image_url && (
                    <img
                      src={cat.image_url}
                      alt={cat.name}
                      className="w-4 h-4 rounded-full object-cover flex-shrink-0"
                    />
                  )}
                  <span>{cat.name}</span>
                </button>
              ))}
            </div>

            {/* Featured strip */}
            {!selectedCategory && products.some((p) => p.is_featured) && (
              <div className="px-3 pt-3 pb-1">
                <p className="font-display text-xs font-semibold text-[#64748B] uppercase tracking-wider mb-2">⭐ Menu Unggulan</p>
                <div className="flex gap-2.5 overflow-x-auto pb-1">
                  {products.filter((p) => p.is_featured).map((product) => (
                    <motion.button
                      key={`feat-${product.id}`}
                      whileTap={{ scale: 0.96 }}
                      onClick={() => addToCart(product)}
                      className="flex-shrink-0 w-36 rounded-[12px] overflow-hidden text-left shadow-pos-sm bg-white border border-[#E2E8F0]/70 cursor-pointer"
                    >
                      {product.image_urls[0] ? (
                        <div className="w-full aspect-square bg-[#F8FAFC] overflow-hidden">
                          <img src={product.image_urls[0]} alt={product.name} className="w-full h-full object-cover" />
                        </div>
                      ) : (
                        <div className="w-full aspect-square flex items-center justify-center text-2xl" style={{ background: "var(--tenant-primary)14" }}>🍽️</div>
                      )}
                      <div className="p-2.5">
                        <p className="font-display font-semibold text-xs text-[#0F172A] line-clamp-1">{product.name}</p>
                        <p className="font-mono-num text-xs font-bold mt-1" style={{ color: "var(--tenant-primary)" }}>
                          Rp {Number(product.base_price).toLocaleString("id-ID")}
                        </p>
                      </div>
                    </motion.button>
                  ))}
                </div>
              </div>
            )}

            {/* Product grid responsive */}
            <div className="flex-1 px-3 py-3 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-3 md:gap-4 pb-28 content-start">
              {filteredProducts.length === 0 && (
                <div className="col-span-full flex flex-col items-center justify-center py-16 text-gray-400">
                  <span className="text-4xl mb-2">🍽️</span>
                  <p className="text-sm">Belum ada menu di kategori ini</p>
                </div>
              )}
              {filteredProducts.map((product) => {
                const inCart = cart.filter((c) => c.product.id === product.id).reduce((s, c) => s + c.quantity, 0);
                return (
                  <ProductCard
                    key={product.id}
                    product={product}
                    role="kiosk"
                    quantity={inCart}
                    primaryColor="var(--tenant-primary)"
                    secondaryColor="var(--tenant-secondary)"
                    onAddToCart={(p) => addToCart(p, 1, "")}
                    onUpdateQuantity={(p, newQty) => {
                      if (newQty < inCart) {
                        decreaseProductQuantity(p.id);
                      } else {
                        addToCart(p, 1, "");
                      }
                    }}
                    onOpenDetail={(p) => {
                      setActiveProduct(p);
                      setModalQuantity(1);
                      setModalNotes("");
                    }}
                  />
                );
              })}
            </div>

            {/* Sticky cart bar (Pill CTA — Tema 2) */}
            {totalItems > 0 && (
              <motion.div
                className="fixed bottom-0 left-0 right-0 z-30 p-3.5"
                initial={{ y: 80 }}
                animate={{ y: 0 }}
                transition={{ type: "spring", damping: 20 }}
              >
                <motion.button
                  whileTap={{ scale: 0.97 }}
                  onClick={() => setScreen("cart")}
                  className="w-full h-[52px] rounded-full text-white font-display font-bold flex items-center justify-between px-5 shadow-pos-lg cursor-pointer"
                  style={{ background: "var(--tenant-primary)" }}
                >
                  <span className="font-mono-num px-2.5 py-0.5 rounded-full text-xs font-bold" style={{ background: "rgba(255,255,255,0.22)", color: "#fff" }}>{totalItems}</span>
                  <span>Lihat Keranjang →</span>
                  <span className="font-mono-num text-sm font-bold">Rp {subtotal.toLocaleString("id-ID")}</span>
                </motion.button>
              </motion.div>
            )}
          </motion.div>
        )}


        {/* CART */}
        {screen === "cart" && (
          <motion.div
            key="cart"
            className="min-h-screen flex flex-col bg-[#F8FAFC]"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", damping: 24, stiffness: 200 }}
          >
            <header
              className="px-6 py-4 flex items-center gap-3 shadow-pos-sm"
              style={{ background: "var(--tenant-primary)" }}
            >
              <button onClick={() => setScreen("menu")} className="text-white text-2xl cursor-pointer">←</button>
              <h2 className="font-display text-white font-bold text-xl">Keranjang</h2>
            </header>
            <div className="flex-1 overflow-y-auto p-4 space-y-3">
              {cart.map((item, i) => (
                <div key={i} className="bg-white rounded-[12px] shadow-pos-sm border border-[#E2E8F0]/70 p-4 flex flex-col gap-3">
                  <div className="flex items-start gap-3">
                    {item.product.image_urls[0] ? (
                      <div className="w-14 h-14 rounded-[8px] bg-[#F8FAFC] flex-shrink-0 overflow-hidden border border-[#E2E8F0]">
                        <img src={item.product.image_urls[0]} alt={item.product.name} className="w-full h-full object-cover" />
                      </div>
                    ) : (
                      <div className="w-14 h-14 rounded-[8px] flex-shrink-0 flex items-center justify-center text-2xl border border-[#E2E8F0]" style={{ background: "var(--tenant-primary)12" }}>🍽️</div>
                    )}
                    <div className="flex-1 flex items-start justify-between gap-2">
                      <div className="flex-1">
                        <p className="font-display font-semibold text-[#0F172A] text-base leading-tight mt-0.5">{item.product.name}</p>
                        {item.product.discount_price && item.product.discount_price > 0 && item.product.discount_price < item.product.base_price ? (
                          <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                            <span className="font-mono-num text-xs text-[#94A3B8] line-through">
                              Rp {Number(item.product.base_price).toLocaleString("id-ID")}
                            </span>
                            <span className="font-mono-num text-sm font-bold text-[#DC2626]">
                              Rp {item.unit_price.toLocaleString("id-ID")}
                            </span>
                            <span className="text-[9px] font-bold bg-[#FEE2E2] text-[#DC2626] px-2 py-0.5 rounded-full">
                              🔥 PROMO
                            </span>
                          </div>
                        ) : (
                          <p className="font-mono-num text-sm font-bold mt-1" style={{ color: "var(--tenant-primary)" }}>
                            Rp {item.unit_price.toLocaleString("id-ID")}
                          </p>
                        )}
                      </div>
                      <div className="flex flex-col items-end gap-1">
                        <p className="font-mono-num font-bold text-base text-[#0F172A] flex-shrink-0">
                          Rp {(item.unit_price * item.quantity).toLocaleString("id-ID")}
                        </p>
                        <button
                          onClick={() => removeFromCart(i)}
                          className="text-[#EF4444] text-xs font-semibold mt-1 cursor-pointer hover:underline"
                        >
                          Hapus ✕
                        </button>
                      </div>
                    </div>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-3">
                    <div className="flex items-center gap-2">
                      <button onClick={() => updateCartItemQuantity(i, item.quantity - 1)} className="w-9 h-9 rounded-full bg-[#F1F5F9] hover:bg-[#FEE2E2] hover:text-[#EF4444] flex items-center justify-center font-bold text-[#0F172A] text-lg cursor-pointer transition-colors">-</button>
                      <input
                        type="text"
                        inputMode="numeric"
                        pattern="[0-9]*"
                        value={item.quantity === 0 ? "" : item.quantity}
                        onChange={(e) => {
                          const numericOnly = e.target.value.replace(/\D/g, "");
                          updateCartItemQuantity(i, parseInt(numericOnly, 10) || 0);
                        }}
                        onFocus={(e) => setTimeout(() => e.target.scrollIntoView({ behavior: "smooth", block: "center" }), 200)}
                        className="w-12 h-9 text-center bg-[#F8FAFC] border border-[#E2E8F0] rounded-[12px] text-sm font-mono-num font-bold text-[#0F172A]"
                      />
                      <button onClick={() => updateCartItemQuantity(i, item.quantity + 1)} className="w-9 h-9 rounded-full text-white flex items-center justify-center font-bold text-lg cursor-pointer active:scale-95" style={{ background: "var(--tenant-primary)" }}>+</button>
                    </div>
                    <div className="flex-1 min-w-0">
                      <QuickNoteInput
                        product={item.product}
                        categoryName={categories.find((c) => c.id === item.product.category_id)?.name}
                        value={item.notes || ""}
                        onChange={(nextNotes) => updateCartItemNotes(i, nextNotes)}
                        includePackaging={orderType === "takeaway"}
                        placeholder="Catatan menu (klik untuk opsi cepat)..."
                        size="lg"
                        onFocusScroll
                      />
                    </div>
                  </div>
                </div>
              ))}
            </div>
            <div className="p-4 border-t border-[#E2E8F0] bg-white space-y-3 shadow-pos-lg">
              {totalSavings > 0 && (
                <div className="bg-[#DCFCE7] border border-[#16A34A]/25 text-[#16A34A] px-3.5 py-2 rounded-[12px] text-xs font-semibold flex items-center justify-between">
                  <span>🎉 Promo Diskon Diterapkan</span>
                  <span className="font-mono-num font-bold">Hemat Rp {totalSavings.toLocaleString("id-ID")}</span>
                </div>
              )}
              <div className="flex justify-between text-base font-bold text-[#0F172A]">
                <span className="font-display">Subtotal</span>
                <span className="font-mono-num">Rp {subtotal.toLocaleString("id-ID")}</span>
              </div>
              <button
                className="w-full h-[50px] text-base font-display font-bold text-white rounded-full shadow-pos-md active:scale-[0.98] transition-all cursor-pointer"
                style={{ background: "var(--tenant-primary)" }}
                onClick={() => setScreen("customer_info")}
              >
                Lanjut ke Informasi Pemesan →
              </button>
            </div>
          </motion.div>
        )}

        {/* DEDICATED CUSTOMER & TABLE INFO SCREEN (Fun & Engaging Kiosk Style) */}
        {(screen === "customer_info" || screen === "table_input") && (
          <motion.div
            key="customer_info"
            className="fixed inset-0 flex flex-col p-4 sm:p-6 bg-slate-50 z-40 overflow-y-auto overscroll-contain"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.25 }}
          >
            <div className="max-w-md landscape:max-w-2xl w-full mx-auto space-y-5 landscape:space-y-3 my-auto landscape:my-1 pt-2 pb-16 landscape:pb-8">

              {/* Fun Header */}
              <div className="text-center space-y-2 landscape:space-y-0.5">
                <div>
                  <h2 className="font-display text-2xl sm:text-3xl landscape:text-lg font-bold text-[#0F172A] tracking-tight">
                    Sedikit Lagi!
                  </h2>
                  <p className="text-[#64748B] text-sm font-medium leading-relaxed mt-1 max-w-xs mx-auto landscape:hidden">
                    {orderType === "takeaway"
                      ? "Siapa nama kamu? Nanti kami panggil pas pesanannya siap!"
                      : bl.numbering === "table"
                        ? "Biar pesananmu sampai tepat ke mejamu, yuk isi nomor meja & nama kamu!"
                        : "Biar kami tahu siapa kamu, sebutkan nama panggilanmu ya!"}
                  </p>
                </div>
              </div>

              {/* Input Cards Container */}
              <div className={`space-y-4 ${bl.numbering === "table" && orderType !== "takeaway" ? "landscape:space-y-0 landscape:grid landscape:grid-cols-2 landscape:gap-3" : ""}`}>

                {/* 1. Nomor Meja Field (Dine-In Table Mode) */}
                {bl.numbering === "table" && orderType !== "takeaway" && (
                  <div className="bg-white p-5 landscape:p-3.5 rounded-[12px] border border-[#E2E8F0] shadow-pos-sm space-y-2.5 landscape:space-y-1.5 transition-shadow">
                    <div className="flex justify-between items-center">
                      <label className="block text-xs font-display font-semibold uppercase tracking-wider text-[#0F172A] flex items-center gap-1.5">
                        <span>🪑</span>
                        <span>Nomor Meja Kamu</span>
                        <span className="text-[#EF4444] font-bold">*</span>
                      </label>
                      {tableRecord && (
                        <span className="text-[10px] font-bold text-[#16A34A] bg-[#DCFCE7] px-2.5 py-0.5 rounded-full">
                           QR Meja {tableRecord.table_number}
                        </span>
                      )}
                    </div>
                    <input
                      type="text"
                      inputMode="numeric"
                      pattern="[0-9]*"
                      autoComplete="off"
                      enterKeyHint="done"
                      maxLength={4}
                      value={tableRecord?.display_name ?? tableRecord?.table_number ?? tableInputValue}
                      onChange={(e) => {
                        if (!tableRecord) {
                          const numericOnly = e.target.value.replace(/\D/g, "");
                          setTableInputValue(numericOnly);
                          setTableInputError(null);
                        }
                      }}
                      onFocus={(e) => setTimeout(() => e.target.scrollIntoView({ behavior: "smooth", block: "center" }), 200)}
                      disabled={!!tableRecord}
                      placeholder="Contoh: 05"
                      className="w-full h-[46px] text-lg landscape:text-base font-mono-num font-bold px-4 border border-[#E2E8F0] rounded-[12px] bg-[#F8FAFC] outline-none focus:bg-white focus:border-[var(--tenant-primary)] focus:ring-2 focus:ring-[var(--tenant-primary)]/15 transition-all text-[#0F172A] disabled:opacity-75 disabled:bg-gray-100"
                    />
                    <p className="text-[11px] text-[#64748B] font-medium flex items-center gap-1 landscape:hidden">
                      <span>💡</span> Coba ambil nomor meja yang tersedia atau lihat angka di sudut mejamu ya!
                    </p>
                  </div>
                )}

                {/* 2. Nama Pemesan Field */}
                <div className="bg-white p-5 landscape:p-3.5 rounded-[12px] border border-[#E2E8F0] shadow-pos-sm space-y-2.5 landscape:space-y-1.5 transition-shadow">
                  <label className="block text-xs font-display font-semibold uppercase tracking-wider text-[#0F172A] flex items-center gap-1.5">
                    <span>🏷️</span>
                    <span>Nama Panggilan Kamu</span>
                    {bl.numbering === "table" && orderType !== "takeaway" ? (
                      <span className="text-[#64748B] font-normal lowercase">(opsional)</span>
                    ) : (
                      <span className="text-[#EF4444] font-bold">*</span>
                    )}
                  </label>
                  <input
                    type="text"
                    value={customerName}
                    onChange={(e) => {
                      setCustomerName(e.target.value);
                      setTableInputError(null);
                    }}
                    onFocus={(e) => setTimeout(() => e.target.scrollIntoView({ behavior: "smooth", block: "center" }), 200)}
                    placeholder="Misal: Budi, Kak Siti, Bro Alif..."
                    className="w-full h-[46px] text-base font-semibold px-4 border border-[#E2E8F0] rounded-[12px] bg-[#F8FAFC] outline-none focus:bg-white focus:border-[var(--tenant-primary)] focus:ring-2 focus:ring-[var(--tenant-primary)]/15 transition-all text-[#0F172A]"
                  />
                  <p className="text-[11px] text-[#64748B] font-medium flex items-center gap-1 landscape:hidden">
                    <span>🙌</span> Biar ramah pas kami panggil atau antarkan pesananmu!
                  </p>
                </div>

                {/* Error Banner */}
                {tableInputError && (
                  <motion.div
                    initial={{ opacity: 0, y: -5 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="p-4 landscape:p-2.5 rounded-[12px] border border-[#EF4444]/30 bg-[#FEE2E2] text-[#EF4444] text-xs font-bold flex items-center gap-2.5 shadow-pos-sm col-span-full"
                  >
                    <span className="text-lg">🙈</span>
                    <span>{tableInputError}</span>
                  </motion.div>
                )}

              </div>

              {/* Fun Navigation Actions */}
              <div className="pt-2 landscape:pt-1 flex flex-col gap-3 landscape:gap-1.5">
                <button
                  type="button"
                  disabled={isCheckingTable}
                  onClick={async () => {
                    if (isCheckingTable || tableCheckLockRef.current) return;
                    const isTableRequired = bl.numbering === "table" && orderType !== "takeaway";
                    const targetTableNum = (tableRecord?.display_name ?? tableRecord?.table_number ?? tableInputValue).trim();
                    const trimmedName = customerName.trim();

                    if (isTableRequired) {
                      if (!targetTableNum) {
                        setTableInputError("Nomor mejamu belum diisi nih! Isi dulu yuk 😉");
                        return;
                      }
                      if (!tableRecord && !/^\d+$/.test(targetTableNum)) {
                        setTableInputError("Nomor meja hanya boleh berupa angka! (Contoh: 05) 🪑");
                        return;
                      }
                      if (tenant && !tableRecord) {
                        tableCheckLockRef.current = true;
                        setIsCheckingTable(true);
                        try {
                          const activeExisting = await getActiveOrderByTable(tenant.id, targetTableNum);
                          if (activeExisting) {
                            setTableInputError(`Wah, Meja "${targetTableNum}" sedang terisi pesanan lain nih. Pilih nomor meja lain ya! 🪑`);
                            return;
                          }
                        } finally {
                          tableCheckLockRef.current = false;
                          setIsCheckingTable(false);
                        }
                      }
                    } else {
                      if (!trimmedName) {
                        setTableInputError("Isi nama panggilanmu dulu ya biar gak tertukar! 😉");
                        return;
                      }
                    }

                    setTableInputError(null);
                    setScreen("summary");
                  }}
                  className="w-full h-[52px] landscape:h-[44px] text-base font-display font-bold text-white rounded-full shadow-pos-lg active:scale-[0.98] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50"
                  style={{ background: "var(--tenant-primary)" }}
                >
                  {isCheckingTable ? "Memeriksa Meja... ⏳" : "Lanjut Konfirmasi Pesanan"}
                </button>

                <button
                  type="button"
                  onClick={() => setScreen("cart")}
                  className="w-full py-2.5 landscape:py-1 text-xs font-semibold text-[#64748B] hover:text-[#0F172A] transition-colors text-center cursor-pointer"
                >
                  ← Cek Keranjang Lagi
                </button>
              </div>

            </div>
          </motion.div>
        )}

        {/* SUMMARY / KONFIRMASI PESANAN */}
        {screen === "summary" && (
          <motion.div
            key="summary"
            className="fixed inset-0 flex flex-col justify-between p-6 bg-[#F8FAFC] z-40 overflow-y-auto"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.96 }}
            transition={{ duration: 0.25 }}
          >
            <div className="max-w-md w-full mx-auto space-y-5 my-auto pt-4 pb-6">

              {/* Fun Header */}
              <div className="text-center space-y-2">
                <div>
                  <h2 className="font-display text-2xl sm:text-3xl font-bold text-[#0F172A] tracking-tight">
                    Cek Pesananmu Dulu!
                  </h2>
                  <p className="text-[#64748B] text-sm font-medium leading-relaxed mt-1 max-w-xs mx-auto">
                    Pastikan semua menu pesananmu sudah sesuai!
                  </p>
                </div>
              </div>

              {/* Cards Container */}
              <div className="space-y-3.5">

                {/* 1. Customer & Order Details Card */}
                <div className="bg-white p-5 rounded-[12px] border border-[#E2E8F0] shadow-pos-sm space-y-3">
                  <div className="flex items-center justify-between border-b border-[#F5F5F5] pb-3">
                    <div className="flex items-center gap-2.5">
                      <span className="w-10 h-10 rounded-[12px] bg-[#FEF3C7] text-[#D97706] flex items-center justify-center font-bold text-lg">
                        👤
                      </span>
                      <div>
                        <p className="text-[10px] text-[#64748B] font-semibold uppercase tracking-wider">Pemesan</p>
                        <p className="font-display text-sm font-bold text-[#0F172A]">{customerName.trim() || "Pelanggan Kiosk"}</p>
                      </div>
                    </div>
                    <button
                      onClick={() => setScreen("customer_info")}
                      className="text-xs font-semibold hover:underline cursor-pointer bg-[#F8FAFC] text-[#0F172A] px-3 py-1 rounded-full border border-[#E2E8F0]"
                    >
                      Ubah ✏️
                    </button>
                  </div>

                  <div className="flex items-center justify-between text-xs font-semibold text-[#64748B]">
                    <span>Tipe Pemesanan:</span>
                    <span className="font-semibold text-[#0F172A] bg-[#F1F5F9] px-3 py-1 rounded-full">
                      {orderType === "dine_in" ? "🍽️ Makan di Sini" : "🛍️ Bawa Pulang"}
                    </span>
                  </div>

                  {(tableRecord || tableInputValue) && orderType !== "takeaway" && (
                    <div className="flex items-center justify-between text-xs font-semibold text-[#64748B]">
                      <span>Lokasi Meja:</span>
                      <span className="font-mono-num font-bold text-[#0F172A] bg-[#F1F5F9] px-3 py-1 rounded-full">
                        🪑 Meja {tableRecord?.display_name ?? tableRecord?.table_number ?? tableInputValue}
                      </span>
                    </div>
                  )}
                </div>

                {/* 2. Items List Card */}
                <div className="bg-white rounded-[12px] border border-[#E2E8F0] shadow-pos-sm divide-y divide-[#F5F5F5] overflow-hidden">
                  <div className="px-4 py-3 bg-[#F8FAFC] border-b border-[#E2E8F0] flex justify-between items-center">
                    <span className="font-display text-xs font-semibold uppercase tracking-wider text-[#64748B] flex items-center gap-1.5">
                      <span>🛒</span>
                      <span>Item Pesanan (<span className="font-mono-num">{cart.reduce((s, c) => s + c.quantity, 0)}</span>)</span>
                    </span>
                    <button onClick={() => setScreen("cart")} className="text-xs font-semibold hover:underline cursor-pointer" style={{ color: "var(--tenant-primary)" }}>
                      Edit ✏️
                    </button>
                  </div>
                  <div className="max-h-48 overflow-y-auto divide-y divide-[#F5F5F5]">
                    {cart.map((item, i) => (
                      <div key={i} className="px-4 py-3 flex justify-between items-center">
                        <div>
                          <p className="font-display font-semibold text-xs text-[#0F172A]">{item.product.name}</p>
                          <p className="font-mono-num text-[11px] text-[#64748B] font-medium mt-0.5">×{item.quantity} @ Rp {item.unit_price.toLocaleString("id-ID")}</p>
                          {item.notes && <p className="text-[11px] text-[#D97706] font-semibold mt-0.5">📝 {item.notes}</p>}
                        </div>
                        <p className="font-mono-num font-bold text-xs text-[#0F172A]">
                          Rp {(item.unit_price * item.quantity).toLocaleString("id-ID")}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>

                {/* 3. Financial Calculation Card */}
                <div className="bg-white p-4 sm:p-5 rounded-[12px] border border-[#E2E8F0] shadow-pos-sm space-y-2 text-xs font-medium text-[#64748B]">
                  <div className="flex justify-between">
                    <span>Subtotal</span>
                    <span className="font-mono-num font-semibold text-[#0F172A]">Rp {subtotal.toLocaleString("id-ID")}</span>
                  </div>
                  {tenant.finance_config.tax_percentage > 0 && (
                    <div className="flex justify-between">
                      <span>PPN ({tenant.finance_config.tax_percentage}%)</span>
                      <span className="font-mono-num">Rp {Math.round(subtotal * tenant.finance_config.tax_percentage / 100).toLocaleString("id-ID")}</span>
                    </div>
                  )}
                  {tenant.finance_config.service_charge_percentage > 0 && (
                    <div className="flex justify-between">
                      <span>Service ({tenant.finance_config.service_charge_percentage}%)</span>
                      <span className="font-mono-num">Rp {Math.round(subtotal * tenant.finance_config.service_charge_percentage / 100).toLocaleString("id-ID")}</span>
                    </div>
                  )}
                  {orderType === "takeaway" && tenant.finance_config.takeaway_fee > 0 && (
                    <div className="flex justify-between">
                      <span>Biaya Takeaway</span>
                      <span className="font-mono-num">Rp {tenant.finance_config.takeaway_fee.toLocaleString("id-ID")}</span>
                    </div>
                  )}
                  <div className="flex justify-between font-bold text-base pt-2.5 border-t border-[#F5F5F5] text-[#0F172A]">
                    <span className="font-display">Total Tagihan</span>
                    <span className="font-mono-num" style={{ color: "var(--tenant-primary)" }}>
                      Rp {(subtotal + Math.round(subtotal * tenant.finance_config.tax_percentage / 100) + Math.round(subtotal * tenant.finance_config.service_charge_percentage / 100) + (orderType === "takeaway" ? tenant.finance_config.takeaway_fee : 0)).toLocaleString("id-ID")}
                    </span>
                  </div>
                </div>

              </div>

              {/* Clean Navigation Actions */}
              <div className="pt-2 flex flex-col gap-3">
                <button
                  type="button"
                  className="w-full h-[52px] text-base font-display font-bold text-white rounded-full shadow-pos-lg active:scale-[0.98] transition-all flex items-center justify-center gap-2 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
                  style={{ background: "var(--tenant-primary)" }}
                  onClick={handleCheckout}
                  disabled={isCheckingOut}
                >
                  {isCheckingOut ? (
                    <>
                      <svg className="animate-spin h-5 w-5 text-white mr-2" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z" />
                      </svg>
                      <span>Memproses Pesanan... ⏳</span>
                    </>
                  ) : (
                    <>
                      <span>⚡ Konfirmasi &amp; Buat Pesanan</span>
                      <span className="font-mono-num">· Rp {(subtotal + Math.round(subtotal * tenant.finance_config.tax_percentage / 100) + Math.round(subtotal * tenant.finance_config.service_charge_percentage / 100) + (orderType === "takeaway" ? tenant.finance_config.takeaway_fee : 0)).toLocaleString("id-ID")}</span>
                    </>
                  )}
                </button>

                <button
                  type="button"
                  onClick={() => setScreen("customer_info")}
                  className="w-full py-2.5 text-xs font-semibold text-[#64748B] hover:text-[#0F172A] transition-colors text-center cursor-pointer"
                >
                  ← Ubah Informasi Pemesan
                </button>
              </div>

            </div>
          </motion.div>
        )}

        {/* PAYMENT */}
        {screen === "payment" && (
          <motion.div
            key="payment"
            className="fixed inset-0 flex flex-col items-center justify-center p-8 gap-6"
            style={{ background: "var(--color-surface-2)" }}
            initial={{ opacity: 0, scale: 0.95 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
          >
            {bl.payment_timing === "postpaid" ? (
              <>
                <div className="text-6xl">✅</div>
                <h2 className="font-display text-2xl font-bold text-center text-[#0F172A]">Pesanan Diterima!</h2>
                <p className="text-[#64748B] text-center">
                  Pesanan Anda sedang diproses. Kasir akan segera mengkonfirmasi.
                </p>
                <div className="bg-white rounded-[16px] shadow-pos-md border border-[#E2E8F0] p-6 text-center">
                  <p className="text-[#64748B] text-sm">Nomor Antrian</p>
                  <p className="font-mono-num text-5xl font-bold mt-1" style={{ color: "var(--tenant-primary)" }}>
                    #{queueNumber}
                  </p>
                </div>
                <motion.button
                  whileTap={{ scale: 0.95 }}
                  onClick={() => {
                    setScreen("order_type");
                    setCart([]);
                  }}
                  className="mt-4 px-8 h-[48px] rounded-full font-display font-semibold shadow-pos-md cursor-pointer"
                  style={{ background: "var(--tenant-primary)", color: "white" }}
                >
                  Kembali ke Menu Utama
                </motion.button>
              </>
            ) : bl.payment_mode === "manual" ? (
              <>
                <h2 className="text-2xl font-bold">Pilih Pembayaran</h2>
                <div className="w-full max-w-sm space-y-3">
                  {tenant.manual_payment_channels.map((ch, chIdx) => (
                    <div key={ch.id?.trim() || `ch-${chIdx}`} className="card w-full p-4 space-y-3">
                      <button
                        onClick={() => setScreen("success")}
                        className="w-full flex items-center gap-4 text-left"
                      >
                        <span className="text-3xl">
                          {ch.type === "qris_static" ? "📱" : ch.type === "bank_transfer" ? "🏦" : "💵"}
                        </span>
                        <div>
                          <p className="font-semibold">{ch.label}</p>
                          {ch.instructions && (
                            <p className="text-xs text-gray-500 mt-0.5">{ch.instructions}</p>
                          )}
                        </div>
                      </button>
                      {ch.image_url && (
                        <div className="p-3 bg-white rounded-xl border border-gray-200 flex flex-col items-center gap-2">
                          <img
                            src={ch.image_url}
                            alt={ch.label}
                            className="max-h-56 w-auto object-contain rounded-lg"
                          />
                          <span className="text-[11px] font-semibold text-gray-500">
                            Scan kode QRIS di atas lalu konfirmasi ke kasir
                          </span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <p className="text-gray-500">Gateway payment integration pending.</p>
            )}
          </motion.div>
        )}

        {/* SUCCESS */}
        {screen === "success" && (
          <motion.div
            key="success"
            className="fixed inset-0 flex flex-col items-center justify-center gap-5 p-6 overflow-y-auto"
            style={{ background: "var(--tenant-primary)" }}
            initial={{ opacity: 0, scale: 0.9 }}
            animate={{ opacity: 1, scale: 1 }}
          >
            <motion.div
              className="text-6xl"
              initial={{ scale: 0 }}
              animate={{ scale: 1 }}
              transition={{ type: "spring", delay: 0.2 }}
            >
              🎉
            </motion.div>
            <h2 className="font-display text-3xl font-bold text-white text-center">Terima Kasih!</h2>
            <div className="bg-white rounded-[16px] p-5 text-center w-full max-w-xs shadow-pos-lg">
              <p className="text-[#64748B] text-sm font-medium">Nomor Antrian Anda</p>
              <p className="font-mono-num text-6xl font-bold mt-1" style={{ color: "var(--tenant-primary)" }}>
                #{queueNumber}
              </p>
              {(tableRecord || tableInputValue) && orderType !== "takeaway" && (
                <>
                  <p className="text-[#64748B] text-xs mt-3">Meja</p>
                  <p className="font-mono-num font-bold text-lg text-[#0F172A]">
                    {tableRecord?.display_name ?? tableRecord?.table_number ?? tableInputValue}
                  </p>
                </>
              )}
            </div>

            {bl.payment_timing !== "postpaid" &&
              (() => {
                const qrisChan = tenant.manual_payment_channels?.find(
                  (c) => c.type === "qris_static" && c.image_url
                );
                if (!qrisChan?.image_url) return null;
                return (
                  <div className="bg-white rounded-[16px] p-4 text-center w-full max-w-xs shadow-pos-lg space-y-2">
                    <p className="font-display text-xs font-bold uppercase tracking-wider text-[#0F172A]">
                      📱 Bayar via QRIS Toko
                    </p>
                    <div className="p-2 bg-[#F8FAFC] rounded-[12px] border border-[#E2E8F0] flex items-center justify-center">
                      <img
                        src={qrisChan.image_url}
                        alt="QRIS"
                        className="max-h-52 w-auto object-contain rounded-[8px]"
                      />
                    </div>
                    <p className="text-[11px] text-[#64748B] font-medium">
                      {qrisChan.instructions || "Scan QRIS di atas & tunjukkan bukti ke kasir"}
                    </p>
                  </div>
                );
              })()}

            <p className="text-white text-center text-sm px-4 max-w-sm opacity-90 leading-relaxed">
              {bl.payment_timing === "postpaid"
                ? "Pesanan Anda telah masuk dan sedang kami siapkan. Silakan duduk dan kami akan menghubungi Anda saat pesanan siap."
                : (orderType === "dine_in" && (tableRecord || tableInputValue)
                  ? "Silakan tunjukkan nomor antrian ini kepada kasir untuk menyelesaikan pembayaran."
                  : "Silakan tunjukkan nomor antrian ini kepada kasir untuk menyelesaikan pembayaran Anda.")}
            </p>
            <motion.button
              whileTap={{ scale: 0.95 }}
              onClick={resetSession}
              className="bg-white/20 hover:bg-white/30 text-white px-8 h-[46px] rounded-full font-display font-semibold cursor-pointer transition-colors"
            >
              Kembali ke Menu Utama
            </motion.button>
          </motion.div>
        )}
      </AnimatePresence>

        {/* PRODUCT DETAIL MODAL */}
        <AnimatePresence>
          {activeProduct && (() => {
            const hasPromo =
              activeProduct.discount_price !== null &&
              activeProduct.discount_price !== undefined &&
              activeProduct.discount_price > 0 &&
              activeProduct.discount_price < activeProduct.base_price;
            const effectivePrice = hasPromo ? activeProduct.discount_price! : activeProduct.base_price;
            const discountPct = hasPromo
              ? Math.round(((activeProduct.base_price - activeProduct.discount_price!) / activeProduct.base_price) * 100)
              : 0;

            return (
              <div key={`modal-${activeProduct.id}`} className="fixed inset-0 z-50 flex items-end sm:items-center justify-center sm:p-4">
                <motion.div
                  className="absolute inset-0 bg-black/40 backdrop-blur-[2px]"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.2 }}
                  onClick={() => setActiveProduct(null)}
                />
                <motion.div
                  className="bg-white rounded-t-[16px] sm:rounded-[16px] w-full max-w-md landscape:max-w-2xl flex flex-col landscape:flex-row overflow-hidden z-10 shadow-pos-lg relative max-h-[92dvh]"
                  initial={{ opacity: 0, y: 24, scale: 0.98 }}
                  animate={{ opacity: 1, y: 0, scale: 1 }}
                  exit={{ opacity: 0, y: 16, scale: 0.98 }}
                  transition={{ duration: 0.22, ease: [0.16, 1, 0.3, 1] }}
                >
                  {/* Image Header with Promo Badge (Left sidebar in landscape) */}
                  <div className="relative w-full landscape:w-44 bg-[#F8FAFC] flex items-center justify-center p-2 h-48 sm:h-56 landscape:h-auto flex-shrink-0 border-b landscape:border-b-0 landscape:border-r border-[#E2E8F0]">
                    {activeProduct.image_urls[0] ? (
                      <img src={activeProduct.image_urls[0]} alt={activeProduct.name} className="w-full h-full object-contain max-h-44 landscape:max-h-36 rounded-[12px]" />
                    ) : (
                      <div className="w-full h-full flex items-center justify-center text-5xl rounded-[12px]" style={{ background: "var(--tenant-primary)14" }}>🍽️</div>
                    )}
                    {hasPromo && (
                      <span className="absolute top-3 left-3 bg-gradient-to-r from-[#EA580C] to-[#DC2626] text-white text-[10px] font-mono-num font-bold px-2.5 py-1 rounded-full shadow-md border border-white/40 flex items-center gap-1">
                        <span>🔥</span> DISKON {discountPct}%
                      </span>
                    )}
                  </div>

                  {/* Right / Main Content Column */}
                  <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
                    <div className="p-4 sm:p-5 landscape:p-3.5 overflow-y-auto flex-1 flex flex-col gap-3 landscape:gap-2">
                      <div className="flex justify-between items-start gap-4">
                        <div>
                          <h2 className="font-display text-xl landscape:text-base font-bold leading-tight text-[#0F172A]">{activeProduct.name}</h2>
                          {hasPromo && (
                            <span className="inline-block font-mono-num text-[11px] font-semibold text-[#DC2626] bg-[#FEE2E2] px-2.5 py-0.5 rounded-full mt-1">
                              Hemat Rp {(activeProduct.base_price - activeProduct.discount_price!).toLocaleString("id-ID")}
                            </span>
                          )}
                        </div>
                        <div className="flex flex-col items-end flex-shrink-0">
                          {hasPromo && (
                            <span className="font-mono-num text-xs text-[#94A3B8] line-through font-medium">
                              Rp {Number(activeProduct.base_price).toLocaleString("id-ID")}
                            </span>
                          )}
                          <p
                            className="font-mono-num font-bold text-xl landscape:text-base leading-tight"
                            style={{ color: hasPromo ? "#DC2626" : "var(--tenant-primary)" }}
                          >
                            Rp {Number(effectivePrice).toLocaleString("id-ID")}
                          </p>
                        </div>
                      </div>

                      {(activeProduct.is_featured || (activeProduct.labels ?? []).some((l) => l.trim())) && (
                        <div className="flex flex-wrap gap-1">
                          {activeProduct.is_featured && (
                            <span className="text-xs font-bold px-2 py-0.5 rounded-full text-white shadow-xs" style={{ background: "var(--tenant-secondary, var(--tenant-primary))" }}>⭐ Unggulan</span>
                          )}
                          {Array.from(
                            new Set(
                              (activeProduct.labels ?? [])
                                .map((l) => (typeof l === "string" ? l.trim() : ""))
                                .filter(Boolean)
                            )
                          ).map((l) => (
                            <span key={l} className="text-xs font-semibold px-2 py-0.5 rounded-full bg-amber-100 text-amber-700 capitalize">
                              {l.replace(/_/g, " ")}
                            </span>
                          ))}
                        </div>
                      )}

                      <div className="mt-1 landscape:hidden">
                        <h3 className="text-sm font-bold text-gray-800 mb-1">Deskripsi</h3>
                        <p className="text-gray-500 text-sm leading-relaxed whitespace-pre-wrap">
                          {activeProduct.description || "Tidak ada deskripsi tersedia untuk produk ini."}
                        </p>
                      </div>

                      {/* Prioritized Input Section */}
                      <div className="mt-1 flex flex-col gap-3.5 landscape:gap-2.5 border-t pt-3 landscape:pt-2">
                        <div className="flex items-center justify-between gap-3">
                          <h3 className="text-sm font-bold text-gray-800">Jumlah Pesanan</h3>
                          <div className="flex items-center gap-3">
                            <button onClick={() => setModalQuantity(Math.max(1, modalQuantity - 1))} className="w-9 h-9 rounded-full bg-gray-100 flex items-center justify-center font-bold text-gray-600 text-lg cursor-pointer">-</button>
                            <input
                              type="text"
                              inputMode="numeric"
                              pattern="[0-9]*"
                              value={modalQuantity || ""}
                              onChange={(e) => {
                                const numericOnly = e.target.value.replace(/\D/g, "");
                                setModalQuantity(Math.max(1, parseInt(numericOnly, 10) || 1));
                              }}
                              onFocus={(e) => setTimeout(() => e.target.scrollIntoView({ behavior: "smooth", block: "center" }), 200)}
                              className="w-14 h-9 text-center text-base font-bold border-b-2 bg-transparent outline-none p-1"
                              style={{ borderColor: "var(--tenant-primary)" }}
                            />
                            <button onClick={() => setModalQuantity(modalQuantity + 1)} className="w-9 h-9 rounded-full flex items-center justify-center font-bold text-white text-lg cursor-pointer" style={{ background: "var(--tenant-secondary, var(--tenant-primary))" }}>+</button>
                          </div>
                        </div>

                        <div className="space-y-1.5">
                          <div className="flex items-center justify-between">
                            <h3 className="text-sm font-bold text-gray-800">Catatan &amp; Preferensi Menu</h3>
                            <span className="text-[11px] font-semibold text-gray-400">Klik kolom untuk pilih opsi cepat</span>
                          </div>
                          <QuickNoteInput
                            product={activeProduct}
                            categoryName={categories.find((c) => c.id === activeProduct.category_id)?.name}
                            value={modalNotes}
                            onChange={setModalNotes}
                            includePackaging={orderType === "takeaway"}
                            placeholder="Klik di sini untuk memilih opsi cepat atau ketik catatan..."
                            size="lg"
                            multiline
                            onFocusScroll
                          />
                        </div>
                      </div>
                    </div>

                    <div className="p-3 sm:p-4 landscape:p-2.5 border-t border-[#E2E8F0] flex gap-3 bg-white flex-shrink-0">
                      <button
                        className="px-5 h-[46px] landscape:h-[40px] rounded-full font-display font-semibold border border-[#E2E8F0] text-[#64748B] hover:text-[#0F172A] cursor-pointer active:bg-[#F8FAFC] transition-colors text-sm"
                        onClick={() => setActiveProduct(null)}
                      >
                        Tutup
                      </button>
                      <button
                        className="flex-1 h-[46px] landscape:h-[40px] text-white font-display font-bold rounded-full flex items-center justify-center gap-2 text-base landscape:text-sm active:scale-95 transition-transform cursor-pointer shadow-pos-md"
                        style={{ background: hasPromo ? "#DC2626" : "var(--tenant-primary)" }}
                        onClick={() => {
                          addToCart(activeProduct, modalQuantity, modalNotes);
                          setActiveProduct(null);
                        }}
                      >
                        <span>Tambah</span>
                        <span>•</span>
                        <span className="font-mono-num">Rp {(Number(effectivePrice) * modalQuantity).toLocaleString("id-ID")}</span>
                      </button>
                    </div>
                  </div>
                </motion.div>
              </div>
            );
          })()}
        </AnimatePresence>

        {/* CONFIRM DELETE MODAL */}
        {confirmDeleteIndex !== null && cart[confirmDeleteIndex] && (
          <div className="fixed inset-0 z-[60] flex items-center justify-center p-4">
            <motion.div
              className="absolute inset-0 bg-black/40"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setConfirmDeleteIndex(null)}
            />
            <motion.div
              className="bg-white rounded-[16px] w-full max-w-sm flex flex-col overflow-hidden z-[61] shadow-pos-lg"
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 20 }}
            >
              <div className="p-6 text-center pt-8">
                <div className="w-16 h-16 rounded-full bg-[#FEE2E2] flex items-center justify-center text-[#EF4444] text-3xl mx-auto mb-4">
                  🗑️
                </div>
                <h2 className="font-display text-xl font-bold text-[#0F172A] mb-2">Hapus dari Keranjang?</h2>
                <p className="text-[#64748B] text-sm">
                  Apakah Anda yakin ingin menghapus <strong className="text-[#0F172A]">{cart[confirmDeleteIndex].product.name}</strong> dari pesanan Anda?
                </p>
              </div>
              <div className="p-4 bg-[#F8FAFC] flex gap-3 border-t border-[#E2E8F0]">
                <button
                  className="flex-1 h-[44px] rounded-full font-display font-semibold text-[#64748B] bg-white border border-[#E2E8F0] shadow-2xs active:scale-95 transition-transform cursor-pointer"
                  onClick={() => setConfirmDeleteIndex(null)}
                >
                  Batal
                </button>
                <button
                  className="flex-1 h-[44px] rounded-full font-display font-semibold text-white bg-[#EF4444] shadow-pos-sm active:scale-95 transition-transform cursor-pointer"
                  onClick={confirmRemoveAction}
                >
                  Hapus
                </button>
              </div>
            </motion.div>
          </div>
        )}

        {/* CHECKOUT ERROR / OUT OF STOCK MODAL */}
        {checkoutError && (
          <div className="fixed inset-0 z-[70] flex items-center justify-center p-4">
            <motion.div
              className="absolute inset-0 bg-black/50 backdrop-blur-xs"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setCheckoutError(null)}
            />
            <motion.div
              className="bg-white rounded-[16px] w-full max-w-sm flex flex-col overflow-hidden z-[71] shadow-pos-lg p-6 text-center space-y-4"
              initial={{ opacity: 0, scale: 0.9, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.9, y: 20 }}
            >
              <div className="w-16 h-16 rounded-[12px] bg-[#FEF3C7] text-[#D97706] flex items-center justify-center text-3xl mx-auto">
                ⚠️
              </div>
              <div>
                <h3 className="font-display text-lg font-bold text-[#0F172A]">Pesanan Belum Berhasil</h3>
                <p className="text-[#64748B] text-xs font-medium mt-1.5 leading-relaxed">
                  {checkoutError}
                </p>
              </div>
              <button
                type="button"
                className="w-full h-[46px] rounded-full font-display font-bold text-sm text-white shadow-pos-md active:scale-95 transition-transform cursor-pointer"
                style={{ background: "var(--tenant-primary)" }}
                onClick={() => {
                  setCheckoutError(null);
                  setScreen("cart");
                }}
              >
                Cek Keranjang
              </button>
            </motion.div>
          </div>
        )}

        {/* IDLE CONFIRMATION MODAL (Muncul setelah 2 menit tanpa interaksi) */}
        {idlePromptOpen && (
          <div className="fixed inset-0 z-[80] flex items-center justify-center p-4">
            <motion.div
              className="absolute inset-0 bg-black/60 backdrop-blur-xs"
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
            />
            <motion.div
              className="bg-white rounded-[16px] w-full max-w-md flex flex-col overflow-hidden z-[81] shadow-pos-lg p-6 text-center space-y-5"
              initial={{ opacity: 0, scale: 0.92, y: 20 }}
              animate={{ opacity: 1, scale: 1, y: 0 }}
              exit={{ opacity: 0, scale: 0.92, y: 20 }}
            >
              <div className="w-20 h-20 rounded-full bg-[#FEF3C7] text-[#D97706] flex flex-col items-center justify-center mx-auto border-4 border-[#FDE68A]">
                <span className="font-mono-num text-2xl font-bold leading-none">{idleCountdown}s</span>
                <span className="text-[10px] font-bold uppercase tracking-wider text-[#B45309] mt-0.5">Otomatis</span>
              </div>

              <div className="space-y-1.5">
                <h3 className="font-display text-xl font-bold text-[#0F172A]">
                  Apakah Anda masih membutuhkan waktu?
                </h3>
                <p className="text-[#64748B] text-xs sm:text-sm font-medium leading-relaxed">
                  Layar tidak disentuh selama 2 menit. Pilih <strong className="text-[#0F172A]">Ya, Lanjutkan</strong> untuk meneruskan pesanan Anda, atau sesi akan dikosongkan otomatis dalam <strong className="font-mono-num text-[#EF4444]">{idleCountdown} detik</strong>.
                </p>
              </div>

              <div className="flex flex-col sm:flex-row gap-3 pt-1">
                <button
                  type="button"
                  onClick={resetSession}
                  className="flex-1 h-[46px] rounded-full font-display font-semibold text-sm text-[#64748B] bg-[#F1F5F9] hover:bg-[#E2E8F0] active:scale-95 transition-all cursor-pointer"
                >
                  Tidak, Mulai Ulang
                </button>
                <button
                  type="button"
                  onClick={() => {
                    lastActivityRef.current = Date.now();
                    setIdlePromptOpen(false);
                  }}
                  className="flex-1 h-[46px] rounded-full font-display font-bold text-sm text-white shadow-pos-md active:scale-95 transition-all cursor-pointer"
                  style={{ background: "var(--tenant-primary)" }}
                >
                  Ya, Saya Masih Memesan
                </button>
              </div>
            </motion.div>
          </div>
        )}
    </div>
  );
}

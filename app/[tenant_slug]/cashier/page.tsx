"use client";

import { useEffect, useState, useCallback, useRef, useMemo } from "react";
import { motion } from "framer-motion";
import { Table, Tag, Button, Modal, Form, Input, Select, Badge, Tabs, Switch, InputNumber, Drawer, Space } from "antd";
import { getOrdersByTenant, getOrderById, markOrderPaid, markOrderServed, approveOrder, voidOrder, updateOrderStatus, createOrder, generateQueueNumber, parseCustomerNotes, buildCustomerNotes, updateOrderCookedItems, getActiveOrderByTable, autoCancelStalePendingOrders } from "@/services/orderService";
import { getTenantBySlug } from "@/services/tenantService";
import { message } from "antd";
import { getAllProductsByTenant, getCategoriesWithProducts } from "@/services/productService";
import { getCurrentProfile } from "@/services/authService";
import { toggleProductAvailability } from "@/services/productService";
import { useRealtimeOrders } from "@/hooks/useRealtime";
import type { Order, Tenant, Profile, Product, CartItem, PaymentMethodType, Category } from "@/types";
import { ProductCard } from "@/components/ProductCard";
import { QuickNoteInput } from "@/components/QuickNoteChips";
import { TenantRoleGuard } from "@/components/auth/TenantRoleGuard";
import { PosThemeProvider } from "@/components/ThemeProviders";
import { useBluetoothPrinter } from "@/hooks/useBluetoothPrinter";
import { supabase } from "@/lib/supabase";
import { generateIdempotencyKey } from "@/lib/idempotency";

const STATUS_PILL_STYLE: Record<string, { bg: string; text: string }> = {
  pending: { bg: "#FEF3C7", text: "#D97706" },
  cooking: { bg: "#DBEAFE", text: "#2563EB" },
  ready: { bg: "#DCFCE7", text: "#16A34A" },
  completed: { bg: "#DCFCE7", text: "#16A34A" },
  cancelled: { bg: "#FEE2E2", text: "#EF4444" },
};
const PAY_PILL_STYLE: Record<string, { bg: string; text: string }> = {
  unpaid: { bg: "#FEE2E2", text: "#EF4444" },
  paid: { bg: "#DCFCE7", text: "#16A34A" },
  refunded: { bg: "#FEF3C7", text: "#D97706" },
};

export default function CashierPage({ params }: { params: Promise<{ tenant_slug: string }> }) {
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [voidModal, setVoidModal] = useState<{ open: boolean; orderId: string }>({ open: false, orderId: "" });
  const [payModal, setPayModal] = useState<{ open: boolean; order: Order | null; autoComplete?: boolean }>({ open: false, order: null, autoComplete: false });
  const [payMethod, setPayMethod] = useState<PaymentMethodType>("cash");
  const [cashReceived, setCashReceived] = useState<number | null>(null);
  const [printOnSubmit, setPrintOnSubmit] = useState<boolean>(true);
  const [printReceiptData, setPrintReceiptData] = useState<{
    order: Order;
    payMethod: PaymentMethodType;
    cashReceived: number | null;
  } | null>(null);
  const [newOrderDrawer, setNewOrderDrawer] = useState(false);
  // Inline Single-Page POS Checkout state
  const [posPayMethod, setPosPayMethod] = useState<PaymentMethodType>("cash");
  const [posCashReceived, setPosCashReceived] = useState<number | null>(null);
  const [posPrintReceipt, setPosPrintReceipt] = useState<boolean>(true);
  const [rightPanelTab, setRightPanelTab] = useState<"items" | "payment">("items");
  const [cart, setCart] = useState<CartItem[]>([]);
  const [pendingBadge, setPendingBadge] = useState(0);
  const [orderType, setOrderType] = useState<"dine_in" | "takeaway">("dine_in");
  const [tableNumber, setTableNumber] = useState("");
  const tableInputRef = useRef<HTMLInputElement>(null);
  const [customerNotes, setCustomerNotes] = useState("");
  const [customerName, setCustomerName] = useState("");
  const [productSearch, setProductSearch] = useState("");
  const [selectedCat, setSelectedCat] = useState<string | null>(null);
  const [posMobileTab, setPosMobileTab] = useState<"menu" | "cart">("menu");
  // Resizable split pane & collapsible payment panel state
  const [rightPanelWidth, setRightPanelWidth] = useState(42); // Persentase lebar panel pembayaran (default 42%)
  const [isRightPanelOpen, setIsRightPanelOpen] = useState(true); // Toggle buka/tutup tab pembayaran
  const splitContainerRef = useRef<HTMLDivElement>(null);

  const startDraggingSplit = useCallback((e: React.MouseEvent | React.TouchEvent) => {
    e.preventDefault();
    const container = splitContainerRef.current;
    if (!container) return;

    const onMove = (clientX: number) => {
      const rect = container.getBoundingClientRect();
      const currentRightWidth = rect.right - clientX;
      const percent = (currentRightWidth / rect.width) * 100;
      // Batasi min 28% dan max 65% untuk panel kanan (sehingga panel menu kiri minimal 35%)
      const clamped = Math.min(65, Math.max(28, percent));
      setRightPanelWidth(clamped);
    };

    const handleMouseMove = (ev: MouseEvent) => {
      ev.preventDefault();
      onMove(ev.clientX);
    };

    const handleTouchMove = (ev: TouchEvent) => {
      if (ev.touches[0]) {
        onMove(ev.touches[0].clientX);
      }
    };

    const handleEnd = () => {
      document.removeEventListener("mousemove", handleMouseMove);
      document.removeEventListener("mouseup", handleEnd);
      document.removeEventListener("touchmove", handleTouchMove);
      document.removeEventListener("touchend", handleEnd);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };

    document.addEventListener("mousemove", handleMouseMove);
    document.addEventListener("mouseup", handleEnd);
    document.addEventListener("touchmove", handleTouchMove, { passive: false });
    document.addEventListener("touchend", handleEnd);
    document.body.style.cursor = "col-resize";
    document.body.style.userSelect = "none";
  }, []);

  // ── Fase 3: Thermal Printer Integration (Dual Mode: Browser + Web Bluetooth) ──
  const btPrinter = useBluetoothPrinter();
  const [printMode, setPrintMode] = useState<"browser" | "bluetooth">("browser");
  const [printerPromptDismissed, setPrinterPromptDismissed] = useState(false);
  const [printerSettingsOpen, setPrinterSettingsOpen] = useState(false);

  useEffect(() => {
    if (typeof window !== "undefined") {
      const savedMode = localStorage.getItem("pesanin_cashier_print_mode");
      if (savedMode === "bluetooth" || savedMode === "browser") {
        setPrintMode(savedMode);
      }
    }
  }, []);

  const changePrintMode = (mode: "browser" | "bluetooth") => {
    setPrintMode(mode);
    if (typeof window !== "undefined") {
      localStorage.setItem("pesanin_cashier_print_mode", mode);
    }
  };
  const [voidForm] = Form.useForm();
  const [submitting, setSubmitting] = useState<Record<string, boolean>>({});
  const submittingRef = useRef<Record<string, boolean>>({});
  const posIdemKeyRef = useRef<string>("");
  const [undoQueueState, setUndoQueueState] = useState<Record<string, string>>({});
  const undoQueueRef = useRef<Record<string, { timer: ReturnType<typeof setTimeout>; previousNotes?: string }>>({});
  const [lastSynced, setLastSynced] = useState<Date | null>(null);
  const [isSyncing, setIsSyncing] = useState(false);
  const softRefreshIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const [windowWidth, setWindowWidth] = useState<number>(typeof window !== "undefined" ? window.innerWidth : 1200);
  // Pull-to-refresh state
  const [pullY, setPullY] = useState(0);
  const [isPulling, setIsPulling] = useState(false);
  const pullStartY = useRef(0);
  const PULL_THRESHOLD = 72;

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  const drawerWidth = windowWidth < 768 ? "100%" : windowWidth < 1280 ? "88%" : "78%";
  const refreshOrders = useCallback(async (tenantId: string) => {
    // Retention Cutoff: Max H-1 (Kemarin 00:00:00 / 48 Jam) agar pesanan tidak terpotong
    const startOfYesterday = new Date();
    startOfYesterday.setDate(startOfYesterday.getDate() - 1);
    startOfYesterday.setHours(0, 0, 0, 0);

    // Bersihkan otomatis pesanan pending kadaluarsa dari sebelum hari ini
    autoCancelStalePendingOrders(tenantId).catch(console.error);

    const [activeOrders, todayDoneOrders] = await Promise.all([
      getOrdersByTenant(tenantId, ["pending", "cooking", "ready"], startOfYesterday.toISOString()),
      getOrdersByTenant(tenantId, ["completed", "cancelled"], startOfYesterday.toISOString()),
    ]);

    const data = [...activeOrders, ...todayDoneOrders].filter(
      (o, i, arr) => arr.findIndex((x) => x.id === o.id) === i
    ).sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    setOrders(data);
    setLastSynced(new Date());
    setPendingBadge(
      data.filter((o) => o.order_status === "pending").length
    );
  }, []);

  const cancelCountdownAction = useCallback(async (orderId: string) => {
    const queueEntry = undoQueueRef.current[orderId];
    if (queueEntry) {
      clearTimeout(queueEntry.timer);
      delete undoQueueRef.current[orderId];
      setUndoQueueState((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });

      if (queueEntry.previousNotes !== undefined) {
        const prevNotes = queueEntry.previousNotes;
        setOrders((prev) =>
          prev.map((o) => (o.id === orderId ? { ...o, customer_notes: prevNotes ?? "" } : o))
        );
        try {
          const { cookedItemIds } = parseCustomerNotes(prevNotes ?? "");
          await updateOrderCookedItems(orderId, null, cookedItemIds);
        } catch (err) {
          console.error("Failed to revert DB notes in cashier cancelCountdownAction:", err);
        }
      }

      if (tenant) refreshOrders(tenant.id);
    }
  }, [tenant, refreshOrders]);

  const startCountdownAction = useCallback(
    (orderId: string, actionLabel: string, actionFn: () => Promise<void>, previousNotes?: string | null) => {
      const existing = undoQueueRef.current[orderId];
      if (existing) {
        clearTimeout(existing.timer);
      }
      const savedNotes: string | null | undefined = previousNotes !== undefined ? previousNotes : existing?.previousNotes;

      setUndoQueueState((prev) => ({ ...prev, [orderId]: actionLabel }));

      const timeout = setTimeout(async () => {
        if (!undoQueueRef.current[orderId]) return;
        delete undoQueueRef.current[orderId];
        setUndoQueueState((prev) => {
          const next = { ...prev };
          delete next[orderId];
          return next;
        });

        await actionFn();
      }, 5000);

      undoQueueRef.current[orderId] = { timer: timeout, previousNotes: savedNotes ?? undefined };
    },
    []
  );



  useEffect(() => {
    async function init() {
      const { tenant_slug } = await params;
      const [t, p] = await Promise.all([getTenantBySlug(tenant_slug), getCurrentProfile()]);
      if (!t || !p) return;
      setTenant(t);
      setProfile(p);
      const [allProds, cats] = await Promise.all([
        getAllProductsByTenant(t.id),
        getCategoriesWithProducts(t.id),
        refreshOrders(t.id),
      ]);
      setProducts(allProds);
      setCategories(cats);

      // Realtime subscription: update produk & sisa stok secara langsung saat kiosk/admin bertransaksi
      const productChannel = supabase
        .channel(`cashier-products-${t.id}`)
        .on(
          "postgres_changes",
          { event: "*", schema: "public", table: "products", filter: `tenant_id=eq.${t.id}` },
          (payload: { eventType: string; new: Record<string, unknown>; old: Record<string, unknown> }) => {
            if (payload.eventType === "UPDATE") {
              const updatedProd = payload.new as unknown as Product;
              setProducts((prev) =>
                prev.map((p) => (p.id === updatedProd.id ? { ...p, ...updatedProd } : p))
              );
              // Sinkronkan harga baru secara otomatis ke keranjang POS Kasir yang sedang aktif
              if (updatedProd.base_price !== undefined) {
                const hasPromo =
                  updatedProd.discount_price !== null &&
                  updatedProd.discount_price !== undefined &&
                  Number(updatedProd.discount_price) > 0 &&
                  Number(updatedProd.discount_price) < Number(updatedProd.base_price);
                const newUnitPrice = hasPromo ? Number(updatedProd.discount_price) : Number(updatedProd.base_price);
                setCart((prev) =>
                  prev.map((item) =>
                    item.product.id === updatedProd.id
                      ? {
                          ...item,
                          unit_price: newUnitPrice,
                          product: { ...item.product, ...updatedProd },
                        }
                      : item
                  )
                );
              }
            } else if (payload.eventType === "INSERT") {
              setProducts((prev) => [...prev, payload.new as unknown as Product]);
            } else if (payload.eventType === "DELETE") {
              setProducts((prev) => prev.filter((p) => p.id !== (payload.old as { id: string }).id));
            }
          }
        )
        .subscribe();

      return () => {
        supabase.removeChannel(productChannel);
      };
    }
    init();
  }, [params, refreshOrders]);

  // Auto soft refresh every 60 seconds (background heartbeat)
  useEffect(() => {
    if (!tenant) return;
    const tenantId = tenant.id;
    softRefreshIntervalRef.current = setInterval(async () => {
      await refreshOrders(tenantId);
    }, 60000);
    return () => {
      if (softRefreshIntervalRef.current) clearInterval(softRefreshIntervalRef.current);
    };
  }, [tenant, refreshOrders]);

  const handleManualSync = useCallback(async () => {
    if (!tenant || isSyncing) return;
    setIsSyncing(true);
    try {
      await refreshOrders(tenant.id);
    } finally {
      setIsSyncing(false);
    }
  }, [tenant, refreshOrders, isSyncing]);

  // ESC shortcut to close fullscreen POS overlay
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && newOrderDrawer) {
        setNewOrderDrawer(false);
        setCart([]);
        setTableNumber("");
        setCustomerNotes("");
        setOrderType("dine_in");
        setPosMobileTab("menu");
        setPosCashReceived(null);
        setRightPanelTab("items");
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [newOrderDrawer]);

  // Pull-to-refresh touch handlers
  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    if (window.scrollY === 0) {
      pullStartY.current = e.touches[0].clientY;
      setIsPulling(true);
    }
  }, []);

  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    if (!isPulling) return;
    const delta = e.touches[0].clientY - pullStartY.current;
    if (delta > 0) setPullY(Math.min(delta, PULL_THRESHOLD + 20));
  }, [isPulling]);

  const handleTouchEnd = useCallback(async () => {
    if (!isPulling) return;
    if (pullY >= PULL_THRESHOLD) {
      await handleManualSync();
    }
    setPullY(0);
    setIsPulling(false);
  }, [isPulling, pullY, handleManualSync]);

  useRealtimeOrders(
    tenant?.id ?? "",
    async (newOrder) => {
      const full = await getOrderById(newOrder.id);
      const order = full ?? newOrder;
      setOrders((prev) => [order, ...prev.filter((o) => o.id !== order.id)]);
      if (order.order_status === "pending") {
        setPendingBadge((n) => n + 1);
      }
    },
    async (updated) => {
      const full = await getOrderById(updated.id);
      const order = full ?? updated;
      setOrders((prev) => prev.map((o) => (o.id === order.id ? order : o)));
      setPendingBadge((n) => {
        const wasPending = updated.order_status === "pending";
        const isNowPending = order.order_status === "pending";
        if (!wasPending && isNowPending) return n + 1;
        if (wasPending && !isNowPending) return Math.max(0, n - 1);
        return n;
      });
    },
    () => "new",
    (order) => {
      if (order.order_status === "ready") return "ready";
      if (order.order_status === "cooking" || order.order_status === "pending") return "new";
      return false;
    }
  );

  const handleVoid = async (values: { reason: string }) => {
    if (!profile || submitting["void"] || submittingRef.current["void"]) return;
    const targetOrder = orders.find((o) => o.id === voidModal.orderId);
    const isOwnerOrSuper = profile.role === "OWNER" || profile.role === "SUPER_ADMIN";
    if (targetOrder?.payment_status === "paid" && !isOwnerOrSuper) {
      message.error("Pesanan yang sudah LUNAS hanya dapat dibatalkan (Void) oleh Owner.");
      setVoidModal({ open: false, orderId: "" });
      return;
    }
    submittingRef.current["void"] = true;
    setSubmitting((s) => ({ ...s, void: true }));
    try {
      await voidOrder(voidModal.orderId, values.reason, profile.id);
      setVoidModal({ open: false, orderId: "" });
      voidForm.resetFields();
      if (tenant) refreshOrders(tenant.id);
    } finally {
      submittingRef.current["void"] = false;
      setSubmitting((s) => ({ ...s, void: false }));
    }
  };

  const handlePayConfirm = async () => {
    if (!profile || !payModal.order || submitting["pay"] || submittingRef.current["pay"]) return;
    const rawOrder = payModal.order;
    const fullOrder = orders.find((o) => o.id === rawOrder.id) || rawOrder;

    if (payMethod === "cash" && cashReceived !== null && cashReceived < fullOrder.total_amount) {
      Modal.error({
        title: "Uang Diterima Kurang",
        content: "Nominal uang tunai yang dimasukkan lebih kecil dari total tagihan.",
      });
      return;
    }

    submittingRef.current["pay"] = true;
    setSubmitting((s) => ({ ...s, pay: true }));
    try {
      // pos_only mode or explicit autoComplete: mark completed immediately after payment
      // For all other cases, preserve the order's active status (pending -> pending, cooking -> cooking, ready -> ready)
      const targetStatus: Order["order_status"] = (isPosOnly || payModal.autoComplete)
        ? "completed"
        : fullOrder.order_status;

      setPrintReceiptData({
        order: fullOrder,
        payMethod,
        cashReceived,
      });

      setOrders((prev) =>
        prev.map((o) =>
          o.id === fullOrder.id
            ? {
              ...o,
              payment_status: "paid",
              payment_method: payMethod,
              verification_status: "verified",
              order_status: targetStatus,
            }
            : o
        )
      );

      // Close modal cleanly
      setPayModal({ open: false, order: null, autoComplete: false });
      setCashReceived(null);

      // Persist update in DB
      const ok = await markOrderPaid(fullOrder.id, payMethod, profile.id, targetStatus);
      if (!ok) {
        message.error("Gagal mengupdate status pembayaran di database.");
      }

      // Background refresh to keep in full sync
      if (tenant) {
        await refreshOrders(tenant.id);
      }

      // Trigger print thermal receipt
      if (printOnSubmit) {
        handlePrintReceipt();
      }
    } catch (err) {
      console.error("handlePayConfirm error:", err);
      message.error("Terjadi kesalahan saat mengonfirmasi pembayaran.");
    } finally {
      submittingRef.current["pay"] = false;
      setSubmitting((s) => ({ ...s, pay: false }));
    }
  };

  const handleServe = async (order: Order) => {
    const key = `serve_${order.id}`;
    if (submitting[key] || submittingRef.current[key]) return;
    submittingRef.current[key] = true;
    setSubmitting((s) => ({ ...s, [key]: true }));
    try {
      await markOrderServed(order.id, order.customer_notes);
      if (tenant) refreshOrders(tenant.id);
    } finally {
      submittingRef.current[key] = false;
      setSubmitting((s) => ({ ...s, [key]: false }));
    }
  };

  const triggerPrintOrder = useCallback(
    async (targetOrder: Order, method: PaymentMethodType = "cash", cash: number | null = null) => {
      setPrintReceiptData({ order: targetOrder, payMethod: method, cashReceived: cash });
      if (printMode === "bluetooth") {
        if (!btPrinter.isConnected) {
          message.warning("Printer Bluetooth belum terhubung. Mengalihkan ke cetak browser.");
          setTimeout(() => window.print(), 150);
          return;
        }
        if (!tenant) return;
        message.loading({ content: "Mengirim ke printer Bluetooth...", key: "bt_print" });
        const ok = await btPrinter.printBluetoothReceipt(targetOrder, tenant, {
          paperSize: tenant.receipt_config?.paper_size === "80mm" ? "80mm" : "58mm",
          payMethod: method,
          cashReceived: cash,
        });
        if (ok) {
          message.success({ content: `Struk #${targetOrder.queue_number} berhasil dicetak!`, key: "bt_print" });
        } else {
          message.error({ content: btPrinter.error || "Gagal mencetak struk", key: "bt_print" });
        }
      } else {
        setTimeout(() => window.print(), 150);
      }
    },
    [printMode, btPrinter, tenant]
  );

  const handlePrintReceipt = () => {
    if (printReceiptData && printReceiptData.order) {
      triggerPrintOrder(printReceiptData.order, printReceiptData.payMethod, printReceiptData.cashReceived);
    } else {
      setTimeout(() => {
        window.print();
      }, 120);
    }
  };

  const handleApprove = async (orderId: string) => {
    const key = `approve_${orderId}`;
    if (!profile || submitting[key] || submittingRef.current[key]) return;
    submittingRef.current[key] = true;
    setSubmitting((s) => ({ ...s, [key]: true }));
    try {
      await approveOrder(orderId, profile.id);
      if (tenant) refreshOrders(tenant.id);
    } finally {
      submittingRef.current[key] = false;
      setSubmitting((s) => ({ ...s, [key]: false }));
    }
  };

  const handleReadyToComplete = async (orderId: string) => {
    const key = `complete_${orderId}`;
    if (submitting[key] || submittingRef.current[key]) return;
    submittingRef.current[key] = true;
    setSubmitting((s) => ({ ...s, [key]: true }));
    try {
      await updateOrderStatus(orderId, "completed");
      if (tenant) refreshOrders(tenant.id);
    } finally {
      submittingRef.current[key] = false;
      setSubmitting((s) => ({ ...s, [key]: false }));
    }
  };

  // ──────────────────────────────── POS Cart helpers ────────────────────────────────
  const getProductEffectivePrice = (product: Product) => {
    const hasPromo =
      product.discount_price !== null &&
      product.discount_price !== undefined &&
      product.discount_price > 0 &&
      product.discount_price < product.base_price;
    return hasPromo ? product.discount_price! : product.base_price;
  };

  const addToCart = (product: Product) => {
    posIdemKeyRef.current = "";
    const effectivePrice = getProductEffectivePrice(product);
    setCart((prev) => {
      const idx = prev.findIndex((c) => c.product.id === product.id);
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], quantity: next[idx].quantity + 1 };
        return next;
      }
      return [...prev, { product, quantity: 1, selected_variants: [], notes: "", unit_price: effectivePrice }];
    });
  };

  const updateProductQuantityInCart = (product: Product, newQty: number) => {
    posIdemKeyRef.current = "";
    const effectivePrice = getProductEffectivePrice(product);
    setCart((prev) => {
      const idx = prev.findIndex((c) => c.product.id === product.id);
      if (newQty <= 0) {
        return prev.filter((c) => c.product.id !== product.id);
      }
      if (idx >= 0) {
        const next = [...prev];
        next[idx] = { ...next[idx], quantity: newQty };
        return next;
      }
      return [...prev, { product, quantity: newQty, selected_variants: [], notes: "", unit_price: effectivePrice }];
    });
  };

  const setCartQty = (index: number, qty: number) => {
    posIdemKeyRef.current = "";
    if (qty <= 0) {
      setCart((prev) => prev.filter((_, i) => i !== index));
      return;
    }
    setCart((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], quantity: qty };
      return next;
    });
  };

  const setCartNotes = (index: number, notes: string) => {
    setCart((prev) => {
      const next = [...prev];
      next[index] = { ...next[index], notes };
      return next;
    });
  };

  const cartSubtotal = cart.reduce((s, c) => s + c.unit_price * c.quantity, 0);
  const cartSavings = cart.reduce((sum, c) => {
    const hasPromo =
      c.product.discount_price !== null &&
      c.product.discount_price !== undefined &&
      c.product.discount_price > 0 &&
      c.product.discount_price < c.product.base_price;
    return sum + (hasPromo ? (c.product.base_price - c.product.discount_price!) * c.quantity : 0);
  }, 0);
  const fc = tenant?.finance_config;
  const cartTax = fc ? Math.round(cartSubtotal * fc.tax_percentage / 100) : 0;
  const cartSvc = fc ? Math.round(cartSubtotal * fc.service_charge_percentage / 100) : 0;
  const cartTkwy = (orderType === "takeaway" && fc) ? fc.takeaway_fee : 0;
  const cartTotal = cartSubtotal + cartTax + cartSvc + cartTkwy;

  // Smart Adaptive Quick Cash Denominations for POS Terminal
  const smartCashOptions = useMemo(() => {
    const total = cartTotal;
    if (total <= 0) return [];
    const ALL_NOTES = [2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000];
    const smartRound = (n: number, step: number) => Math.ceil(n / step) * step;
    const r10k = smartRound(total, 10000);
    const r50k = smartRound(total, 50000);
    const r100k = smartRound(total, 100000);
    const smartSet = new Set([total, r10k, r50k, r100k]);
    ALL_NOTES.forEach((n) => {
      if (n >= total) smartSet.add(n);
    });
    return Array.from(smartSet).sort((a, b) => a - b).slice(0, 6);
  }, [cartTotal]);


  const handleDirectPosPay = async () => {
    if (!tenant || !profile || cart.length === 0 || submitting["createOrder"] || submittingRef.current["createOrder"]) return;
    submittingRef.current["createOrder"] = true;
    setSubmitting((s) => ({ ...s, createOrder: true }));

    try {
      const isTableMode = tenant.business_logic?.numbering === "table" && orderType !== "takeaway";
      const cleanTableNum = tableNumber.trim();

      if (isTableMode) {
        if (!cleanTableNum) {
          message.warning("Nomor Meja wajib diisi untuk pesanan Dine-In!");
          tableInputRef.current?.focus();
          return;
        }

        if (!/^\d+$/.test(cleanTableNum)) {
          message.warning("Nomor Meja harus berupa angka! (Contoh: 05)");
          tableInputRef.current?.focus();
          return;
        }

        const activeExisting =
          orders.find(
            (o) =>
              ["pending", "cooking", "ready"].includes(o.order_status) &&
              o.table_number?.trim().toLowerCase() === cleanTableNum.toLowerCase()
          ) || (await getActiveOrderByTable(tenant.id, cleanTableNum));

        if (activeExisting) {
          message.error(
            `Meja "${cleanTableNum}" sedang terisi oleh Pesanan #${activeExisting.queue_number} (${activeExisting.order_status.toUpperCase()}) yang belum selesai!`
          );
          tableInputRef.current?.focus();
          return;
        }
      }

      const actualCash = posCashReceived !== null ? posCashReceived : cartTotal;
      if (posPayMethod === "cash" && actualCash < cartTotal) {
        message.error("Nominal uang tunai yang diterima kurang dari total belanja!");
        return;
      }

      if (!posIdemKeyRef.current) {
        posIdemKeyRef.current = generateIdempotencyKey("pos-pay");
      }

      const qn = await generateQueueNumber(tenant.id);
      const targetStatus: Order["order_status"] = isPosOnly ? "completed" : "cooking";

      const notesWithCustomerName = buildCustomerNotes(customerNotes, false, [], customerName.trim());
      const created = await createOrder(
        {
          tenant_id: tenant.id,
          queue_number: qn,
          customer_name: customerName.trim() || undefined,
          table_number: isTableMode ? cleanTableNum : undefined,
          order_type: orderType,
          subtotal: cartSubtotal,
          tax_amount: cartTax,
          service_charge_amount: cartSvc,
          takeaway_fee_amount: cartTkwy,
          total_amount: cartTotal,
          customer_notes: notesWithCustomerName || undefined,
          created_by_cashier: true,
          cashier_profile_id: profile.id,
          finance_snapshot: {
            tax_percentage: fc?.tax_percentage ?? 0,
            service_charge_percentage: fc?.service_charge_percentage ?? 0,
            takeaway_fee: fc?.takeaway_fee ?? 0,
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
        posIdemKeyRef.current
      );

      if (!created) {
        throw new Error("Gagal membuat pesanan di database.");
      }

      posIdemKeyRef.current = "";

      // Tandai Lunas langsung di database (Single-step checkout)
      await markOrderPaid(created.id, posPayMethod, profile.id, targetStatus);

      // Trigger cetak struk jika diaktifkan
      if (posPrintReceipt) {
        const orderToPrint: Order = {
          ...created,
          payment_status: "paid",
          payment_method: posPayMethod,
          order_status: targetStatus,
          items: cart.map((c, idx) => ({
            id: `pos-${idx}`,
            order_id: created.id,
            product_id: c.product.id,
            product_name_snapshot: c.product.name,
            base_price_snapshot: c.product.base_price,
            selected_variants: c.selected_variants,
            quantity: c.quantity,
            unit_price: c.unit_price,
            subtotal: c.unit_price * c.quantity,
            notes: c.notes || null,
            created_at: new Date().toISOString(),
          })),
        };
        triggerPrintOrder(orderToPrint, posPayMethod, posPayMethod === "cash" ? actualCash : null);
      }

      const kembalian = posPayMethod === "cash" ? Math.max(0, actualCash - cartTotal) : 0;
      if (kembalian > 0) {
        message.success({
          content: `Pesanan #${qn} LUNAS! Kembalian: Rp ${kembalian.toLocaleString("id-ID")}`,
          duration: 6,
        });
      } else {
        message.success({
          content: `Pesanan #${qn} LUNAS & ${isPosOnly ? "Selesai" : "Terkirim ke Dapur"}!`,
          duration: 4,
        });
      }

      // Reset state & tutup fullscreen overlay
      setCart([]);
      setTableNumber("");
      setCustomerName("");
      setCustomerNotes("");
      setOrderType("dine_in");
      setPosCashReceived(null);
      setNewOrderDrawer(false);

      if (tenant) refreshOrders(tenant.id);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : "Gagal memproses transaksi kasir";
      message.error(errMsg);
    } finally {
      submittingRef.current["createOrder"] = false;
      setSubmitting((s) => ({ ...s, createOrder: false }));
    }
  };

  const handleSavePendingOrder = async () => {
    if (!tenant || !profile || cart.length === 0 || submitting["createOrder"] || submittingRef.current["createOrder"]) return;
    submittingRef.current["createOrder"] = true;
    setSubmitting((s) => ({ ...s, createOrder: true }));

    try {
      const isTableMode = tenant.business_logic?.numbering === "table" && orderType !== "takeaway";
      const cleanTableNum = tableNumber.trim();

      if (isTableMode) {
        if (!cleanTableNum) {
          message.warning("Nomor Meja wajib diisi untuk pesanan Dine-In!");
          tableInputRef.current?.focus();
          return;
        }

        if (!/^\d+$/.test(cleanTableNum)) {
          message.warning("Nomor Meja harus berupa angka! (Contoh: 05)");
          tableInputRef.current?.focus();
          return;
        }

        const activeExisting =
          orders.find(
            (o) =>
              ["pending", "cooking", "ready"].includes(o.order_status) &&
              o.table_number?.trim().toLowerCase() === cleanTableNum.toLowerCase()
          ) || (await getActiveOrderByTable(tenant.id, cleanTableNum));

        if (activeExisting) {
          message.error(
            `Meja "${cleanTableNum}" sedang terisi oleh Pesanan #${activeExisting.queue_number} (${activeExisting.order_status.toUpperCase()}) yang belum selesai!`
          );
          tableInputRef.current?.focus();
          return;
        }
      }

      if (!posIdemKeyRef.current) {
        posIdemKeyRef.current = generateIdempotencyKey("pos-pending");
      }

      const qn = await generateQueueNumber(tenant.id);
      const notesWithCustomerName = buildCustomerNotes(customerNotes, false, [], customerName.trim());
      await createOrder(
        {
          tenant_id: tenant.id,
          queue_number: qn,
          customer_name: customerName.trim() || undefined,
          table_number: isTableMode ? cleanTableNum : undefined,
          order_type: orderType,
          subtotal: cartSubtotal,
          tax_amount: cartTax,
          service_charge_amount: cartSvc,
          takeaway_fee_amount: cartTkwy,
          total_amount: cartTotal,
          customer_notes: notesWithCustomerName || undefined,
          created_by_cashier: true,
          cashier_profile_id: profile.id,
          finance_snapshot: {
            tax_percentage: fc?.tax_percentage ?? 0,
            service_charge_percentage: fc?.service_charge_percentage ?? 0,
            takeaway_fee: fc?.takeaway_fee ?? 0,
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
        posIdemKeyRef.current
      );

      posIdemKeyRef.current = "";
      message.success(`Pesanan #${qn} berhasil disimpan di daftar antrian (Menunggu)`);
      setCart([]);
      setTableNumber("");
      setCustomerName("");
      setCustomerNotes("");
      setOrderType("dine_in");
      setPosCashReceived(null);
      setNewOrderDrawer(false);

      if (tenant) refreshOrders(tenant.id);
    } catch (err: unknown) {
      const errMsg = err instanceof Error ? err.message : "Gagal menyimpan pesanan";
      message.error(errMsg);
    } finally {
      submittingRef.current["createOrder"] = false;
      setSubmitting((s) => ({ ...s, createOrder: false }));
    }
  };

  const handleCreateCashierOrder = async (mode: "pay_now" | "save_pending" = "pay_now") => {
    if (mode === "pay_now") {
      await handleDirectPosPay();
    } else {
      await handleSavePendingOrder();
    }
  };

  const handleProceedToPayment = async () => {
    if (cart.length === 0 || submittingRef.current["checkTable"]) return;
    submittingRef.current["checkTable"] = true;

    try {
      const isTableMode = tenant?.business_logic?.numbering === "table" && orderType !== "takeaway";
      const cleanTableNum = tableNumber.trim();

      if (isTableMode) {
        if (!cleanTableNum) {
          message.warning("Nomor Meja wajib diisi untuk pesanan Dine-In!");
          tableInputRef.current?.focus();
          return;
        }

        if (!/^\d+$/.test(cleanTableNum)) {
          message.warning("Nomor Meja harus berupa angka! (Contoh: 05)");
          tableInputRef.current?.focus();
          return;
        }

        // Validasi apakah meja sedang terisi pesanan aktif yang belum selesai
        const activeExisting =
          orders.find(
            (o) =>
              ["pending", "cooking", "ready"].includes(o.order_status) &&
              o.table_number?.trim().toLowerCase() === cleanTableNum.toLowerCase()
          ) || (tenant ? await getActiveOrderByTable(tenant.id, cleanTableNum) : null);

        if (activeExisting) {
          message.error(
            `Meja "${cleanTableNum}" sedang terisi oleh Pesanan #${activeExisting.queue_number} (${activeExisting.order_status.toUpperCase()}) yang belum selesai!`
          );
          tableInputRef.current?.focus();
          return;
        }
      }

      setRightPanelTab("payment");
      if (posCashReceived === null) setPosCashReceived(cartTotal);
    } finally {
      submittingRef.current["checkTable"] = false;
    }
  };

  const toggleItemCompleteCashier = useCallback(
    async (order: Order, itemId: string) => {
      if (!itemId) return;
      const { cleanNotes, isServed, cookedItemIds } = parseCustomerNotes(order.customer_notes);
      const isAlreadyCooked = cookedItemIds.includes(itemId);

      let newCookedItemIds: string[];
      if (isAlreadyCooked) {
        newCookedItemIds = cookedItemIds.filter((id) => id !== itemId);
        cancelCountdownAction(order.id);
      } else {
        newCookedItemIds = [...cookedItemIds, itemId];
      }

      const newNotes = buildCustomerNotes(cleanNotes, isServed, newCookedItemIds);
      const previousNotes = order.customer_notes;

      // Optimistic state update in Cashier table
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, customer_notes: newNotes } : o))
      );

      const allCooked =
        order.items &&
        order.items.length > 0 &&
        order.items.every((it) => it.id && newCookedItemIds.includes(it.id));

      if (allCooked && order.order_status === "cooking" && !isAlreadyCooked) {
        startCountdownAction(order.id, "Tandai Siap", async () => {
          await updateOrderStatus(order.id, "ready");
          if (tenant) refreshOrders(tenant.id);
        }, previousNotes);
      }

      try {
        const ok = await updateOrderCookedItems(order.id, previousNotes, newCookedItemIds);
        if (!ok) throw new Error("Gagal menyimpan ke DB");
      } catch (err) {
        console.error("Optimistic cashier update failed:", err);
        setOrders((prev) =>
          prev.map((o) => (o.id === order.id ? { ...o, customer_notes: previousNotes } : o))
        );
        cancelCountdownAction(order.id);
      }
    },
    [cancelCountdownAction, startCountdownAction, tenant, refreshOrders]
  );

  const handleMarkOrderReady = useCallback(
    async (order: Order) => {
      const allItemIds = order.items
        ? (order.items.map((it) => it.id).filter(Boolean) as string[])
        : [];
      const { cleanNotes, isServed } = parseCustomerNotes(order.customer_notes);
      const newNotes = buildCustomerNotes(cleanNotes, isServed, allItemIds);
      const previousNotes = order.customer_notes;

      // Optimistically mark all items as cooked in local state
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, customer_notes: newNotes } : o))
      );

      startCountdownAction(order.id, "Tandai Siap", async () => {
        try {
          if (allItemIds.length > 0) {
            await updateOrderCookedItems(order.id, previousNotes, allItemIds);
          }
          await updateOrderStatus(order.id, "ready");
          if (tenant) refreshOrders(tenant.id);
        } catch (err) {
          console.error("Failed to mark order ready in cashier:", err);
          if (tenant) refreshOrders(tenant.id);
        }
      }, previousNotes);
    },
    [startCountdownAction, tenant, refreshOrders]
  );

  // ──────────────────────────── Filtered product list & categories ───────────────────────────────
  const normalizedSearch = productSearch.trim().toLowerCase();

  // Tab Kategori yang ikut terfilter saat melakukan pencarian:
  // Kategori ditampilkan jika namanya cocok DENGAN kata kunci ATAU memiliki produk yang cocok
  const filteredCategories = useMemo(() => {
    if (!normalizedSearch) return categories;
    return categories.filter((cat) => {
      const catNameMatches = cat.name.toLowerCase().includes(normalizedSearch);
      const hasMatchingProducts = products.some(
        (p) =>
          p.category_id === cat.id &&
          (p.name.toLowerCase().includes(normalizedSearch) ||
            (p.description && p.description.toLowerCase().includes(normalizedSearch)))
      );
      return catNameMatches || hasMatchingProducts;
    });
  }, [categories, products, normalizedSearch]);

  // Jumlah menu per kategori yang sesuai dengan hasil pencarian
  const matchingProductsByCat = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const cat of categories) {
      counts[cat.id] = products.filter((p) => {
        if (p.category_id !== cat.id) return false;
        if (!normalizedSearch) return true;
        const pCat = categories.find((c) => c.id === p.category_id);
        const matchName = p.name.toLowerCase().includes(normalizedSearch);
        const matchDesc = p.description ? p.description.toLowerCase().includes(normalizedSearch) : false;
        const matchCatName = pCat ? pCat.name.toLowerCase().includes(normalizedSearch) : false;
        return matchName || matchDesc || matchCatName;
      }).length;
    }
    return counts;
  }, [categories, products, normalizedSearch]);

  // Total produk yang cocok dengan pencarian
  const matchingAllCount = useMemo(() => {
    if (!normalizedSearch) return products.length;
    return products.filter((p) => {
      const pCat = categories.find((c) => c.id === p.category_id);
      const matchName = p.name.toLowerCase().includes(normalizedSearch);
      const matchDesc = p.description ? p.description.toLowerCase().includes(normalizedSearch) : false;
      const matchCatName = pCat ? pCat.name.toLowerCase().includes(normalizedSearch) : false;
      return matchName || matchDesc || matchCatName;
    }).length;
  }, [categories, products, normalizedSearch]);

  // Menu yang ditampilkan (tetap menampilkan menu habis dalam kondisi disabled)
  const visibleProducts = useMemo(() => {
    return products.filter((p) => {
      // 1. Filter kata kunci pencarian (mencari nama produk, deskripsi, dan nama kategori)
      if (normalizedSearch) {
        const pCat = categories.find((c) => c.id === p.category_id);
        const matchName = p.name.toLowerCase().includes(normalizedSearch);
        const matchDesc = p.description ? p.description.toLowerCase().includes(normalizedSearch) : false;
        const matchCatName = pCat ? pCat.name.toLowerCase().includes(normalizedSearch) : false;
        if (!matchName && !matchDesc && !matchCatName) return false;
      }

      // 2. Filter kategori aktif jika user memilih salah satu tab kategori
      if (selectedCat) {
        return p.category_id === selectedCat;
      }

      return true;
    });
  }, [products, categories, selectedCat, normalizedSearch]);

  const bl = tenant?.business_logic;
  const isPosOnly = bl?.pos_only === true;
  // Tab Menunggu ditampilkan untuk seluruh mode kafe / resto normal (non-POS Only)
  const showPendingTab = !isPosOnly;

  const columns = [
    {
      title: "Antrian / Meja",
      width: 140,
      render: (_: unknown, r: Order) => {
        const { customerName } = parseCustomerNotes(r.customer_notes, r.customer_name);
        return (
          <div className="flex flex-col gap-1">
            <span className="font-black text-2xl leading-none" style={{ color: "var(--tenant-primary)" }}>
              #{r.queue_number}
            </span>
            {customerName && (
              <span className="text-xs font-bold text-gray-800 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-md w-fit flex items-center gap-1">
                👤 {customerName}
              </span>
            )}
            {r.table_number && (
              <span className="text-xs font-medium px-2 py-0.5 rounded-full bg-blue-50 text-blue-600 w-fit">
                🪑 Meja {r.table_number}
              </span>
            )}
            <div className="flex gap-1 flex-wrap">
              <span className={`text-[10px] px-1.5 py-0.5 font-bold uppercase tracking-wider rounded w-fit ${r.created_by_cashier ? "bg-purple-100 text-purple-700" : "bg-gray-100 text-gray-600"}`}>
                {r.created_by_cashier ? "KASIR" : "KIOSK"}
              </span>
              <span className={`text-[10px] px-1.5 py-0.5 font-bold uppercase tracking-wider rounded w-fit ${r.order_type === "takeaway" ? "bg-orange-100 text-orange-700" : "bg-teal-100 text-teal-700"}`}>
                {r.order_type === "takeaway" ? "TAKEAWAY" : "DINE-IN"}
              </span>
            </div>
          </div>
        );
      },
    },
    {
      title: "Item Pesanan",
      render: (_: unknown, r: Order) => {
        const { cleanNotes, isServed, cookedItemIds } = parseCustomerNotes(r.customer_notes);
        const isCooking = r.order_status === "cooking";
        return (
          <div className="text-sm space-y-1">
            {r.items && r.items.length > 0 ? (
              r.items.map((it, i) => {
                const isCooked = it.id && cookedItemIds.includes(it.id);
                return (
                  <div
                    key={i}
                    onClick={() => isCooking && it.id && toggleItemCompleteCashier(r, it.id)}
                    className={`flex items-center gap-1.5 p-1 rounded-md transition-colors ${isCooking ? "cursor-pointer hover:bg-gray-100" : ""
                      }`}
                    title={isCooking ? "Klik untuk ubah status matang item" : undefined}
                  >
                    <span className="font-bold text-xs px-1.5 py-0.5 rounded bg-gray-100 text-gray-600 flex-shrink-0">
                      ×{it.quantity}
                    </span>
                    <div className="flex-1 min-w-0 flex flex-wrap items-center gap-1">
                      <span className={`font-medium ${isCooked ? "line-through text-gray-400" : ""}`}>
                        {it.product_name_snapshot}
                      </span>
                      {isCooked ? (
                        <span className="text-emerald-600 text-xs font-black" title="Siap">✓</span>
                      ) : (
                        isCooking && (
                          <span className="text-amber-500 text-xs leading-none animate-pulse" title="Sedang dimasak">●</span>
                        )
                      )}
                      {it.notes && (
                        <span className="text-xs text-amber-600 font-medium ml-1">📝 {it.notes}</span>
                      )}
                    </div>
                  </div>
                );
              })
            ) : (
              <span className="text-gray-400 text-xs">—</span>
            )}
            {cleanNotes && (
              <div className="mt-1 text-xs text-purple-600 bg-purple-50 px-2 py-1 rounded">
                🗒️ {cleanNotes}
              </div>
            )}
            {r.order_type === "dine_in" && isServed && (
              <span className="inline-block mt-1 text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300">
                🍽️ SUDAH DISAJIKAN
              </span>
            )}
          </div>
        );
      },
    },
    {
      title: "Status",
      width: 120,
      render: (_: unknown, r: Order) => {
        const os = STATUS_PILL_STYLE[r.order_status] ?? { bg: "#F1F5F9", text: "#64748B" };
        const ps = PAY_PILL_STYLE[r.payment_status] ?? { bg: "#F1F5F9", text: "#64748B" };
        return (
          <div className="flex flex-col gap-1 items-start">
            <span
              className="text-[10px] font-display font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wide"
              style={{ background: os.bg, color: os.text }}
            >
              {r.order_status}
            </span>
            <span
              className="text-[10px] font-display font-bold px-2.5 py-0.5 rounded-full uppercase tracking-wide"
              style={{ background: ps.bg, color: ps.text }}
            >
              {r.payment_status}
            </span>
          </div>
        );
      },
    },
    {
      title: "Waktu",
      width: 120,
      render: (_: unknown, r: Order) => {
        const orderDate = new Date(r.created_at);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        const isYesterday = orderDate < today;
        const timeStr = orderDate.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit" });
        const dateStr = orderDate.toLocaleDateString("id-ID", { day: "numeric", month: "short" });
        return (
          <div className="flex flex-col gap-0.5">
            <span className="font-mono-num text-xs font-bold text-[#0F172A]">{timeStr}</span>
            {isYesterday && (
              <span className="font-mono-num text-[10px] font-bold text-[#D97706] bg-[#FEF3C7] px-2 py-0.5 rounded-full w-fit flex items-center gap-0.5">
                🗓️ {dateStr}
              </span>
            )}
          </div>
        );
      },
    },
    {
      title: "Total",
      width: 110,
      render: (_: unknown, r: Order) => (
        <span className="font-mono-num font-bold text-sm text-[#0F172A]">Rp {r.total_amount.toLocaleString("id-ID")}</span>
      ),
    },
    {
      title: "Aksi",
      width: 220,
      render: (_: unknown, r: Order) => {
        const isServed = r.customer_notes?.includes("[SERVED]");
        const isDineIn = r.order_type === "dine_in";
        const isUnpaid = r.payment_status === "unpaid";
        const isPaid = r.payment_status === "paid";
        const pendingActionLabel = undoQueueState[r.id];

        if (pendingActionLabel) {
          return (
            <CashierUndoButton
              label={pendingActionLabel}
              onUndo={() => cancelCountdownAction(r.id)}
            />
          );
        }

        return (
          <div className="flex flex-wrap gap-1.5">
            {/* MODE POS ONLY ACTIONS */}
            {isPosOnly && (
              <>
                {isUnpaid && (
                  <>
                    <Button
                      type="primary"
                      size="small"
                      className="rounded-full font-display font-bold"
                      style={{ background: "#16A34A", borderColor: "#16A34A", color: "#fff" }}
                      onClick={() => {
                        setPayModal({ open: true, order: r, autoComplete: true });
                        setPayMethod(r.payment_method || "cash");
                        setCashReceived(r.total_amount);
                      }}
                    >
                      💳 Proses Bayar
                    </Button>
                    <Button danger size="small" className="rounded-full" onClick={() => setVoidModal({ open: true, orderId: r.id })}>
                      Batal
                    </Button>
                  </>
                )}

                {(isPaid || isOrderEffectivelyCompleted(r)) && (
                  <>
                    <Button
                      size="small"
                      icon={<span>🖨️</span>}
                      onClick={() => triggerPrintOrder(r, r.payment_method ?? "cash", null)}
                    >
                      Cetak
                    </Button>
                    {r.order_status !== "cancelled" && (profile?.role === "OWNER" || profile?.role === "SUPER_ADMIN") && (
                      <Button danger size="small" onClick={() => setVoidModal({ open: true, orderId: r.id })}>
                        Void
                      </Button>
                    )}
                  </>
                )}
              </>
            )}

            {/* NORMAL KAFE / RESTO ACTIONS */}
            {!isPosOnly && (
              <>
                {/* TAB MENUNGGU (pending) */}
                {r.order_status === "pending" && (
                  <>
                    {/* Jika belum lunas, muncul tombol Tandai Lunas */}
                    {isUnpaid && (
                      <Button
                        type="primary"
                        size="small"
                        className="rounded-full font-display font-bold"
                        style={{ background: "#16A34A", borderColor: "#16A34A", color: "#fff" }}
                        onClick={() => {
                          setPayModal({ open: true, order: r, autoComplete: false });
                          setPayMethod(r.payment_method || "cash");
                          setCashReceived(r.total_amount);
                        }}
                      >
                        Tandai Lunas
                      </Button>
                    )}

                    {/* Tombol Terima / Proses ke Dapur */}
                    <Button
                      size="small"
                      loading={submitting[`approve_${r.id}`]}
                      className="rounded-full font-display font-semibold"
                      style={{ background: "var(--tenant-primary)", color: "#fff", border: "none" }}
                      onClick={() =>
                        Modal.confirm({
                          title: "Proses pesanan ini ke dapur?",
                          content: `Pesanan #${r.queue_number} akan dipindahkan ke antrian dapur (Sedang Dimasak).`,
                          onOk: () => handleApprove(r.id),
                        })
                      }
                    >
                      👨‍🍳 Proses ke Dapur
                    </Button>
                  </>
                )}

                {/* TAB SEDANG DIMASAK (cooking) */}
                {r.order_status === "cooking" && (
                  <>
                    <Button
                      size="small"
                      style={{ background: "#3b82f6", color: "#fff", border: "none" }}
                      onClick={() => handleMarkOrderReady(r)}
                    >
                      ✅ Tandai Siap
                    </Button>
                    {isUnpaid && (
                      <Button
                        type="primary"
                        size="small"
                        onClick={() => {
                          setPayModal({ open: true, order: r, autoComplete: false });
                          setPayMethod(r.payment_method || "cash");
                          setCashReceived(r.total_amount);
                        }}
                      >
                        Tandai Lunas
                      </Button>
                    )}
                  </>
                )}

                {/* TAB SIAP AMBIL / SAJIKAN (ready) */}
                {r.order_status === "ready" && (
                  <>
                    {/* For Dine-in: step 1 is Sajikan (if not served yet) */}
                    {isDineIn && !isServed && (
                      <Button
                        size="small"
                        loading={submitting[`serve_${r.id}`]}
                        style={{ background: "#f59e0b", color: "#fff", border: "none" }}
                        onClick={() =>
                          startCountdownAction(r.id, "Sajikan", async () => {
                            await handleServe(r);
                          })
                        }
                      >
                        🍽️ Sajikan
                      </Button>
                    )}

                    {/* If Dine-in served OR Takeaway: can now be completed */}
                    {(isServed || !isDineIn) && (
                      <>
                        {isPaid ? (
                          <Button
                            size="small"
                            loading={submitting[`complete_${r.id}`]}
                            style={{ background: "#3b82f6", color: "#fff", border: "none" }}
                            onClick={() =>
                              startCountdownAction(r.id, "Selesai", async () => {
                                await handleReadyToComplete(r.id);
                              })
                            }
                          >
                            ✅ Selesai
                          </Button>
                        ) : (
                          /* 1 Button gabungan untuk Tandai Lunas & Selesai */
                          <Button
                            type="primary"
                            size="small"
                            className="rounded-full font-display font-bold"
                            style={{ background: "#16A34A", borderColor: "#16A34A", color: "#fff" }}
                            onClick={() => {
                              setPayModal({ open: true, order: r, autoComplete: true });
                              setPayMethod(r.payment_method || "cash");
                              setCashReceived(r.total_amount);
                            }}
                          >
                            💳 Tandai Lunas & Selesai
                          </Button>
                        )}
                      </>
                    )}

                    {/* Secondary Tandai Lunas if unpaid and not served yet */}
                    {isDineIn && !isServed && isUnpaid && (
                      <Button
                        type="default"
                        size="small"
                        className="rounded-full font-display font-semibold"
                        style={{ borderColor: "#16A34A", color: "#16A34A" }}
                        onClick={() => {
                          setPayModal({ open: true, order: r, autoComplete: false });
                          setPayMethod(r.payment_method || "cash");
                          setCashReceived(r.total_amount);
                        }}
                      >
                        Tandai Lunas
                      </Button>
                    )}
                  </>
                )}

                {/* VOID BUTTON: Kasir hanya boleh void pesanan belum lunas; Owner boleh void pesanan lunas */}
                {r.order_status !== "cancelled" &&
                  (isUnpaid || profile?.role === "OWNER" || profile?.role === "SUPER_ADMIN") &&
                  (!isOrderEffectivelyCompleted(r) || profile?.role === "OWNER" || profile?.role === "SUPER_ADMIN") && (
                    <Button danger size="small" onClick={() => setVoidModal({ open: true, orderId: r.id })}>
                      Void
                    </Button>
                  )}

                {/* REPRINT RECEIPT BUTTON */}
                {(r.payment_status === "paid" || isOrderEffectivelyCompleted(r)) && (
                  <Button
                    size="small"
                    icon={<span>🖨️</span>}
                    onClick={() => triggerPrintOrder(r, r.payment_method ?? "cash", null)}
                  >
                    Cetak
                  </Button>
                )}
              </>
            )}
          </div>
        );
      },
    },
  ];

  const isOrderEffectivelyCompleted = useCallback((o: Order) => {
    return o.order_status === "completed";
  }, []);

  const filterOrders = useCallback(
    (statuses: Order["order_status"][], payStatuses?: Order["payment_status"][]) =>
      orders.filter((o) => {
        if (statuses.includes("completed")) {
          if (o.order_status === "cancelled" || o.order_status === "completed") return true;
          return false;
        }
        if (statuses.includes("ready")) {
          if (o.order_status !== "ready") return false;
          return payStatuses ? payStatuses.includes(o.payment_status) : true;
        }
        return (
          statuses.includes(o.order_status) &&
          (payStatuses ? payStatuses.includes(o.payment_status) : true)
        );
      }),
    [orders]
  );

  if (!tenant) return <div className="p-8 text-gray-400">Loading...</div>;

  const unpaidPosOrders = orders.filter(
    (o) =>
      o.payment_status === "unpaid" &&
      o.order_status !== "cancelled" &&
      o.order_status !== "completed"
  );

  return (
    <TenantRoleGuard
      tenantSlug={tenant?.slug || ""}
      tenantId={tenant?.id || null}
      isPosOnly={isPosOnly}
      allowedRoles={["CASHIER", "OWNER", "SUPER_ADMIN"]}
    >
      <PosThemeProvider primaryColor={tenant.visual_config?.primary_color}>
      <div
        className="min-h-screen bg-[#F8FAFC]"
        onTouchStart={handleTouchStart}
        onTouchMove={handleTouchMove}
        onTouchEnd={handleTouchEnd}
      >
        {/* ─── PRINTER STATUS / LOGIN PROMPT ALERT BANNER ─── */}
        {!printerPromptDismissed && (
          <div className="bg-slate-900 text-white px-4 py-2.5 flex items-center justify-between gap-3 text-xs border-b border-slate-800 flex-wrap">
            <div className="flex items-center gap-2">
              <span className="text-base">🖨️</span>
              <div>
                <span className="font-semibold">Printer Kasir: </span>
                <span className="text-slate-300">
                  Mode: <strong className="text-white uppercase">{printMode}</strong>
                  {printMode === "bluetooth" ? (
                    btPrinter.isConnected ? (
                      <span className="text-emerald-400 font-bold ml-1.5">● Terhubung ({btPrinter.deviceName})</span>
                    ) : (
                      <span className="text-amber-400 font-bold ml-1.5">○ Belum Terhubung</span>
                    )
                  ) : (
                    <span className="text-slate-400 ml-1.5">(Dialog Sistem Browser)</span>
                  )}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              {printMode === "bluetooth" && !btPrinter.isConnected && btPrinter.isSupported && (
                <button
                  type="button"
                  onClick={() => btPrinter.connect()}
                  disabled={btPrinter.isConnecting}
                  className="bg-indigo-600 hover:bg-indigo-500 active:scale-95 text-white font-bold px-3 py-1 rounded-lg transition-all"
                >
                  {btPrinter.isConnecting ? "Menghubungkan..." : "Hubungkan Printer"}
                </button>
              )}
              <button
                type="button"
                onClick={() => setPrinterSettingsOpen(true)}
                className="bg-slate-800 hover:bg-slate-700 text-slate-200 px-2.5 py-1 rounded-lg font-medium transition-all"
              >
                ⚙️ Pengaturan
              </button>
              <button
                type="button"
                onClick={() => setPrinterPromptDismissed(true)}
                className="text-slate-400 hover:text-white p-1"
                title="Tutup banner"
              >
                ✕
              </button>
            </div>
          </div>
        )}

        {/* Pull-to-refresh indicator */}
      {pullY > 0 && (
        <div
          className="fixed top-0 left-0 right-0 z-50 flex items-center justify-center transition-all"
          style={{ height: pullY, background: "rgba(0,0,0,0.05)" }}
        >
          <div className={`flex flex-col items-center gap-1 transition-all ${pullY >= PULL_THRESHOLD ? "opacity-100" : "opacity-50"}`}>
            <span className={`text-2xl transition-transform ${pullY >= PULL_THRESHOLD ? "rotate-180" : ""}`}>↓</span>
            <span className="text-xs font-bold text-gray-500">{pullY >= PULL_THRESHOLD ? "Lepas untuk refresh" : "Tarik untuk refresh"}</span>
          </div>
        </div>
      )}
      {/* ─── Header (Tema 2 Outlet Brand Header) ─── */}
      <header
        className="px-4 sm:px-6 py-3 sm:py-4 flex items-center justify-between shadow-pos-md gap-3"
        style={{ background: "var(--tenant-primary)" }}
      >
        <div className="flex-1 min-w-0">
          <h1 className="font-display text-white font-bold text-xl leading-none truncate flex items-center gap-2">
            {tenant.name}
            {isPosOnly && (
              <span className="text-[11px] font-display font-bold px-2.5 py-0.5 rounded-full bg-white/20 text-white tracking-wide">🏪 POS</span>
            )}
          </h1>
          <div className="flex items-center gap-2 mt-1 flex-wrap">
            <p className="text-white/80 text-xs">
              {isPosOnly ? "Kasir POS" : "Layar Kasir"} · <span className="font-semibold">{new Date().toLocaleDateString("id-ID", { weekday: "long", day: "numeric", month: "long" })}</span>
            </p>
            {lastSynced && (
              <span className="font-mono-num text-white/70 text-[10px] font-medium">
                · Sync {lastSynced.toLocaleTimeString("id-ID", { hour: "2-digit", minute: "2-digit", second: "2-digit" })}
              </span>
            )}
          </div>
        </div>
        <div className="flex items-center gap-2 flex-shrink-0">
          <button
            onClick={handleManualSync}
            disabled={isSyncing}
            title={isSyncing ? "Sedang sinkronisasi..." : "Sinkronkan Data"}
            className="relative flex items-center gap-1.5 text-white hover:bg-white/15 text-xs font-display font-semibold border border-white/30 px-3.5 py-2 rounded-full transition-all disabled:opacity-60 overflow-hidden cursor-pointer"
          >
            {isSyncing ? (
              <>
                <span className="w-4 h-4 border-2 border-white/40 border-t-white rounded-full animate-spin flex-shrink-0" />
                <span className="hidden sm:inline">Sinkron...</span>
              </>
            ) : (
              <>
                <span className="text-sm">🔄</span>
                <span className="hidden sm:inline">Sinkronkan</span>
              </>
            )}
          </button>
          <button
            type="button"
            onClick={() => setPrinterSettingsOpen(true)}
            className="flex items-center gap-1.5 text-white hover:bg-white/15 text-xs font-display font-semibold border border-white/30 px-3.5 py-2 rounded-full transition-all cursor-pointer"
            title="Pengaturan Printer Thermal"
          >
            <span>🖨️</span>
            <span className="hidden sm:inline">
              {printMode === "bluetooth"
                ? btPrinter.isConnected
                  ? btPrinter.deviceName || "BT Printer"
                  : "BT Terputus"
                : "Print"}
            </span>
            {printMode === "bluetooth" && (
              <span
                className={`w-2 h-2 rounded-full ${
                  btPrinter.isConnected ? "bg-emerald-400 animate-pulse" : "bg-amber-400"
                }`}
              />
            )}
          </button>

          {(profile?.role === "OWNER" || profile?.role === "SUPER_ADMIN") && (
            <a
              href="analytics"
              className="flex items-center gap-1.5 text-white hover:bg-white/15 text-xs font-display font-semibold border border-white/30 px-3.5 py-2 rounded-full transition-all"
            >
              📊 <span className="hidden sm:inline">Analitik</span>
            </a>
          )}
          <button
            onClick={() => setNewOrderDrawer(true)}
            className="flex items-center gap-2 font-display font-bold text-sm px-4 py-2 rounded-full shadow-pos-md active:scale-95 transition-all bg-white text-[#0F172A] hover:bg-[#F8FAFC] cursor-pointer"
          >
            <span className="text-lg leading-none" style={{ color: "var(--tenant-primary)" }}>＋</span> <span className="hidden sm:inline">Pesanan Baru</span>
          </button>
        </div>
      </header>

      {/* ─── Tab content ─── */}
      <div className="p-4 md:p-6">
        <Tabs
          defaultActiveKey={isPosOnly ? "unpaid_queue" : "pending"}
          type="card"
          items={
            isPosOnly
              ? [
                {
                  key: "unpaid_queue",
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      💳 Antrian Bayar
                      {unpaidPosOrders.length > 0 && (
                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold rounded-full bg-amber-500 text-white leading-none">
                          {unpaidPosOrders.length}
                        </span>
                      )}
                    </span>
                  ),
                  children: (
                    <Table
                      dataSource={unpaidPosOrders}
                      columns={columns}
                      rowKey="id"
                      size="middle"
                      scroll={{ x: 800 }}
                      locale={{
                        emptyText: (
                          <div className="py-12 text-center text-gray-400">
                            <span className="text-4xl block mb-2">🎉</span>
                            <p className="font-semibold text-gray-600">Tidak ada antrian pembayaran</p>
                            <p className="text-xs text-gray-400">Pesanan dari Kiosk / Self-Order akan masuk ke sini untuk diproses kasir.</p>
                          </div>
                        ),
                      }}
                    />
                  ),
                },
                {
                  key: "done",
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      Selesai & Void
                      {filterOrders(["completed", "cancelled"]).length > 0 && (
                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold rounded-full bg-blue-500 text-white leading-none">
                          {filterOrders(["completed", "cancelled"]).length > 999
                            ? "999+"
                            : filterOrders(["completed", "cancelled"]).length}
                        </span>
                      )}
                    </span>
                  ),
                  children: (
                    <Table
                      dataSource={filterOrders(["completed", "cancelled"])}
                      columns={columns}
                      rowKey="id"
                      size="middle"
                      scroll={{ x: 800 }}
                    />
                  ),
                },
                {
                  key: "stock",
                  label: "Produk & Stok",
                  children: (
                    <Table
                      dataSource={products}
                      rowKey="id"
                      size="middle"
                      columns={[
                        { title: "Produk", dataIndex: "name", key: "name" },
                        {
                          title: "Stok",
                          render: (_: unknown, r: Product) => (
                            <InputNumber
                              value={r.stock_count ?? undefined}
                              placeholder="∞"
                              min={0}
                              onChange={async (val) => {
                                await toggleProductAvailability(r.id, (val ?? 0) > 0, val ?? null);
                                if (tenant) {
                                  const fresh = await getAllProductsByTenant(tenant.id);
                                  setProducts(fresh);
                                }
                              }}
                            />
                          ),
                        },
                        {
                          title: "Tersedia",
                          render: (_: unknown, r: Product) => (
                            <Switch
                              checked={r.is_available}
                              onChange={async (v) => {
                                await toggleProductAvailability(r.id, v);
                                if (tenant) {
                                  const fresh = await getAllProductsByTenant(tenant.id);
                                  setProducts(fresh);
                                }
                              }}
                            />
                          ),
                        },
                      ]}
                    />
                  ),
                },
              ]
              : [
                ...(showPendingTab
                  ? [
                    {
                      key: "pending",
                      label: (
                        <span className="inline-flex items-center gap-1.5">
                          Menunggu
                          {pendingBadge > 0 && (
                            <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold rounded-full bg-red-500 text-white leading-none">
                              {pendingBadge}
                            </span>
                          )}
                        </span>
                      ),
                      children: (
                        <Table
                          dataSource={filterOrders(["pending"])}
                          columns={columns}
                          rowKey="id"
                          size="middle"
                          scroll={{ x: 800 }}
                        />
                      ),
                    },
                  ]
                  : []),
                {
                  key: "cooking",
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      Sedang Dimasak
                      {filterOrders(["cooking"]).length > 0 && (
                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold rounded-full bg-blue-500 text-white leading-none">
                          {filterOrders(["cooking"]).length}
                        </span>
                      )}
                    </span>
                  ),
                  children: (
                    <Table
                      dataSource={filterOrders(["cooking"])}
                      columns={columns}
                      rowKey="id"
                      size="middle"
                      scroll={{ x: 800 }}
                    />
                  ),
                },
                {
                  key: "ready",
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      Siap Ambil
                      {filterOrders(["ready"]).length > 0 && (
                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold rounded-full bg-green-500 text-white leading-none">
                          {filterOrders(["ready"]).length}
                        </span>
                      )}
                    </span>
                  ),
                  children: (
                    <Table
                      dataSource={filterOrders(["ready"])}
                      columns={columns}
                      rowKey="id"
                      size="middle"
                      scroll={{ x: 800 }}
                    />
                  ),
                },
                {
                  key: "done",
                  label: (
                    <span className="inline-flex items-center gap-1.5">
                      Selesai &amp; Void
                      {filterOrders(["completed", "cancelled"]).length > 0 && (
                        <span className="inline-flex items-center justify-center min-w-[18px] h-[18px] px-1 text-[10px] font-bold rounded-full bg-blue-400 text-white leading-none">
                          {filterOrders(["completed", "cancelled"]).length > 999
                            ? "999+"
                            : filterOrders(["completed", "cancelled"]).length}
                        </span>
                      )}
                    </span>
                  ),
                  children: (
                    <Table
                      dataSource={filterOrders(["completed", "cancelled"])}
                      columns={columns}
                      rowKey="id"
                      size="middle"
                      scroll={{ x: 800 }}
                    />
                  ),
                },
                {
                  key: "stock",
                  label: "Produk & Stok",
                  children: (
                    <Table
                      dataSource={products}
                      rowKey="id"
                      size="middle"
                      columns={[
                        { title: "Produk", dataIndex: "name", key: "name" },
                        {
                          title: "Stok",
                          render: (_: unknown, r: Product) => (
                            <InputNumber
                              value={r.stock_count ?? undefined}
                              placeholder="∞"
                              min={0}
                              onChange={async (val) => {
                                await toggleProductAvailability(r.id, (val ?? 0) > 0, val ?? null);
                                if (tenant) {
                                  const fresh = await getAllProductsByTenant(tenant.id);
                                  setProducts(fresh);
                                }
                              }}
                            />
                          ),
                        },
                        {
                          title: "Tersedia",
                          render: (_: unknown, r: Product) => (
                            <Switch
                              checked={r.is_available}
                              onChange={async (v) => {
                                await toggleProductAvailability(r.id, v);
                                if (tenant) {
                                  const fresh = await getAllProductsByTenant(tenant.id);
                                  setProducts(fresh);
                                }
                              }}
                            />
                          ),
                        },
                      ]}
                    />
                  ),
                },
              ]
          }
        />
      </div>

      {/* ─── Void Modal ─── */}
      <Modal
        title="Batalkan Pesanan (Void)"
        open={voidModal.open}
        onCancel={() => setVoidModal({ open: false, orderId: "" })}
        onOk={() => voidForm.submit()}
        okText="Void"
        okButtonProps={{ danger: true, loading: submitting["void"] }}
      >
        <Form form={voidForm} onFinish={handleVoid} layout="vertical">
          <Form.Item name="reason" label="Alasan pembatalan" rules={[{ required: true }]}>
            <Input.TextArea rows={3} placeholder="Tuliskan alasan..." />
          </Form.Item>
        </Form>
      </Modal>

      {/* ─── POS Pay & Receipt Modal ─── */}
      <Modal
        open={payModal.open}
        onCancel={() => { setPayModal({ open: false, order: null }); setCashReceived(null); }}
        footer={null}
        width={600}
        centered
        destroyOnHidden
        title={
          <div className="flex items-center gap-3 pb-2 border-b">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center text-xl font-bold flex-shrink-0">
              💳
            </div>
            <div>
              <h3 className="text-lg font-bold text-gray-800 leading-tight">
                {payModal.autoComplete ? "Tandai Lunas & Selesaikan Pesanan" : "Tandai Lunas"}
              </h3>
              <p className="text-xs text-gray-400 font-normal mt-0.5">
                {payModal.order ? `No. Antrian #${payModal.order.queue_number}` : ""}
                {payModal.order?.table_number ? ` · Meja ${payModal.order.table_number}` : ""}
                {payModal.order?.order_type ? ` · ${payModal.order.order_type === "takeaway" ? "Takeaway" : "Dine-in"}` : ""}
              </p>
            </div>
          </div>
        }
      >
        {payModal.order && (
          <div className="space-y-4 pt-2">
            {/* ── 1. Detail Belanja (Struk Preview / Itemized List) ── */}
            <div className="bg-gray-50 rounded-xl p-3.5 border space-y-2">
              <div className="flex justify-between items-center">
                <p className="text-xs font-bold uppercase tracking-wider text-gray-400">Rincian Items</p>
                <span className="text-[11px] text-gray-400">{payModal.order.items?.length ?? 0} Jenis Menu</span>
              </div>
              <div className="max-h-40 overflow-y-auto space-y-1.5 pr-1 divide-y divide-gray-100 text-xs">
                {payModal.order.items?.map((it, idx) => (
                  <div key={idx} className="pt-1.5 first:pt-0 flex justify-between items-start">
                    <div>
                      <p className="font-semibold text-gray-800">
                        <span className="text-indigo-600 font-bold mr-1">×{it.quantity}</span>
                        {it.product_name_snapshot}
                      </p>
                      {it.selected_variants?.map((v, vi) => (
                        <p key={vi} className="text-[11px] text-gray-400">↳ {v.group}: {v.option}</p>
                      ))}
                      {it.notes && <p className="text-[11px] text-amber-600">📝 {it.notes}</p>}
                    </div>
                    <p className="font-semibold text-gray-700">Rp {it.subtotal.toLocaleString("id-ID")}</p>
                  </div>
                ))}
              </div>

              {/* Finance Breakdown */}
              <div className="border-t pt-2 space-y-1 text-xs text-gray-500">
                <div className="flex justify-between">
                  <span>Subtotal</span>
                  <span>Rp {payModal.order.subtotal.toLocaleString("id-ID")}</span>
                </div>
                {payModal.order.tax_amount > 0 && (
                  <div className="flex justify-between">
                    <span>Pajak ({fc?.tax_percentage}%)</span>
                    <span>Rp {payModal.order.tax_amount.toLocaleString("id-ID")}</span>
                  </div>
                )}
                {payModal.order.service_charge_amount > 0 && (
                  <div className="flex justify-between">
                    <span>Service Charge ({fc?.service_charge_percentage}%)</span>
                    <span>Rp {payModal.order.service_charge_amount.toLocaleString("id-ID")}</span>
                  </div>
                )}
                {payModal.order.takeaway_fee_amount > 0 && (
                  <div className="flex justify-between">
                    <span>Biaya Takeaway</span>
                    <span>Rp {payModal.order.takeaway_fee_amount.toLocaleString("id-ID")}</span>
                  </div>
                )}
                <div className="flex justify-between items-center pt-2 border-t border-[#E2E8F0] font-bold text-base text-[#0F172A]">
                  <span className="font-display">TOTAL BELANJA</span>
                  <span className="font-mono-num" style={{ color: "var(--tenant-primary)" }}>
                    Rp {payModal.order.total_amount.toLocaleString("id-ID")}
                  </span>
                </div>
              </div>
            </div>

            {/* ── 2. Pilih Metode Pembayaran ── */}
            <div>
              <label className="block font-display text-xs font-bold uppercase tracking-wider text-[#64748B] mb-2">
                Pilih Metode Pembayaran
              </label>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {[
                  { key: "cash", label: "Tunai / Cash", icon: "💵" },
                  { key: "qris_static", label: "QRIS", icon: "📱" },
                  { key: "bank_transfer", label: "Transfer Bank", icon: "🏦" },
                  ...(bl?.payment_mode === "gateway" ? [{ key: "gateway", label: "Gateway", icon: "💳" }] : []),
                ].map((m) => (
                  <button
                    key={m.key}
                    type="button"
                    onClick={() => {
                      setPayMethod(m.key as PaymentMethodType);
                      if (m.key === "cash" && cashReceived === null) {
                        setCashReceived(payModal.order?.total_amount ?? 0);
                      }
                    }}
                    className={`p-2.5 rounded-[12px] border text-center transition-all flex flex-col items-center gap-1 cursor-pointer ${payMethod === m.key
                      ? "bg-[#F8FAFC] text-[#0F172A] shadow-pos-sm"
                      : "border-[#E2E8F0] bg-white hover:bg-[#F8FAFC] text-[#64748B]"
                      }`}
                    style={
                      payMethod === m.key
                        ? {
                            borderColor: "var(--tenant-primary)",
                            boxShadow: "0 0 0 2px var(--tenant-primary)25",
                          }
                        : undefined
                    }
                  >
                    <span className="text-xl">{m.icon}</span>
                    <span className="font-display text-xs font-semibold">{m.label}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* ── 3. Kalkulator Uang Tunai (jika Tunai/Cash) ── */}
            {payMethod === "cash" && (
              <div className="bg-amber-50/50 border border-amber-200/60 rounded-xl p-3.5 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="text-xs font-bold text-amber-900 flex items-center gap-1">
                    💵 Uang Diterima (Nominal Bayar)
                  </label>
                  <span className="text-[11px] text-amber-700 font-medium">Input atau Pilih Uang Pas</span>
                </div>

                <div className="relative flex items-center">
                  <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-gray-500 font-black text-sm select-none pointer-events-none">
                    Rp
                  </span>
                  <input
                    type="text"
                    inputMode="numeric"
                    pattern="[0-9]*"
                    autoComplete="off"
                    placeholder="Masukkan nominal bayar..."
                    value={cashReceived !== null && cashReceived !== undefined ? cashReceived.toLocaleString("id-ID") : ""}
                    onChange={(e) => {
                      const numericStr = e.target.value.replace(/\D/g, "");
                      setCashReceived(numericStr ? parseInt(numericStr, 10) : null);
                    }}
                    onKeyDown={(e) => {
                      if (!/[0-9]|Backspace|Delete|ArrowLeft|ArrowRight|Tab|Enter/.test(e.key)) {
                        e.preventDefault();
                      }
                    }}
                    className="w-full text-lg font-black pl-11 pr-4 py-2.5 border-2 border-gray-300 rounded-xl bg-white outline-none focus:border-amber-500 focus:ring-4 focus:ring-amber-500/15 transition-all text-gray-900"
                  />
                </div>

                {/* Smart Adaptive Quick Cash Denominations */}
                {payModal.order && (() => {
                  const total = payModal.order.total_amount;
                  // Standard IDR banknote denominations
                  const ALL_NOTES = [2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000];
                  // Smart rounding: nearest 10k, 50k, 100k above total
                  const smartRound = (n: number, step: number) => Math.ceil(n / step) * step;
                  const r10k = smartRound(total, 10000);
                  const r50k = smartRound(total, 50000);
                  const r100k = smartRound(total, 100000);
                  const smartSet = new Set([total, r10k, r50k, r100k]);
                  // Add banknotes only if >= total
                  ALL_NOTES.forEach((n) => { if (n >= total) smartSet.add(n); });
                  const options = Array.from(smartSet).sort((a, b) => a - b).slice(0, 7);

                  return (
                    <div className="flex flex-wrap gap-1.5">
                      {options.map((val, idx) => (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => setCashReceived(val)}
                          className={`px-2.5 py-1 text-xs font-semibold rounded-lg border transition-all ${cashReceived === val
                            ? "bg-amber-600 text-white border-amber-600 shadow-sm"
                            : "bg-white text-amber-900 border-amber-200 hover:bg-amber-100/50"
                            }`}
                        >
                          {val === total
                            ? `Uang Pas (${val.toLocaleString("id-ID")})`
                            : `Rp ${val.toLocaleString("id-ID")}`}
                        </button>
                      ))}
                    </div>
                  );
                })()}

                {/* Result Kembalian / Uang Kurang */}
                {cashReceived !== null && payModal.order && (
                  <div className="pt-1">
                    {cashReceived >= payModal.order.total_amount ? (
                      <div className="bg-[#16A34A] text-white rounded-[12px] p-3 flex items-center justify-between shadow-pos-sm">
                        <span className="font-display text-xs font-bold uppercase tracking-wider opacity-90">KEMBALIAN</span>
                        <span className="font-mono-num text-xl font-bold">
                          Rp {(cashReceived - payModal.order.total_amount).toLocaleString("id-ID")}
                        </span>
                      </div>
                    ) : (
                      <div className="bg-[#EF4444] text-white rounded-[12px] p-2.5 flex items-center justify-between shadow-pos-sm">
                        <span className="font-display text-xs font-bold uppercase tracking-wider opacity-90">⚠️ UANG KURANG</span>
                        <span className="font-mono-num text-base font-bold">
                          Rp {(payModal.order.total_amount - cashReceived).toLocaleString("id-ID")}
                        </span>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* ── 4. Opsi Print & Submit Buttons ── */}
            <div className="pt-3 border-t border-[#F5F5F5] flex flex-col sm:flex-row items-center justify-between gap-3">
              <label className="flex items-center gap-2 text-xs font-medium text-[#64748B] cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={printOnSubmit}
                  onChange={(e) => setPrintOnSubmit(e.target.checked)}
                  className="w-5 h-5 rounded-[6px] accent-[#16A34A] cursor-pointer"
                />
                Cetak Struk Belanja setelah pelunasan 🖨️
              </label>

              <div className="flex gap-2 w-full sm:w-auto">
                <Button
                  onClick={() => { setPayModal({ open: false, order: null }); setCashReceived(null); }}
                  className="flex-1 sm:flex-none rounded-full"
                >
                  Batal
                </Button>
                <Button
                  type="default"
                  icon={<span>🖨️</span>}
                  onClick={handlePrintReceipt}
                  className="flex-1 sm:flex-none rounded-full"
                >
                  Struk Only
                </Button>
                <Button
                  type="primary"
                  loading={submitting["pay"]}
                  disabled={payMethod === "cash" && (cashReceived === null || cashReceived < payModal.order.total_amount)}
                  onClick={handlePayConfirm}
                  className="flex-1 sm:flex-none rounded-full font-display font-bold"
                  style={{ background: "#16A34A", borderColor: "#16A34A", color: "#fff" }}
                >
                  {payModal.autoComplete ? "Konfirmasi Lunas & Selesai 🚀" : "Konfirmasi Lunas ✅"}
                </Button>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* ─── PRINTABLE THERMAL RECEIPT AREA (Standard Nasional Indonesia) ─── */}
      {printReceiptData && printReceiptData.order && tenant && (() => {
        const rc = tenant.receipt_config;
        const paperWidth = rc?.paper_size === "58mm" ? "58mm" : "80mm";
        const o = printReceiptData.order;
        const custName = o.customer_name ||
          parseCustomerNotes(o.customer_notes).customerName || undefined;
        return (
          <div
            id="receipt-print-area"
            className="hidden print:block font-mono text-black leading-snug"
            style={{ width: paperWidth, margin: "0 auto", fontSize: "10px", padding: "4px" }}
          >
            {/* ── Header ── */}
            <div style={{ textAlign: "center", marginBottom: "6px" }}>
              {rc?.show_logo && tenant.logo_url && (
                <img src={tenant.logo_url} alt={tenant.name}
                  style={{ width: "40px", height: "40px", objectFit: "contain", margin: "0 auto 4px" }}
                />
              )}
              <div style={{ fontWeight: 900, fontSize: "13px", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                {tenant.name}
              </div>
              {rc?.header_text && (
                <div style={{ fontSize: "9px", marginTop: "2px", whiteSpace: "pre-line", color: "#444" }}>
                  {rc.header_text}
                </div>
              )}
              {rc?.show_wifi_info && rc.wifi_name && (
                <div style={{ fontSize: "9px", marginTop: "3px", border: "1px dashed #999", padding: "2px 4px", display: "inline-block" }}>
                  WiFi: <strong>{rc.wifi_name}</strong>{rc.wifi_password ? ` · Pass: ${rc.wifi_password}` : ""}
                </div>
              )}
            </div>

            {/* ── Order Info ── */}
            <div style={{ borderTop: "1px dashed #000", borderBottom: "1px dashed #000", padding: "4px 0", marginBottom: "4px" }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>No. Antrian</span>
                <span style={{ fontWeight: 700 }}>#{o.queue_number}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>Waktu</span>
                <span>{new Date(o.created_at).toLocaleString("id-ID", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" })}</span>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>Tipe</span>
                <span style={{ fontWeight: 700 }}>{o.order_type === "takeaway" ? "TAKEAWAY" : "DINE-IN"}</span>
              </div>
              {o.table_number && (
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>Meja</span>
                  <span style={{ fontWeight: 700 }}>{o.table_number}</span>
                </div>
              )}
              {custName && (
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>Pelanggan</span>
                  <span style={{ fontWeight: 700 }}>{custName}</span>
                </div>
              )}
            </div>

            {/* ── Item List: Name / Unit Price × Qty = Subtotal ── */}
            <div style={{ borderBottom: "1px dashed #000", paddingBottom: "4px", marginBottom: "4px" }}>
              {o.items?.map((it, idx) => (
                <div key={idx} style={{ marginBottom: "4px" }}>
                  <div style={{ fontWeight: 700 }}>{it.product_name_snapshot}</div>
                  {it.selected_variants?.map((v, vi) => (
                    <div key={vi} style={{ fontSize: "8px", color: "#555", paddingLeft: "6px" }}>
                      ↳ {v.group}: {v.option}{v.additional_price > 0 ? ` (+${v.additional_price.toLocaleString("id-ID")})` : ""}
                    </div>
                  ))}
                  {it.notes && (
                    <div style={{ fontSize: "8px", color: "#777", paddingLeft: "6px" }}>📝 {it.notes}</div>
                  )}
                  <div style={{ display: "flex", justifyContent: "space-between", paddingLeft: "6px" }}>
                    <span>{it.unit_price.toLocaleString("id-ID")} × {it.quantity}</span>
                    <span style={{ fontWeight: 600 }}>Rp {(it.unit_price * it.quantity).toLocaleString("id-ID")}</span>
                  </div>
                  {/* Variant extra price per item if any */}
                  {it.selected_variants?.some((v) => v.additional_price > 0) && (
                    <div style={{ display: "flex", justifyContent: "space-between", paddingLeft: "6px", fontSize: "8px", color: "#555" }}>
                      <span>Harga Dasar: {it.base_price_snapshot.toLocaleString("id-ID")} / item</span>
                    </div>
                  )}
                </div>
              ))}
            </div>

            {/* ── Financial Summary ── */}
            <div style={{ marginBottom: "4px" }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>Subtotal</span><span>Rp {o.subtotal.toLocaleString("id-ID")}</span>
              </div>
              {o.tax_amount > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>PPN ({o.finance_snapshot?.tax_percentage ?? tenant.finance_config.tax_percentage}%)</span>
                  <span>Rp {o.tax_amount.toLocaleString("id-ID")}</span>
                </div>
              )}
              {o.service_charge_amount > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>Service Charge ({o.finance_snapshot?.service_charge_percentage ?? tenant.finance_config.service_charge_percentage}%)</span>
                  <span>Rp {o.service_charge_amount.toLocaleString("id-ID")}</span>
                </div>
              )}
              {o.takeaway_fee_amount > 0 && (
                <div style={{ display: "flex", justifyContent: "space-between" }}>
                  <span>Biaya Takeaway</span><span>Rp {o.takeaway_fee_amount.toLocaleString("id-ID")}</span>
                </div>
              )}
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 900, fontSize: "12px", borderTop: "1px solid #000", paddingTop: "3px", marginTop: "3px" }}>
                <span>TOTAL</span><span>Rp {o.total_amount.toLocaleString("id-ID")}</span>
              </div>
            </div>

            {/* ── Payment ── */}
            <div style={{ borderTop: "1px dashed #000", paddingTop: "4px", marginBottom: "4px" }}>
              <div style={{ display: "flex", justifyContent: "space-between" }}>
                <span>Metode Bayar</span>
                <span style={{ fontWeight: 700, textTransform: "uppercase" }}>
                  {printReceiptData.payMethod === "cash" ? "TUNAI" :
                    printReceiptData.payMethod === "qris_static" ? "QRIS" :
                      printReceiptData.payMethod === "bank_transfer" ? "TRANSFER" : printReceiptData.payMethod}
                </span>
              </div>
              {printReceiptData.payMethod === "cash" && printReceiptData.cashReceived !== null && (
                <>
                  <div style={{ display: "flex", justifyContent: "space-between" }}>
                    <span>Tunai Diterima</span><span>Rp {printReceiptData.cashReceived.toLocaleString("id-ID")}</span>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                    <span>Kembalian</span>
                    <span>Rp {Math.max(0, printReceiptData.cashReceived - o.total_amount).toLocaleString("id-ID")}</span>
                  </div>
                </>
              )}
              <div style={{ display: "flex", justifyContent: "space-between", fontWeight: 700 }}>
                <span>Status</span><span>LUNAS ✓</span>
              </div>
            </div>

            {/* ── Footer ── */}
            {rc?.footer_text && (
              <div style={{ borderTop: "1px dashed #000", paddingTop: "4px", textAlign: "center", fontSize: "9px", marginTop: "4px" }}>
                <p style={{ whiteSpace: "pre-line" }}>{rc.footer_text}</p>
              </div>
            )}
            <div style={{ textAlign: "center", marginTop: "6px", fontSize: "9px", color: "#888" }}>
              — Terima Kasih Atas Kunjungan Anda —
            </div>
          </div>
        );
      })()}

      {/* Inline Print Style — paper_size aware */}
      <style jsx global>{`
        @page {
          size: ${tenant.receipt_config?.paper_size === "58mm" ? "58mm" : "80mm"} auto;
          margin: 0;
        }
        @media print {
          body * { visibility: hidden !important; }
          #receipt-print-area, #receipt-print-area * { visibility: visible !important; }
          #receipt-print-area {
            position: fixed !important;
            left: 0 !important; top: 0 !important;
            width: ${tenant.receipt_config?.paper_size === "58mm" ? "58mm" : "80mm"} !important;
            background: white !important;
            color: black !important;
          }
        }
      `}</style>

      {/* ──────────────── POS ORDER DRAWER (RESPONSIVE DESKTOP/TABLET/HP) ──────────────── */}
<Drawer
        title={null}
        placement="bottom"
        size="100vh"
        open={newOrderDrawer}
        onClose={() => {
          setNewOrderDrawer(false);
          setCart([]);
          setTableNumber("");
          setCustomerNotes("");
          setOrderType("dine_in");
          setPosMobileTab("menu");
          setPosCashReceived(null);
          setRightPanelTab("items");
        }}
        styles={{
          body: { padding: 0, overflow: "hidden", background: "#f8fafc" },
          header: { display: "none" },
          wrapper: { height: "100vh", maxHeight: "100vh" },
        }}
        rootClassName="pos-fullscreen-bottom-drawer"
      >
        <div className="flex flex-col h-full w-full bg-slate-50" style={{ fontFamily: "Inter, sans-serif" }}>

          {/* ⚡ Header Bar Minimal & Clean ⚡ */}
          <div className="px-4 sm:px-6 py-2.5 bg-white border-b shadow-2xs flex items-center justify-between gap-3 flex-shrink-0 z-20">
            <div className="flex items-center gap-2.5 min-w-0">
              <div className="flex items-center gap-2 min-w-0">
                <h2 className="text-sm sm:text-base font-extrabold text-gray-900 leading-none truncate">
                  Kasir
                </h2>
                {tenant && (
                  <span className="text-xs text-gray-400 font-medium truncate hidden sm:inline">
                    • {tenant.name}
                  </span>
                )}
              </div>
            </div>

            {/* Mobile Tab Switcher */}
            <div className="flex md:hidden items-center bg-gray-100 p-0.5 rounded-xl border border-gray-200">
              <button
                type="button"
                onClick={() => setPosMobileTab("menu")}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all ${posMobileTab === "menu"
                  ? "bg-white text-gray-900 shadow-2xs"
                  : "text-gray-500 hover:text-gray-700"
                  }`}
              >
                Menu ({visibleProducts.length})
              </button>
              <button
                type="button"
                onClick={() => setPosMobileTab("cart")}
                className={`px-3 py-1 rounded-lg text-xs font-bold transition-all relative ${posMobileTab === "cart"
                  ? "bg-white text-gray-900 shadow-2xs"
                  : "text-gray-500 hover:text-gray-700"
                  }`}
              >
                Keranjang ({cart.reduce((s, c) => s + c.quantity, 0)})
              </button>
            </div>

            {/* Header Right Actions */}
            <div className="flex items-center gap-2">
              {!isRightPanelOpen && (
                <button
                  type="button"
                  onClick={() => setIsRightPanelOpen(true)}
                  className="hidden md:inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl text-white font-extrabold text-xs shadow-md hover:opacity-95 active:scale-95 transition-all cursor-pointer"
                  style={{ background: "var(--tenant-primary)" }}
                  title="Buka Tab Pembayaran & Daftar Pesanan"
                >
                  <span>⇤</span>
                  <span>Buka Tab Pembayaran</span>
                  <span className="bg-white/25 px-2 py-0.5 rounded-full text-[11px]">
                    {cart.reduce((s, c) => s + c.quantity, 0)} Item
                  </span>
                </button>
              )}
              {cart.length > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setCart([]);
                    setPosCashReceived(null);
                    setRightPanelTab("items");
                  }}
                  className="px-2.5 py-1 text-xs font-semibold text-rose-600 hover:text-rose-700 hover:bg-rose-50 rounded-lg transition-all hidden sm:inline-block cursor-pointer"
                >
                  Reset
                </button>
              )}
              <button
                onClick={() => {
                  setNewOrderDrawer(false);
                  setCart([]);
                  setTableNumber("");
                  setCustomerNotes("");
                  setOrderType("dine_in");
                  setPosMobileTab("menu");
                  setPosCashReceived(null);
                  setRightPanelTab("items");
                }}
                className="px-3 py-1.5 rounded-xl bg-gray-100 hover:bg-gray-200 active:scale-95 text-gray-700 hover:text-gray-900 flex items-center gap-1 font-bold text-xs sm:text-sm transition-all flex-shrink-0 cursor-pointer"
                title="Tutup (Esc)"
              >
                <span>✕</span>
                <span className="hidden sm:inline">Tutup</span>
              </button>
            </div>
          </div>

          {/* ⚡ Main Split Area ⚡ */}
          <div ref={splitContainerRef} className="flex-1 flex flex-col md:flex-row min-h-0 relative overflow-hidden">

            {/* 🍽️ LEFT: Product Catalog Panel (Menu) 🍽️ */}
            <div
              style={{
                width: isRightPanelOpen && windowWidth >= 768 ? `${100 - rightPanelWidth}%` : "100%",
              }}
              className={`flex-col min-w-[300px] bg-gray-50/70 h-full relative ${posMobileTab === "menu" ? "flex flex-1 md:flex-none" : "hidden md:flex"
                }`}
            >
              {/* Search & Category Filter Header */}
              <div className="p-3 sm:p-4 bg-white border-b border-[#E2E8F0] shadow-2xs space-y-2.5 flex-shrink-0">
                {/* Search Bar (Pill Radius — Tema 2) */}
                <div className="relative">
                  <span className="absolute left-4 top-1/2 -translate-y-1/2 text-[#64748B] text-sm">
                    🔍
                  </span>
                  <input
                    value={productSearch}
                    onChange={(e) => setProductSearch(e.target.value)}
                    placeholder="Cari nama menu atau kategori tab..."
                    className="w-full h-[42px] text-sm pl-10 pr-9 border border-[#E2E8F0] rounded-full bg-[#F8FAFC] outline-none focus:bg-white focus:border-[var(--tenant-primary)] focus:ring-2 focus:ring-[var(--tenant-primary)]/15 transition-all text-[#0F172A] placeholder-[#94A3B8]"
                  />
                  {productSearch && (
                    <button
                      onClick={() => setProductSearch("")}
                      className="absolute right-3.5 top-1/2 -translate-y-1/2 text-[#64748B] hover:text-[#0F172A] font-bold text-xs cursor-pointer"
                      title="Hapus pencarian"
                    >
                      ✕
                    </button>
                  )}
                </div>

                {/* Category Pills Bar */}
                {categories.length > 0 && (
                  <div className="flex gap-2 overflow-x-auto pb-1 items-center">
                    <button
                      type="button"
                      onClick={() => setSelectedCat(null)}
                      className="whitespace-nowrap font-display text-xs font-semibold px-3.5 py-1.5 rounded-full flex-shrink-0 transition-all border cursor-pointer active:scale-95"
                      style={
                        !selectedCat
                          ? {
                            background: "var(--tenant-primary)",
                            color: "#fff",
                            borderColor: "var(--tenant-primary)",
                            boxShadow: "0 2px 6px rgba(15,23,42,0.12)",
                          }
                          : { background: "#F8FAFC", color: "#64748B", borderColor: "#E2E8F0" }
                      }
                    >
                      Semua (<span className="font-mono-num">{matchingAllCount}</span>)
                    </button>
                    {filteredCategories.map((cat) => {
                      const catCount = matchingProductsByCat[cat.id] ?? 0;
                      return (
                        <button
                          key={cat.id}
                          type="button"
                          onClick={() => setSelectedCat(cat.id === selectedCat ? null : cat.id)}
                          className="whitespace-nowrap font-display text-xs font-semibold px-3.5 py-1.5 rounded-full flex-shrink-0 transition-all border cursor-pointer active:scale-95"
                          style={
                            selectedCat === cat.id
                              ? {
                                background: "var(--tenant-primary)",
                                color: "#fff",
                                borderColor: "var(--tenant-primary)",
                                boxShadow: "0 2px 6px rgba(15,23,42,0.12)",
                              }
                              : { background: "#F8FAFC", color: "#64748B", borderColor: "#E2E8F0" }
                          }
                        >
                          {cat.name} (<span className="font-mono-num">{catCount}</span>)
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Product Grid Area */}
              <div className="flex-1 overflow-y-auto p-3 sm:p-4 grid grid-cols-2 sm:grid-cols-3 md:grid-cols-3 xl:grid-cols-4 gap-3 sm:gap-4 content-start">
                {visibleProducts.length === 0 && (
                  <div className="col-span-full py-20 flex flex-col items-center justify-center text-gray-400">
                    <span className="text-4xl mb-2">🍽️</span>
                    <p className="text-sm font-semibold text-gray-600">Tidak ada menu ditemukan</p>
                    <p className="text-xs text-gray-400 mt-1">Coba kata kunci pencarian atau kategori lain</p>
                  </div>
                )}
                {visibleProducts.map((p) => {
                  const inCartCount = cart
                    .filter((c) => c.product.id === p.id)
                    .reduce((s, c) => s + c.quantity, 0);

                  return (
                    <ProductCard
                      key={p.id}
                      product={p}
                      role="cashier"
                      quantity={inCartCount}
                      primaryColor="var(--tenant-primary)"
                      secondaryColor="var(--tenant-secondary)"
                      showStockBadge={true}
                      onAddToCart={addToCart}
                      onUpdateQuantity={updateProductQuantityInCart}
                    />
                  );
                })}
              </div>

              {/* Floating Button untuk Buka Tab Pembayaran saat ditutup (Desktop/Tablet) */}
              {!isRightPanelOpen && (
                <button
                  type="button"
                  onClick={() => setIsRightPanelOpen(true)}
                  className="hidden md:flex absolute right-6 bottom-6 z-30 items-center gap-3.5 px-5 py-3 rounded-full text-white shadow-pos-lg hover:scale-[1.03] active:scale-95 transition-all cursor-pointer border border-white/20"
                  style={{
                    background: "var(--tenant-primary)",
                  }}
                  title="Buka Tab Pembayaran & Daftar Pesanan"
                >
                  <div className="relative flex items-center justify-center w-9 h-9 rounded-full bg-white/20 backdrop-blur-xs">
                    <span className="text-lg">💳</span>
                    {cart.length > 0 && (
                      <span className="font-mono-num absolute -top-1.5 -right-1.5 min-w-[20px] h-5 px-1 bg-[#DC2626] text-white rounded-full text-[10px] font-bold flex items-center justify-center border-2 border-white shadow-sm">
                        {cart.reduce((s, c) => s + c.quantity, 0)}
                      </span>
                    )}
                  </div>
                  <div className="flex flex-col text-left pr-1">
                    <span className="text-[10px] font-display font-semibold uppercase tracking-wider opacity-85">
                      Buka Tab Pembayaran
                    </span>
                    <span className="font-mono-num text-sm font-bold leading-tight">
                      {cart.length > 0
                        ? `${cart.reduce((s, c) => s + c.quantity, 0)} Menu · Rp ${cartTotal.toLocaleString("id-ID")}`
                        : "Keranjang & Kasir"}
                    </span>
                  </div>
                  <span className="w-7 h-7 rounded-full bg-white/15 flex items-center justify-center text-sm font-bold">
                    ⇤
                  </span>
                </button>
              )}

              {/* Floating Mobile Cart Bar */}
              {cart.length > 0 && (
                <div className="p-3 bg-white border-t border-[#E2E8F0] md:hidden flex-shrink-0 shadow-pos-lg">
                  <button
                    type="button"
                    onClick={() => setPosMobileTab("cart")}
                    className="w-full h-[48px] rounded-full text-white font-display font-bold text-sm flex items-center justify-between px-5 shadow-pos-md active:scale-95 transition-all cursor-pointer"
                    style={{ background: "var(--tenant-primary)" }}
                  >
                    <span className="font-mono-num bg-white/25 px-2.5 py-0.5 rounded-full text-xs font-bold">
                      🛒 {cart.reduce((s, c) => s + c.quantity, 0)} Item
                    </span>
                    <span>Lanjut ke Pesanan ➔</span>
                    <span className="font-mono-num font-bold text-sm">
                      Rp {cartTotal.toLocaleString("id-ID")}
                    </span>
                  </button>
                </div>
              )}
            </div>

            {/* ↔️ DRAG RESIZER DIVIDER HANDLE (Desktop/Tablet) ↔️ */}
            {isRightPanelOpen && (
              <div
                onMouseDown={startDraggingSplit}
                onTouchStart={startDraggingSplit}
                className="hidden md:flex flex-col items-center justify-center w-3 bg-[#F1F5F9] hover:bg-[var(--tenant-primary)] active:bg-[var(--tenant-primary)] cursor-col-resize transition-colors z-20 select-none flex-shrink-0 group relative"
                title="Tahan & geser kiri/kanan untuk mengatur ukuran panel"
              >
                <div className="flex flex-col gap-1 items-center justify-center py-2 px-0.5 rounded-full">
                  <span className="w-1 h-1 rounded-full bg-[#94A3B8] group-hover:bg-white transition-colors" />
                  <span className="w-1 h-4 rounded-full bg-[#94A3B8] group-hover:bg-white transition-colors" />
                  <span className="w-1 h-1 rounded-full bg-[#94A3B8] group-hover:bg-white transition-colors" />
                </div>
              </div>
            )}

            {/* 🛒 RIGHT PANEL: 2-Mode Spacious Layout (Pesanan VS Pembayaran) 💳 */}
            <div
              style={{
                width: windowWidth >= 768 ? `${rightPanelWidth}%` : "100%",
              }}
              className={`flex-col min-w-[310px] bg-white h-full border-l border-[#E2E8F0] ${posMobileTab === "cart"
                ? "flex flex-1 md:flex-none"
                : isRightPanelOpen
                  ? "hidden md:flex"
                  : "hidden"
                }`}
            >
              {/* Right Panel Header: Segmented Pill Toggle (Pesanan vs Pembayaran) */}
              <div className="px-3.5 py-2.5 border-b border-[#E2E8F0] bg-[#F8FAFC] flex items-center justify-between flex-shrink-0 gap-2">
                <div className="flex items-center gap-1 bg-[#E2E8F0]/70 p-1 rounded-full">
                  <button
                    type="button"
                    onClick={() => setRightPanelTab("items")}
                    className={`px-3.5 py-1.5 rounded-full font-display text-xs font-semibold transition-all cursor-pointer ${rightPanelTab === "items"
                      ? "bg-white text-[#0F172A] shadow-2xs"
                      : "text-[#64748B] hover:text-[#0F172A]"
                      }`}
                  >
                    🛒 Daftar Pesanan (<span className="font-mono-num">{cart.reduce((s, c) => s + c.quantity, 0)}</span>)
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (cart.length > 0) {
                        handleProceedToPayment();
                      }
                    }}
                    disabled={cart.length === 0}
                    className={`px-3.5 py-1.5 rounded-full font-display text-xs font-semibold transition-all cursor-pointer ${rightPanelTab === "payment"
                      ? "bg-white text-[#0F172A] shadow-2xs"
                      : cart.length > 0
                        ? "text-[#64748B] hover:text-[#0F172A]"
                        : "text-gray-400 opacity-50 cursor-not-allowed"
                      }`}
                  >
                    💳 Pembayaran
                  </button>
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => setPosMobileTab("menu")}
                    className="md:hidden text-[#64748B] hover:text-[#0F172A] font-semibold text-xs bg-white px-3 py-1 rounded-full border border-[#E2E8F0] shadow-2xs cursor-pointer"
                  >
                    ← Menu
                  </button>
                  <span className="font-mono-num font-bold text-xs text-[#0F172A] bg-white border border-[#E2E8F0] px-3 py-1 rounded-full hidden sm:inline-block">
                    Rp {cartTotal.toLocaleString("id-ID")}
                  </span>
                  <button
                    type="button"
                    onClick={() => setIsRightPanelOpen(false)}
                    className="hidden md:inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-semibold text-[#64748B] hover:text-[#EF4444] bg-white hover:bg-[#FEE2E2] border border-[#E2E8F0] transition-all cursor-pointer"
                    title="Tutup / Sembunyikan Tab Pembayaran"
                  >
                    <span>⇥</span>
                    <span className="hidden xl:inline">Tutup</span>
                  </button>
                </div>
              </div>
              {rightPanelTab === "items" && (
                <div className="flex-1 flex flex-col min-h-0 bg-white">
                  {/* Order Settings Section */}
                  <div className="p-3 border-b space-y-2 bg-gray-50/50 flex-shrink-0">
                    {/* Row 1: Order Type Toggle */}
                    <div className="flex items-center justify-between gap-2">
                      <label className="text-[10px] font-extrabold uppercase tracking-wider text-gray-500 flex-shrink-0">
                        Tipe:
                      </label>
                      <div className="grid grid-cols-2 gap-1.5 flex-1">
                        {(["dine_in", "takeaway"] as const).map((t) => (
                          <button
                            key={t}
                            type="button"
                            onClick={() => setOrderType(t)}
                            className="py-1 rounded-lg text-xs font-bold border transition-all flex items-center justify-center gap-1 shadow-2xs cursor-pointer"
                            style={
                              orderType === t
                                ? {
                                  background: "var(--tenant-primary)",
                                  color: "#fff",
                                  border: "1.5px solid var(--tenant-primary)",
                                }
                                : { background: "#fff", color: "#64748b", border: "1.5px solid #e2e8f0" }
                            }
                          >
                            <span>{t === "dine_in" ? "🍽️" : "🥡"}</span>
                            <span>{t === "dine_in" ? "Dine-In" : "Takeaway"}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* Row 2: Customer Name & Table Number */}
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-[10px] font-bold uppercase tracking-wider text-gray-500 mb-0.5">
                          👤 Pemesan {orderType === "dine_in" ? <span className="text-gray-400 font-normal lowercase">(opt)</span> : <span className="text-rose-500">*</span>}
                        </label>
                        <input
                          value={customerName}
                          onChange={(e) => setCustomerName(e.target.value)}
                          placeholder="Nama pelanggan..."
                          className="w-full text-xs font-semibold px-2 py-1.5 border rounded-lg bg-white outline-none focus:border-indigo-500 transition-all text-gray-900"
                        />
                      </div>

                      {orderType === "takeaway" ? (
                        <div>
                          <label className="block text-[10px] font-bold uppercase tracking-wider text-gray-500 mb-0.5">
                            📦 Detail
                          </label>
                          <div className="text-xs font-bold text-orange-600 bg-orange-50 border border-orange-200 px-2 py-1.5 rounded-lg text-center truncate">
                            Bawa Pulang
                          </div>
                        </div>
                      ) : bl?.numbering === "table" ? (
                        <div>
                          <label className="block text-[10px] font-bold uppercase tracking-wider text-gray-500 mb-0.5">
                            🪑 No. Meja <span className="text-rose-500">*</span>
                          </label>
                          <input
                            ref={tableInputRef}
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            autoComplete="off"
                            enterKeyHint="done"
                            maxLength={4}
                            value={tableNumber}
                            onChange={(e) => {
                              const numericOnly = e.target.value.replace(/\D/g, "");
                              setTableNumber(numericOnly);
                            }}
                            placeholder="Contoh: 05..."
                            className="w-full text-xs font-semibold px-2 py-1.5 border rounded-lg bg-white outline-none focus:border-indigo-500 transition-all text-gray-900"
                          />
                        </div>
                      ) : (
                        <div>
                          <label className="block text-[10px] font-bold uppercase tracking-wider text-gray-500 mb-0.5">
                            🍽️ Detail
                          </label>
                          <div className="text-xs font-bold text-emerald-700 bg-emerald-50 border border-emerald-200 px-2 py-1.5 rounded-lg text-center truncate">
                            Makan di Tempat
                          </div>
                        </div>
                      )}
                    </div>

                    {/* Row 3: Customer Notes */}
                    <div>
                      <input
                        value={customerNotes}
                        onChange={(e) => setCustomerNotes(e.target.value)}
                        placeholder="📝 Catatan pesanan umum (opsional)..."
                        className="w-full text-xs px-2.5 py-1.5 border rounded-lg bg-white outline-none focus:border-indigo-500 transition-all text-gray-900 placeholder-gray-400"
                      />
                    </div>
                  </div>

                  {/* Spacious Scrollable Cart Items List (100% Height) */}
                  <div className="flex-1 overflow-y-auto p-3 sm:p-4 space-y-2.5 bg-gray-50/50 min-h-0">
                    {cart.length === 0 && (
                      <div className="flex flex-col items-center justify-center h-64 text-gray-300">
                        <span className="text-5xl mb-2">🛒</span>
                        <p className="text-sm font-semibold text-gray-500">Keranjang Masih Kosong</p>
                        <p className="text-xs text-gray-400 mt-1 text-center px-4">
                          Klik menu makanan atau minuman di sebelah kiri untuk menambahkan pesanan
                        </p>
                      </div>
                    )}
                    {cart.map((item, i) => (
                      <div
                        key={i}
                        className="min-h-[64px] bg-white rounded-[12px] p-3 border border-[#F5F5F5] shadow-pos-sm space-y-2 transition-all"
                        style={{ borderLeft: "3px solid var(--tenant-primary)" }}
                      >
                        {/* Image (48px square 8px radius) + Title + Unit Price + Delete Button */}
                        <div className="flex items-start justify-between gap-2.5">
                          <div className="flex items-start gap-2.5 flex-1 min-w-0">
                            {item.product.image_urls[0] ? (
                              <div className="w-12 h-12 flex-shrink-0 rounded-[8px] overflow-hidden bg-[#F8FAFC] border border-[#E2E8F0]">
                                <img src={item.product.image_urls[0]} alt={item.product.name} className="w-full h-full object-cover" />
                              </div>
                            ) : (
                              <div className="w-12 h-12 flex-shrink-0 rounded-[8px] flex items-center justify-center text-lg font-bold" style={{ background: "var(--tenant-primary)14", color: "var(--tenant-primary)" }}>
                                🍽️
                              </div>
                            )}
                            <div className="flex-1 min-w-0">
                              <p className="font-display font-semibold text-xs leading-snug text-[#0F172A] line-clamp-2">
                                {item.product.name}
                              </p>
                              <p className="font-mono-num text-[11px] font-medium text-[#64748B] mt-0.5">
                                @ Rp {item.unit_price.toLocaleString("id-ID")}
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setCart((prev) => prev.filter((_, idx) => idx !== i))}
                            className="text-[#EF4444] hover:text-red-700 text-[11px] font-semibold bg-[#FEE2E2] hover:bg-red-200/70 px-2.5 py-0.5 rounded-full transition-colors flex-shrink-0 cursor-pointer"
                          >
                            Hapus
                          </button>
                        </div>

                        {/* Subtotal & Pill Stepper */}
                        <div className="flex items-center justify-between gap-2 pt-1.5 border-t border-[#F5F5F5]">
                          <div className="flex items-center gap-1">
                            <span className="text-[11px] text-[#64748B] font-medium">Subtotal:</span>
                            <span className="font-mono-num text-xs font-bold text-[#0F172A]">
                              Rp {(item.unit_price * item.quantity).toLocaleString("id-ID")}
                            </span>
                          </div>

                          <div className="flex items-center gap-1 bg-[#F8FAFC] border border-[#E2E8F0] rounded-full p-0.5">
                            <button
                              type="button"
                              onClick={() => setCartQty(i, item.quantity - 1)}
                              className="w-6 h-6 rounded-full bg-white hover:bg-[#FEE2E2] hover:text-[#EF4444] flex items-center justify-center font-bold text-[#0F172A] text-xs leading-none shadow-2xs cursor-pointer transition-colors"
                            >
                              -
                            </button>
                            <input
                              type="number"
                              value={item.quantity}
                              onChange={(e) => setCartQty(i, parseInt(e.target.value) || 1)}
                              className="w-8 text-center font-mono-num text-xs font-bold bg-transparent outline-none text-[#0F172A]"
                            />
                            <button
                              type="button"
                              onClick={() => setCartQty(i, item.quantity + 1)}
                              className="w-6 h-6 rounded-full text-white flex items-center justify-center font-bold text-xs leading-none shadow-2xs cursor-pointer active:scale-95"
                              style={{ background: "var(--tenant-primary)" }}
                            >
                              +
                            </button>
                          </div>
                        </div>

                        {/* Item Notes Input & Interactive On-Focus Quick Note Chips */}
                        <div>
                          <QuickNoteInput
                            product={item.product}
                            categoryName={categories.find((c) => c.id === item.product.category_id)?.name}
                            value={item.notes || ""}
                            onChange={(nextNotes) => setCartNotes(i, nextNotes)}
                            includePackaging={orderType === "takeaway"}
                            placeholder="Catatan menu (klik untuk opsi cepat)..."
                            size="sm"
                          />
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* Sticky Footer: Total & Lanjut Pembayaran */}
                  {cart.length > 0 && (
                    <div className="border-t border-[#E2E8F0] p-3 sm:p-4 bg-white flex-shrink-0 shadow-pos-lg space-y-2.5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs text-[#64748B] font-semibold">
                          Total (<span className="font-mono-num">{cart.reduce((s, c) => s + c.quantity, 0)}</span> item)
                        </span>
                        <span className="font-mono-num text-base font-bold" style={{ color: "var(--tenant-primary)" }}>
                          Rp {cartTotal.toLocaleString("id-ID")}
                        </span>
                      </div>

                      <div className="flex items-center gap-2">
                        {!isPosOnly && (
                          <button
                            type="button"
                            onClick={handleSavePendingOrder}
                            disabled={cart.length === 0 || submitting["createOrder"]}
                            className="flex-1 h-[42px] px-3 rounded-full font-display font-semibold text-xs border border-[#E2E8F0] text-[#0F172A] bg-[#F8FAFC] hover:bg-[#F1F5F9] transition-all cursor-pointer truncate active:scale-97"
                            title="Simpan pesanan ke daftar antrian tanpa langsung bayar"
                          >
                            Simpan Antrian (Bayar Nanti)
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={handleProceedToPayment}
                          className="flex-1 h-[42px] px-4 rounded-full font-display font-bold text-white text-xs sm:text-sm transition-all shadow-pos-md flex items-center justify-center gap-2 active:scale-[0.98] cursor-pointer"
                          style={{ background: "var(--tenant-primary)" }}
                        >
                          <span>Lanjut Pembayaran ➔</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {/* ─────────────────────────────────────────────────────────────
                  MODE 2: PEMBAYARAN CHECKOUT (LEGA, LENGKAP DENGAN QUICK CASH)
                 ───────────────────────────────────────────────────────────── */}
              {rightPanelTab === "payment" && (
                <div className="flex-1 flex flex-col min-h-0 bg-white">
                  <div className="flex-1 overflow-y-auto p-4 space-y-3.5 min-h-0">
                    {/* Back to Items Button */}
                    <button
                      type="button"
                      onClick={() => setRightPanelTab("items")}
                      className="text-xs font-bold text-indigo-600 hover:text-indigo-800 flex items-center gap-1 cursor-pointer bg-indigo-50/80 px-2.5 py-1.5 rounded-lg w-fit"
                    >
                      ← Kembali Ubah Pesanan
                    </button>

                    {/* Total Tagihan Card */}
                    <div className="bg-gradient-to-br from-slate-900 to-slate-800 text-white rounded-2xl p-4 shadow-sm space-y-2">
                      <div className="flex justify-between items-center text-xs text-slate-300">
                        <span>Tagihan ({cart.reduce((s, c) => s + c.quantity, 0)} item):</span>
                        <span>{orderType === "dine_in" ? "🍽️ Dine-In" : "🥡 Takeaway"}</span>
                      </div>
                      <div className="text-2xl font-black text-emerald-400">
                        Rp {cartTotal.toLocaleString("id-ID")}
                      </div>

                      {/* Mini Breakdown */}
                      <div className="pt-2 border-t border-slate-700/80 text-[11px] text-slate-300 space-y-1">
                        <div className="flex justify-between">
                          <span>Subtotal Menu</span>
                          <span>Rp {cartSubtotal.toLocaleString("id-ID")}</span>
                        </div>
                        {cartSavings > 0 && (
                          <div className="flex justify-between text-emerald-300 font-bold">
                            <span>Hemat Promo</span>
                            <span>-Rp {cartSavings.toLocaleString("id-ID")}</span>
                          </div>
                        )}
                        {cartTax > 0 && (
                          <div className="flex justify-between">
                            <span>Pajak ({fc?.tax_percentage}%)</span>
                            <span>Rp {cartTax.toLocaleString("id-ID")}</span>
                          </div>
                        )}
                        {cartSvc > 0 && (
                          <div className="flex justify-between">
                            <span>Service Charge ({fc?.service_charge_percentage}%)</span>
                            <span>Rp {cartSvc.toLocaleString("id-ID")}</span>
                          </div>
                        )}
                        {cartTkwy > 0 && (
                          <div className="flex justify-between">
                            <span>Biaya Takeaway</span>
                            <span>Rp {cartTkwy.toLocaleString("id-ID")}</span>
                          </div>
                        )}
                      </div>
                    </div>

                    {/* 1. Pilih Metode Pembayaran */}
                    <div className="space-y-1.5">
                      <label className="block text-[11px] font-black uppercase tracking-wider text-gray-500">
                        Pilih Metode Pembayaran
                      </label>
                      <div className="grid grid-cols-3 gap-2">
                        {[
                          { key: "cash", label: "Tunai / Cash", icon: "💵" },
                          { key: "qris_static", label: "QRIS", icon: "📱" },
                          { key: "bank_transfer", label: "Transfer", icon: "💳" },
                          ...(bl?.payment_mode === "gateway" ? [{ key: "gateway" as PaymentMethodType, label: "Gateway", icon: "🌐" }] : []),
                        ].map((m) => (
                          <button
                            key={m.key}
                            type="button"
                            onClick={() => {
                              setPosPayMethod(m.key as PaymentMethodType);
                              if (m.key === "cash" && posCashReceived === null) {
                                setPosCashReceived(cartTotal);
                              }
                            }}
                            className={`py-2.5 px-2 rounded-[12px] border text-center transition-all flex flex-col items-center gap-1 cursor-pointer ${posPayMethod === m.key
                              ? "shadow-pos-sm font-display font-bold text-[#0F172A]"
                              : "border-[#E2E8F0] bg-white hover:bg-[#F8FAFC] text-[#64748B] font-semibold"
                              }`}
                            style={
                              posPayMethod === m.key
                                ? {
                                    borderColor: "var(--tenant-primary)",
                                    boxShadow: "0 0 0 2px var(--tenant-primary)25",
                                    background: "#F8FAFC",
                                  }
                                : undefined
                            }
                          >
                            <span className="text-xl">{m.icon}</span>
                            <span className="text-xs truncate w-full">{m.label}</span>
                          </button>
                        ))}
                      </div>
                    </div>

                    {/* 2. Kalkulator Uang Tunai */}
                    {posPayMethod === "cash" && (
                      <div className="bg-[#FEF3C7]/45 border border-[#D97706]/30 rounded-[12px] p-3.5 space-y-3">
                        <div className="flex items-center justify-between">
                          <label className="font-display text-xs font-bold text-[#92400E] flex items-center gap-1">
                            💵 Uang Tunai Diterima
                          </label>
                          <span className="text-[11px] text-[#B45309] font-medium">Klik pecahan cepat</span>
                        </div>

                        <div className="relative flex items-center">
                          <span className="absolute left-3.5 top-1/2 -translate-y-1/2 text-[#64748B] font-mono-num font-bold text-sm select-none pointer-events-none">
                            Rp
                          </span>
                          <input
                            type="text"
                            inputMode="numeric"
                            pattern="[0-9]*"
                            autoComplete="off"
                            placeholder="Nominal uang tunai..."
                            value={posCashReceived !== null && posCashReceived !== undefined ? posCashReceived.toLocaleString("id-ID") : ""}
                            onChange={(e) => {
                              const numericStr = e.target.value.replace(/\D/g, "");
                              setPosCashReceived(numericStr ? parseInt(numericStr, 10) : null);
                            }}
                            onKeyDown={(e) => {
                              if (!/[0-9]|Backspace|Delete|ArrowLeft|ArrowRight|Tab|Enter/.test(e.key)) {
                                e.preventDefault();
                              }
                            }}
                            className="w-full h-[46px] text-lg font-mono-num font-bold pl-11 pr-4 border border-[#E2E8F0] rounded-[12px] bg-white outline-none focus:border-[#16A34A] focus:ring-2 focus:ring-[#16A34A]/15 transition-all text-[#0F172A]"
                          />
                        </div>

                        {/* Quick Cash Chips */}
                        <div className="flex flex-wrap gap-1.5">
                          {smartCashOptions.map((val, idx) => (
                            <button
                              key={idx}
                              type="button"
                              onClick={() => setPosCashReceived(val)}
                              className={`px-3 py-1 font-mono-num text-xs font-bold rounded-full border transition-all cursor-pointer active:scale-95 ${posCashReceived === val
                                ? "bg-[#0F172A] text-white border-[#0F172A] shadow-2xs"
                                : "bg-white text-[#0F172A] border-[#E2E8F0] hover:bg-[#F8FAFC]"
                                }`}
                            >
                              {val === cartTotal
                                ? `⚡ Uang Pas (${val.toLocaleString("id-ID")})`
                                : `Rp ${val.toLocaleString("id-ID")}`}
                            </button>
                          ))}
                        </div>

                        {/* Realtime Kembalian Badge */}
                        {posCashReceived !== null && (
                          <div className="pt-1">
                            {posCashReceived >= cartTotal ? (
                              <div className="bg-[#16A34A] text-white rounded-[12px] px-3.5 py-2.5 flex items-center justify-between shadow-pos-sm">
                                <span className="font-display text-xs font-bold uppercase tracking-wider opacity-90">KEMBALIAN</span>
                                <span className="font-mono-num text-lg font-bold">
                                  Rp {(posCashReceived - cartTotal).toLocaleString("id-ID")}
                                </span>
                              </div>
                            ) : (
                              <div className="bg-[#EF4444] text-white rounded-[12px] px-3.5 py-2 flex items-center justify-between shadow-pos-sm">
                                <span className="font-display text-xs font-bold uppercase tracking-wider opacity-90">⚠️ UANG KURANG</span>
                                <span className="font-mono-num text-sm font-bold">
                                  Rp {(cartTotal - posCashReceived).toLocaleString("id-ID")}
                                </span>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    )}

                    {/* 3. Checkbox Cetak Struk (20px × 20px, 6px radius — Tema 2) */}
                    <div className="pt-1">
                      <label className="flex items-center gap-2.5 text-xs font-medium text-[#64748B] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={posPrintReceipt}
                          onChange={(e) => setPosPrintReceipt(e.target.checked)}
                          className="w-5 h-5 rounded-[6px] accent-[#16A34A] cursor-pointer"
                        />
                        <span>Cetak Struk Belanja otomatis 🧾</span>
                      </label>
                    </div>
                  </div>

                  {/* Sticky Footer: Selesaikan & Cetak (Fintech Payment Green #16A34A Pill CTA) */}
                  <div className="border-t border-[#E2E8F0] p-3 sm:p-4 bg-white flex-shrink-0 shadow-pos-lg space-y-2">
                    <button
                      type="button"
                      onClick={handleDirectPosPay}
                      disabled={cart.length === 0 || submitting["createOrder"] || (posPayMethod === "cash" && posCashReceived !== null && posCashReceived < cartTotal)}
                      className="w-full h-[50px] px-5 rounded-full font-display font-bold text-white text-sm transition-all shadow-pos-md flex items-center justify-between active:scale-[0.98] disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      style={{
                        background: cart.length > 0 && !submitting["createOrder"] ? "#16A34A" : "#94A3B8",
                      }}
                    >
                      <div className="flex items-center gap-2">
                        <span className="text-base">⚡</span>
                        <span>{isPosOnly ? "Bayar & Selesaikan" : "Bayar & Masuk Dapur"}</span>
                      </div>
                      <span className="font-mono-num text-sm font-bold bg-white/20 px-3 py-0.5 rounded-full backdrop-blur-xs">
                        Rp {cartTotal.toLocaleString("id-ID")}
                      </span>
                    </button>
                  </div>
                </div>
              )}
            </div>

          </div>
        </div>
      </Drawer>

      {/* ─── MODAL PENGATURAN PRINTER THERMAL ─── */}
      <Modal
        title={
          <div className="flex items-center gap-2">
            <span className="text-xl">🖨️</span>
            <span className="font-bold text-base">Pengaturan Printer Struk</span>
          </div>
        }
        open={printerSettingsOpen}
        onCancel={() => setPrinterSettingsOpen(false)}
        footer={null}
        width={500}
        destroyOnHidden
      >
        <div className="space-y-5 pt-2">
          <div>
            <label className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">
              Pilih Mode Pencetakan
            </label>
            <div className="grid grid-cols-2 gap-3">
              <div
                onClick={() => changePrintMode("browser")}
                className={`p-3.5 rounded-xl border-2 cursor-pointer transition-all ${
                  printMode === "browser"
                    ? "border-indigo-600 bg-indigo-50/60"
                    : "border-gray-200 hover:border-gray-300"
                }`}
              >
                <div className="font-bold text-sm text-gray-900 flex items-center gap-1.5">
                  <span>🌐</span> Browser Print
                </div>
                <p className="text-[11px] text-gray-500 mt-1 leading-snug">
                  Dialog cetak standar browser. Bekerja di PC/Laptop dengan driver USB/LAN.
                </p>
              </div>

              <div
                onClick={() => changePrintMode("bluetooth")}
                className={`p-3.5 rounded-xl border-2 cursor-pointer transition-all ${
                  printMode === "bluetooth"
                    ? "border-indigo-600 bg-indigo-50/60"
                    : "border-gray-200 hover:border-gray-300"
                }`}
              >
                <div className="font-bold text-sm text-gray-900 flex items-center gap-1.5">
                  <span>📱</span> Bluetooth Direct
                </div>
                <p className="text-[11px] text-gray-500 mt-1 leading-snug">
                  Cetak langsung tanpa pop-up dialog. Cocok untuk thermal portable di Tablet/HP.
                </p>
              </div>
            </div>
          </div>

          {printMode === "bluetooth" && (
            <div className="p-4 bg-gray-50 rounded-xl border border-gray-200 space-y-3">
              <div className="flex items-center justify-between">
                <div>
                  <span className="text-xs font-bold text-gray-700 block">Status Perangkat Bluetooth</span>
                  <span className="text-xs text-gray-500">
                    {btPrinter.isConnected ? (
                      <span className="text-emerald-600 font-bold">🟢 Terhubung: {btPrinter.deviceName}</span>
                    ) : (
                      <span className="text-gray-400">⚪ Belum terhubung</span>
                    )}
                  </span>
                </div>

                {btPrinter.isConnected ? (
                  <Button danger size="small" onClick={() => btPrinter.disconnect()}>
                    Putuskan
                  </Button>
                ) : (
                  <Button
                    type="primary"
                    size="small"
                    loading={btPrinter.isConnecting}
                    onClick={() => btPrinter.connect()}
                    style={{ background: "#4f46e5" }}
                  >
                    Hubungkan Printer
                  </Button>
                )}
              </div>

              {!btPrinter.isSupported && (
                <div className="p-2.5 bg-amber-50 text-amber-800 text-[11px] rounded-lg border border-amber-200">
                  ⚠️ Browser ini tidak mendukung Web Bluetooth API. Disarankan gunakan Google Chrome atau Microsoft Edge.
                </div>
              )}

              {btPrinter.error && (
                <div className="p-2.5 bg-red-50 text-red-700 text-[11px] rounded-lg border border-red-200">
                  {btPrinter.error}
                </div>
              )}
            </div>
          )}

          <div className="text-xs text-gray-500 bg-slate-50 p-3 rounded-lg flex items-center justify-between">
            <span>Ukuran Kertas Outlet:</span>
            <span className="font-bold text-gray-800">{tenant?.receipt_config?.paper_size || "58mm"}</span>
          </div>

          <div className="pt-2 flex justify-between gap-2 border-t">
            <Button
              onClick={async () => {
                if (!tenant) return;
                const sampleOrder: Order = {
                  id: "sample-preview",
                  tenant_id: tenant.id,
                  queue_number: "001",
                  table_number: "01",
                  table_id: null,
                  order_type: "dine_in",
                  order_status: "completed",
                  payment_status: "paid",
                  verification_status: "verified",
                  subtotal: 35000,
                  tax_amount: 3850,
                  service_charge_amount: 1750,
                  takeaway_fee_amount: 0,
                  total_amount: 40600,
                  payment_method: "cash",
                  selected_manual_channel_id: null,
                  gateway_transaction_id: null,
                  customer_name: "Tamu Test",
                  customer_notes: "Sample Test Print",
                  verified_by: null,
                  verified_at: null,
                  void_reason: null,
                  voided_by: null,
                  voided_at: null,
                  created_by_cashier: true,
                  cashier_profile_id: null,
                  finance_snapshot: {
                    tax_percentage: 11,
                    service_charge_percentage: 5,
                    takeaway_fee: 0,
                  },
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                  items: [
                    {
                      id: "item-1",
                      order_id: "sample-preview",
                      product_id: null,
                      product_name_snapshot: "Test Kopi Susu",
                      base_price_snapshot: 20000,
                      selected_variants: [],
                      quantity: 1,
                      unit_price: 20000,
                      subtotal: 20000,
                      notes: null,
                      created_at: new Date().toISOString(),
                    },
                    {
                      id: "item-2",
                      order_id: "sample-preview",
                      product_id: null,
                      product_name_snapshot: "Test Croissant",
                      base_price_snapshot: 15000,
                      selected_variants: [],
                      quantity: 1,
                      unit_price: 15000,
                      subtotal: 15000,
                      notes: null,
                      created_at: new Date().toISOString(),
                    },
                  ],
                };
                await triggerPrintOrder(sampleOrder, "cash", 50000);
              }}
            >
              🖨️ Test Cetak Struk
            </Button>
            <Button type="primary" onClick={() => setPrinterSettingsOpen(false)} className="rounded-full">
              Selesai
            </Button>
          </div>
        </div>
      </Modal>
    </div>
    </PosThemeProvider>
  </TenantRoleGuard>
  );
}

function CashierUndoButton({ label, onUndo }: { label: string; onUndo: () => void }) {
  const [remaining, setRemaining] = useState(5);

  useEffect(() => {
    if (remaining <= 0) return;
    const t = setInterval(() => setRemaining((r) => r - 1), 1000);
    return () => clearInterval(t);
  }, [remaining]);

  return (
    <div className="w-full space-y-1">
      <div className="h-1.5 rounded-full overflow-hidden bg-gray-200">
        <motion.div
          className="h-full rounded-full bg-emerald-500"
          initial={{ width: "100%" }}
          animate={{ width: "0%" }}
          transition={{ duration: 5, ease: "linear" }}
        />
      </div>
      <button
        onClick={onUndo}
        className="w-full py-1 px-2 rounded-lg font-bold text-xs bg-amber-100 text-amber-800 hover:bg-amber-200 transition-colors border border-amber-300 shadow-sm"
      >
        ↩️ Urungkan {label} ({remaining}s)
      </button>
    </div>
  );
}

"use client";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { getOrdersByTenant, getOrderById, updateOrderStatus, parseCustomerNotes, buildCustomerNotes, updateOrderCookedItems } from "@/services/orderService";
import { getTenantBySlug } from "@/services/tenantService";
import { useRealtimeOrders } from "@/hooks/useRealtime";
import { TenantRoleGuard } from "@/components/auth/TenantRoleGuard";
import type { Order, OrderItem, Tenant } from "@/types";

type ViewMode = "order" | "menu";

function getItemKey(orderId: string, item: OrderItem, index: number): string {
  return item.id ? `${orderId}_${item.id}` : `${orderId}_idx_${index}`;
}

export default function KitchenPage({ params }: { params: Promise<{ tenant_slug: string }> }) {
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [viewMode, setViewMode] = useState<ViewMode>("order");
  const [undoQueueState, setUndoQueueState] = useState<Record<string, boolean>>({});

  const completedItems = useMemo(() => {
    const set = new Set<string>();
    orders.forEach((order) => {
      const { cookedItemIds } = parseCustomerNotes(order.customer_notes);
      cookedItemIds.forEach((id) => {
        set.add(`${order.id}_${id}`);
      });
    });
    return set;
  }, [orders]);
  const undoQueueRef = useRef<Record<string, { timeout: ReturnType<typeof setTimeout>; previousNotes?: string | null }>>({});

  useEffect(() => {
    async function init() {
      const { tenant_slug } = await params;
      const t = await getTenantBySlug(tenant_slug);
      if (!t) return;
      setTenant(t);
      const startOfYesterday = new Date();
      startOfYesterday.setDate(startOfYesterday.getDate() - 1);
      startOfYesterday.setHours(0, 0, 0, 0);

      const data = await getOrdersByTenant(t.id, ["cooking"], startOfYesterday.toISOString());
      setOrders(data);
    }
    init();
  }, [params]);

  useRealtimeOrders(
    tenant?.id ?? "",
    async (newOrder) => {
      if (!shouldShowInKitchen(newOrder, tenant)) return;
      const full = await getOrderById(newOrder.id);
      if (full) setOrders((prev) => [full, ...prev.filter((o) => o.id !== full.id)]);
    },
    async (updated) => {
      if (shouldShowInKitchen(updated, tenant) && updated.order_status !== "ready" && updated.order_status !== "completed" && updated.order_status !== "cancelled") {
        const full = await getOrderById(updated.id);
        if (full) {
          setOrders((prev) =>
            prev.find((o) => o.id === full.id)
              ? prev.map((o) => (o.id === full.id ? full : o))
              : [full, ...prev]
          );
        }
      } else {
        setOrders((prev) => prev.filter((o) => o.id !== updated.id));
      }
    },
    (order) => (shouldShowInKitchen(order, tenant) ? "new" : false),
    (order) =>
      shouldShowInKitchen(order, tenant) &&
      order.order_status !== "ready" &&
      order.order_status !== "completed" &&
      order.order_status !== "cancelled"
        ? "new"
        : false
  );

  const undoMark = useCallback(async (orderId: string) => {
    const queueEntry = undoQueueRef.current[orderId];
    if (queueEntry) {
      clearTimeout(queueEntry.timeout);
      delete undoQueueRef.current[orderId];
      setUndoQueueState((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });

      if (queueEntry.previousNotes !== undefined) {
        const prevNotes = queueEntry.previousNotes;
        // 1. Revert local state: uncheck items back to restored state!
        setOrders((prev) =>
          prev.map((o) =>
            o.id === orderId ? ({ ...o, customer_notes: prevNotes, _marking: false } as Order) : o
          )
        );
        // 2. Revert DB state
        try {
          const { cookedItemIds } = parseCustomerNotes(prevNotes);
          await updateOrderCookedItems(orderId, null, cookedItemIds);
        } catch (err) {
          console.error("Failed to revert DB notes on undoMark:", err);
        }
        return;
      }
    }

    setOrders((prev) =>
      prev.map((o) => (o.id === orderId ? ({ ...o, _marking: false } as Order) : o))
    );
  }, []);

  const markDone = useCallback((orderId: string, previousNotes?: string | null) => {
    const existing = undoQueueRef.current[orderId];
    if (existing) {
      clearTimeout(existing.timeout);
    }
    const savedNotes = previousNotes !== undefined ? previousNotes : existing?.previousNotes;

    setOrders((prev) =>
      prev.map((o) => (o.id === orderId ? ({ ...o, _marking: true } as Order) : o))
    );

    setUndoQueueState((prev) => ({ ...prev, [orderId]: true }));

    const timeout = setTimeout(async () => {
      if (!undoQueueRef.current[orderId]) return;
      delete undoQueueRef.current[orderId];
      setUndoQueueState((prev) => {
        const next = { ...prev };
        delete next[orderId];
        return next;
      });

      await updateOrderStatus(orderId, "ready");
      setOrders((prev) => prev.filter((o) => o.id !== orderId));
    }, 5000);

    undoQueueRef.current[orderId] = { timeout, previousNotes: savedNotes };
  }, []);

  const toggleItemComplete = useCallback(
    async (order: Order, itemKey: string) => {
      const itemId = itemKey.includes("_") ? itemKey.split("_")[1] : itemKey;
      if (!itemId) return;

      const { cleanNotes, isServed, cookedItemIds } = parseCustomerNotes(order.customer_notes);
      const isAlreadyCooked = cookedItemIds.includes(itemId);

      let newCookedItemIds: string[];
      if (isAlreadyCooked) {
        newCookedItemIds = cookedItemIds.filter((id) => id !== itemId);
        undoMark(order.id);
      } else {
        newCookedItemIds = [...cookedItemIds, itemId];
      }

      // 1. OPTIMISTIC UPDATE: Update local React state instantly
      const newNotes = buildCustomerNotes(cleanNotes, isServed, newCookedItemIds);
      const previousNotes = order.customer_notes;

      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, customer_notes: newNotes } : o))
      );

      const allDoneNow =
        order.items &&
        order.items.length > 0 &&
        order.items.every((it, idx) => {
          const key = getItemKey(order.id, it, idx);
          const curItemId = key.includes("_") ? key.split("_")[1] : key;
          return curItemId === itemId || newCookedItemIds.includes(curItemId);
        });

      if (allDoneNow && !isAlreadyCooked) {
        markDone(order.id, previousNotes);
      }

      // 2. ASYNC BACKGROUND DB CALL with Rollback
      try {
        const ok = await updateOrderCookedItems(order.id, previousNotes, newCookedItemIds);
        if (!ok) throw new Error("Gagal menyimpan ke database");
      } catch (err) {
        console.error("Optimistic update failed, rolling back:", err);
        setOrders((prev) =>
          prev.map((o) => (o.id === order.id ? { ...o, customer_notes: previousNotes } : o))
        );
        undoMark(order.id);
      }
    },
    [undoMark, markDone]
  );

  const completeAllItemsInOrder = useCallback(
    async (order: Order) => {
      if (!order.items) return;
      const allItemIds = order.items.map((it) => it.id).filter(Boolean) as string[];

      const { cleanNotes, isServed } = parseCustomerNotes(order.customer_notes);
      const newNotes = buildCustomerNotes(cleanNotes, isServed, allItemIds);
      const previousNotes = order.customer_notes;

      // Optimistic update
      setOrders((prev) =>
        prev.map((o) => (o.id === order.id ? { ...o, customer_notes: newNotes } : o))
      );
      markDone(order.id, previousNotes);

      // Background DB update
      try {
        const ok = await updateOrderCookedItems(order.id, previousNotes, allItemIds);
        if (!ok) throw new Error("Gagal menyimpan ke database");
      } catch (err) {
        console.error("Optimistic complete all failed, rolling back:", err);
        setOrders((prev) =>
          prev.map((o) => (o.id === order.id ? { ...o, customer_notes: previousNotes } : o))
        );
        undoMark(order.id);
      }
    },
    [markDone, undoMark]
  );

  // Grouping for Mode Menu (Batch Cooking)
  const menuGroups = useMemo(() => {
    const map = new Map<
      string,
      {
        productName: string;
        totalQuantity: number;
        completedQuantity: number;
        items: {
          order: Order;
          item: OrderItem;
          itemIndex: number;
          itemKey: string;
          isCompleted: boolean;
        }[];
      }
    >();

    orders.forEach((order) => {
      order.items?.forEach((item, index) => {
        const key = item.product_name_snapshot || "Menu Lain";
        const itemKey = getItemKey(order.id, item, index);
        const isDone = completedItems.has(itemKey);

        if (!map.has(key)) {
          map.set(key, {
            productName: key,
            totalQuantity: 0,
            completedQuantity: 0,
            items: [],
          });
        }

        const group = map.get(key)!;
        group.totalQuantity += item.quantity;
        if (isDone) group.completedQuantity += item.quantity;
        group.items.push({
          order,
          item,
          itemIndex: index,
          itemKey,
          isCompleted: isDone,
        });
      });
    });

    return Array.from(map.values());
  }, [orders, completedItems]);

  const completeBatchMenu = useCallback(
    async (groupItems: { order: Order; itemKey: string }[]) => {
      const orderUpdates = new Map<string, { order: Order; previousNotes: string | null; cookedIds: string[] }>();

      groupItems.forEach(({ order, itemKey }) => {
        const itemId = itemKey.includes("_") ? itemKey.split("_")[1] : itemKey;
        if (!itemId) return;
        if (!orderUpdates.has(order.id)) {
          const { cookedItemIds } = parseCustomerNotes(order.customer_notes);
          orderUpdates.set(order.id, {
            order,
            previousNotes: order.customer_notes,
            cookedIds: [...cookedItemIds],
          });
        }
        const info = orderUpdates.get(order.id)!;
        if (!info.cookedIds.includes(itemId)) {
          info.cookedIds.push(itemId);
        }
      });

      // Optimistic update state
      setOrders((prev) =>
        prev.map((o) => {
          const info = orderUpdates.get(o.id);
          if (!info) return o;
          const { cleanNotes, isServed } = parseCustomerNotes(o.customer_notes);
          const newNotes = buildCustomerNotes(cleanNotes, isServed, info.cookedIds);
          return { ...o, customer_notes: newNotes };
        })
      );

      for (const [orderId, { order, previousNotes, cookedIds }] of orderUpdates.entries()) {
        if (
          order.items &&
          order.items.length > 0 &&
          order.items.every((it) => it.id && cookedIds.includes(it.id))
        ) {
          markDone(order.id, previousNotes ?? order.customer_notes);
        }
      }

      // Background DB update
      try {
        for (const [orderId, { previousNotes, cookedIds }] of orderUpdates.entries()) {
          await updateOrderCookedItems(orderId, previousNotes, cookedIds);
        }
      } catch (err) {
        console.error("Optimistic batch update failed, rolling back:", err);
        setOrders((prev) =>
          prev.map((o) => {
            const info = orderUpdates.get(o.id);
            return info ? { ...o, customer_notes: info.previousNotes } : o;
          })
        );
      }
    },
    [markDone]
  );

  if (!tenant) return null;

  if (tenant.business_logic.pos_only) {
    return (
      <div
        className="min-h-screen flex items-center justify-center p-6 text-center"
        style={{ background: "#0f172a", color: "#f8fafc", fontFamily: "Inter, sans-serif" }}
      >
        <div className="max-w-md w-full bg-slate-800/90 border border-slate-700 p-8 rounded-3xl shadow-2xl space-y-4">
          <div className="w-16 h-16 rounded-2xl bg-purple-500/20 text-purple-400 border border-purple-500/30 flex items-center justify-center text-3xl mx-auto">
            🏪
          </div>
          <h2 className="text-2xl font-black text-white">Mode POS Standalone Aktif</h2>
          <p className="text-sm text-slate-400 leading-relaxed">
            Outlet <strong>{tenant.name}</strong> beroperasi dalam mode POS kasir langsung tanpa alur dapur terpisah. Semua pesanan langsung diproses di meja kasir.
          </p>
          <div className="pt-2">
            <a
              href="cashier"
              className="inline-flex items-center gap-2 px-6 py-3 rounded-xl font-bold text-sm bg-indigo-600 hover:bg-indigo-500 text-white shadow-lg transition-all"
            >
              <span>💳 Buka Layar Kasir</span>
              <span>→</span>
            </a>
          </div>
        </div>
      </div>
    );
  }

  return (
    <TenantRoleGuard
      tenantSlug={tenant?.slug || ""}
      tenantId={tenant?.id || null}
      isPosOnly={tenant?.business_logic?.pos_only ?? false}
      allowedRoles={["KITCHEN", "OWNER", "SUPER_ADMIN"]}
    >
      <div
        style={{
          minHeight: "100vh",
          background: "var(--color-dark-bg, #0f172a)",
          color: "#f1f5f9",
          fontFamily: "Inter, sans-serif",
        }}
      >
        {/* Header (Tema 2 Operational Ticket Variant) */}
        <header
          className="px-4 sm:px-6 py-4 border-b flex flex-wrap items-center justify-between gap-4"
          style={{ borderColor: "#334155", background: "#1E293B" }}
        >
          <div>
            <h1 className="font-display font-bold text-xl leading-none text-white">{tenant.name}</h1>
            <p className="text-xs sm:text-sm mt-1 text-[#94A3B8]">
              Layar Dapur — <span className="font-mono-num font-bold text-white">{orders.length}</span> pesanan aktif
            </p>
          </div>

        {/* View Mode Toggle Switch (Pill Segmented — Tema 2) */}
        <div className="flex items-center bg-[#0F172A] p-1 rounded-full border border-[#334155]">
          <button
            onClick={() => setViewMode("order")}
            className={`px-4 py-1.5 rounded-full font-display text-xs font-semibold transition-all flex items-center gap-2 cursor-pointer ${
              viewMode === "order"
                ? "text-white shadow-pos-sm"
                : "text-[#94A3B8] hover:text-white"
            }`}
            style={viewMode === "order" ? { background: "var(--tenant-primary)" } : undefined}
          >
            <span>📋</span> Mode Pesanan (<span className="font-mono-num">{orders.length}</span>)
          </button>
          <button
            onClick={() => setViewMode("menu")}
            className={`px-4 py-1.5 rounded-full font-display text-xs font-semibold transition-all flex items-center gap-2 cursor-pointer ${
              viewMode === "menu"
                ? "text-white shadow-pos-sm"
                : "text-[#94A3B8] hover:text-white"
            }`}
            style={viewMode === "menu" ? { background: "var(--tenant-primary)" } : undefined}
          >
            <span>🍳</span> Mode Menu Batch (<span className="font-mono-num">{menuGroups.length}</span>)
          </button>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-400 hidden sm:inline">Realtime</span>
          <div
            className="w-3 h-3 rounded-full animate-pulse bg-emerald-500"
            title="Realtime aktif"
          />
        </div>
      </header>

      {/* Main Content */}
      <div className="p-4 sm:p-6">

        {/* MODE 1: PER PESANAN (CARD PER ORDER) */}
        {viewMode === "order" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
            <AnimatePresence>
              {orders.map((order) => {
                const isMarking = undoQueueState[order.id] !== undefined;
                const totalItemCount = order.items?.length ?? 0;
                const completedItemCount =
                  order.items?.filter((it, idx) =>
                    completedItems.has(getItemKey(order.id, it, idx))
                  ).length ?? 0;

                return (
                  <motion.div
                    key={order.id}
                    layout
                    initial={{ opacity: 0, scale: 0.9 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.85, transition: { duration: 0.2 } }}
                    className="kitchen-card p-4 flex flex-col justify-between gap-3 rounded-[12px] border bg-slate-800/95 border-slate-700 shadow-lg"
                  >
                    <div className="space-y-3">
                      {/* Card Header */}
                      <div className="flex items-start justify-between border-b border-slate-700/80 pb-3">
                        <div>
                          <div className="flex items-center gap-2 flex-wrap">
                            <span
                              className="font-mono-num text-3xl font-bold leading-none"
                              style={{ color: "#38bdf8" }}
                            >
                              #{order.queue_number}
                            </span>
                            {(() => {
                              const { customerName } = parseCustomerNotes(order.customer_notes, order.customer_name);
                              return customerName ? (
                                <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/30">
                                  👤 {customerName}
                                </span>
                              ) : null;
                            })()}
                          </div>
                          {order.table_number && (
                            <p
                              className="font-mono-num mt-1.5 text-xs font-bold px-2.5 py-0.5 rounded-full w-fit border"
                              style={{
                                background: "rgba(59, 130, 246, 0.15)",
                                color: "#60a5fa",
                                borderColor: "rgba(59, 130, 246, 0.3)",
                              }}
                            >
                              🪑 Meja {order.table_number}
                            </p>
                          )}
                        </div>
                        <div className="flex flex-col items-end gap-1">
                          <span
                            className="text-xs px-2.5 py-0.5 rounded-full font-display font-semibold bg-[#DBEAFE] text-[#2563EB]"
                          >
                            {order.order_type === "dine_in" ? "Dine-in" : "Takeaway"}
                          </span>
                          <span className="font-mono-num text-[11px] text-slate-300 font-semibold">
                            {completedItemCount}/{totalItemCount} Selesai
                          </span>
                        </div>
                      </div>

                      {/* Items List with Checklist (Tema 2: 20px×20px, 6px radius) */}
                      <div className="space-y-2">
                        {order.items && order.items.length > 0 ? (
                          order.items.map((item, i) => {
                            const itemKey = getItemKey(order.id, item, i);
                            const isItemChecked = completedItems.has(itemKey);

                            return (
                              <div
                                key={i}
                                onClick={() => toggleItemComplete(order, itemKey)}
                                className={`p-2.5 rounded-[12px] border transition-all cursor-pointer flex items-start gap-2.5 ${
                                  isItemChecked
                                    ? "bg-emerald-950/40 border-emerald-700/50 text-slate-400"
                                    : "bg-slate-700/40 border-slate-600/60 text-slate-100 hover:bg-slate-700/70"
                                }`}
                              >
                                <input
                                  type="checkbox"
                                  checked={isItemChecked}
                                  onChange={() => {}} // handled by parent onClick
                                  className="mt-0.5 w-5 h-5 rounded-[6px] accent-[#16A34A] bg-slate-800 border-slate-500 cursor-pointer flex-shrink-0"
                                />
                                <div className="flex-1 min-w-0">
                                  <p
                                    className={`font-display font-semibold text-sm leading-snug ${
                                      isItemChecked ? "line-through text-emerald-400/80" : ""
                                    }`}
                                  >
                                    <span className="font-mono-num font-bold text-sky-400 mr-1.5">
                                      {item.quantity}×
                                    </span>
                                    {item.product_name_snapshot}
                                  </p>
                                  {item.selected_variants?.map((v, vi) => (
                                    <p key={vi} className="text-xs text-slate-400">
                                      ↳ {v.group}: {v.option}
                                    </p>
                                  ))}
                                  {item.notes && (
                                    <p
                                      className="text-xs mt-1 px-2 py-0.5 rounded-[6px] w-fit"
                                      style={{ background: "#451a03", color: "#fbbf24" }}
                                    >
                                      📝 {item.notes}
                                    </p>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        ) : (
                          <p className="text-xs text-slate-400">Memuat detail pesanan...</p>
                        )}
                      </div>

                      {/* Customer Notes */}
                      {(() => {
                        const { cleanNotes } = parseCustomerNotes(order.customer_notes);
                        return cleanNotes ? (
                          <p
                            className="text-xs px-2.5 py-1.5 rounded-[8px] border border-slate-600/60 bg-slate-900/70 text-amber-200"
                          >
                            🗒️ {cleanNotes}
                          </p>
                        ) : null;
                      })()}

                      <p className="font-mono-num text-[11px] text-slate-400">
                        Masuk:{" "}
                        {new Date(order.created_at).toLocaleTimeString("id-ID", {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </p>
                    </div>

                    {/* Action buttons */}
                    <div className="pt-2 border-t border-slate-700/80 space-y-2">
                      {isMarking ? (
                        <UndoButton onUndo={() => undoMark(order.id)} />
                      ) : (
                        <div className="flex gap-2">
                          <button
                            onClick={() => completeAllItemsInOrder(order)}
                            className="flex-1 h-[42px] px-4 rounded-full font-display font-bold text-xs bg-[#16A34A] hover:bg-[#15803D] text-white transition-all active:scale-95 flex items-center justify-center gap-1.5 shadow-md cursor-pointer"
                          >
                            <span>✅</span> Selesai Semua
                          </button>
                        </div>
                      )}
                    </div>
                  </motion.div>
                );
              })}
            </AnimatePresence>

            {orders.length === 0 && (
              <div className="col-span-full text-center py-20 text-slate-500">
                <p className="text-5xl mb-4">🍳</p>
                <p className="text-lg font-medium">Tidak ada pesanan aktif saat ini</p>
              </div>
            )}
          </div>
        )}

        {/* MODE 2: PER MENU (BATCH COOKING GROUPING) */}
        {viewMode === "menu" && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
            <AnimatePresence>
              {menuGroups.map((group) => {
                const isAllBatchDone = group.completedQuantity === group.totalQuantity;

                return (
                  <motion.div
                    key={group.productName}
                    layout
                    initial={{ opacity: 0, scale: 0.95 }}
                    animate={{ opacity: 1, scale: 1 }}
                    exit={{ opacity: 0, scale: 0.9 }}
                    className={`p-4 rounded-[12px] border flex flex-col justify-between gap-3 shadow-lg transition-all ${
                      isAllBatchDone
                        ? "bg-emerald-950/30 border-emerald-800/60"
                        : "bg-slate-800/95 border-slate-700"
                    }`}
                  >
                    <div className="space-y-3">
                      {/* Menu Header */}
                      <div className="flex items-start justify-between border-b border-slate-700/80 pb-3">
                        <div>
                          <h3 className="font-display font-bold text-lg text-white leading-tight">
                            {group.productName}
                          </h3>
                          <p className="text-xs text-slate-400 mt-0.5">
                            <span className="font-mono-num">{group.items.length}</span> pesanan membutuhkan menu ini
                          </p>
                        </div>
                        <div className="text-right">
                          <span className="font-mono-num text-2xl font-bold text-amber-400">
                            {group.totalQuantity}×
                          </span>
                          <p className="font-mono-num text-[10px] text-slate-400 font-semibold">
                            {group.completedQuantity}/{group.totalQuantity} Selesai
                          </p>
                        </div>
                      </div>

                      {/* List of orders ordering this menu item */}
                      <div className="space-y-2">
                        {group.items.map(({ order, item, itemKey, isCompleted }) => (
                          <div
                            key={itemKey}
                            onClick={() => toggleItemComplete(order, itemKey)}
                            className={`p-2.5 rounded-[12px] border transition-all cursor-pointer flex items-start gap-2.5 ${
                              isCompleted
                                ? "bg-emerald-950/50 border-emerald-700/60 text-slate-400"
                                : "bg-slate-700/40 border-slate-600 text-slate-100 hover:bg-slate-700/70"
                            }`}
                          >
                            <input
                              type="checkbox"
                              checked={isCompleted}
                              onChange={() => {}} // handled by parent onClick
                              className="mt-0.5 w-5 h-5 rounded-[6px] accent-[#16A34A] bg-slate-800 border-slate-500 cursor-pointer flex-shrink-0"
                            />
                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between gap-1">
                                <span className="font-mono-num font-bold text-sm text-sky-400">
                                  #{order.queue_number}
                                </span>
                                {order.table_number && (
                                  <span className="font-mono-num text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-500/20 text-blue-300 border border-blue-500/30">
                                    🪑 Meja {order.table_number}
                                  </span>
                                )}
                                <span className="font-mono-num text-xs font-bold text-white bg-slate-900/60 px-2 py-0.5 rounded-full ml-auto">
                                  {item.quantity}×
                                </span>
                              </div>

                              {item.selected_variants?.length > 0 && (
                                <div className="mt-1 space-y-0.5">
                                  {item.selected_variants.map((v, vi) => (
                                    <p key={vi} className="text-xs text-slate-400">
                                      ↳ {v.group}: {v.option}
                                    </p>
                                  ))}
                                </div>
                              )}

                              {item.notes && (
                                <p
                                  className="text-xs mt-1 px-2 py-0.5 rounded w-fit"
                                  style={{ background: "#451a03", color: "#fbbf24" }}
                                >
                                  📝 {item.notes}
                                </p>
                              )}
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>

                    {/* Action button for Batch Cooking */}
                    <div className="pt-2 border-t border-slate-700/80">
                      <button
                        onClick={() => completeBatchMenu(group.items)}
                        disabled={isAllBatchDone}
                        className={`w-full h-[42px] rounded-full font-display font-bold text-xs transition-all active:scale-95 flex items-center justify-center gap-1.5 ${
                          isAllBatchDone
                            ? "bg-[#DCFCE7] text-[#16A34A] cursor-default"
                            : "bg-[#D97706] hover:bg-amber-600 text-white shadow-md cursor-pointer"
                        }`}
                      >
                        {isAllBatchDone ? (
                          <>
                            <span>✅</span> Batch Menu Selesai Dimasak
                          </>
                        ) : (
                          <>
                            <span>🍳</span> Tandai Selesai Semua Batch ({group.totalQuantity}×)
                          </>
                        )}
                      </button>
                    </div>
                  </motion.div>
                );
              })}
            </AnimatePresence>

            {menuGroups.length === 0 && (
              <div className="col-span-full text-center py-20 text-slate-500">
                <p className="text-5xl mb-4">🍽️</p>
                <p className="text-lg font-medium">Tidak ada menu yang perlu dimasak</p>
              </div>
            )}
          </div>
        )}

      </div>
    </div>
  </TenantRoleGuard>
  );
}

function UndoButton({ onUndo }: { onUndo: () => void }) {
  const [remaining, setRemaining] = useState(5);

  useEffect(() => {
    if (remaining <= 0) return;
    const t = setInterval(() => setRemaining((r) => r - 1), 1000);
    return () => clearInterval(t);
  }, [remaining]);

  return (
    <div className="space-y-2">
      <div
        className="h-1.5 rounded-full overflow-hidden"
        style={{ background: "#334155" }}
      >
        <motion.div
          className="h-full rounded-full"
          style={{ background: "#22c55e" }}
          initial={{ width: "100%" }}
          animate={{ width: "0%" }}
          transition={{ duration: 5, ease: "linear" }}
        />
      </div>
      <button
        onClick={onUndo}
        className="w-full h-[38px] rounded-full font-display font-bold text-xs border bg-slate-700/60 border-slate-600 text-amber-300 hover:bg-slate-700 transition-colors cursor-pointer"
      >
        ↩️ Urungkan (<span className="font-mono-num">{remaining}s</span>)
      </button>
    </div>
  );
}

function shouldShowInKitchen(order: Order, tenant: Tenant | null): boolean {
  if (!tenant) return false;
  const bl = tenant.business_logic;
  if (bl.payment_timing === "prepaid") {
    return order.payment_status === "paid" || order.order_status === "cooking";
  }
  if (bl.require_cashier_verification) {
    return order.verification_status === "verified";
  }
  return order.order_status === "cooking";
}

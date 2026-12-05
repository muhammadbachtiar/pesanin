"use client";

import { useEffect, useState, useCallback, useMemo, useRef } from "react";
import { Table, Tag, DatePicker, Button, Tabs, Modal, Spin, Input, message } from "antd";
import dayjs, { Dayjs } from "dayjs";
import { getTenantBySlug } from "@/services/tenantService";
import { getOrdersForAnalytics, getOrderById, voidOrder, autoCancelStalePendingOrders } from "@/services/orderService";
import { getCurrentProfile } from "@/services/authService";
import { TenantRoleGuard } from "@/components/auth/TenantRoleGuard";
import { ExecutiveThemeProvider } from "@/components/ThemeProviders";
import type { Tenant, Order, Profile } from "@/types";

const { RangePicker } = DatePicker;

// ──────────── helpers ────────────
function startOf(d: Dayjs) {
  return d.startOf("day").toISOString();
}
function endOf(d: Dayjs) {
  return d.endOf("day").toISOString();
}
function fmt(n: number) {
  return "Rp " + n.toLocaleString("id-ID");
}

const ORDER_STATUS_COLOR: Record<string, string> = {
  pending: "orange", cooking: "blue", ready: "cyan",
  completed: "green", cancelled: "red",
};

// ──────────── Stat card (Tema 1 Executive) ────────────
function StatCard({
  label, value, sub, color = "#0F172A",
}: {
  label: string; value: string; sub?: string; color?: string;
}) {
  return (
    <div className="bg-white rounded-[8px] p-5 shadow-admin-sm border border-[#E2E8F0] flex flex-col gap-1">
      <p className="text-xs font-semibold text-[#64748B] uppercase tracking-wider">{label}</p>
      <p className="font-mono-num text-2xl font-bold leading-tight" style={{ color }}>{value}</p>
      {sub && <p className="text-xs text-[#64748B] mt-0.5">{sub}</p>}
    </div>
  );
}

// ──────────── Simple bar chart (no lib) ────────────
function MiniBarChart({ data }: { data: { label: string; value: number }[] }) {
  const max = Math.max(...data.map((d) => d.value), 1);
  return (
    <div className="flex items-end gap-1.5 h-32 w-full">
      {data.map((d, i) => (
        <div key={i} className="flex-1 flex flex-col items-center gap-1 min-w-0">
          <div
            className="w-full rounded-t-[4px] transition-all"
            style={{
              height: `${Math.max(4, (d.value / max) * 112)}px`,
              background: d.value > 0 ? "#0F172A" : "#E2E8F0",
            }}
            title={fmt(d.value)}
          />
          <span className="font-mono-num text-[9px] text-[#64748B] truncate w-full text-center">{d.label}</span>
        </div>
      ))}
    </div>
  );
}

// ──────────── Donut chart (no lib) ────────────
function DonutChart({ slices }: { slices: { label: string; value: number; color: string }[] }) {
  const total = slices.reduce((s, x) => s + x.value, 0);
  let cursor = 0;
  const r = 42, cx = 50, cy = 50;
  const circumference = 2 * Math.PI * r;

  const paths = slices.map((s) => {
    const pct = total ? s.value / total : 0;
    const dash = pct * circumference;
    const gap = circumference - dash;
    const offset = -cursor * circumference;
    cursor += pct;
    return { ...s, pct, dash, gap, offset };
  });

  return (
    <div className="flex items-center gap-5">
      <svg viewBox="0 0 100 100" className="w-28 h-28 flex-shrink-0 -rotate-90">
        {total === 0 ? (
          <circle cx={cx} cy={cy} r={r} fill="none" stroke="#e2e8f0" strokeWidth="12" />
        ) : (
          paths.map((p, i) => (
            <circle
              key={i}
              cx={cx} cy={cy} r={r}
              fill="none"
              stroke={p.color}
              strokeWidth="12"
              strokeDasharray={`${p.dash} ${p.gap}`}
              strokeDashoffset={p.offset}
            />
          ))
        )}
        <text x="50" y="50" textAnchor="middle" dominantBaseline="middle" className="rotate-90" style={{ fontSize: 14, fill: "#374151", fontWeight: 700, transform: "rotate(90deg)", transformOrigin: "50px 50px" }}>
          {total}
        </text>
      </svg>
      <div className="space-y-1.5">
        {slices.map((s, i) => (
          <div key={i} className="flex items-center gap-2 text-xs">
            <span className="w-2.5 h-2.5 rounded-full flex-shrink-0" style={{ background: s.color }} />
            <span className="text-gray-600">{s.label}</span>
            <span className="font-bold text-gray-800 ml-auto pl-3">{s.value}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

// ──────────── Page ────────────
export default function AnalyticsPage({ params }: { params: Promise<{ tenant_slug: string }> }) {
  const [tenant, setTenant] = useState<Tenant | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [orders, setOrders] = useState<Order[]>([]);
  const [loading, setLoading] = useState(false);
  const [range, setRange] = useState<[Dayjs, Dayjs]>([dayjs().subtract(6, "day"), dayjs()]);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Void modal state
  const [voidModal, setVoidModal] = useState<{ open: boolean; order: Order | null }>({ open: false, order: null });
  const [voidReason, setVoidReason] = useState("");
  const [voidLoading, setVoidLoading] = useState(false);
  const voidLockRef = useRef(false);

  useEffect(() => {
    async function init() {
      const { tenant_slug } = await params;
      const [t, p] = await Promise.all([getTenantBySlug(tenant_slug), getCurrentProfile()]);
      if (t) setTenant(t);
      if (p) setProfile(p);
    }
    init();
  }, [params]);

  const fetchData = useCallback(async () => {
    if (!tenant) return;
    setLoading(true);
    // Jalankan auto-cleanup pending kadaluarsa jika ada
    await autoCancelStalePendingOrders(tenant.id).catch(console.error);
    const data = await getOrdersForAnalytics(tenant.id, startOf(range[0]), endOf(range[1]));
    setOrders(data);
    setLoading(false);
  }, [tenant, range]);

  useEffect(() => {
    if (tenant) fetchData();
  }, [tenant, fetchData]);

  const openDetail = useCallback(async (order: Order) => {
    setSelectedOrder(order);
    setDetailLoading(true);
    const full = await getOrderById(order.id);
    if (full) setSelectedOrder(full);
    setDetailLoading(false);
  }, []);

  // ── KPIs ──
  const pendingOrders = useMemo(() => orders.filter((o) => o.order_status === "pending"), [orders]);
  const completed = useMemo(() => orders.filter((o) => o.order_status === "completed"), [orders]);
  const cancelled = useMemo(() => orders.filter((o) => o.order_status === "cancelled"), [orders]);
  const revenue = useMemo(() => completed.reduce((s, o) => s + (o.total_amount ?? 0), 0), [completed]);
  const avgOrder = completed.length ? Math.round(revenue / completed.length) : 0;

  const handleVoidSubmit = async () => {
    if (!voidModal.order || voidLoading || voidLockRef.current) return;
    const trimmedReason = voidReason.trim();
    if (!trimmedReason) {
      message.warning("Harap isi alasan pembatalan.");
      return;
    }
    voidLockRef.current = true;
    setVoidLoading(true);
    try {
      const ok = await voidOrder(voidModal.order.id, trimmedReason, profile?.id ?? null);
      if (ok) {
        message.success(`Pesanan #${voidModal.order.queue_number} berhasil dibatalkan.`);
        setVoidModal({ open: false, order: null });
        setVoidReason("");
        if (selectedOrder?.id === voidModal.order.id) {
          setSelectedOrder(null);
        }
        await fetchData();
      } else {
        message.error("Gagal membatalkan pesanan. Silakan coba lagi.");
      }
    } catch (err) {
      console.error("Error voiding order:", err);
      message.error("Terjadi kesalahan saat membatalkan pesanan.");
    } finally {
      voidLockRef.current = false;
      setVoidLoading(false);
    }
  };

  // ── Daily chart data ──
  const dailyData = useMemo(() => {
    const days: { label: string; value: number }[] = [];
    let cur = range[0].clone();
    while (cur.isBefore(range[1].add(1, "day"), "day")) {
      const label = cur.format("DD/MM");
      const value = completed
        .filter((o) => dayjs(o.created_at).isSame(cur, "day"))
        .reduce((s, o) => s + (o.total_amount ?? 0), 0);
      days.push({ label, value });
      cur = cur.add(1, "day");
    }
    return days;
  }, [completed, range]);

  // ── Order type breakdown ──
  const donutSlices = useMemo(() => [
    { label: "Dine-in", value: orders.filter((o) => o.order_type === "dine_in" && o.order_status === "completed").length, color: "#0F172A" },
    { label: "Takeaway", value: orders.filter((o) => o.order_type === "takeaway" && o.order_status === "completed").length, color: "#059669" },
    { label: "Dibatalkan", value: cancelled.length, color: "#EF4444" },
  ], [orders, cancelled]);

  const columns = [
    {
      title: "Waktu",
      width: 120,
      render: (_: unknown, r: Order) => (
        <span className="font-mono-num text-xs text-[#64748B]">{dayjs(r.created_at).format("DD/MM HH:mm")}</span>
      ),
    },
    {
      title: "Antrian",
      width: 80,
      render: (_: unknown, r: Order) => (
        <span className="font-mono-num font-bold text-sm text-[#0F172A]">#{r.queue_number}</span>
      ),
    },
    {
      title: "Tipe",
      width: 120,
      render: (_: unknown, r: Order) => (
        <div className="flex flex-col gap-0.5">
          <Tag className="chip-admin" color={r.order_type === "takeaway" ? "orange" : "teal"}>{r.order_type === "takeaway" ? "Takeaway" : "Dine-in"}</Tag>
          {r.table_number && <span className="font-mono-num text-xs text-[#64748B]">Meja {r.table_number}</span>}
        </div>
      ),
    },
    {
      title: "Status",
      width: 110,
      render: (_: unknown, r: Order) => (
        <Tag className="chip-admin" color={ORDER_STATUS_COLOR[r.order_status]}>{r.order_status.toUpperCase()}</Tag>
      ),
    },
    {
      title: "Total",
      width: 130,
      render: (_: unknown, r: Order) => (
        <span className={`font-mono-num font-semibold text-sm ${r.order_status === "cancelled" ? "text-[#94A3B8] line-through" : "text-[#0F172A]"}`}>
          {fmt(r.total_amount ?? 0)}
        </span>
      ),
    },
    {
      title: "Aksi",
      width: 140,
      render: (_: unknown, r: Order) => (
        <div className="flex items-center gap-1.5">
          <button
            onClick={() => openDetail(r)}
            className="text-xs font-semibold px-2.5 py-1 rounded-[6px] bg-[#F1F5F9] text-[#0F172A] hover:bg-[#E2E8F0] transition-colors cursor-pointer"
          >
            Detail
          </button>
          {r.order_status !== "cancelled" && (
            <button
              onClick={() => {
                setVoidModal({ open: true, order: r });
                setVoidReason("Dibatalkan oleh Owner dari riwayat analitik");
              }}
              className="text-xs font-semibold px-2.5 py-1 rounded-[6px] bg-red-50 text-[#EF4444] hover:bg-red-100 transition-colors cursor-pointer"
            >
              Void
            </button>
          )}
        </div>
      ),
    },
  ];

  if (!tenant) return <div className="p-8 text-[#64748B]">Loading...</div>;

  return (
    <TenantRoleGuard
      tenantSlug={tenant.slug}
      tenantId={tenant.id}
      isPosOnly={tenant.business_logic?.pos_only ?? false}
      allowedRoles={["OWNER", "SUPER_ADMIN"]}
    >
    <ExecutiveThemeProvider>
    <div className="min-h-screen bg-[#F8FAFC]">
      {/* Header (Tema 1 Executive Navy #0F172A) */}
      <header className="px-6 py-4 flex flex-wrap items-center justify-between gap-3 bg-[#0F172A] border-b border-[#1E293B]">
        <div className="flex items-center gap-3">
          <div
            className="w-9 h-9 rounded-[8px] flex items-center justify-center text-white font-headline font-bold text-sm border border-white/15"
            style={{ background: "var(--tenant-primary)" }}
          >
            {tenant.name.slice(0, 1).toUpperCase()}
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h1 className="font-headline text-white font-bold text-lg leading-none">{tenant.name}</h1>
              <span className="chip-admin bg-[#059669]/20 text-[#34D399] border border-[#059669]/40 px-2 py-0.5">Analytics</span>
            </div>
            <p className="text-[#94A3B8] text-xs mt-1">Analitik &amp; Riwayat Revenue (Khusus Owner)</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <a href={`/${tenant.slug}/admin`} className="text-white text-xs font-semibold bg-white/10 hover:bg-white/20 border border-white/10 px-3.5 py-2 rounded-[8px] transition-colors">
            ⚙️ Portal Admin
          </a>
          <a href={`/${tenant.slug}/cashier`} className="text-slate-300 text-xs font-semibold hover:text-white bg-white/5 hover:bg-white/15 border border-white/10 px-3.5 py-2 rounded-[8px] transition-colors">
            ← Kembali ke Kasir
          </a>
        </div>
      </header>

      <div className="max-w-7xl mx-auto p-4 md:p-6 space-y-5">

        {/* Date range filter */}
        <div className="bg-white rounded-[8px] px-4 py-3 shadow-admin-sm border border-[#E2E8F0] flex flex-wrap items-center gap-3">
          <span className="text-sm font-semibold text-[#64748B]">Rentang Tanggal:</span>
          <RangePicker
            value={range}
            onChange={(v) => { if (v && v[0] && v[1]) setRange([v[0], v[1]]); }}
            format="DD MMM YYYY"
            allowClear={false}
            presets={[
              { label: "Hari Ini", value: [dayjs(), dayjs()] },
              { label: "Kemarin", value: [dayjs().subtract(1, "day"), dayjs().subtract(1, "day")] },
              { label: "7 Hari", value: [dayjs().subtract(6, "day"), dayjs()] },
              { label: "30 Hari", value: [dayjs().subtract(29, "day"), dayjs()] },
              { label: "Bulan Ini", value: [dayjs().startOf("month"), dayjs()] },
            ]}
          />
          <Button
            type="primary"
            loading={loading}
            onClick={fetchData}
          >
            Tampilkan
          </Button>
          <span className="font-mono-num text-xs text-[#64748B] ml-auto">
            {orders.length} pesanan ditemukan
          </span>
        </div>

        {/* KPI cards */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <StatCard label="Total Revenue" value={fmt(revenue)} sub={`${completed.length} pesanan selesai`} color="#0F172A" />
          <StatCard label="Rata-rata Pesanan" value={fmt(avgOrder)} sub="dari pesanan selesai" color="#059669" />
          <StatCard label="Total Pesanan" value={String(orders.length)} sub={`${cancelled.length} dibatalkan`} color="#0EA5E9" />
          <StatCard
            label="Tingkat Penyelesaian"
            value={orders.length ? `${Math.round((completed.length / orders.length) * 100)}%` : "—"}
            sub="pesanan selesai vs total"
            color="#059669"
          />
        </div>

        {/* Charts row */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* bar chart */}
          <div className="md:col-span-2 bg-white rounded-[8px] p-5 shadow-admin-sm border border-[#E2E8F0]">
            <p className="font-headline text-sm font-bold text-[#0F172A] mb-4">Revenue Harian (Pesanan Selesai)</p>
            {dailyData.length <= 1 ? (
              <div className="h-32 flex items-center justify-center text-[#94A3B8] text-sm">Perluas rentang tanggal untuk melihat grafik</div>
            ) : (
              <MiniBarChart data={dailyData} />
            )}
          </div>
          {/* donut */}
          <div className="bg-white rounded-[8px] p-5 shadow-admin-sm border border-[#E2E8F0]">
            <p className="font-headline text-sm font-bold text-[#0F172A] mb-4">Komposisi Pesanan</p>
            <DonutChart slices={donutSlices} />
          </div>
        </div>

        {/* Order table */}
        <div className="bg-white rounded-[8px] shadow-admin-sm border border-[#E2E8F0] overflow-hidden">
          <div className="px-5 py-3.5 border-b border-[#E2E8F0] bg-[#F8FAFC]">
            <p className="font-headline text-sm font-bold text-[#0F172A]">Riwayat Pesanan</p>
          </div>
          <Tabs
            className="px-4"
            size="small"
            items={[
              {
                key: "all",
                label: `Semua (${orders.length})`,
                children: <Table dataSource={orders} columns={columns} rowKey="id" size="small" scroll={{ x: 600 }} pagination={{ pageSize: 20 }} />,
              },
              {
                key: "pending",
                label: `Menunggu / Pending (${pendingOrders.length})`,
                children: <Table dataSource={pendingOrders} columns={columns} rowKey="id" size="small" scroll={{ x: 600 }} pagination={{ pageSize: 20 }} />,
              },
              {
                key: "completed",
                label: `Selesai (${completed.length})`,
                children: <Table dataSource={completed} columns={columns} rowKey="id" size="small" scroll={{ x: 600 }} pagination={{ pageSize: 20 }} />,
              },
              {
                key: "cancelled",
                label: `Dibatalkan / Void (${cancelled.length})`,
                children: <Table dataSource={cancelled} columns={columns} rowKey="id" size="small" scroll={{ x: 600 }} pagination={{ pageSize: 20 }} />,
              },
            ]}
          />
        </div>

      </div>

      {/* ── Order Detail Modal ── */}
      <Modal
        open={!!selectedOrder}
        onCancel={() => setSelectedOrder(null)}
        footer={null}
        title={selectedOrder ? `Detail Pesanan #${selectedOrder.queue_number}` : ""}
        width={520}
      >
        {detailLoading ? (
          <div className="flex justify-center py-8"><Spin size="large" /></div>
        ) : selectedOrder ? (
          <div className="space-y-4">
            {/* Meta row */}
            <div className="flex flex-wrap gap-2 items-center">
              <Tag className="chip-admin" color={ORDER_STATUS_COLOR[selectedOrder.order_status]}>{selectedOrder.order_status.toUpperCase()}</Tag>
              <Tag className="chip-admin" color={selectedOrder.order_type === "takeaway" ? "orange" : "teal"}>{selectedOrder.order_type === "takeaway" ? "Takeaway" : "Dine-in"}</Tag>
              {selectedOrder.table_number && <Tag className="chip-admin font-mono-num">Meja {selectedOrder.table_number}</Tag>}
              <span className="font-mono-num text-xs text-[#64748B] ml-auto">{dayjs(selectedOrder.created_at).format("DD MMM YYYY, HH:mm")}</span>
            </div>

            {/* Items */}
            <div className="rounded-[8px] border border-[#E2E8F0] divide-y divide-[#E2E8F0] overflow-hidden">
              {selectedOrder.items && selectedOrder.items.length > 0 ? selectedOrder.items.map((item, i) => (
                <div key={i} className="px-4 py-3">
                  <div className="flex justify-between items-start">
                    <div>
                      <p className="font-semibold text-sm text-[#0F172A]">{item.product_name_snapshot}</p>
                      {item.selected_variants?.map((v, vi) => (
                        <p key={vi} className="text-xs text-[#64748B]">↳ {v.group}: {v.option}</p>
                      ))}
                      {item.notes && (
                        <p className="text-xs text-amber-700 mt-0.5">📝 {item.notes}</p>
                      )}
                    </div>
                    <div className="text-right flex-shrink-0 ml-4">
                      <p className="font-mono-num text-xs text-[#64748B]">×{item.quantity}</p>
                      <p className="font-mono-num text-sm font-bold text-[#0F172A]">
                        {fmt(item.unit_price * item.quantity)}
                      </p>
                    </div>
                  </div>
                </div>
              )) : (
                <p className="px-4 py-3 text-sm text-[#64748B]">Tidak ada detail item tersedia</p>
              )}
            </div>

            {/* Totals */}
            <div className="bg-[#F8FAFC] border border-[#E2E8F0] rounded-[8px] p-4 space-y-1.5 text-sm">
              <div className="flex justify-between text-[#64748B]">
                <span>Subtotal</span><span className="font-mono-num">{fmt(selectedOrder.subtotal ?? 0)}</span>
              </div>
              {(selectedOrder.tax_amount ?? 0) > 0 && (
                <div className="flex justify-between text-[#64748B]">
                  <span>Pajak</span><span className="font-mono-num">{fmt(selectedOrder.tax_amount ?? 0)}</span>
                </div>
              )}
              {(selectedOrder.service_charge_amount ?? 0) > 0 && (
                <div className="flex justify-between text-[#64748B]">
                  <span>Service Charge</span><span className="font-mono-num">{fmt(selectedOrder.service_charge_amount ?? 0)}</span>
                </div>
              )}
              {(selectedOrder.takeaway_fee_amount ?? 0) > 0 && (
                <div className="flex justify-between text-[#64748B]">
                  <span>Takeaway Fee</span><span className="font-mono-num">{fmt(selectedOrder.takeaway_fee_amount ?? 0)}</span>
                </div>
              )}
              <div className="flex justify-between font-bold text-base pt-2 border-t border-[#E2E8F0] text-[#0F172A]">
                <span>Total</span>
                <span className="font-mono-num text-[#059669]">{fmt(selectedOrder.total_amount ?? 0)}</span>
              </div>
            </div>

            {selectedOrder.customer_notes && (
              <div className="bg-purple-50 rounded-xl px-4 py-3 text-sm text-purple-700">
                🗒️ {selectedOrder.customer_notes}
              </div>
            )}

            {/* Void button inside modal */}
            {selectedOrder.order_status !== "cancelled" && (
              <div className="pt-2 border-t flex justify-end">
                <Button
                  danger
                  onClick={() => {
                    setVoidModal({ open: true, order: selectedOrder });
                    setVoidReason("Dibatalkan oleh Owner dari detail riwayat analitik");
                  }}
                >
                  Batalkan Pesanan (Void)
                </Button>
              </div>
            )}
          </div>
        ) : null}
      </Modal>

      {/* ── Void / Cancel Confirmation Modal ── */}
      <Modal
        open={voidModal.open}
        title="Konfirmasi Batalkan Pesanan (Void)"
        onCancel={() => {
          if (!voidLoading) setVoidModal({ open: false, order: null });
        }}
        onOk={handleVoidSubmit}
        confirmLoading={voidLoading}
        okText="Ya, Batalkan Pesanan"
        okButtonProps={{ danger: true }}
        cancelText="Tutup"
      >
        <div className="space-y-3 py-2">
          <p className="text-sm text-gray-600">
            Pesanan <span className="font-bold">#{voidModal.order?.queue_number}</span> (Total: <span className="font-semibold text-gray-800">{fmt(voidModal.order?.total_amount ?? 0)}</span>) akan dibatalkan secara permanen. Stok produk akan dikembalikan secara otomatis.
          </p>
          <div>
            <label className="text-xs font-semibold text-gray-500 mb-1 block">Alasan Pembatalan:</label>
            <Input.TextArea
              rows={3}
              placeholder="Masukkan alasan pembatalan (wajib)..."
              value={voidReason}
              onChange={(e) => setVoidReason(e.target.value)}
            />
          </div>
        </div>
      </Modal>
    </div>
    </ExecutiveThemeProvider>
    </TenantRoleGuard>
  );
}

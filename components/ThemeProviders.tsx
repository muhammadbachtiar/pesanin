"use client";

import React from "react";
import { ConfigProvider } from "antd";

interface ExecutiveThemeProviderProps {
  children: React.ReactNode;
  className?: string;
}

/**
 * Tema 1 — Executive Back-Office Provider
 * Applies formal Verdana-inspired Navy (#0F172A), Slate (#64748B),
 * Sage Emerald (#059669), 8px geometry, and crisp corporate typography.
 */
export function ExecutiveThemeProvider({
  children,
  className = "",
}: ExecutiveThemeProviderProps) {
  return (
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: "#0F172A",
          colorSuccess: "#059669",
          colorWarning: "#EAB308",
          colorError: "#EF4444",
          colorInfo: "#0EA5E9",
          colorBgLayout: "#F8FAFC",
          colorBgContainer: "#FFFFFF",
          colorBorder: "#E2E8F0",
          colorBorderSecondary: "#E2E8F0",
          colorText: "#0F172A",
          colorTextSecondary: "#64748B",
          borderRadius: 8,
          borderRadiusLG: 12,
          borderRadiusSM: 4,
          controlHeight: 42,
          controlHeightSM: 32,
          controlHeightLG: 48,
          fontFamily: "var(--font-dm-sans), system-ui, -apple-system, sans-serif",
          fontFamilyCode: "var(--font-fira-code), ui-monospace, monospace",
        },
        components: {
          Button: {
            borderRadius: 8,
            borderRadiusSM: 6,
            borderRadiusLG: 8,
            primaryShadow: "none",
            fontWeight: 600,
          },
          Input: {
            borderRadius: 8,
            activeBorderColor: "#0F172A",
            hoverBorderColor: "#64748B",
            activeShadow: "0 0 0 2px rgba(15, 23, 42, 0.08)",
          },
          InputNumber: {
            borderRadius: 8,
            activeBorderColor: "#0F172A",
            hoverBorderColor: "#64748B",
          },
          Select: {
            borderRadius: 8,
            activeBorderColor: "#0F172A",
            hoverBorderColor: "#64748B",
          },
          Card: {
            borderRadiusLG: 8,
          },
          Modal: {
            borderRadiusLG: 12,
          },
          Table: {
            headerBg: "#F8FAFC",
            headerColor: "#64748B",
            borderColor: "#E2E8F0",
            rowHoverBg: "#F8FAFC",
          },
          Tag: {
            borderRadiusSM: 4,
          },
          Tabs: {
            inkBarColor: "#0F172A",
            itemSelectedColor: "#0F172A",
            itemHoverColor: "#0F172A",
          },
        },
      }}
    >
      <div className={`theme-admin ${className}`}>{children}</div>
    </ConfigProvider>
  );
}

interface PosThemeProviderProps {
  children: React.ReactNode;
  primaryColor?: string;
  className?: string;
}

/**
 * Tema 2 — Fintech Checkout & Quick-Service POS Provider
 * Combines tenant brand primary hex for outlet controls with Fintech Emerald (#16A34A),
 * pill action buttons, 12px tactile surfaces, and 16px rounded sheets/modals.
 */
export function PosThemeProvider({
  children,
  primaryColor,
  className = "",
}: PosThemeProviderProps) {
  const safeHex =
    primaryColor && /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(primaryColor)
      ? primaryColor
      : "#16A34A";

  return (
    <ConfigProvider
      theme={{
        token: {
          colorPrimary: safeHex,
          colorSuccess: "#16A34A",
          colorWarning: "#D97706",
          colorError: "#EF4444",
          colorInfo: "#2563EB",
          colorBgLayout: "#F8FAFC",
          colorBgContainer: "#FFFFFF",
          colorBorder: "#E2E8F0",
          colorText: "#0F172A",
          colorTextSecondary: "#64748B",
          borderRadius: 12,
          borderRadiusLG: 16,
          borderRadiusSM: 6,
          controlHeight: 42,
          controlHeightSM: 32,
          controlHeightLG: 48,
          fontFamily: "var(--font-dm-sans), system-ui, -apple-system, sans-serif",
          fontFamilyCode: "var(--font-fira-code), ui-monospace, monospace",
        },
        components: {
          Button: {
            borderRadius: 9999,
            borderRadiusSM: 9999,
            borderRadiusLG: 9999,
            fontWeight: 600,
          },
          Input: {
            borderRadius: 12,
          },
          InputNumber: {
            borderRadius: 12,
          },
          Select: {
            borderRadius: 12,
          },
          Modal: {
            borderRadiusLG: 16,
          },
          Drawer: {
            borderRadiusLG: 16,
          },
          Tag: {
            borderRadiusSM: 9999,
          },
          Table: {
            headerBg: "#F8FAFC",
            headerColor: "#64748B",
            borderColor: "#F1F5F9",
          },
          Tabs: {
            inkBarColor: safeHex,
            itemSelectedColor: safeHex,
            itemHoverColor: safeHex,
          },
        },
      }}
    >
      <div className={`theme-pos ${className}`}>{children}</div>
    </ConfigProvider>
  );
}

import React from "react";
import { render, screen, within } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { get } from "../lib/api";
import Finance from "./Finance";

vi.mock("../lib/api", () => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock("recharts", () => {
  const Empty = () => null;
  return {
    Bar: Empty,
    BarChart: Empty,
    Cell: Empty,
    CartesianGrid: Empty,
    Line: Empty,
    LineChart: Empty,
    Pie: Empty,
    PieChart: Empty,
    ResponsiveContainer: Empty,
    Tooltip: Empty,
    XAxis: Empty,
    YAxis: Empty,
  };
});

test.each([
  ["PARTIAL", "Kısmi mutabakat"],
  ["UNKNOWN", "Bilinmiyor"],
])(
  "realized %s remains separate from estimated contribution and existing income",
  async (status, label) => {
    get.mockResolvedValue({
      data: {
        period: "2026-12",
        summary: {
          sales_source: "SETTLEMENT",
          sales_revenue: 870,
          commission: 83,
          packaging: 33,
          product_cost: 445,
          settlement_gross_sales: 900,
          settlement_returns: -30,
          settlement_discounts: 0,
          profit_after_packaging: 99999,
        },
        coverage: { status: "PARTIAL", profitability_complete: false },
        transactions: [],
        charts: { daily: [], hourly: [], cities: [] },
        products: [],
        insights: [],
        methodology: {},
        shipping: { items: [], order_count: 0 },
        contribution: {
          operational_estimate: {
            order_count: 2,
            detail_order_count: 5,
            contribution_before_packaging: 445,
          },
          settlement_observed: { order_count: 3 },
          order_matching: { order_count: 2 },
          realized: {
            status,
            contribution: null,
            fully_reconciled_order_count: 0,
          },
        },
      },
    });
    render(<Finance notify={() => {}} />);
    const realized = await screen.findByText("Gerçekleşmiş katkı kârı");
    expect(within(realized.parentElement).getByText(label)).toBeInTheDocument();
    const estimated = screen.getByText("Tahmini katkı (ambalaj öncesi)");
    expect(
      within(estimated.parentElement).getByText(/445,00/),
    ).toBeInTheDocument();
    const sales = screen.getByText("Net satış");
    expect(within(sales.parentElement).getByText(/870,00/)).toBeInTheDocument();
    expect(screen.getByText(/Tahmine dahil 2\/5/)).toBeInTheDocument();
    expect(screen.queryByText(/99\.999,00/)).toBeNull();
  },
);

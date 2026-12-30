import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { get, post } from "../lib/api";
import Products, { CostBreakdown, fetchAllProducts } from "./Products";

vi.mock("../lib/api", () => ({
  get: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
}));

describe("Ürün CSV dışa aktarımı", () => {
  test("API istenen limiti küçültse bile bütün sayfaları toplar", async () => {
    const fetchPage = vi.fn(async (path) => {
      const query = new URL(path, "https://panel.test").searchParams;
      const page = Number(query.get("page"));
      const start = (page - 1) * 200;
      return {
        items: Array.from(
          { length: Math.min(200, 450 - start) },
          (_, index) => ({ barcode: String(start + index + 1) }),
        ),
        total: 450,
        page,
        limit: 200,
      };
    });

    const items = await fetchAllProducts(
      { search: "Menekşe", page: 1, limit: 50 },
      fetchPage,
    );

    expect(items).toHaveLength(450);
    expect(fetchPage).toHaveBeenCalledTimes(3);
    expect(fetchPage.mock.calls[1][0]).toContain("page=2");
    expect(fetchPage.mock.calls[2][0]).toContain("page=3");
    expect(fetchPage.mock.calls[2][0]).toContain("search=Menek%C5%9Fe");
  });
});

describe("Products maliyet yönetimi", () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    get.mockResolvedValue({
      data: {
        costItem: { id: 1, item_name: "Maliyet", unit_cost: 219 },
        mappings: [],
        supplierOffers: [],
        hardDeleteEligibility: { eligible: false },
      },
    });
  });

  const baseBreakdownData = {
    product: {
      barcode: "ABC",
      my_price: 897,
      calculated_product_cost: 219,
      calculated_shipping_cost: 98.34,
      packaging_cost: 15,
      packaging_profile_name: "Eski desi kuralı",
      service_fee: 13.19,
      target_profit: 40,
      commission_rate: 19,
      min_price: 475.96,
      calculated_net_profit: 381.04,
    },
    mappings: [
      {
        id: 3,
        cost_item_id: 1,
        item_name: "Maliyet",
        cost_item_code: "COST",
        unit_cost: 219,
        quantity: 1,
        line_cost: 219,
      },
    ],
  };

  test("product drawer maliyet dökümünde efektif komisyon satırını gösterir", () => {
    render(
      <CostBreakdown
        marketplace="TRENDYOL"
        notify={vi.fn()}
        onChanged={vi.fn()}
        data={baseBreakdownData}
      />,
    );

    expect(screen.getByText("Komisyon (%19)")).toBeVisible();
    expect(screen.getByText("₺170,43")).toBeVisible();
    expect(screen.getByText(/İlk güvenli fiyat ₺475,96/)).toBeVisible();
    expect(baseBreakdownData.product.calculated_net_profit).toBe(381.04);
  });

  test("Tablo 2 üst sınırı aşılınca taban üstünde bile katkı açığını gösterir", () => {
    render(
      <CostBreakdown
        marketplace="TRENDYOL"
        notify={vi.fn()}
        onChanged={vi.fn()}
        data={{
          ...baseBreakdownData,
          product: {
            ...baseBreakdownData.product,
            my_price: 350,
            min_price: 348.78,
            target_profit: 50,
            calculated_net_profit: 25.5,
            calculated_shipping_cost: 120,
            calculated_product_cost: 120,
            commission_rate: 17,
            packaging_cost: 15,
            service_fee: 10,
          },
        }}
      />,
    );
    expect(
      screen.getByText(/Mevcut fiyatta hedef katkı sağlanmıyor/),
    ).toBeVisible();
    expect(screen.getByText(/İlk güvenli fiyat ₺348,78/)).toBeVisible();
  });

  test("product drawer komisyon oranını hard-code etmez", () => {
    render(
      <CostBreakdown
        marketplace="TRENDYOL"
        notify={vi.fn()}
        onChanged={vi.fn()}
        data={{
          ...baseBreakdownData,
          product: {
            ...baseBreakdownData.product,
            my_price: 1000,
            commission_rate: 16.5,
            calculated_net_profit: 624.47,
          },
        }}
      />,
    );

    expect(screen.getByText("Komisyon (%16,5)")).toBeVisible();
    expect(screen.getByText("₺165,00")).toBeVisible();
    expect(screen.queryByText("Komisyon (%19)")).not.toBeInTheDocument();
  });

  test.each(["TRENDYOL", "HEPSIBURADA"])(
    "%s product drawer shared CostSelector kullanır",
    async (marketplace) => {
      get.mockImplementation(async (path) => {
        if (path.includes("/context"))
          return {
            data: {
              costItem: { id: 1, item_name: "Maliyet", unit_cost: 50 },
              mappings: [],
              supplierOffers: [],
              hardDeleteEligibility: { eligible: false },
            },
          };
        return { data: { items: [], total: 0, page: 1, limit: 20 } };
      });
      render(
        <CostBreakdown
          marketplace={marketplace}
          notify={vi.fn()}
          onChanged={vi.fn()}
          data={{
            product: {
              barcode: "ABC",
              calculated_product_cost: 50,
              calculated_shipping_cost: 20,
              packaging_cost: 2,
              service_fee: 5,
              target_profit: 40,
              commission_rate: 20,
              min_price: 146,
            },
            mappings: [
              {
                id: 3,
                cost_item_id: 1,
                item_name: "Maliyet",
                cost_item_code: "COST",
                unit_cost: 50,
                quantity: 1,
                line_cost: 50,
              },
            ],
          }}
        />,
      );
      expect(await screen.findByTestId("shared-cost-selector")).toBeVisible();
    },
  );

  test("Products satırından drawer açılır; kullanıcı ikinci bileşen ekleyip mevcut bileşeni kaldırmayı önizler", async () => {
    const product = {
      ...baseBreakdownData.product,
      marketplace: "TRENDYOL",
      barcode: "MIXED-219",
      product_name: "Penne Fusilli Paket",
      brand: "Harras",
      category_name: "Makarna",
      data_status: "COMPLETE",
    };
    const mappings = [
      {
        id: 31,
        cost_item_id: 1,
        item_name: "Penne 240 g",
        cost_item_code: "PENNE",
        unit_cost: 75,
        unit_desi: 0.3,
        quantity: 2,
        line_cost: 150,
        line_desi: 0.6,
      },
      {
        id: 32,
        cost_item_id: 2,
        item_name: "Fusilli 240 g",
        cost_item_code: "FUSILLI",
        unit_cost: 69,
        unit_desi: 0.4,
        quantity: 1,
        line_cost: 69,
        line_desi: 0.4,
      },
    ];
    get.mockImplementation(async (path) => {
      if (path.startsWith("/api/products?"))
        return { items: [product], total: 1, page: 1, limit: 50 };
      if (path.includes("/cost-breakdown"))
        return { revision: "mix-r1", data: { product, mappings } };
      if (path.includes("/api/products/MIXED-219?"))
        return {
          revision: "mix-r1",
          data: { ...product, barcode: "MIXED-219", settings: {} },
        };
      if (path.includes("/context"))
        return {
          data: {
            costItem: { id: 1, item_name: "Penne 240 g", unit_cost: 75 },
            mappings: [],
            supplierOffers: [],
            hardDeleteEligibility: { eligible: false },
          },
        };
      return {
        data: {
          items: [
            {
              id: 91,
              product_name: "Macaroni 240 g",
              current_price: 80,
              supplier_code: "FILE_MARKET",
              offer_type: "LIVE",
              availability: "AVAILABLE",
              selection_state: "LINKED",
              canonical_cost_item_id: 3,
              canonical_item_code: "MACARONI",
              linked_cost_item_name: "Macaroni 240 g",
              linked_unit_cost: 80,
              linked_unit_desi: 0.2,
            },
          ],
          total: 1,
          page: 1,
          limit: 20,
        },
      };
    });
    post.mockImplementation(async (_path, body) => ({
      data: {
        operationType: body.operationType,
        payload: body.payload,
        previewFingerprint: `${body.operationType}-drawer-preview`,
        warnings: [],
        impact: {
          mappingCount: 1,
          byMarketplace: { TRENDYOL: 1, HEPSIBURADA: 0 },
        },
      },
    }));

    render(<Products marketplace="TRENDYOL" notify={vi.fn()} />);
    await userEvent.click(await screen.findByText("Penne Fusilli Paket"));
    expect(await screen.findByText("Maliyet bileşenleri")).toBeVisible();
    expect(screen.getByText("Toplam ürün maliyeti: ₺219,00")).toBeVisible();

    const fusilliCard = screen
      .getByLabelText("Fusilli 240 g adedi")
      .closest("article");
    await userEvent.click(fusilliCard.querySelector("button.btn-danger"));
    expect(post).not.toHaveBeenCalled();
    expect(
      screen.queryByLabelText("Fusilli 240 g adedi"),
    ).not.toBeInTheDocument();

    await userEvent.click(
      screen.getAllByRole("button", {
        name: "+ Bir fiziki ürün daha bağla",
      })[0],
    );
    await userEvent.click(await screen.findByRole("button", { name: "Seç" }));
    await userEvent.click(screen.getByRole("button", { name: "Taslağa ekle" }));
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Macaroni 240 g adedi")).toBeVisible();
    await userEvent.click(
      screen.getByRole("button", { name: "Recipe değişikliklerini önizle" }),
    );
    expect(post).toHaveBeenCalledWith("/api/cost-integrity/preview", {
      operationType: "REPLACE_PRODUCT_COST_RECIPE",
      payload: {
        marketplace: "TRENDYOL",
        barcode: "MIXED-219",
        components: [
          { costItemId: 1, quantity: 2 },
          { costItemId: 3, quantity: 1 },
        ],
      },
    });
  });
});

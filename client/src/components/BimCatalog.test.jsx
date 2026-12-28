import React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, test, vi } from "vitest";
import { AtomicCostRecipeEditor } from "./CostManagement";
import { get, post } from "../lib/api";
vi.mock("../lib/api", () => ({ get: vi.fn(), post: vi.fn() }));
test("Yeni BİM teklifi barkoddan bulunur ve yalnız yerel taslakta seçilir", async () => {
  const offer = {
    id: 500001,
    supplier_code: "BIM",
    source_key: "bim-yemeksepeti:catalog-id",
    current_price: "170.00",
    product_name: "Örnek Bisküvi 5'li 1 kg",
    estimated_unit_desi: "1.0000",
    availability: "AVAILABLE",
    raw_data: { barcode: "8690526041018" },
    has_supplier_relation: false,
    selection_state: "UNLINKED_ELIGIBLE",
    canonical_cost_item_id: null,
    offer_type: "LIVE",
  };
  get.mockImplementation(async (path) => {
    const url = new URL(path, "http://localhost");
    const ok =
      url.pathname === "/api/supplier-price-pools/BIM/items" &&
      url.searchParams.get("view") === "selector" &&
      url.searchParams.get("search") === offer.raw_data.barcode;
    return {
      data: { items: ok ? [offer] : [], total: ok ? 1 : 0, page: 1, limit: 20 },
    };
  });
  render(
    <AtomicCostRecipeEditor
      marketplace="TRENDYOL"
      barcode="LOCAL"
      mappings={[]}
      product={{ barcode: "LOCAL" }}
      notify={vi.fn()}
    />,
  );
  const user = userEvent.setup();
  await user.selectOptions(screen.getByLabelText("Tedarikçi"), "BIM");
  await user.type(
    screen.getByPlaceholderText("Ürün, barkod veya supplier kodu ara"),
    offer.raw_data.barcode,
  );
  const button = await screen.findByRole("button", {
    name: "Yeni maliyet kalemi oluştur ve seç",
  });
  expect(button).toBeEnabled();
  await user.click(button);
  expect(screen.getByLabelText("Maliyet kalemi adı")).toHaveValue(
    offer.product_name,
  );
  expect(screen.getByRole("button", { name: "Taslağa ekle" })).toBeEnabled();
  expect(post).not.toHaveBeenCalled();
});

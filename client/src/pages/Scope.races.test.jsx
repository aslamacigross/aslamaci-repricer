// Race regressions. The mock deliberately ignores abort like an already queued cache reply.
import React from "react";
import {
  act,
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, afterEach, test, expect, vi } from "vitest";
import { get, patch, post } from "../lib/api";
import Operations from "./Operations";
import Products from "./Products";
vi.mock("../lib/api", () => ({
  get: vi.fn(),
  patch: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
}));
const TY = "TRENDYOL",
  HB = "HEPSIBURADA",
  notify = vi.fn();
const renderView = (Page, m = TY, mode = "buybox") => (
  <Page mode={mode} marketplace={m} notify={notify} setDryRun={vi.fn()} />
);
const item = (barcode, marketplace = TY) => ({
  id: barcode === "A" ? 1 : 2,
  marketplace,
  barcode,
  product_name: marketplace + "-" + barcode,
  category_name: "Test",
  rank: 1,
  my_price: barcode === "A" ? 501 : 502,
  min_price: 400,
  settings: { mode: "MONITOR" },
});
const list = (...items) => ({ items, total: items.length, limit: 50, page: 1 });
const defer = () => {
  let resolve;
  const promise = new Promise((r) => (resolve = r));
  return { resolve, promise };
};
const loadNow = async (d, obj) => {
  await act(async () => {
    d.resolve(obj);
    await d.promise;
  });
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("unexpected network");
    }),
  );
  patch.mockResolvedValue({});
  post.mockResolvedValue({ data: { total: 0, items: [], sample: [] } });
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
for (const Page of [Products, Operations])
  test(
    (Page === Products ? "products" : "buybox") +
      " simultaneous switching • late data",
    async () => {
      const late = defer();
      get.mockImplementation((url) =>
        url.includes(TY) ? late.promise : Promise.resolve(list(item("B", HB))),
      );
      const panel = render(renderView(Page));
      await waitFor(() => expect(get).toHaveBeenCalled());
      panel.rerender(renderView(Page, HB));
      await screen.findByText(HB + "-B");
      await loadNow(late, list(item("A")));
      const leaked = !!screen.queryByText(TY + "-A");

      expect(leaked).toBe(false);
    },
  );
for (const Page of [Products, Operations])
  for (const market of [TY, HB])
    test(
      (Page === Products ? "products " : "buybox ") +
        market +
        " • unknown profit stays distinct from a genuine zero",
      async () => {
        const good = {
          ...item("A", market),
          data_complete: true,
          data_status: "COMPLETE",
          calculated_net_profit: "0.00",
        };
        const bad = {
          ...item("B", market),
          data_complete: false,
          data_status: "SUPPLIER_COST_UNKNOWN",
          calculated_net_profit: "522.97",
          min_price: null,
        };
        const invalidPrice = {
          ...good,
          id: 3,
          barcode: "C",
          product_name: market + "-C",
          my_price: 0,
          calculated_net_profit: 900,
        };
        const missingValue = {
          ...good,
          id: 4,
          barcode: "D",
          product_name: market + "-D",
          calculated_net_profit: null,
        };
        get.mockResolvedValue(list(good, bad, invalidPrice, missingValue));
        render(renderView(Page, market));
        const profit = (row) => {
          const cells = row.closest("tr").querySelectorAll("td");
          const index = [
            ...row.closest("table").querySelectorAll("thead th"),
          ].findIndex((c) => c.textContent.includes("Net kâr"));
          expect(index).toBeGreaterThan(-1);
          return cells[index].textContent;
        };
        expect(profit(await screen.findByText(market + "-A"))).toBe("₺0,00");
        for (const key of ["B", "C", "D"])
          expect(profit(await screen.findByText(market + "-" + key))).toBe(
            "Bilinmiyor",
          );
      },
    );
test("bulk selection is forgotten across markets, including disjoint results", async () => {
  get.mockImplementation(async (url) =>
    url.includes(TY) ? list(item("A")) : list(item("B", HB)),
  );
  const panel = render(renderView(Products));
  fireEvent.click(await screen.findByLabelText("Satırı seç"));
  panel.rerender(renderView(Products, HB));
  await screen.findByText(HB + "-B");
  expect(screen.getByLabelText("Satırı seç")).not.toBeChecked();
  fireEvent.click(screen.getByText("Toplu ayar"));
  fireEvent.click(await screen.findByText("Önizle"));
  const call = post.mock.calls.find(([k]) =>
    k.includes("/bulk-settings/preview"),
  );
  expect(call[1].barcodes).toBeUndefined();
  expect(call[1].marketplace).toEqual(HB);
});
test("bulk selection cleared for a shared code under a different market", async () => {
  get.mockImplementation(async (url) =>
    url.includes(TY) ? list(item("A")) : list(item("A", HB)),
  );
  const panel = render(renderView(Products));
  fireEvent.click(await screen.findByLabelText("Satırı seç"));
  panel.rerender(renderView(Products, HB));
  await screen.findByText(HB + "-A");
  expect(screen.getByLabelText("Satırı seç")).not.toBeChecked();
});
test("late A details after closing and opening B", async () => {
  const late = defer();
  get.mockImplementation((url) => {
    if (url.includes("/api/products?"))
      return Promise.resolve(list(item("A"), item("B")));
    if (url === "/api/jobs" || url === "/api/repricer/settings")
      return Promise.resolve({ items: [], data: {} });
    const b = url.includes("/A") ? "A" : "B",
      p = item(b);
    if (url.includes("cost-breakdown"))
      return Promise.resolve({
        revision: b,
        data: { product: p, mappings: [] },
      });
    if (b === "A") return late.promise;
    return Promise.resolve({ revision: b, data: p });
  });
  render(renderView(Products));
  fireEvent.click(await screen.findByText(TY + "-A"));
  fireEvent.click(await screen.findByTitle("Kapat"));
  fireEvent.click(await screen.findByText(TY + "-B"));
  const drawer = within(document.querySelector("aside.drawer"));
  await drawer.findByText("Repricer");
  expect(drawer.getByRole("heading", { level: 2 })).toHaveTextContent(
    TY + "-B",
  );
  await loadNow(late, { revision: "A", data: item("A") });
  expect(drawer.getByRole("heading", { level: 2 })).toHaveTextContent(
    TY + "-B",
  );
  fireEvent.click(drawer.getByText("Repricer"));
  fireEvent.click(await drawer.findByText("Onaya gönder"));
  expect(post.mock.calls[0][0]).toBe("/api/products/B/manual-price-action");
  fireEvent.click(await drawer.findByText("Ayarları kaydet"));
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch.mock.calls[0][0]).toBe("/api/products/B?marketplace=TRENDYOL");
});
for (const Page of [Products, Operations])
  test(
    (Page === Products ? "products" : "buybox") +
      " delayed search result after clearing field",
    async () => {
      const late = defer();
      get.mockImplementation((url) =>
        url.includes("search=AAA")
          ? late.promise
          : Promise.resolve(list(item("A"), item("B"))),
      );
      render(renderView(Page));
      await screen.findByText(TY + "-B");
      const f = screen.getByPlaceholderText("Barkod veya ürün ara");
      fireEvent.change(f, { target: { value: "AAA" } });
      await waitFor(() =>
        expect(get.mock.calls.some((x) => x[0].includes("search=AAA"))).toBe(
          true,
        ),
      );
      fireEvent.change(f, { target: { value: "" } });
      await waitFor(() => expect(get.mock.calls.length).toBe(3));
      await screen.findByText(TY + "-B");
      await loadNow(late, list(item("A")));
      expect(f.value).toBe("");
      expect(!!screen.queryByText(TY + "-B")).toBe(true);
    },
  );
test("repricer TY preview is cleared on HB switch", async () => {
  post.mockResolvedValue({
    items: [
      {
        barcode: "TEST",
        productName: "TY-A",
        action: "KORU",
        blockedReasons: [],
        reason: "bekle",
      },
    ],
  });
  const panel = render(renderView(Operations, TY, "repricer"));
  fireEvent.click(screen.getByText("Önizle"));
  await screen.findByText("TY-A");
  panel.rerender(renderView(Operations, HB, "repricer"));
  expect(screen.queryByText("TY-A")).not.toBeInTheDocument();
  expect(post.mock.calls.length).toBe(1);
});

test("A → close → A protects a second visit against an older reply for the same identity", async () => {
  const old = defer();
  let request = 0;
  get.mockImplementation(async (url) => {
    if (url.includes("/api/products?")) return list(item("A"));
    if (url.includes("/api/products/A?")) {
      if (++request === 1) return old.promise;
      return { revision: "new", data: item("A") };
    }
    if (url.includes("cost-breakdown"))
      return { revision: "new", data: { product: item("A"), mappings: [] } };
    return { data: {}, items: [] };
  });
  render(renderView(Products));
  fireEvent.click(await screen.findByText(TY + "-A"));
  fireEvent.click(await screen.findByTitle("Kapat"));
  fireEvent.click(await screen.findByText(TY + "-A"));
  const dialog = within(document.querySelector("aside.drawer"));
  fireEvent.click(await dialog.findByText("Repricer"));
  await loadNow(old, { revision: "old", data: { ...item("A"), my_price: 1 } });
  fireEvent.click(await dialog.findByText("Onaya gönder"));
  expect(post).toHaveBeenCalledWith("/api/products/A/manual-price-action", {
    price: 501,
    marketplace: TY,
    barcode: "A",
    revision: "new",
  });
});
for (const [name, change, rev] of [
  ["foreign barcode", { barcode: "Y" }, "r"],
  ["foreign market", { marketplace: HB }, "r"],
  ["other seller", { merchant_sku: "B" }, "r"],
  ["mismatched economics", {}, "r2"],
  ["missing version", {}, null],
  ["foreign settings", { settings: { barcode: "Y" } }, "r"],
]) {
  test(name + " cannot open a writable drawer", async () => {
    const p = { ...item("A"), merchant_sku: "A" };
    get.mockImplementation(async (url) => {
      if (url.includes("/api/products?")) return list(p);
      if (url.includes("cost-breakdown"))
        return {
          revision: rev,
          data: { product: { ...p, ...change }, mappings: [] },
        };
      return { revision: "r", data: p };
    });
    render(renderView(Products));
    fireEvent.click(await screen.findByText(TY + "-A"));
    await waitFor(() =>
      expect(notify).toHaveBeenCalledWith(
        expect.stringMatching(/tekrar açın/),
        "error",
      ),
    );
    expect(screen.queryByText("Ayarları kaydet")).toBeNull();
    expect(post).not.toHaveBeenCalled();
    expect(patch).not.toHaveBeenCalled();
  });
}
test("marketplace change removes late preview and prevents wrong generation", async () => {
  const late = defer();
  post.mockImplementation(() => late.promise);
  const view = render(renderView(Operations, TY, "repricer"));
  fireEvent.click(screen.getByText("Önizle"));
  view.rerender(renderView(Operations, HB, "repricer"));
  await loadNow(late, {
    items: [
      { barcode: "A", marketplace: TY, productName: "OLD", blockedReasons: [] },
    ],
  });
  expect(screen.queryByText("OLD")).not.toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
});
test("typing after requesting a bulk preview makes its late apply unavailable", async () => {
  const late = defer();
  post.mockImplementation(() => late.promise);
  get.mockResolvedValue(list(item("A")));
  render(renderView(Products));
  fireEvent.click(await screen.findByLabelText("Satırı seç"));
  fireEvent.click(screen.getByText("Toplu ayar"));
  fireEvent.click(await screen.findByText("Önizle"));
  fireEvent.change(screen.getByPlaceholderText(/özel komisyon/), {
    target: { value: "yeni" },
  });
  await loadNow(late, { data: { total: 1, sample: [], revision: "former" } });
  expect(screen.getByRole("button", { name: "Uygula" })).toBeDisabled();
});
test("HB image failure does not switch to the TY image of the same SKU", async () => {
  const { ProductImage } = await import("./MappingSuggestions");
  const product = item("SAME", HB);
  const panel = render(<ProductImage product={product} marketplace={HB} />);
  expect(screen.getByRole("img")).toHaveAttribute(
    "src",
    "/api/products/SAME/image?marketplace=HEPSIBURADA",
  );
  fireEvent.error(screen.getByRole("img"));
  expect(screen.queryByRole("img")).toBeNull();
  panel.rerender(<ProductImage product={product} marketplace={TY} />);
  expect(screen.queryByRole("img")).toBeNull();
  panel.rerender(<ProductImage product={item("SAME")} marketplace={TY} />);
  expect(screen.getByRole("img")).toHaveAttribute(
    "src",
    "/api/products/SAME/image?marketplace=TRENDYOL",
  );
});

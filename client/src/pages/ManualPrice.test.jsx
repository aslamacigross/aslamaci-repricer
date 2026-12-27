import React from "react";
import { expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Operations from "./Operations";
import { get, post } from "../lib/api";

vi.mock("../lib/api", () => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
it.each(["TRENDYOL", "HEPSIBURADA"])(
  "manual price edit retains server authority and original recovery context (%s)",
  async (marketplace) => {
    const user = userEvent.setup();
    const item = {
      id: 7,
      barcode: "ART",
      marketplace,
      product_name: "D1",
      action: "MIN_FIYATA_TOPARLA",
      status: "PENDING",
      old_price: 360,
      proposed_price: 379.81,
      min_price: 379.81,
      reason: "Test",
    };
    get.mockResolvedValue({ items: [item], total: 1, page: 1, limit: 50 });
    render(
      <Operations mode="actions" marketplace={marketplace} notify={vi.fn()} />,
    );
    await user.click(
      await screen.findByRole("button", { name: "Fiyatı düzenle ve onayla" }),
    );
    const input = screen.getByDisplayValue("379.81");
    const ty = marketplace === "TRENDYOL";
    expect(input).toHaveAttribute("min", ty ? "0.01" : "379.81");
    if (ty) expect(screen.getByText(/kendi kargo tarifesi/)).toBeVisible();
    await user.clear(input);
    await user.type(input, ty ? "349.99" : "380.00");
    expect(input.validity.valid).toBe(true);
    await user.click(screen.getByRole("button", { name: "Düzenle ve onayla" }));
    expect(post).toHaveBeenLastCalledWith("/api/actions/7/edit-and-approve", {
      proposedPrice: ty ? 349.99 : 380,
      reason: "Test",
    });
  },
);

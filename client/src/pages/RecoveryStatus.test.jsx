import React from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Operations from "./Operations";
import { toneFor } from "../components/ui";
import { get, post } from "../lib/api";
import contract from "../../../shared/sending-recovery-status.json";

vi.mock("../lib/api", () => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
beforeEach(() => {
  vi.clearAllMocks();
  get.mockResolvedValue({
    items: [
      {
        id: 1,
        barcode: "ABC",
        product_name: "Historical request",
        status: contract.status,
        display_status: contract.status,
        old_price: 100,
        proposed_price: 105,
        min_price: 150,
      },
    ],
    total: 1,
    page: 1,
    limit: 50,
  });
});
it("renders terminal UNKNOWN warning with no send/approve/retry controls", async () => {
  render(<Operations mode="actions" marketplace="TRENDYOL" notify={vi.fn()} />);
  expect(await screen.findByText(contract.label)).toBeVisible();
  expect(toneFor(contract.status)).toBe("warning");
  for (const name of [
    "Uygula",
    "Onayla",
    "Sonucu tekrar kontrol et",
    "Güvenli geri alma aksiyonu oluştur",
  ])
    expect(
      screen.queryByRole("button", { name, exact: true }),
    ).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
});
it("supports explicit UNKNOWN filter without generating an action", async () => {
  const user = userEvent.setup();
  render(<Operations mode="actions" marketplace="TRENDYOL" notify={vi.fn()} />);
  await screen.findByText(contract.label);
  await user.selectOptions(screen.getByRole("combobox"), contract.status);
  expect(get.mock.calls.at(-1)[0]).toContain("status=RECONCILED_UNKNOWN");
  expect(post).not.toHaveBeenCalled();
});

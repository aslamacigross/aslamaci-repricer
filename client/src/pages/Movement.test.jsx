import React from "react";
import { render, screen } from "@testing-library/react";
import { expect, test, vi } from "vitest";
import { SettingsForm } from "./Products";
vi.mock("../lib/api", () => ({
  get: async (p) =>
    p === "/api/jobs"
      ? {
          items: [
            {
              name: "run-auto-hepsiburada-repricer",
              schedule_type: "INTERVAL",
              enabled: true,
              schedule_minutes: 10,
            },
          ],
        }
      : {
          data: {
            repricerEnabled: true,
            maxChangePct: 15,
            buyboxMaxAgeMinutes: 15,
            unlimitedIncrease: true,
          },
        },
}));
test("one minute cooldown stays editable on ten minute HB scheduler, zero is uncapped", async () => {
  render(
    <SettingsForm
      marketplace="HEPSIBURADA"
      detail={{
        my_price: 600,
        settings: {
          min_change_interval_minutes: 1,
          daily_action_limit: 0,
          auto_update: true,
          mode: "AUTOMATIC",
          max_single_change_pct: 0,
        },
      }}
    />,
  );
  expect(await screen.findByText(/Repricer 10 dk/)).toBeTruthy();
  expect(screen.getByLabelText(/Fiyat değişiminden sonra/).value).toBe("1");
  expect(screen.getByLabelText(/Günlük aksiyon adedi/).value).toBe("0");
  expect(screen.queryByText("Maks. günlük değişim %")).toBeNull();
});

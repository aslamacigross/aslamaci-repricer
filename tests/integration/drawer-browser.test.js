// Opt-in only. Use the built application with the real product routes on a
// disposable socket-only Postgres. Other services have inert local responses.
const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const { once } = require("node:events");
const express = require("express");
const { chromium } = require("@playwright/test");
const { drawerStore } = require("../helpers/drawer-store");

const TY = "TRENDYOL",
  HB = "HEPSIBURADA";
function signal() {
  let resolve;
  return { promise: new Promise((r) => (resolve = r)), resolve };
}

test(
  "browser • built UI with local PostgreSQL and no external routes",
  {
    skip:
      process.env.ASLAMACI_HB_DATABASE !== "postgres" ||
      process.env.ASLAMACI_DRAWER_BROWSER !== "1",
    timeout: 65000,
  },
  async (t) => {
    const { app, db } = await drawerStore();
    let server, browser;
    t.after(async () => {
      await browser?.close();
      if (server) {
        server.closeAllConnections();
        server.close();
      }
      await db.end();
    });
    app.use(express.static(path.resolve(__dirname, "../../dist")));
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    browser = await chromium.launch({
      channel: process.env.ASLAMACI_BROWSER_CHANNEL || "chrome",
      headless: true,
    });
    const ctx = await browser.newContext({
      locale: "tr-TR",
      serviceWorkers: "block",
      viewport: { width: 1432, height: 998 },
    });
    const page = await ctx.newPage(),
      errors = [],
      ext = [],
      writes = [];
    page.on("pageerror", (e) => errors.push(e.message));
    page.setDefaultTimeout(5500);
    let delayed = null,
      cut = false,
      lostReply = false;
    function pause(match) {
      const started = signal(),
        release = signal();
      delayed = { match, started, release };
      return { started: started.promise, release: release.resolve };
    }
    await ctx.route("**/*", async (route) => {
      const q = route.request(),
        u = new URL(q.url()),
        p = u.pathname;
      if (u.origin !== origin) {
        ext.push(u.hostname);
        return route.abort();
      }
      if (!p.startsWith("/api/")) return route.continue();
      if (delayed?.match(u, q)) {
        const wait = delayed;
        delayed = null;
        wait.started.resolve();
        await wait.release.promise;
      }
      if (p.endsWith("/image")) return route.fulfill({ status: 404, body: "" });
      if (p.startsWith("/api/products")) {
        if (q.method() !== "GET") {
          writes.push([q.method(), p, q.postDataJSON().marketplace]);
          if (cut) {
            cut = false;
            return route.abort("connectionfailed");
          }
          if (lostReply) {
            lostReply = false;
            await route.fetch();
            return route.abort("connectionreset");
          }
        }
        return route.continue();
      }
      const market = u.searchParams.get("marketplace") || TY;
      const term = u.searchParams.get("search") || "EMPTY";
      if (p === "/api/auth/me")
        return route.fulfill({ json: { user: { username: "tester" } } });
      if (p === "/api/repricer/preview")
        return route.fulfill({
          json: {
            items: [
              {
                barcode: "X",
                marketplace: TY,
                productName: "TY-Preview",
                action: "KORU",
                reason: "test",
                blockedReasons: [],
              },
            ],
          },
        });
      if (p === "/api/buybox")
        return route.fulfill({
          json: {
            items: [
              {
                barcode: term,
                marketplace: market,
                product_name: market + "-" + term,
                rank: 1,
                my_price: 1040,
              },
            ],
            page: 1,
            limit: 100,
            total: 1,
          },
        });
      if (p === "/api/shipping")
        return route.fulfill({
          json: {
            data: {
              rates: [],
              carriers: ["TEX"],
              bands: [],
              packaging: [],
              packagingRules: [],
              packagingProfiles: [],
            },
          },
        });
      return route.fulfill({
        json: { data: { dryRun: true }, items: [], total: 0 },
      });
    });
    await page.goto(origin + "/#products");
    const text = (s) => page.getByText(s, { exact: true }).first(),
      drawer = page.locator("aside.drawer").last(),
      close = () => drawer.getByTitle("Kapat").first().click();
    const go = async (hash) =>
      page.evaluate((h) => {
        globalThis.location.hash = h;
      }, hash);
    const market = async (n) =>
      page.locator(".marketplace-switch button").nth(n).click();
    const button = (name) => drawer.getByRole("button", { name, exact: true });
    const settings = async (name) => {
      await text(name).click();
      await button("Repricer").click();
    };
    const snap = async (name) => {
      if (process.env.ASLAMACI_LOCAL_SHOTS)
        await page.screenshot({
          path: path.join(process.env.ASLAMACI_LOCAL_SHOTS, name + ".jpg"),
          quality: 85,
        });
    };
    const sql = async (s) => (await db.query(s)).rows;
    await t.test(
      "delayed X → close → Y, manual double click, save, readback",
      async () => {
        const wait = pause((u) => u.pathname === "/api/products/X");
        await text(TY + "-X").click();
        await wait.started;
        await close();
        await settings(TY + "-Y");
        wait.release();
        await drawer
          .getByText(TY + "-Y", { exact: true })
          .first()
          .waitFor();
        await snap("TY-Y");
        // A periodic scheduler write while the drawer stays open must not
        // invalidate the user's actions or overwrite the new schedule.
        await sql(
          "UPDATE product_settings SET adaptive_sync_minutes=5,next_buybox_sync_at=now()+interval '5 minutes',competition_score=42,updated_at=now() WHERE marketplace='TRENDYOL' AND barcode='Y'",
        );
        await drawer.locator(".manual-price input").fill("990");
        const res = page.waitForResponse((r) =>
          r.url().includes("/Y/manual-price-action"),
        );
        await button("Onaya gönder").dblclick();
        assert.equal((await res).status(), 201);
        await drawer
          .locator('input[placeholder*="özel komisyon"]')
          .fill("Y only");
        const saved = page.waitForResponse(
          (r) => r.request().method() === "PATCH",
        );
        await button("Ayarları kaydet").dblclick();
        assert.equal((await saved).status(), 200);
        await button("Repricer").waitFor();
        assert.deepEqual(writes, [
          ["POST", "/api/products/Y/manual-price-action", TY],
          ["PATCH", "/api/products/Y", TY],
        ]);
        assert.deepEqual(
          await sql("SELECT barcode,marketplace,status FROM repricer_actions"),
          [{ barcode: "Y", marketplace: TY, status: "PENDING" }],
        );
        assert.deepEqual(
          await sql(
            "SELECT barcode,marketplace FROM product_settings WHERE note='Y only'",
          ),
          [{ barcode: "Y", marketplace: TY }],
        );
        await close();
      },
    );
    await t.test(
      "switching with identical barcodes clears selection and preview",
      async () => {
        await page.getByLabel("Satırı seç").first().check();
        await market(1);
        await text(HB + "-X").waitFor();
        assert.equal(
          await page.getByLabel("Satırı seç").first().isChecked(),
          false,
        );
        await market(0);
        await go("repricer");
        await page.getByRole("button", { name: "Önizle", exact: true }).click();
        await text("TY-Preview").waitFor();
        await market(1);
        assert.equal(await text("TY-Preview").count(), 0);
        await market(0);
      },
    );
    await t.test(
      "search clear, late response and back navigation",
      async () => {
        await go("buybox");
        await text(TY + "-EMPTY").waitFor();
        const held = pause((u) => u.searchParams.get("search") === "stale");
        const field = page.getByPlaceholder("Barkod veya ürün ara");
        await field.fill("stale");
        await held.started;
        await field.fill("son");
        await text(TY + "-son").waitFor();
        held.release();
        await field.fill("");
        await text(TY + "-EMPTY").waitFor();
        assert.equal(await text(TY + "-stale").count(), 0);
        await go("commissions");
        await page
          .getByRole("heading", { name: "Komisyonlar" })
          .first()
          .waitFor();
        await go("shipping");
        await page
          .getByRole("heading", { name: "Kargo & Ambalaj" })
          .first()
          .waitFor();
        await snap("Kargo");
        await page.goBack();
        await page
          .getByRole("heading", { name: "Komisyonlar" })
          .first()
          .waitFor();
        await go("shipping");
        await page
          .getByRole("heading", { name: "Kargo & Ambalaj" })
          .first()
          .waitFor();
      },
    );
    await t.test(
      "transport failure, concurrent actor and lost reply",
      async () => {
        await go("products");
        await settings(TY + "-X");
        const save = () => button("Ayarları kaydet").click();
        const note = drawer.locator('input[placeholder*="özel komisyon"]');
        await note.fill("old draft");
        cut = true;
        const failed = page.waitForEvent(
          "requestfailed",
          (q) => q.method() === "PATCH",
        );
        await save();
        await failed;
        await db.query(
          "UPDATE product_settings SET note='Other session',minimum_profit_tl=200 WHERE barcode='X' AND marketplace='TRENDYOL'",
        );
        const stale = page.waitForResponse(
          (r) => r.request().method() === "PATCH",
        );
        await save();
        assert.equal((await stale).status(), 409);
        await page.locator("aside.drawer").waitFor({ state: "hidden" });
        assert.equal(
          (
            await sql(
              "SELECT note FROM product_settings WHERE marketplace='TRENDYOL' AND barcode='X'",
            )
          )[0].note,
          "Other session",
        );
        await settings(TY + "-X");
        await drawer.locator(".manual-price input").fill("985");
        lostReply = true;
        const lost = page.waitForEvent("requestfailed", (q) =>
          q.url().includes("manual-price-action"),
        );
        await button("Onaya gönder").click();
        await lost;
        const retry = page.waitForResponse((r) =>
          r.url().includes("manual-price-action"),
        );
        await button("Onaya gönder").click();
        assert.equal((await retry).status(), 409);
        assert.equal(
          (
            await sql(
              "SELECT count(*)::int n FROM repricer_actions WHERE barcode='X'",
            )
          )[0].n,
          1,
        );
        assert.equal(
          (
            await sql(
              "SELECT count(*)::int n FROM audit_logs WHERE action='MANUAL_PRICE_ACTION_CREATED'",
            )
          )[0].n,
          2,
        );
      },
    );
    assert.deepEqual(errors, []);
    assert.deepEqual(ext, []);
    console.log(
      JSON.stringify({
        browser: browser.version(),
        db: await sql("show server_version"),
        external: ext.length,
        pageErrors: errors.length,
      }),
    );
  },
);

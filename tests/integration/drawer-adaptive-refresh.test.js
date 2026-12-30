const test = require("node:test");
const assert = require("node:assert/strict");
const request = require("supertest");
const { drawerStore } = require("../helpers/drawer-store");
const { SyncService } = require("../../src/services/sync.service");

test(
  "real adaptive scheduler metadata does not discard the current drawer or bulk selection",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async (t) => {
    const { app, db, products } = await drawerStore();
    t.after(() => db.end());
    const api = request(app);
    const marketplace = "TRENDYOL";
    const product = "/api/products/X?marketplace=" + marketplace;
    const manual = "/api/products/Y/manual-price-action";
    const bulk = "/api/products/bulk-settings/";
    const previewBody = {
      marketplace,
      barcodes: ["K/V", "Y"],
      settings: { note: "after refresh" },
    };
    const open = async (barcode) => ({
      barcode,
      marketplace,
      revision: (
        await api
          .get("/api/products/" + barcode + "?marketplace=" + marketplace)
          .expect(200)
      ).body.revision,
    });
    const preview = async () =>
      (
        await api
          .post(bulk + "preview")
          .send(previewBody)
          .expect(200)
      ).body.data.revision;
    const sync = new SyncService({ db });
    // Run both branches of the real writer. The supplier endpoint stays offline.
    sync.buybox = async (barcodes) => {
      assert.deepEqual([...barcodes].sort(), ["K/V", "X", "Y"]);
      return {
        processed: 3,
        successful: 2,
        failed: 1,
        updatedBarcodes: ["X", "K/V"],
      };
    };
    await db.query(
      "UPDATE product_settings SET competition_score=11,adaptive_sync_minutes=7,updated_at=NOW()-INTERVAL '1 hour' WHERE marketplace='TRENDYOL'",
    );
    const drawer = await open("X");
    const draft = await open("Y");
    const selected = await preview();
    assert.equal((await sync.adaptiveBuybox()).metadata.due, 3);
    const schedule = async () =>
      (
        await db.query(
          "SELECT barcode,adaptive_sync_minutes,competition_score::int,next_buybox_sync_at FROM product_settings WHERE marketplace='TRENDYOL' ORDER BY barcode",
        )
      ).rows;
    const fresh = await schedule();
    assert.ok(fresh.every((x) => x.next_buybox_sync_at != null));
    assert.equal(fresh[1].competition_score, 0);
    assert.equal(fresh[2].barcode, "Y");
    assert.equal(fresh[2].adaptive_sync_minutes, 5);
    assert.equal(fresh[2].competition_score, 11);
    await t.test("save survives the refresh", async () => {
      await api
        .patch(product)
        .send({ ...drawer, note: "current" })
        .expect(200);
      await api
        .patch(product)
        .send({ ...drawer, note: "stale" })
        .expect(409);
      assert.equal(
        (await products.get("X", marketplace)).settings.note,
        "current",
      );
    });
    await t.test(
      "retry schedule alone leaves the verified manual context valid",
      async () => {
        await api
          .post(manual)
          .send({ ...draft, price: 990 })
          .expect(201);
        await api
          .post(manual)
          .send({ ...draft, price: 990 })
          .expect(409);
      },
    );
    await t.test(
      "both refreshed members stay in scope without overwriting the schedule",
      async () => {
        const apply = () =>
          api.post(bulk + "apply").send({ ...previewBody, revision: selected });
        await apply().expect(200);
        await apply().expect(409);
        assert.deepEqual(await schedule(), fresh);
        assert.equal(
          (await products.get("Y", marketplace)).settings.note,
          "after refresh",
        );
        assert.equal(
          (await products.get("Y", "HEPSIBURADA")).settings.note,
          null,
        );
      },
    );
    await t.test(
      "user choices and prices still invalidate old forms",
      async () => {
        const actionCount = async () =>
          (await db.query("SELECT count(*)::int n FROM repricer_actions"))
            .rows[0].n;
        const before = await actionCount();
        for (const column of [
          "learning_enabled",
          "adaptive_sync_enabled",
          "auto_update",
        ]) {
          const x = await open("X");
          const y = await open("Y");
          const revision = await preview();
          await db.query(
            `UPDATE product_settings SET ${column} = NOT ${column} WHERE marketplace='TRENDYOL'`,
          );
          await api
            .patch(product)
            .send({ ...x, note: "stale" })
            .expect(409)
            .expect(({ body }) =>
              assert.equal(body.code, "STALE_PRODUCT_CONTEXT"),
            );
          await api
            .post(manual)
            .send({ ...y, price: 980 })
            .expect(409)
            .expect(({ body }) =>
              assert.equal(body.code, "STALE_PRODUCT_CONTEXT"),
            );
          await api
            .post(bulk + "apply")
            .send({ ...previewBody, revision })
            .expect(409)
            .expect(({ body }) =>
              assert.equal(body.code, "STALE_PRODUCT_CONTEXT"),
            );
        }
        const x = await open("X");
        await db.query(
          "UPDATE products SET my_price=1030 WHERE marketplace='TRENDYOL' AND barcode='X'",
        );
        await api
          .patch(product)
          .send({ ...x, note: "stale" })
          .expect(409)
          .expect(({ body }) =>
            assert.equal(body.code, "STALE_PRODUCT_CONTEXT"),
          );
        assert.equal(await actionCount(), before);
      },
    );
  },
);

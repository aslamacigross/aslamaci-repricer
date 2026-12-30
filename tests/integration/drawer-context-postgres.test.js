const test = require("node:test"),
  assert = require("node:assert/strict"),
  request = require("supertest");
const { drawerStore } = require("../helpers/drawer-store");
const TY = "TRENDYOL",
  HB = "HEPSIBURADA",
  route = "/api/products";
const path = (b, m) =>
  route + "/" + encodeURIComponent(b) + "?marketplace=" + m;
test(
  "drawer writes bind market, listing, settings and audit",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async (t) => {
    const { db, products, app, audit } = await drawerStore();
    t.after(() => db.end());
    const api = request(app),
      one = async (q, p = []) => (await db.query(q, p)).rows[0];
    const open = async (b, m) => {
      const { body: d } = await api.get(path(b, m)).expect(200);
      const { body: c } = await api
        .get(
          route +
            "/" +
            encodeURIComponent(b) +
            "/cost-breakdown?marketplace=" +
            m,
        )
        .expect(200);
      assert.ok(d.revision);
      assert.equal(d.revision, c.revision);
      return { barcode: b, marketplace: m, revision: d.revision };
    };
    const px = path("X", TY),
      tx = await open("X", TY),
      hx = await open("X", HB),
      ty = await open("Y", TY);
    await t.test(
      "cross-market, cross-SKU and stale selections are rejected",
      async () => {
        for (const ctx of [
          hx,
          ty,
          { ...hx, marketplace: TY },
          { ...ty, barcode: "X" },
          { ...tx, revision: null },
        ]) {
          await api
            .patch(px)
            .send({ ...ctx, note: "wrong" })
            .expect(409);
          await api
            .post(route + "/X/manual-price-action?marketplace=" + TY)
            .send({ ...ctx, price: 990 })
            .expect(409);
        }
        await api
          .post(route + "/X/manual-price-action")
          .send({ marketplace: TY, price: 990 })
          .expect(409);
        await api
          .patch(route + "/X")
          .send({ note: "wrong" })
          .expect(409);
        assert.equal(
          (await one("SELECT count(*)::int n FROM audit_logs")).n,
          0,
        );
        assert.equal(
          (await one("SELECT count(*)::int n FROM repricer_actions")).n,
          0,
        );
      },
    );
    await t.test("two sessions cannot overwrite a saved revision", async () => {
      const results = await Promise.all(
        ["a", "b"].map((note) => api.patch(px).send({ ...tx, note })),
      );
      assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
      assert.equal((await one("SELECT count(*)::int n FROM audit_logs")).n, 1);
      assert.equal(
        +(await products.get("X", HB)).settings.minimum_profit_tl,
        300,
      );
      assert.equal(
        (await products.get("X", TY)).settings.daily_action_limit,
        0,
      );
      const stale = await open("X", TY);
      await db.query(
        "UPDATE products SET my_price=1040 WHERE barcode='X' AND marketplace='TRENDYOL'",
      );
      await api
        .post(route + "/X/manual-price-action")
        .send({ ...stale, price: 995 })
        .expect(409);
      await db.query(
        "UPDATE product_settings SET minimum_profit_tl=200 WHERE barcode='X' AND marketplace='TRENDYOL'",
      );
      await api
        .patch(px)
        .send({ ...stale, note: "wrong" })
        .expect(409);
      assert.equal(
        +(await products.get("X", TY)).settings.minimum_profit_tl,
        200,
      );
    });
    await t.test(
      "duplicate clicks create one PENDING decision and one audit, no POST",
      async () => {
        const body = { ...ty, price: 990 };
        const rr = await Promise.all(
          [1, 2].map(() =>
            api.post(route + "/Y/manual-price-action").send(body),
          ),
        );
        assert.deepEqual(
          rr.map((r) => r.status).sort(),
          [201, 409],
          JSON.stringify(rr.map((r) => r.body.message)),
        );
        assert.deepEqual(
          (
            await db.query(
              "SELECT marketplace,barcode,status FROM repricer_actions",
            )
          ).rows,
          [{ marketplace: TY, barcode: "Y", status: "PENDING" }],
        );
        assert.equal(
          (await one("SELECT count(*)::int n FROM repricer_decisions")).n,
          1,
        );
        assert.equal(
          (
            await one(
              "SELECT count(*)::int n FROM audit_logs WHERE action='MANUAL_PRICE_ACTION_CREATED'",
            )
          ).n,
          1,
        );
      },
    );
    const bulk = route + "/bulk-settings/",
      p = {
        marketplace: HB,
        barcodes: ["X", "Y"],
        settings: { note: "scope" },
      };
    const preview = async (b) =>
      (
        await api
          .post(bulk + "preview")
          .send(b)
          .expect(200)
      ).body.data.revision;
    await t.test(
      "bulk applies only the visible preview on the intended market",
      async () => {
        const rev = await preview(p);
        for (const v of [
          { marketplace: TY },
          { barcodes: ["X"] },
          { settings: { note: "other" } },
          { barcodes: [] },
          { filters: { marketplace: TY } },
        ])
          await api
            .post(bulk + "apply")
            .send({ ...p, revision: rev, ...v })
            .expect(409);
        await api
          .patch(path("Y", HB))
          .send({ ...(await open("Y", HB)), note: "Dot" })
          .expect(200);
        await api
          .post(bulk + "apply")
          .send({ ...p, revision: rev })
          .expect(409);
        assert.equal((await products.get("Y", HB)).settings.note, "Dot");
        const r = await preview(p);
        await api
          .post(bulk + "apply")
          .send({ ...p, revision: r })
          .expect(200);
        await api
          .post(bulk + "apply")
          .send({ ...p, revision: r })
          .expect(409);
        assert.equal(
          (
            await one(
              "SELECT count(*)::int n FROM product_settings WHERE note='scope' AND marketplace='HEPSIBURADA' AND minimum_profit_tl=300 AND daily_action_limit=0",
            )
          ).n,
          2,
        );
        assert.equal(
          (
            await one(
              "SELECT count(*)::int n FROM product_settings WHERE note='scope' AND marketplace='TRENDYOL'",
            )
          ).n,
          0,
        );
        const all = {
          marketplace: HB,
          filters: { active: "true" },
          settings: { note: "all" },
        };
        const former = await preview(all);
        await db.query(
          "UPDATE products SET is_active=false WHERE marketplace='HEPSIBURADA' AND barcode='Y'",
        );
        await api
          .post(bulk + "apply")
          .send({ ...all, revision: former })
          .expect(409);
      },
    );
    await t.test(
      "market-scoped image source, same barcode, missing HB path, no cross-market guess",
      async () => {
        const called = [];
        t.mock.method(globalThis, "fetch", async (url, opts) => {
          called.push(url);
          assert.equal(opts.redirect, "error");
          return new Response(new Uint8Array([40, 41]), {
            headers: { "content-type": "image/jpeg" },
          });
        });
        const resource = route + "/X/image";
        await api.get(resource).expect(409);
        await api.get(resource + "?marketplace=" + HB).expect(404);
        assert.equal(called.length, 0);
        await api.get(resource + "?marketplace=" + TY).expect(200);
        assert.deepEqual(called, ["https://cdn.dsmcdn.com/ty.jpg"]);
        const update = async (url) =>
          db.query(
            "UPDATE products SET product_image_url=$1 WHERE marketplace='HEPSIBURADA' AND barcode='X'",
            [url],
          );
        await update("//productimages.hepsiburada.net/s/1/{size}/example.jpg");
        await api.get(resource + "?marketplace=" + HB).expect(200);
        assert.equal(
          called[1],
          "https://productimages.hepsiburada.net/s/1/500/example.jpg",
        );
        await update("https://cdn.dsmcdn.com/verified-link.jpg");
        await api.get(resource + "?marketplace=" + HB).expect(200);
        for (const bad of [
          "//unverified.invalid/a.png",
          "file.jpg",
          "/x",
          "",
          null,
        ]) {
          await update(bad);
          await api.get(resource + "?marketplace=" + HB).expect(404);
        }
        assert.equal(called.length, 3);
      },
    );
    await t.test(
      "a tariff change invalidates even a still-open drawer",
      async () => {
        const fresh = await open("X", HB);
        await db.query(
          "UPDATE shipping_costs SET cost_inc_vat=97 WHERE marketplace='HEPSIBURADA' AND carrier='TEST'",
        );
        await api
          .post(route + "/X/manual-price-action")
          .send({ ...fresh, price: 995 })
          .expect(409);
        await api
          .patch(path("X", HB))
          .send({ ...fresh, note: "old tariff" })
          .expect(409);
        assert.equal(
          +(await products.get("X", HB)).settings.minimum_profit_tl,
          300,
        );
      },
    );
    await t.test(
      "audit failures roll back manual drafts, settings and bulk changes together",
      async () => {
        const before = await open("K/V", TY);
        const rev = await preview(p);
        audit.record = async () => {
          throw Error("offline audit");
        };
        await api
          .patch(path("K/V", TY))
          .send({ ...before, note: "lost" })
          .expect(500);
        const small = await api
          .post(route + "/K%2FV/manual-price-action")
          .send({ ...before, price: 998 })
          .expect(409);
        assert.equal(small.body.code, "SAFETY_BLOCKED");
        await api
          .post(route + "/K%2FV/manual-price-action")
          .send({ ...before, price: 990 })
          .expect(500);
        await api
          .post(bulk + "apply")
          .send({ ...p, revision: rev })
          .expect(500);
        assert.deepEqual(await open("K/V", TY), before);
        assert.equal(await preview(p), rev);
        assert.equal(
          (await one("SELECT count(*)::int n FROM repricer_actions")).n,
          1,
        );
      },
    );
  },
);

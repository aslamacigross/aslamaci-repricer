const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const {
  MappingAutomationRepository,
} = require("../../src/repositories/mapping-automation.repository");
const {
  MappingAutomationService,
} = require("../../src/services/mapping-automation.service");
const {
  ProductRepository,
} = require("../../src/repositories/product.repository");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const {
  CostIntegrityService,
} = require("../../src/services/cost-integrity.service");
const { productRow } = require("../../src/services/gratis-market.service");

test(
  "Gratis stock and signed pricing scope are distinct from mapping and cached dispatch eligibility",
  { skip: process.env.ASLAMACI_HB_DATABASE !== "postgres" },
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      const transaction = async (work) => {
        const client = await db.connect();
        try {
          await client.query("BEGIN");
          const result = await work(client);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        } finally {
          client.release();
        }
      };
      const repository = new MappingAutomationRepository(db, transaction);
      const engine = new CostEngineService(db);
      const mapping = new MappingAutomationService({
        repository,
        costEngine: engine,
      });
      const products = new ProductRepository(db);
      const source = {
        id: "10216718",
        name: "Gratis Test Balm 90 ml",
        stockStatus: "LOW",
        prices: { normalPrice: 120000, promotionPrice: 48000 },
        attributes: { orderLimit: 4 },
      };
      const importRow = (item) =>
        mapping.importSupplierItems("GRATIS", [
          productRow(item, { observedAt: new Date().toISOString() }),
        ]);
      const seeded = await importRow({
        ...source,
        stockStatus: "OUT_OF_STOCK",
      });
      assert.equal(seeded.created, 1);
      const firstPage = await repository.listSupplierItems({
        supplierCode: "GRATIS",
        view: "selector",
      });
      assert.equal(firstPage.total, 1);
      assert.equal(firstPage.items[0].selection_state, "UNLINKED_ELIGIBLE");
      assert.equal(firstPage.items[0].availability, "UNAVAILABLE");
      const offerId = firstPage.items[0].id;
      await db.query(
        "INSERT INTO products(marketplace,barcode,my_price,commission_rate,data_complete) VALUES('TRENDYOL','G',3500,17,TRUE)",
      );
      const operations = new CostIntegrityService({
        db,
        withTransaction: transaction,
        costEngine: engine,
      });
      const payload = {
        marketplace: "TRENDYOL",
        barcode: "G",
        supplierOfferId: offerId,
        quantity: 2,
        unitDesi: 1,
      };
      const operationType = "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN";
      const preview = await operations.preview(operationType, payload);
      assert.equal(preview.impact.targetUnitCost, 1200);
      await operations.apply({
        operationType,
        payload,
        actor: "local-tester",
        reason: "test identity mapping",
        idempotencyKey: "gratis-identity-map",
        previewFingerprint: preview.previewFingerprint,
      });
      await engine.recalculate("G", undefined, "TRENDYOL");
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        2400,
      );
      await importRow({ ...source, prices: {} });
      const retained = (
        await repository.listSupplierItems({
          supplierCode: "GRATIS",
          view: "selector",
        })
      ).items[0];
      assert.equal(retained.id, offerId);
      assert.equal(retained.current_price, "1200.00");
      assert.equal(retained.raw_data.effective_price, null);
      assert.equal(retained.raw_data.historical_price_only, true);
      const unknown = await importRow({
        ...source,
        id: "10216719",
        prices: {},
      });
      assert.equal(unknown.missing_price_identities, 1);
      const terms = {
        productId: "10216718",
        eligibleTiers: ["PLATINUM_PLUS"],
        program: "GOLD_PLATINUM",
        channel: "ONLINE",
        unitPrice: 480,
        source: "disposable test terms",
        revision: "test-contract",
        observedAt: new Date(Date.now() - 1000).toISOString(),
        validFrom: new Date(Date.now() - 60000).toISOString(),
      };
      await importRow(source);
      let pricing = (
        await db.query("SELECT effective_unit_cost FROM product_cost_mappings")
      ).rows[0];
      assert.equal(pricing.effective_unit_cost, null);
      await db.query(
        "INSERT INTO system_settings(key,value) VALUES('gratis_gold_platinum_terms',$1::jsonb)",
        [JSON.stringify({ 10216718: terms })],
      );
      await importRow({ ...source, stockStatus: undefined, attributes: {} });
      pricing = (
        await db.query(
          "SELECT effective_unit_cost,supplier_price_tier FROM product_cost_mappings",
        )
      ).rows[0];
      assert.equal(Number(pricing.effective_unit_cost), 480);
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        960,
      );
      assert.equal(
        pricing.supplier_price_tier.expiresAtMs,
        Date.parse(terms.observedAt) + 24 * 60 * 60 * 1000,
      );
      await importRow({
        ...source,
        prices: { ...source.prices, promotionPrice: 60000 },
      });
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        2400,
      );
      await importRow(source);
      await db.query(
        "UPDATE products SET data_complete=TRUE WHERE barcode='G'",
      );
      assert.equal((await products.get("G")).data_complete, true);
      await db.query(
        "INSERT INTO system_settings(key,value) VALUES('gratis_membership_preference',$1::jsonb)",
        [JSON.stringify({ tier: "PLATINUM_PLUS", useEligiblePrices: false })],
      );
      assert.equal((await products.get("G")).data_complete, false);
      await db.query(
        "DELETE FROM system_settings WHERE key='gratis_membership_preference'",
      );
      await importRow({
        ...source,
        id: "10216720",
        prices: { normalPrice: 81000 },
      });
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        960,
      );
      await db.query(
        "DELETE FROM system_settings WHERE key='gratis_gold_platinum_terms'",
      );
      assert.equal((await products.get("G")).data_complete, false);
      await importRow(source);
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        2400,
      );
      const catalogOffer = {
        ...source,
        prices: {
          normalPrice: 120000,
          promotionPrice: 60000,
          promotionLabel: "Gold&Platinum Özel Fiyat",
          discountedText: "Gratis Kart ile",
        },
        stockStatus: "OUT_OF_STOCK",
      };
      await importRow(catalogOffer);
      await db.query(
        "UPDATE products SET data_complete=TRUE WHERE barcode='G'",
      );
      assert.equal((await products.get("G")).data_complete, true);
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        1200,
      );
      const offer = (
        await db.query(
          "SELECT current_price,raw_data FROM file_market_items WHERE id=$1",
          [offerId],
        )
      ).rows[0];
      assert.equal(Number(offer.current_price), 1200);
      assert.equal(offer.raw_data.gratis_card_price, 600);
      assert.equal(
        offer.raw_data.verified_gold_platinum.source,
        "GRATIS_ONLINE_CATALOG",
      );

      await importRow({
        ...catalogOffer,
        prices: { ...catalogOffer.prices, promotionPrice: 57500 },
      });
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        1150,
      );
      await importRow({
        ...catalogOffer,
        prices: {
          ...catalogOffer.prices,
          promotionLabel: "Gratis Kart Fiyatı",
        },
      });
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        1200,
      );
      const memberTier = (
        await db.query("SELECT supplier_price_tier FROM product_cost_mappings")
      ).rows[0].supplier_price_tier;
      assert.equal(memberTier.type, "GRATIS_GOLD_PLATINUM_ONLINE");
      assert.equal(memberTier.program, "GRATIS_CARD");
      await db.query(
        "UPDATE products SET data_complete=TRUE WHERE barcode='G'",
      );
      assert.equal((await products.get("G")).data_complete, true);

      // Same offer, changed provider label. Keep normal and effective prices separate.
      const campaign = {
        ...catalogOffer,
        prices: {
          ...catalogOffer.prices,
          promotionLabel: "Kampanya Fiyatı",
          promotionPrice: 48000,
        },
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        await importRow(campaign);
        const {
          rows: [{ normal, effective, program }],
        } = await db.query(
          "SELECT f.current_price normal,m.effective_unit_cost effective,m.supplier_price_tier->>'program' program FROM file_market_items f CROSS JOIN product_cost_mappings m WHERE f.id=$1",
          [offerId],
        );
        assert.equal(+normal, 1200);
        assert.equal(effective, "480.0000");
        assert.equal(program, "GRATIS_CARD");
        await db.query(
          "UPDATE products SET data_complete=TRUE WHERE barcode='G'",
        );
        const refreshed = await products.get("G");
        assert.equal(refreshed.data_complete, true);
        assert.equal(+refreshed.calculated_product_cost, 960);
      }
      await importRow({
        ...campaign,
        prices: { ...campaign.prices, discountedText: "2 Al 1 Öde" },
      });
      assert.equal(+(await products.get("G")).calculated_product_cost, 2400);

      await importRow({
        ...catalogOffer,
        prices: { ...catalogOffer.prices, discountedText: "2 Al 1 Öde" },
      });
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        2400,
      );

      await db.query("UPDATE product_cost_mappings SET quantity=5");
      await db.query(
        "INSERT INTO system_settings(key,value) VALUES('gratis_gold_platinum_terms',$1::jsonb)",
        [JSON.stringify({ 10216718: terms })],
      );
      await importRow(source);
      assert.equal(
        (
          await db.query(
            "SELECT effective_unit_cost FROM product_cost_mappings",
          )
        ).rows[0].effective_unit_cost,
        "480.0000",
      );
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        2400,
      );
      const missingFromSnapshot = await mapping.importSupplierItems(
        "GRATIS",
        [
          productRow(
            { ...source, id: "10216720" },
            { observedAt: new Date().toISOString() },
          ),
        ],
        { replaceAvailability: true },
      );
      assert.ok(
        missingFromSnapshot.recalculated_products.some(
          (row) => row.barcode === "G",
        ),
      );
      assert.equal((await products.get("G")).calculated_product_cost, null);
      await importRow({ ...source, stockStatus: "OUT_OF_STOCK" });
      assert.equal(
        Number((await products.get("G")).calculated_product_cost),
        2400,
      );
      await db.query(
        "INSERT INTO system_settings(key,value) VALUES('gratis_catalog_identity_writes','true')",
      );
      const neverPriced = await importRow({
        ...source,
        id: "10216719",
        name: "Gratis No Observed Price 100 ml",
        prices: {},
      });
      assert.equal(neverPriced.created, 1);
      const unknownOffer = (
        await repository.listSupplierItems({
          supplierCode: "GRATIS",
          view: "selector",
          search: "No Observed Price",
        })
      ).items[0];
      assert.equal(unknownOffer.current_price, null);
      assert.equal(unknownOffer.selection_state, "IDENTITY_ONLY");
      await db.query(
        "INSERT INTO products(marketplace,barcode,my_price,commission_rate) VALUES('HEPSIBURADA','G-UNKNOWN',3500,17)",
      );
      const identityPayload = {
        ...payload,
        marketplace: "HEPSIBURADA",
        barcode: "G-UNKNOWN",
        supplierOfferId: unknownOffer.id,
      };
      const identity = await operations.preview(operationType, identityPayload);
      await operations.apply({
        operationType,
        payload: identityPayload,
        actor: "local-tester",
        reason: "test first unknown",
        idempotencyKey: "gratis-first-unknown",
        previewFingerprint: identity.previewFingerprint,
      });
      const breakdown = await products.breakdown("G-UNKNOWN", "HEPSIBURADA");
      assert.equal(breakdown.mappings[0].unit_cost, null);
      assert.equal(breakdown.product.data_complete, false);
      assert.equal(breakdown.product.calculated_product_cost, null);
      const page = await products.list({
        marketplace: "HEPSIBURADA",
        page: 1,
        limit: 10,
      });
      assert.equal(page.items[0].data_status, "SUPPLIER_COST_UNKNOWN");
      assert.equal(page.items[0].min_price, null);
      assert.equal(page.items[0].calculated_product_cost, null);

      assert.equal(
        (
          await db.query(
            "SELECT COUNT(*)::int c FROM file_market_price_history WHERE file_market_item_id=$1",
            [unknownOffer.id],
          )
        ).rows[0].c,
        0,
      );
      const recipe = await operations.preview("REPLACE_PRODUCT_COST_RECIPE", {
        marketplace: "HEPSIBURADA",
        barcode: "G-UNKNOWN",
        components: [
          {
            costItemId: Number(breakdown.mappings[0].cost_item_id),
            quantity: 1,
          },
        ],
      });
      assert.equal(recipe.impact.currentTotals.cost, null);
      assert.equal(recipe.impact.proposedTotals.cost, null);
      await assert.rejects(migrate("down", db), /contains null values/);
      assert.equal(
        (
          await db.query(
            "SELECT version FROM schema_migrations ORDER BY version DESC LIMIT 1",
          )
        ).rows[0].version,
        "045_gratis_catalog_identity",
      );
    } finally {
      await db.end();
    }
  },
);

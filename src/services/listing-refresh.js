const { transactionFor } = require("../utils/transaction");

// Only compare fields a listing page owns. In particular, buybox_updated_at,
// updated_at, learned parameters and a new contribution target are not price
// observations. Using them as a revision would discard valid refreshes.
const revision = `jsonb_build_array(id::text,marketplace_product_id,merchant_sku,
 hb_sku,listing_id,catalog_gtin,product_name,category_name,category_id,brand,
 my_price,list_price,commission_rate,stock_quantity,archived,locked,on_sale,
 approved,is_active,last_price_change_at)::text`;
const inputs =
  "my_price,commission_rate,product_name,brand,category_name,category_id,hb_sku,catalog_gtin";
const columns = `barcode,${inputs},${revision} AS version`;

async function read(db, market, barcodes) {
  // Only the original HB links may be detached on a platform identity swap.
  const links =
    !barcodes && market === "HEPSIBURADA"
      ? `, ARRAY(SELECT link.id::text||':'||link.xmin::text
         FROM product_cost_mappings link
         WHERE link.marketplace=products.marketplace AND link.barcode=products.barcode
         ORDER BY link.id) AS links`
      : "";
  const result = await db.query(
    `SELECT ${columns}${links} FROM products WHERE marketplace=$1${barcodes ? " AND barcode=ANY($2::text[]) ORDER BY barcode FOR UPDATE" : ""}`,
    barcodes ? [market, barcodes] : [market],
  );
  return new Map(result.rows.map((p) => [p.barcode, p]));
}

async function listingRefresh(db, engine, market) {
  const start = await read(db, market);
  const transaction = transactionFor(db);
  const skipped = new Set();
  return {
    skipped,
    // No connections, locks or transactions over a provider call.
    async publish(writes) {
      let successful = 0;
      for (let offset = 0; offset < writes.length; offset += 100) {
        const page = writes.slice(offset, offset + 100);
        await transaction(async (client) => {
          const current = await read(
            client,
            market,
            page.map((x) => x.barcode),
          );
          const changedKeys = new Set(),
            incomplete = new Map();
          for (const { barcode, write } of page) {
            const row = current.get(barcode);
            if (row?.version !== start.get(barcode)?.version) {
              skipped.add(barcode);
              continue;
            }
            // If the key did not exist at lock time, ON CONFLICT must not
            // overwrite a concurrent first insert.
            let saved;
            const upsert = async (sql, values) => {
              const result = await client.query(
                `${sql} WHERE $${values.length + 1}::boolean RETURNING ${inputs}`,
                [...values, Boolean(row)],
              );
              saved = result.rows[0];
              if (!saved) {
                skipped.add(barcode);
                return false;
              }
              return true;
            };
            const links = start.get(barcode)?.links || [];
            const status = await write(client, upsert, row, links);
            if (status === "CONCURRENT_RECIPE") {
              skipped.add(barcode);
              continue;
            }
            if (!saved) continue;
            const changed =
              !row || inputs.split(",").some((key) => row[key] !== saved[key]);
            if (changed || status === "HB_IDENTITY_CHANGED")
              changedKeys.add(barcode);
            if (status) incomplete.set(barcode, status);
            successful++;
            current.delete(barcode);
          }
          const keys = [...changedKeys];
          if (keys.length) {
            // No SKU-by-SKU cost queries. A page gets one bounded recalculation.
            const next = await engine.recalculate(
              keys.length === 1 ? keys[0] : keys,
              client,
              market,
              new Map(),
            );
            if (next.processed !== keys.length)
              throw new Error("İlan ekonomisi güncellenemedi");
          }
          if (incomplete.size) {
            await client.query(
              `UPDATE products p SET data_status=r.status,
                needs_cost_mapping=TRUE,data_complete=FALSE,calculated_net_profit=NULL,calculated_net_margin=NULL
              FROM unnest($2::text[],$3::text[]) AS r(barcode,status)
              WHERE p.marketplace=$1 AND p.barcode=r.barcode`,
              [market, [...incomplete.keys()], [...incomplete.values()]],
            );
          }
        });
      }
      return successful;
    },
    async finish(seen, statement) {
      if (!seen.size) return;
      // A delayed snapshot must not archive a concurrent insert or change.
      const missing = [...start.keys()].filter((b) => !seen.has(b));
      await transaction(async (client) => {
        const current = missing.length
          ? await read(client, market, missing)
          : new Map();
        const same = missing.filter(
          (b) => current.get(b)?.version === start.get(b).version,
        );
        await client.query(statement + " AND barcode=ANY($2::text[])", [
          [...seen],
          same,
        ]);
      });
    },
  };
}

module.exports = { listingRefresh };

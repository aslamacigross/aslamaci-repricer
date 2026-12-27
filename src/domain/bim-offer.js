// Vendor product IDs and even globalCatalogID can move with a store.
// Preserve the existing ERP offer and require the full article/EAN and variant.
function mappedBimRows(links, observations) {
  const grouped = new Map();
  for (const item of observations) {
    const sku = item.raw_data?.attributes?.sku;
    if (!/^\d+-\d{13}$/.test(sku)) continue;
    if (!grouped.has(sku)) grouped.set(sku, []);
    grouped.get(sku).push(item);
  }
  const matches = [];
  for (const old of links) {
    const sku = old.raw_data?.attributes?.sku;
    const rows = grouped.get(sku);
    if (!rows?.length) continue;
    const row = rows[0],
      info = row.raw_data;
    const standard = info.original_price ?? row.current_price;
    if (
      info.provider !== "yemeksepeti-bim-graphql" ||
      !info.product_id ||
      !info.vendor_id ||
      !Number.isFinite(standard) ||
      standard <= 0 ||
      rows.some(
        (x) =>
          x.availability !== "AVAILABLE" ||
          x.product_name !== old.product_name ||
          x.raw_data?.provider !== info.provider ||
          x.raw_data.vendor_id !== info.vendor_id ||
          x.raw_data.product_id !== info.product_id ||
          (x.raw_data.original_price ?? x.current_price) !== standard ||
          !Number.isFinite(x.current_price) ||
          x.current_price <= 0 ||
          x.current_price > standard ||
          (x.raw_data.original_price == null &&
            x.raw_data.active_campaigns?.length),
      )
    )
      continue;
    if (
      !(
        Date.parse(row.observed_at) >
        (old.last_seen_at ? Date.parse(old.last_seen_at) : 0)
      )
    )
      continue;
    matches.push({
      ...row,
      source_key: old.source_key,
      current_price: standard,
      raw_data: {
        ...info,
        store_price: row.current_price,
        previous_store_key: old.source_key,
      },
    });
  }
  return matches;
}
module.exports = { mappedBimRows };

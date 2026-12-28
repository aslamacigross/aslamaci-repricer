// Vendor product IDs and even globalCatalogID can move with a store.
// Preserve the existing ERP offer and require the full article/EAN and variant.
function mappedBimRows(links, observations) {
  const grouped = new Map();
  for (const item of observations) {
    const sku = item.raw_data?.attributes?.sku;
    if (!/^\d+-(?:\d{8}|\d{13})$/.test(sku)) continue;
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
        (old.last_seen_at ? new Date(old.last_seen_at).getTime() : 0)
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

// The feed carries a store-local productID, a global ID that also changed
// between the two stores, and a durable article + GTIN (or article + PLU).
const conflicts = require("../../data/bim-lbps-conflicts.json");
const article = (item) => item?.raw_data?.attributes?.sku;
function familyAndName(item) {
  const sku = article(item);
  return typeof sku === "string" && sku.includes("-")
    ? sku.split("-")[0] + "/" + item.product_name
    : null;
}
function barcode(sku) {
  const code = typeof sku === "string" ? sku.split("-")[1] : null;
  if (!/^(?:\d{8}|\d{13})$/.test(code)) return null;
  const sum = [...code]
    .reverse()
    .reduce((s, d, i) => s + Number(d) * (i % 2 ? 3 : 1), 0);
  return sum % 10 === 0 ? code : null;
}

function index(rows, key) {
  const map = new Map();
  for (const item of rows) {
    const id = key(item);
    if (!id) continue;
    if (!map.has(id)) map.set(id, []);
    map.get(id).push(item);
  }
  return map;
}

// Used under the supplier import transaction. Retain the ERP identity,
// including when an old source_key has already been relinked to a new store.
function reconcileBimCatalog(existing, rows) {
  const incoming = index(rows, article);
  const bySku = index(existing, article);
  const byFamilyName = index(existing, familyAndName);
  const byKey = index(existing, (x) => x.source_key);
  const byId = index(existing, (x) =>
    x.raw_data?.vendor_id === "lbps" ? String(x.raw_data.product_id) : null,
  );
  const byBarcode = index(
    existing,
    (x) => barcode(article(x)) || x.raw_data?.barcode,
  );
  const incomingKeys = index(rows, (r) => r.source_key);
  const incomingBarcodes = index(rows, (x) => barcode(article(x)));
  const observations = [],
    held = [],
    verified = new Set();
  for (const row of rows) {
    const sku = article(row),
      info = row.raw_data;
    const hold = (reason) => held.push({ sourceKey: row.source_key, reason });
    const stamp = Date.parse(row.observed_at);
    if (
      info?.provider !== "yemeksepeti-bim-graphql" ||
      info.vendor_id !== "lbps" ||
      !info.product_id ||
      !row.product_name?.trim() ||
      row.source_key !== "bim-yemeksepeti:" + info.product_id ||
      typeof sku !== "string" ||
      !/^\d+-[0-9A-Z]+$/.test(sku) ||
      !Number.isFinite(stamp)
    ) {
      hold("IDENTITY");
      continue;
    }
    const code = barcode(sku);
    if (
      incoming.get(sku).length !== 1 ||
      incomingKeys.get(row.source_key).length !== 1 ||
      (code && incomingBarcodes.get(code).length !== 1)
    ) {
      hold("DUPLICATE_ID");
      continue;
    }
    const same = bySku.get(sku) || [];
    // Identical article family and title with a different barcode can be a
    // pack change or a renumbering. Neither clone nor relink it automatically.
    if (!same.length && byFamilyName.has(familyAndName(row))) {
      hold("ARTICLE_BARCODE_CHANGED");
      continue;
    }
    const candidates = same.filter(
      (x) => x.availability !== "MERGED" && x.product_name === row.product_name,
    );
    const old = candidates[0];
    if (same.length && candidates.length !== 1) {
      hold("VARIANT");
      continue;
    }
    const occupied = [
      ...(byKey.get(row.source_key) || []),
      ...(byId.get(String(info.product_id)) || []),
    ];
    if (
      occupied.some((x) => x !== old) ||
      (code && byBarcode.get(code)?.some((x) => article(x) !== sku)) ||
      (old?.raw_data?.barcode && old.raw_data.barcode !== code)
    ) {
      hold("KEY_CONFLICT");
      continue;
    }
    if (old && !(stamp > new Date(old.last_seen_at).getTime())) {
      hold("OLDER_OR_REPEAT");
      continue;
    }
    const standard = info.original_price ?? row.current_price;
    if (
      !Number.isFinite(standard) ||
      !Number.isFinite(row.current_price) ||
      row.current_price <= 0 ||
      standard < row.current_price ||
      (info.original_price == null && info.active_campaigns?.length)
    ) {
      hold("STANDARD_PRICE");
      continue;
    }
    const sourceKey = old?.source_key || row.source_key;
    const attrs = old?.raw_data?.attributes;
    if (
      old?.linked &&
      ((attrs.baseUnit && attrs.baseUnit !== info.attributes.baseUnit) ||
        (attrs.baseContentValue &&
          attrs.baseContentValue !== info.attributes.baseContentValue))
    ) {
      // Do not overwrite the evidence that made this comparison fail. A
      // second run with the same new pack must still fail the same check.
      hold("PACK_CHANGED");
      continue;
    }
    const eligible =
      old &&
      code &&
      same.length === 1 &&
      mappedBimRows([old], [row]).length === 1;
    if (eligible) verified.add(sourceKey);
    observations.push({
      ...row,
      source_key: sourceKey,
      current_price: standard,
      raw_data: {
        ...info,
        ...(code ? { barcode: code } : {}),
        store_price: row.current_price,
        ...(old && sourceKey !== row.source_key
          ? {
              previous_store_key: sourceKey,
              previous_vendor_id:
                old.raw_data.previous_vendor_id || old.raw_data.vendor_id,
            }
          : {}),
      },
    });
  }
  return { observations, verified, held };
}

// Scope only the unresolved legacy associations from the store comparison.
// The catalog retains the observed price while their recipe costs stay intact.
function bimLegacyConflict(row, costCode) {
  return conflicts.find(
    (x) =>
      x.sourceKey === row.source_key &&
      x.article === article(row) &&
      x.costCode === costCode,
  )?.reason;
}
module.exports = { mappedBimRows, reconcileBimCatalog, bimLegacyConflict };

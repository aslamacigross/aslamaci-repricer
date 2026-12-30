const { HepsiburadaPilotPolicy } = require("../domain/hepsiburada-pilot");
const { env } = require("../config/env");
const logger = require("../config/logger");
const { listingRefresh } = require("./listing-refresh");
const { CostEngineService } = require("./cost-engine.service");
const { roundMoney } = require("../utils/numbers");
const { canonicalGtin } = require("../domain/catalog-gtin");
const { normalizeBuyboxOrders } = require("./hepsiburada.service");
const {
  findOwnBuyboxOrder,
  merchantId,
} = require("../domain/hepsiburada-merchant-identity");
const {
  ObservationPersistenceService,
  emptyCounters,
} = require("./observation-persistence.service");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hasText(value) {
  return String(value || "").trim() !== "";
}

function blankToNull(value) {
  const text = String(value ?? "").trim();
  return text ? text : null;
}

function mergeObservationCounters(target, source) {
  for (const [table, counters] of Object.entries(source || {}))
    for (const [name, count] of Object.entries(counters || {}))
      target[table][name] += Number(count) || 0;
}

function normalizedSellerName(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLocaleUpperCase("tr-TR");
}

function firstValue(source, keys, fallback = "") {
  for (const key of keys) {
    const value = key
      .split(".")
      .reduce((object, part) => object?.[part], source);
    if (value !== undefined && value !== null && String(value).trim() !== "")
      return value;
  }
  return fallback;
}

function hepsiburadaListingBarcode(listing) {
  return String(
    firstValue(listing, [
      "merchantSku",
      "merchantSKU",
      "merchantStockCode",
      "merchantSkuCode",
      "stockCode",
    ]),
  ).trim();
}

function hepsiburadaListingHbSku(listing) {
  return String(
    firstValue(listing, [
      "hbSku",
      "hepsiburadaSku",
      "sku",
      "productSku",
      "variantSku",
    ]),
  ).trim();
}

function hepsiburadaListingId(listing) {
  return String(firstValue(listing, ["listingId", "id"], "")).trim();
}

function hepsiburadaListingPlatformId(listing) {
  return String(
    firstValue(listing, [
      "hbSku",
      "hepsiburadaSku",
      "sku",
      "productId",
      "listingId",
      "variantGroupId",
    ]),
  ).trim();
}

function isHepsiburadaPlatformIdentifier(value) {
  return /^HBC?V[0-9A-Z]+$/i.test(String(value || "").trim());
}

function hepsiburadaCatalogBarcode(product) {
  return String(
    firstValue(product, [
      "barcode",
      "productBarcode",
      "gtin",
      "ean",
      "gtin13",
      "ean13",
    ]),
  ).trim();
}

function hepsiburadaVerifiedCatalogGtin(product) {
  for (const [field, source] of [
    ["gtin", "HEPSIBURADA_CATALOG_API:gtin"],
    ["ean", "HEPSIBURADA_CATALOG_API:ean"],
    ["gtin13", "HEPSIBURADA_CATALOG_API:gtin13"],
    ["ean13", "HEPSIBURADA_CATALOG_API:ean13"],
  ]) {
    const gtin = canonicalGtin(product?.[field]);
    if (gtin) return { gtin, source };
  }
  return { gtin: "", source: "" };
}

function hepsiburadaCatalogPlatformId(product) {
  return String(
    firstValue(product, [
      "hbSku",
      "hepsiburadaSku",
      "matchedHbProductInfo.0.hbSku",
      "matchedHbProductInfo.hbSku",
      "productId",
      "variantGroupId",
    ]),
  ).trim();
}

function normalizedKey(value) {
  return String(value || "")
    .trim()
    .toUpperCase();
}

function matchedHbProductInfos(product) {
  const matched =
    product?.matchedHbProductInfo ||
    product?.matchedHBProductInfo ||
    product?.matchedProductInfo ||
    product?.matchedProductInfos;
  if (Array.isArray(matched)) return matched.filter(Boolean);
  return matched && typeof matched === "object" ? [matched] : [];
}

function metadataIndexCandidates(product) {
  const matched = matchedHbProductInfos(product);
  if (!matched.length) return [product];
  return [
    product,
    ...matched.map((info) => ({
      ...product,
      ...info,
      merchantSku: product?.merchantSku || product?.merchantSKU,
      matchedHbProductInfo: [info],
      hbSku: info?.hbSku || info?.hepsiburadaSku || product?.hbSku,
      hepsiburadaSku:
        info?.hepsiburadaSku || info?.hbSku || product?.hepsiburadaSku,
      productName:
        info?.productName || info?.name || info?.title || product?.productName,
      brand: info?.brand || info?.brandName || product?.brand,
      categoryName: info?.categoryName || product?.categoryName,
      categoryId: info?.categoryId || product?.categoryId,
      images: info?.images || product?.images,
    })),
  ];
}

function metadataIndexKeys(product) {
  return [
    product?.merchantSku,
    product?.merchantSKU,
    product?.merchantSkuCode,
    product?.merchantStockCode,
    product?.sku,
    product?.stockCode,
    product?.barcode,
    product?.hbSku,
    product?.hbsku,
    product?.hepsiburadaSku,
    product?.productSku,
    product?.variantSku,
    product?.productId,
    product?.listingId,
    product?.variantGroupId,
  ];
}

function addMetadataIndex(index, product) {
  for (const candidate of metadataIndexCandidates(product)) {
    for (const key of metadataIndexKeys(candidate)) {
      const normalized = normalizedKey(key);
      if (!normalized) continue;
      const existing = index.get(normalized);
      if (
        !existing ||
        (!hasUsefulHepsiburadaMetadata(existing) &&
          hasUsefulHepsiburadaMetadata(candidate))
      )
        index.set(normalized, candidate);
    }
  }
}

function metadataForListing(index, listing) {
  return (
    index.get(normalizedKey(listing?.merchantSku)) ||
    index.get(normalizedKey(listing?.merchantSKU)) ||
    index.get(normalizedKey(hepsiburadaListingHbSku(listing))) ||
    index.get(normalizedKey(hepsiburadaListingPlatformId(listing))) ||
    index.get(normalizedKey(listing?.productId)) ||
    null
  );
}

function hasUsefulHepsiburadaMetadata(product) {
  if (!product) return false;
  return Boolean(
    firstValue(product, [
      "productName",
      "name",
      "title",
      "product.name",
      "matchedHbProductInfo.0.productName",
      "matchedHbProductInfo.productName",
      "brand",
      "brandName",
      "matchedHbProductInfo.0.brand",
      "matchedHbProductInfo.brand",
      "categoryName",
      "category.name",
    ]) || enrichedImageValue({}, product),
  );
}

function betterHepsiburadaMetadata(current, candidate) {
  if (!candidate) return current || null;
  if (!current) return candidate;
  return hasUsefulHepsiburadaMetadata(candidate) ? candidate : current;
}

// Commission identity must not follow generic metadata (e.g. variant group).
function skuRates(rows) {
  const index = new Map();
  for (const row of rows) {
    for (const key of new Set(
      metadataIndexKeys(row)
        .slice(0, 12)
        .filter(Boolean)
        .map((k) => String(k).trim()),
    )) {
      if (!index.has(key)) index.set(key, []);
      index.get(key).push(row);
    }
  }
  return (listing) => {
    const merchant = hepsiburadaListingBarcode(listing);
    const hb = hepsiburadaListingHbSku(listing);
    const found = new Set([
      ...(index.get(merchant) || []),
      ...(index.get(hb) || []),
    ]);
    if (!found.size) return commissionRateValue(listing);
    const rates = new Set();
    for (const row of found) {
      const keys = metadataIndexKeys(row);
      if (
        keys
          .slice(0, 4)
          .some((x) => x != null && String(x).trim() !== merchant) ||
        keys.slice(7, 12).some((x) => x != null && String(x).trim() !== hb) ||
        (hasText(row.sku) &&
          ![hb, merchant].includes(String(row.sku).trim())) ||
        [row.merchantId, row.sellerId].some(
          (id) =>
            hasText(id) &&
            merchantId(id) !== merchantId(env.hepsiburadaMerchantId),
        )
      )
        return null;
      rates.add(commissionRateValue(row));
    }
    return rates.size === 1 ? [...rates][0] : null;
  };
}
function commissionRateValue(source) {
  // Stored HB percentages are net. Never route a gross/ambiguous signal
  // through this field, including the fallback on an authenticated listing.
  if (
    [
      source.commissionRateIncludesVat,
      source.commissionVatIncluded,
      source.commission?.vatIncluded,
    ].some((flag) => flag != null && flag !== false)
  )
    return null;
  const values = [
    source.commissionRate,
    source.commissionrate,
    source.commission_rate,
    source.commission,
    source.rate,
    source.commission?.rate,
    source.commission?.value,
    source.commission?.percentage,
    source.commissionRate?.value,
    source.commissionPercentage,
    source.commissionPercent,
  ].filter((v) => v != null && typeof v !== "object" && v !== "");
  const value = Number(values[0]);
  if (
    !Number.isFinite(value) ||
    value <= 0 ||
    value >= 100 ||
    !values.every(
      (v) =>
        (typeof v === "number" || typeof v === "string") && Number(v) === value,
    )
  )
    return null;
  return value;
}

function hepsiburadaListingPrice(listing) {
  const value = firstValue(listing, [
    "price",
    "salePrice",
    "unitPrice",
    "merchantUnitPrice",
    "listingPrice",
    "price.amount",
    "price.value",
  ]);
  return Number(value) || 0;
}

function hepsiburadaListingStock(listing) {
  const value = firstValue(listing, [
    "availableStock",
    "stock",
    "quantity",
    "availableQuantity",
    "inventory",
  ]);
  return Number(value) || 0;
}

function hepsiburadaListingBuybox(listing) {
  const competition =
    listing?.buybox || listing?.buyBox || listing?.competition;
  const buyboxPrice = Number(
    firstValue(competition || {}, ["price", "buyboxPrice", "winningPrice"]),
  );
  const secondPrice = Number(firstValue(competition || {}, ["secondPrice"]));
  const thirdPrice = Number(firstValue(competition || {}, ["thirdPrice"]));
  const rank = Number(firstValue(competition || {}, ["rank"]));
  const sellerCount = Number(firstValue(competition || {}, ["sellerCount"]));
  return {
    buyboxPrice:
      Number.isFinite(buyboxPrice) && buyboxPrice > 0 ? buyboxPrice : null,
    secondPrice:
      Number.isFinite(secondPrice) && secondPrice > 0 ? secondPrice : null,
    thirdPrice:
      Number.isFinite(thirdPrice) && thirdPrice > 0 ? thirdPrice : null,
    rank: Number.isFinite(rank) && rank > 0 ? rank : null,
    hasMultipleSeller: Number.isFinite(sellerCount) ? sellerCount > 1 : null,
  };
}

function enrichedListingValue(
  listing,
  fallback,
  keys,
  fallbackKey,
  empty = "",
) {
  const listingValue = firstValue(listing, keys, null);
  if (listingValue !== null) return listingValue;
  return firstValue(fallback, [...keys, fallbackKey], empty);
}

function normalizeImageUrl(value) {
  if (!value) return null;
  const raw =
    typeof value === "string"
      ? value
      : value.url ||
        value.imageUrl ||
        value.link ||
        value.href ||
        value.path ||
        "";
  const text = String(raw || "").trim();
  if (!text) return null;
  return text.replace("{size}", "500");
}

function enrichedImageValue(listing, fallback) {
  const listingImage = firstValue(listing, [
    "imageUrl",
    "mainImageUrl",
    "images.0",
    "images.0.url",
    "product.imageUrl",
    "product.images.0",
    "product.images.0.url",
  ]);
  const fallbackImage =
    fallback?.images?.[0] ||
    fallback?.matchedHbProductInfo?.[0]?.images?.[0] ||
    fallback?.matchedHbProductInfo?.images?.[0] ||
    fallback?.imageUrl ||
    fallback?.mainImageUrl ||
    fallback?.product_image_url ||
    null;
  return normalizeImageUrl(listingImage) || normalizeImageUrl(fallbackImage);
}

function persistentMetadataObject(row) {
  const image = blankToNull(row.product_image_url);
  return {
    merchantSku: row.merchant_sku || row.barcode,
    hbSku: row.hb_sku || row.marketplace_product_id,
    hepsiburadaSku: row.hb_sku || row.marketplace_product_id,
    listingId: row.listing_id,
    productId: row.marketplace_product_id,
    barcode: row.catalog_gtin || "",
    gtin: row.catalog_gtin || "",
    productName: row.product_name,
    brand: row.brand,
    categoryName: row.category_name,
    categoryId: row.category_id,
    imageUrl: image,
    product_image_url: image,
    images: image ? [image] : [],
  };
}

function sourcedMetadata(product, source, confidence) {
  if (!product) return null;
  return {
    ...product,
    metadataSource: product.metadataSource || source,
    metadataConfidence:
      product.metadataConfidence == null
        ? confidence
        : product.metadataConfidence,
  };
}

function addPersistentMetadataIndex(index, row) {
  const metadata = persistentMetadataObject(row);
  for (const [type, value] of [
    ["hb_sku", row.hb_sku],
    ["marketplace_product_id", row.marketplace_product_id],
    ["listing_id", row.listing_id],
    ["catalog_gtin", row.catalog_gtin],
    ["merchant_sku", row.merchant_sku || row.barcode],
  ]) {
    const normalized = normalizedKey(value);
    if (!normalized) continue;
    index.set(`${type}:${normalized}`, metadata);
  }
}

function persistentMetadataForListing(index, listing) {
  const hbSku = hepsiburadaListingHbSku(listing);
  const platformId = hepsiburadaListingPlatformId(listing);
  const listingId = hepsiburadaListingId(listing);
  const merchantSku = hepsiburadaListingBarcode(listing);
  const keys = [
    ["hb_sku", hbSku],
    ["marketplace_product_id", platformId],
    ["listing_id", listingId],
  ];
  if (!hbSku && !platformId && !listingId)
    keys.push(["merchant_sku", merchantSku]);
  for (const [type, value] of keys) {
    const normalized = normalizedKey(value);
    if (!normalized) continue;
    const metadata = index.get(`${type}:${normalized}`);
    if (metadata) return metadata;
  }
  return null;
}

async function verifiedGtinCrossMarketMetadata(db, gtin) {
  const canonical = canonicalGtin(gtin);
  if (!canonical) return null;
  const row = (
    await db.query(
      `SELECT barcode,product_name,brand,category_name,category_id,
              product_image_url
       FROM products
       WHERE marketplace='TRENDYOL'
         AND barcode=$1
         AND NULLIF(BTRIM(product_name),'') IS NOT NULL
       ORDER BY updated_at DESC NULLS LAST
       LIMIT 1`,
      [canonical],
    )
  ).rows[0];
  if (!row) return null;
  return {
    merchantSku: canonical,
    barcode: canonical,
    gtin: canonical,
    productName: row.product_name,
    brand: row.brand,
    categoryName: row.category_name,
    categoryId: row.category_id,
    imageUrl: row.product_image_url,
    product_image_url: row.product_image_url,
    images: row.product_image_url ? [row.product_image_url] : [],
    metadataSource: "VERIFIED_GTIN_CROSSMARKET",
    metadataConfidence: 0.8,
  };
}

class SyncService {
  constructor({
    db,
    trendyol,
    hepsiburada,
    audit,
    observations,
    hbPilot = new HepsiburadaPilotPolicy(),
    costEngine = new CostEngineService(db),
  }) {
    this.hbPilot = hbPilot;
    this.costEngine = costEngine;
    this.db = db;
    this.trendyol = trendyol;
    this.hepsiburada = hepsiburada;
    this.audit = audit;
    this.observations =
      observations || new ObservationPersistenceService({ db });
  }

  async products() {
    const refresh = await listingRefresh(this.db, this.costEngine, "TRENDYOL");
    let page = 0,
      processed = 0;
    const seenBarcodes = new Set();
    while (true) {
      const data = await this.trendyol.listProducts(page, 100);
      const products = data.content || [];
      const writes = [];
      for (const product of products) {
        const barcode = String(product.barcode || "").trim();
        if (!barcode) continue;
        seenBarcodes.add(barcode);
        const salePrice = Number(product.salePrice) || 0;
        const quantity = Number(product.quantity) || 0;
        const active = Boolean(
          product.approved &&
          product.onSale &&
          !product.archived &&
          !product.locked &&
          quantity > 0 &&
          salePrice > 0,
        );
        writes.push({
          barcode,
          write: async (client, upsert) => {
            await upsert(
              `INSERT INTO products(
	          marketplace,barcode,product_name,brand,category_name,category_id,product_image_url,my_price,list_price,stock_quantity,
	          archived,locked,on_sale,approved,commission_rate,trendyol_commission_rate,base_commission_rate,
	          special_commission_active,special_commission_checked_at,special_commission_note,
	          is_active,updated_at
	        )VALUES(
	          'TRENDYOL',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$14,$14,
	          FALSE,CASE WHEN $14::numeric IS NULL THEN NULL ELSE NOW() END,NULL,$15,NOW()
	        )
	        ON CONFLICT(marketplace,barcode)DO UPDATE SET product_name=EXCLUDED.product_name,brand=EXCLUDED.brand,
	        category_name=EXCLUDED.category_name,category_id=EXCLUDED.category_id,product_image_url=EXCLUDED.product_image_url,
	        my_price=EXCLUDED.my_price,
        list_price=EXCLUDED.list_price,stock_quantity=EXCLUDED.stock_quantity,archived=EXCLUDED.archived,
        locked=EXCLUDED.locked,on_sale=EXCLUDED.on_sale,approved=EXCLUDED.approved,
        commission_rate=EXCLUDED.commission_rate,
        trendyol_commission_rate=EXCLUDED.trendyol_commission_rate,
        base_commission_rate=EXCLUDED.base_commission_rate,
        special_commission_checked_at=EXCLUDED.special_commission_checked_at,
        special_commission_active=FALSE,
        special_commission_note=NULL,
        is_active=EXCLUDED.is_active,updated_at=NOW()`,
              [
                barcode,
                product.title || "",
                product.brand || "",
                product.categoryName || "",
                String(product.pimCategoryId || product.categoryId || ""),
                product.productImageUrl || null,
                salePrice,
                Number(product.listPrice) || 0,
                quantity,
                Boolean(product.archived),
                Boolean(product.locked),
                Boolean(product.onSale),
                Boolean(product.approved),
                product.commission == null ? null : Number(product.commission),
                active,
              ],
            );
          },
        });
      }
      processed += await refresh.publish(writes);
      if (data.last === true || products.length === 0) break;
      page++;
    }
    if (seenBarcodes.size) {
      await refresh.finish(
        seenBarcodes,
        `UPDATE products
         SET is_active=FALSE,on_sale=FALSE,updated_at=NOW()
         WHERE marketplace='TRENDYOL' AND NOT (barcode=ANY($1::text[]))`,
      );
    }
    return {
      processed,
      successful: processed,
      failed: 0,
      ...(refresh.skipped.size
        ? { metadata: { concurrentListingsSkipped: refresh.skipped.size } }
        : {}),
    };
  }

  async hepsiburadaProducts() {
    if (!this.hepsiburada?.configured?.())
      return {
        processed: 0,
        successful: 0,
        failed: 0,
        metadata: { skipped: "HEPSIBURADA_CREDENTIALS_MISSING" },
      };
    const refresh = await listingRefresh(
      this.db,
      this.costEngine,
      "HEPSIBURADA",
    );
    const listings = await this.hepsiburada.fetchAllListings({
      pageSize: 100,
      maxPages: 200,
    });
    let processed = 0;
    const seenBarcodes = new Set();
    let metadataRows = [];
    let metadataError = null;
    let metadataLookupCount = 0;
    let orderMetadataRows = [];
    let orderMetadataError = null;
    let commissionRows = [];
    let commissionError = null;
    if (this.hepsiburada.fetchCommissions) {
      const commissionSkus = listings.flatMap((listing) => [
        listing?.merchantSku,
        listing?.merchantSKU,
        listing?.hbSku,
        listing?.hepsiburadaSku,
      ]);
      try {
        commissionRows =
          await this.hepsiburada.fetchCommissions(commissionSkus);
      } catch (error) {
        commissionError = error.message;
      }
    }
    const commissionForListing = skuRates(commissionRows);
    if (this.hepsiburada.fetchAllMerchantProducts) {
      try {
        metadataRows = await this.hepsiburada.fetchAllMerchantProducts({
          pageSize: 1000,
          maxPages: 200,
        });
      } catch (error) {
        metadataError = error.message;
      }
    }
    const metadataByKey = new Map();
    for (const product of metadataRows)
      addMetadataIndex(metadataByKey, product);
    const orderMetadataByKey = new Map();
    if (this.hepsiburada.fetchOrderMetadata) {
      try {
        orderMetadataRows = await this.hepsiburada.fetchOrderMetadata({
          days: 120,
          limit: 100,
        });
        for (const product of orderMetadataRows)
          addMetadataIndex(orderMetadataByKey, product);
      } catch (error) {
        orderMetadataError = error.message;
      }
    }
    const persistentMetadataByKey = new Map();
    const persistentMetadataRows = (
      await this.db.query(
        `SELECT barcode,merchant_sku,hb_sku,listing_id,marketplace_product_id,
                catalog_gtin,product_name,brand,category_name,category_id,
                product_image_url,product_name_source,brand_source,
                category_name_source,product_image_source
         FROM products
         WHERE marketplace='HEPSIBURADA'
           AND NULLIF(BTRIM(product_name),'') IS NOT NULL`,
      )
    ).rows;
    for (const row of persistentMetadataRows)
      addPersistentMetadataIndex(persistentMetadataByKey, row);
    const syncRows = [];
    let merchantKeyCount = 0;
    let platformKeyFallbackCount = 0;
    const failedMetadataLookupKeys = new Set();
    let metadataLookupSkippedCount = 0;
    let persistentMetadataResolvedCount = 0;
    let publicCatalogResolvedCount = 0;
    let publicCatalogErrorCount = 0;
    let publicCatalogLookupCount = 0;
    let publicCatalogSkippedCount = 0;
    const publicCatalogLookupLimit = Math.max(
      Number(env.hepsiburadaPublicMetadataLookupLimit) || 0,
      0,
    );
    let orderMetadataResolvedCount = 0;
    let verifiedGtinResolvedCount = 0;
    for (const listing of listings) {
      let product = sourcedMetadata(
        metadataForListing(metadataByKey, listing),
        "HB_OFFICIAL_CATALOG",
        0.95,
      );
      if (
        (!product || !hasUsefulHepsiburadaMetadata(product)) &&
        this.hepsiburada.getMerchantProductMetadata
      ) {
        const merchantSku = hepsiburadaListingBarcode(listing);
        const hbSku = hepsiburadaListingHbSku(listing);
        const catalogBarcode = hepsiburadaCatalogBarcode(listing);
        const lookupAttempts = [
          { merchantSku, hbSku, barcode: catalogBarcode },
          { merchantSku, hbSku: "", barcode: "" },
          { merchantSku: "", hbSku, barcode: "" },
          { merchantSku: "", hbSku: "", barcode: catalogBarcode },
        ].filter((attempt, index, attempts) => {
          if (!attempt.merchantSku && !attempt.hbSku && !attempt.barcode)
            return false;
          if (
            !attempt.merchantSku &&
            attempt.hbSku &&
            isHepsiburadaPlatformIdentifier(attempt.hbSku)
          )
            return false;
          if (
            !attempt.merchantSku &&
            !attempt.hbSku &&
            attempt.barcode &&
            isHepsiburadaPlatformIdentifier(attempt.barcode)
          )
            return false;
          const key = `${attempt.merchantSku}|${attempt.hbSku}|${attempt.barcode}`;
          return (
            attempts.findIndex(
              (candidate) =>
                `${candidate.merchantSku}|${candidate.hbSku}|${candidate.barcode}` ===
                key,
            ) === index
          );
        });
        for (const lookup of lookupAttempts) {
          const lookupKey = `${lookup.merchantSku}|${lookup.hbSku}|${lookup.barcode}`;
          if (failedMetadataLookupKeys.has(lookupKey)) {
            metadataLookupSkippedCount++;
            continue;
          }
          try {
            const lookupProduct =
              await this.hepsiburada.getMerchantProductMetadata(lookup);
            metadataLookupCount++;
            if (lookupProduct) {
              metadataRows.push(lookupProduct);
              addMetadataIndex(metadataByKey, lookupProduct);
              product = betterHepsiburadaMetadata(
                product,
                sourcedMetadata(lookupProduct, "HB_OFFICIAL_CATALOG", 0.95),
              );
              if (hasUsefulHepsiburadaMetadata(product)) break;
            }
            if (!hasUsefulHepsiburadaMetadata(lookupProduct))
              failedMetadataLookupKeys.add(lookupKey);
          } catch (error) {
            metadataError ||= error.message;
            failedMetadataLookupKeys.add(lookupKey);
          }
        }
      }
      if (!product || !hasUsefulHepsiburadaMetadata(product)) {
        const persistentProduct = persistentMetadataForListing(
          persistentMetadataByKey,
          listing,
        );
        const resolvedProduct = betterHepsiburadaMetadata(
          product,
          persistentProduct,
        );
        if (
          resolvedProduct !== product &&
          hasUsefulHepsiburadaMetadata(resolvedProduct)
        ) {
          product = sourcedMetadata(resolvedProduct, "PERSISTED_TRUSTED", 0.9);
          persistentMetadataResolvedCount++;
        } else {
          product = resolvedProduct;
        }
      }
      if (
        (!product || !hasUsefulHepsiburadaMetadata(product)) &&
        this.hepsiburada.resolvePublicCatalogMetadata
      ) {
        if (publicCatalogLookupCount >= publicCatalogLookupLimit) {
          publicCatalogSkippedCount++;
        } else {
          try {
            publicCatalogLookupCount++;
            const publicProduct =
              await this.hepsiburada.resolvePublicCatalogMetadata({
                hbSku: hepsiburadaListingHbSku(listing),
                merchantSku: hepsiburadaListingBarcode(listing),
                productId: hepsiburadaListingPlatformId(listing),
                listingId: hepsiburadaListingId(listing),
              });
            if (hasUsefulHepsiburadaMetadata(publicProduct)) {
              product = sourcedMetadata(
                publicProduct,
                "HB_PUBLIC_CATALOG",
                0.82,
              );
              publicCatalogResolvedCount++;
            }
          } catch (error) {
            metadataError ||= error.message;
            publicCatalogErrorCount++;
          }
        }
      }
      if (!product || !hasUsefulHepsiburadaMetadata(product)) {
        const orderProduct = metadataForListing(orderMetadataByKey, listing);
        if (hasUsefulHepsiburadaMetadata(orderProduct)) {
          product = sourcedMetadata(orderProduct, "HB_ORDER_HISTORY", 0.7);
          orderMetadataResolvedCount++;
        }
      }
      const candidateIdentity = product || listing || {};
      const candidateGtin = hepsiburadaVerifiedCatalogGtin(candidateIdentity);
      if (
        (!product || !hasUsefulHepsiburadaMetadata(product)) &&
        candidateGtin.gtin
      ) {
        const crossMarketProduct = await verifiedGtinCrossMarketMetadata(
          this.db,
          candidateGtin.gtin,
        );
        if (hasUsefulHepsiburadaMetadata(crossMarketProduct)) {
          product = crossMarketProduct;
          verifiedGtinResolvedCount++;
        }
      }
      syncRows.push({
        product: product || null,
        listing,
      });
    }
    let commissionMatched = 0;
    let commissionMissing = 0;
    const commissionMissingSamples = [];
    const writes = [];
    for (const row of syncRows) {
      const { listing, product } = row;
      const merchantSku = hepsiburadaListingBarcode(listing);
      const hbSku = hepsiburadaListingHbSku(listing);
      const barcode =
        merchantSku ||
        (product ? hepsiburadaCatalogBarcode(product) : "") ||
        hbSku;
      if (!barcode) continue;
      if (merchantSku) merchantKeyCount++;
      else platformKeyFallbackCount++;
      const platformId =
        (product ? hepsiburadaCatalogPlatformId(product) : "") ||
        hepsiburadaListingPlatformId(listing);
      const fallbackProduct =
        product || metadataForListing(metadataByKey, listing);
      const catalogIdentity = hepsiburadaVerifiedCatalogGtin(product || {});
      const resolvedProductName = blankToNull(
        enrichedListingValue(
          listing,
          fallbackProduct,
          [
            "productName",
            "name",
            "title",
            "product.name",
            "matchedHbProductInfo.0.productName",
          ],
          fallbackProduct?.productName ? "productName" : "product_name",
        ),
      );
      const resolvedBrand = blankToNull(
        enrichedListingValue(
          listing,
          fallbackProduct,
          [
            "brand",
            "brandName",
            "product.brand",
            "matchedHbProductInfo.0.brand",
          ],
          "brand",
        ),
      );
      const resolvedCategoryName = blankToNull(
        enrichedListingValue(
          listing,
          fallbackProduct,
          ["categoryName", "category.name", "product.categoryName"],
          "category_name",
        ),
      );
      const resolvedCategoryId = blankToNull(
        enrichedListingValue(
          listing,
          fallbackProduct,
          ["categoryId", "category.id", "product.categoryId"],
          "category_id",
        ),
      );
      const resolvedImage = blankToNull(
        enrichedImageValue(listing, fallbackProduct),
      );
      const metadataSource = product?.metadataSource || null;
      const metadataSourceGroup =
        metadataSource === "HB_OFFICIAL_CATALOG"
          ? "HB_OFFICIAL_API"
          : metadataSource === "PERSISTED_TRUSTED"
            ? "PERSISTED_TRUSTED"
            : metadataSource === "HB_PUBLIC_CATALOG" ||
                metadataSource === "HB_ORDER_HISTORY" ||
                metadataSource === "VERIFIED_GTIN_CROSSMARKET"
              ? "DEGRADED_FALLBACK"
              : null;
      const resolvedProductNameSource = resolvedProductName
        ? metadataSourceGroup
        : null;
      const resolvedBrandSource = resolvedBrand ? metadataSourceGroup : null;
      const resolvedCategoryNameSource = resolvedCategoryName
        ? metadataSourceGroup
        : null;
      const resolvedImageSource = resolvedImage ? metadataSourceGroup : null;
      seenBarcodes.add(barcode);
      const saleSource = Object.keys(listing || {}).length ? listing : product;
      const salePrice = hepsiburadaListingPrice(saleSource || {});
      const quantity = hepsiburadaListingStock(saleSource || {});
      const buybox = {
        buyboxPrice: null,
        secondPrice: null,
        thirdPrice: null,
        rank: null,
        hasMultipleSeller: null,
      };
      const commissionRate = commissionForListing(listing);
      if (commissionRate) commissionMatched++;
      else {
        commissionMissing++;
        if (commissionMissingSamples.length < 25)
          commissionMissingSamples.push(barcode);
      }
      const status = String(
        firstValue(saleSource, ["status", "listingStatus", "saleStatus"], ""),
      ).toUpperCase();
      const salable =
        typeof listing.isSalable === "boolean" ? listing.isSalable : null;
      const archived = ["DELETED", "ARCHIVED", "CLOSED"].includes(status);
      const approved = !["REJECTED", "BLOCKED"].includes(status);
      const onSale =
        salable !== false &&
        !archived &&
        !["PASSIVE", "INACTIVE"].includes(status);
      const active = approved && onSale && quantity > 0 && salePrice > 0;
      writes.push({
        barcode,
        write: async (client, upsert, existingIdentity, links) => {
          const incomingHbSku = String(hbSku || "").trim();
          const incomingGtin = String(catalogIdentity.gtin || "").trim();
          const existingHbSku = String(existingIdentity?.hb_sku || "").trim();
          const existingGtin = String(
            existingIdentity?.catalog_gtin || "",
          ).trim();
          const identityChanged = Boolean(
            (existingHbSku &&
              incomingHbSku &&
              existingHbSku !== incomingHbSku) ||
            (existingGtin && incomingGtin && existingGtin !== incomingGtin),
          );
          if (identityChanged) {
            const { rows } = await client.query(
              `SELECT id::text||':'||xmin::text AS version FROM product_cost_mappings
                WHERE marketplace='HEPSIBURADA' AND barcode=$1 ORDER BY id FOR UPDATE`,
              [barcode],
            );
            if (
              rows.length !== links.length ||
              rows.some((r, i) => r.version !== links[i])
            )
              return "CONCURRENT_RECIPE";
          }
          if (
            !(await upsert(
              `INSERT INTO products(
          marketplace,barcode,product_name,brand,category_name,category_id,
          product_image_url,marketplace_product_id,my_price,list_price,
          stock_quantity,archived,locked,on_sale,approved,commission_rate,
          buybox_price,second_price,third_price,rank,has_multiple_seller,
          buybox_updated_at,is_active,catalog_gtin,catalog_gtin_source,
          merchant_sku,hb_sku,listing_id,product_name_source,brand_source,
          category_name_source,product_image_source,metadata_refreshed_at,
          updated_at
        )VALUES(
          'HEPSIBURADA',$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,FALSE,$12,$13,$14,
          $15,$16,$17,$18,$19,CASE WHEN $15::numeric IS NULL AND $18::integer IS NULL THEN NULL ELSE NOW() END,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29,CASE WHEN $26::text IS NULL AND $27::text IS NULL AND $28::text IS NULL AND $29::text IS NULL THEN NULL ELSE NOW() END,NOW()
        )
        ON CONFLICT(marketplace,barcode)DO UPDATE SET
          product_name=COALESCE(NULLIF(EXCLUDED.product_name,''),products.product_name),
          brand=COALESCE(NULLIF(EXCLUDED.brand,''),products.brand),
          category_name=COALESCE(NULLIF(EXCLUDED.category_name,''),products.category_name),
          category_id=COALESCE(NULLIF(EXCLUDED.category_id,''),products.category_id),
          product_image_url=COALESCE(NULLIF(EXCLUDED.product_image_url,''),products.product_image_url),
          marketplace_product_id=COALESCE(NULLIF(EXCLUDED.marketplace_product_id,''),products.marketplace_product_id),
          my_price=EXCLUDED.my_price,
          list_price=EXCLUDED.list_price,
          stock_quantity=EXCLUDED.stock_quantity,
          archived=EXCLUDED.archived,
          locked=EXCLUDED.locked,
          on_sale=EXCLUDED.on_sale,
          approved=EXCLUDED.approved,
          commission_rate=EXCLUDED.commission_rate,
          buybox_price=COALESCE(EXCLUDED.buybox_price,products.buybox_price),
          second_price=COALESCE(EXCLUDED.second_price,products.second_price),
          third_price=COALESCE(EXCLUDED.third_price,products.third_price),
          rank=COALESCE(EXCLUDED.rank,products.rank),
          has_multiple_seller=COALESCE(EXCLUDED.has_multiple_seller,products.has_multiple_seller),
          buybox_updated_at=COALESCE(EXCLUDED.buybox_updated_at,products.buybox_updated_at),
          is_active=EXCLUDED.is_active,
          catalog_gtin=COALESCE(
            NULLIF(EXCLUDED.catalog_gtin,''),
            products.catalog_gtin
          ),
          catalog_gtin_source=COALESCE(
            NULLIF(EXCLUDED.catalog_gtin_source,''),
            products.catalog_gtin_source
          ),
          merchant_sku=COALESCE(NULLIF(EXCLUDED.merchant_sku,''),products.merchant_sku),
          hb_sku=COALESCE(NULLIF(EXCLUDED.hb_sku,''),products.hb_sku),
          listing_id=COALESCE(NULLIF(EXCLUDED.listing_id,''),products.listing_id),
          product_name_source=COALESCE(NULLIF(EXCLUDED.product_name_source,''),products.product_name_source),
          brand_source=COALESCE(NULLIF(EXCLUDED.brand_source,''),products.brand_source),
          category_name_source=COALESCE(NULLIF(EXCLUDED.category_name_source,''),products.category_name_source),
          product_image_source=COALESCE(NULLIF(EXCLUDED.product_image_source,''),products.product_image_source),
          metadata_refreshed_at=COALESCE(EXCLUDED.metadata_refreshed_at,products.metadata_refreshed_at),
          updated_at=NOW()`,
              [
                barcode,
                resolvedProductName,
                resolvedBrand,
                resolvedCategoryName,
                resolvedCategoryId,
                resolvedImage,
                platformId,
                salePrice,
                Number(
                  firstValue(
                    listing,
                    ["listPrice", "originalPrice"],
                    salePrice,
                  ),
                ) || salePrice,
                quantity,
                archived,
                onSale,
                approved,
                commissionRate,
                buybox.buyboxPrice,
                buybox.secondPrice,
                buybox.thirdPrice,
                buybox.rank,
                buybox.hasMultipleSeller,
                active,
                catalogIdentity.gtin || null,
                catalogIdentity.source || null,
                merchantSku || null,
                hbSku || null,
                hepsiburadaListingId(listing) || null,
                resolvedProductNameSource,
                resolvedBrandSource,
                resolvedCategoryNameSource,
                resolvedImageSource,
              ],
            ))
          )
            return;
          if (identityChanged) {
            await client.query(
              `DELETE FROM product_cost_mappings
                WHERE marketplace='HEPSIBURADA' AND barcode=$1
                  AND (id::text||':'||xmin::text)=ANY($2::text[])`,
              [barcode, links],
            );
            await client.query(
              `UPDATE products
           SET data_status='HB_IDENTITY_CHANGED',
               needs_cost_mapping=TRUE,
               product_name=$5,
               brand=$6,
               category_name=$7,
               category_id=$8,
               product_image_url=$9,
               hb_sku=COALESCE(NULLIF($2,''),hb_sku),
               catalog_gtin=COALESCE(NULLIF($3,''),catalog_gtin),
               catalog_gtin_source=COALESCE(NULLIF($4,''),catalog_gtin_source),
               updated_at=NOW()
           WHERE marketplace='HEPSIBURADA' AND barcode=$1`,
              [
                barcode,
                incomingHbSku,
                incomingGtin,
                catalogIdentity.source || "",
                resolvedProductName,
                resolvedBrand,
                resolvedCategoryName,
                resolvedCategoryId,
                resolvedImage,
              ],
            );
            return "HB_IDENTITY_CHANGED";
          } else {
            const storedProductName = (
              await client.query(
                `SELECT product_name FROM products
             WHERE marketplace='HEPSIBURADA' AND barcode=$1`,
                [barcode],
              )
            ).rows[0]?.product_name;
            if (!hasText(storedProductName)) {
              await client.query(
                `UPDATE products
           SET data_status='HB_METADATA_INCOMPLETE',
               needs_cost_mapping=TRUE,
               updated_at=NOW()
           WHERE marketplace='HEPSIBURADA' AND barcode=$1`,
                [barcode],
              );
              return "HB_METADATA_INCOMPLETE";
            } else {
              await client.query(
                `UPDATE products
             SET data_status=CASE
                   WHEN data_status IN ('HB_METADATA_INCOMPLETE','INCOMPLETE')
                   THEN 'MAPPING_MISSING'
                   ELSE data_status
                 END,
                 needs_cost_mapping=CASE
                   WHEN data_status IN ('HB_METADATA_INCOMPLETE','INCOMPLETE')
                   THEN TRUE
                   ELSE needs_cost_mapping
                 END,
                 updated_at=NOW()
             WHERE marketplace='HEPSIBURADA' AND barcode=$1`,
                [barcode],
              );
            }
          }
        },
      });
    }
    processed += await refresh.publish(writes);
    if (seenBarcodes.size) {
      await refresh.finish(
        seenBarcodes,
        `UPDATE products
         SET is_active=FALSE,on_sale=FALSE,archived=TRUE,updated_at=NOW()
         WHERE marketplace='HEPSIBURADA' AND NOT (barcode=ANY($1::text[]))`,
      );
    }
    return {
      processed,
      successful: processed,
      failed: 0,
      metadata: {
        concurrentListingsSkipped: refresh.skipped.size,
        hepsiburadaCatalogProducts: metadataRows.length,
        hepsiburadaCatalogError: metadataError,
        hepsiburadaCatalogLookupCount: metadataLookupCount,
        hepsiburadaCatalogLookupSkippedCount: metadataLookupSkippedCount,
        hepsiburadaPersistentMetadataResolved: persistentMetadataResolvedCount,
        hepsiburadaPublicCatalogResolved: publicCatalogResolvedCount,
        hepsiburadaPublicCatalogLookupCount: publicCatalogLookupCount,
        hepsiburadaPublicCatalogSkippedCount: publicCatalogSkippedCount,
        hepsiburadaPublicCatalogLookupLimit: publicCatalogLookupLimit,
        hepsiburadaPublicCatalogErrors: publicCatalogErrorCount,
        hepsiburadaOrderMetadataRows: orderMetadataRows.length,
        hepsiburadaOrderMetadataResolved: orderMetadataResolvedCount,
        hepsiburadaOrderMetadataError: orderMetadataError,
        hepsiburadaVerifiedGtinResolved: verifiedGtinResolvedCount,
        hepsiburadaCommissionCount: commissionRows.length,
        hepsiburadaCommissionMatched: commissionMatched,
        hepsiburadaCommissionMissing: commissionMissing,
        hepsiburadaCommissionMissingSamples: commissionMissingSamples,
        hepsiburadaCommissionError: commissionError,
        hepsiburadaMerchantKeyCount: merchantKeyCount,
        hepsiburadaPlatformKeyFallbackCount: platformKeyFallbackCount,
      },
    };
  }

  async buybox(barcodes) {
    const requested = Array.isArray(barcodes)
      ? [...new Set(barcodes.map((value) => String(value)).filter(Boolean))]
      : null;
    if (requested && !requested.length)
      return {
        processed: 0,
        successful: 0,
        failed: 0,
        updatedBarcodes: [],
        failedBarcodes: [],
      };
    const products = (
      await this.db.query(
        `SELECT barcode,my_price,product_name,min_price,calculated_net_profit
         FROM products WHERE marketplace='TRENDYOL' AND is_active=TRUE
           ${requested ? "AND barcode=ANY($1::text[])" : ""}
         ORDER BY barcode`,
        requested ? [requested] : [],
      )
    ).rows;
    let processed = 0,
      failed = 0;
    const updatedBarcodes = [];
    const failedBarcodes = [];
    const observationPersistence = emptyCounters();
    for (let index = 0; index < products.length; index += 10) {
      const chunk = products.slice(index, index + 10);
      try {
        const data = await this.trendyol.buybox(
          chunk.map((row) => row.barcode),
        );
        const responded = new Set();
        const snapshots = [];
        for (const info of data.buyboxInfo || []) {
          const barcode = String(info.barcode || "");
          const original = chunk.find((row) => row.barcode === barcode);
          if (!original) continue;
          responded.add(barcode);
          const observedAt = new Date();
          const values = [
            Number(info.buyboxPrice) || 0,
            info.secondBuyboxPrice == null
              ? null
              : Number(info.secondBuyboxPrice),
            info.thirdBuyboxPrice == null
              ? null
              : Number(info.thirdBuyboxPrice),
            info.buyboxOrder == null ? null : Number(info.buyboxOrder),
            Boolean(info.hasMultipleSeller),
            barcode,
            observedAt,
          ];
          await this.db.query(
            `UPDATE products SET buybox_price=$1,second_price=$2,third_price=$3,
             rank=$4,has_multiple_seller=$5,buybox_updated_at=$7,updated_at=NOW()
             WHERE marketplace='TRENDYOL' AND barcode=$6`,
            values,
          );
          const visiblePrices = [values[0], values[1], values[2]];
          snapshots.push({
            barcode,
            observed_at: observedAt,
            repricer: {
              observed_price: original.my_price,
              buybox_price: values[0],
              second_price: values[1],
              third_price: values[2],
              rank: values[3],
              has_multiple_seller: values[4],
            },
            buybox: {
              product_name: original.product_name,
              observed_price: original.my_price,
              buybox_price: values[0],
              second_price: values[1],
              third_price: values[2],
              rank: values[3],
              has_multiple_seller: values[4],
              min_price: original.min_price,
              net_profit: original.calculated_net_profit,
              buybox_seller: null,
              second_seller: null,
              third_seller: null,
              seller_count: null,
              buybox_source: null,
            },
            competitors: visiblePrices.flatMap((price, rank) =>
              price > 0 ? [{ rank: rank + 1, price }] : [],
            ),
          });
          processed++;
          updatedBarcodes.push(barcode);
        }
        mergeObservationCounters(
          observationPersistence,
          await this.observations.persist("TRENDYOL", snapshots),
        );
        for (const item of chunk)
          if (!responded.has(item.barcode)) {
            failed++;
            failedBarcodes.push(item.barcode);
          }
      } catch (error) {
        failed += chunk.length;
        failedBarcodes.push(...chunk.map((row) => row.barcode));
        await this.audit.integration({
          integration: "TRENDYOL",
          level: "ERROR",
          operation: "BUYBOX_SYNC",
          message: error.message,
          details: { barcodes: chunk.map((row) => row.barcode) },
        });
      }
      if (index + 10 < products.length) await sleep(250);
    }
    logger.info("observation_persistence_summary", {
      marketplace: "TRENDYOL",
      heartbeatMinutes:
        this.observations.heartbeatMinutes ?? env.observationHeartbeatMinutes,
      enabled: this.observations.enabled ?? env.observationDedupEnabled,
      tables: observationPersistence,
    });
    return {
      processed,
      successful: processed,
      failed,
      updatedBarcodes,
      failedBarcodes: [...new Set(failedBarcodes)],
      metadata: { observationPersistence },
    };
  }

  async hepsiburadaBuybox(
    barcodes,
    { limit = null, batchSize = 10, requestDelayMs = 250, pageSize = 500 } = {},
  ) {
    const hasBarcodeFilter = Array.isArray(barcodes) && barcodes.length;
    const limited = hasBarcodeFilter || limit != null;
    const pageLimit = Math.min(Math.max(Number(pageSize) || 500, 1), 500);
    const baseParams = [];
    let where = `p.marketplace='HEPSIBURADA'
       AND p.is_active=TRUE
       AND COALESCE(p.archived,FALSE)=FALSE
       AND TRIM(COALESCE(p.hb_sku,p.marketplace_product_id,''))<>''`;
    if (hasBarcodeFilter) {
      baseParams.push([...new Set(barcodes.map(String).filter(Boolean))]);
      where += ` AND p.barcode=ANY($${baseParams.length}::text[])`;
    }
    const selectProducts = `SELECT p.marketplace,p.barcode,p.product_name,p.my_price,p.min_price,
                                  p.calculated_net_profit,p.marketplace_product_id,p.merchant_sku,
                                  p.hb_sku,p.listing_id,p.buybox_updated_at
                           FROM products p
                           WHERE ${where}`;
    const fetchProducts = async () => {
      if (limited) {
        const params = [
          ...baseParams,
          Math.min(Math.max(Number(limit) || 120, 1), 500),
        ];
        return (
          await this.db.query(
            `${selectProducts}
             ORDER BY p.buybox_updated_at NULLS FIRST,p.updated_at DESC
             LIMIT $${params.length}`,
            params,
          )
        ).rows;
      }
      const all = [];
      let lastBarcode = "";
      for (;;) {
        const params = [...baseParams, lastBarcode, pageLimit];
        const rows = (
          await this.db.query(
            `${selectProducts}
               AND p.barcode>$${params.length - 1}
             ORDER BY p.barcode
             LIMIT $${params.length}`,
            params,
          )
        ).rows;
        if (!rows.length) break;
        all.push(...rows);
        lastBarcode = String(rows[rows.length - 1].barcode || "");
        if (rows.length < pageLimit) break;
      }
      return all;
    };
    const products = await fetchProducts();
    const summary = {
      processed: 0,
      successful: 0,
      failed: 0,
      updatedBarcodes: [],
      failedBarcodes: [],
      metadata: {
        totalProducts: products.length,
        totalSkus: 0,
        requests: 0,
        successRequests: 0,
        failedRequests: 0,
        variantsReturned: 0,
        rankFound: 0,
        rank1: 0,
        rank2: 0,
        rank3: 0,
        rankOther: 0,
        rankUnknown: 0,
        buyboxPriceFound: 0,
        competitorPriceFound: 0,
        productPages: limited ? 1 : Math.ceil(products.length / pageLimit),
        emptyVariants: 0,
        http403: 0,
        http429: 0,
        http401: 0,
        timeouts: 0,
        failFast: false,
        durationMs: 0,
        itemErrors: [],
        observationPersistence: emptyCounters(),
      },
    };
    const started = Date.now();
    const safeBatchSize = Math.min(Math.max(Number(batchSize) || 10, 1), 10);
    const delayMs = Math.min(Math.max(Number(requestDelayMs) || 0, 0), 5000);
    const ownSellerNames = new Set(
      [
        env.hepsiburadaSellerName,
        "AŞLAMACI GROSS",
        "ASLAMACI GROSS",
        "AŞLAMACI BAKLİYAT",
      ]
        .filter(Boolean)
        .map(normalizedSellerName),
    );
    const productsBySku = new Map();
    for (const product of products) {
      const hbSku = String(
        product.hb_sku || product.marketplace_product_id || "",
      ).trim();
      if (!hbSku) continue;
      if (!productsBySku.has(hbSku)) productsBySku.set(hbSku, []);
      productsBySku.get(hbSku).push(product);
    }
    const skuList = [...productsBySku.keys()];
    summary.metadata.totalSkus = skuList.length;
    const recordError = async (product, code, error, details = {}) => {
      summary.processed++;
      summary.failed++;
      summary.failedBarcodes.push(product.barcode);
      if (code === "HTTP_401") summary.metadata.http401++;
      else if (code === "HTTP_403") summary.metadata.http403++;
      else if (code === "HTTP_429") summary.metadata.http429++;
      else if (code === "TIMEOUT") summary.metadata.timeouts++;
      if (summary.metadata.itemErrors.length < 25)
        summary.metadata.itemErrors.push({
          barcode: product.barcode,
          hbSku: product.hb_sku,
          code,
          message: error?.message || code,
        });
      await this.db.query(
        `UPDATE products
         SET buybox_error_code=$2,updated_at=NOW()
         WHERE marketplace='HEPSIBURADA' AND barcode=$1`,
        [product.barcode, code],
      );
      await this.audit.integration({
        integration: "HEPSIBURADA",
        level: "WARN",
        operation: "OFFICIAL_BUYBOX_SYNC",
        message: error?.message || code,
        details: {
          barcode: product.barcode,
          hbSku: product.hb_sku,
          status: details.httpStatus,
          code,
        },
      });
    };
    const recordSkuUnavailable = async (sku, code) => {
      const affected = productsBySku.get(sku) || [];
      summary.metadata.emptyVariants++;
      for (const product of affected) {
        await recordError(product, code, null);
      }
    };
    const writeResult = async (product, result, observedAt, snapshots) => {
      summary.processed++;
      const values = [
        result.buyboxPrice,
        result.secondPrice,
        result.thirdPrice,
        result.rank,
        result.hasMultipleSeller,
        product.barcode,
        observedAt,
        result.buyboxSeller,
        result.secondSeller,
        result.thirdSeller,
        result.sellerCount,
        result.source,
        result.identityConflict ? "HB_MERCHANT_IDENTITY_CONFLICT" : null,
      ];
      await this.db.query(
        `UPDATE products
         SET buybox_price=$1,second_price=$2,third_price=$3,rank=$4,
             has_multiple_seller=$5,buybox_updated_at=$7,
             buybox_seller=$8,second_seller=$9,third_seller=$10,
             seller_count=$11,buybox_source=$12,buybox_error_code=$13,
             updated_at=NOW()
         WHERE marketplace='HEPSIBURADA' AND barcode=$6`,
        values,
      );
      const visiblePrices = [
        result.buyboxPrice,
        result.secondPrice,
        result.thirdPrice,
      ];
      snapshots.push({
        barcode: product.barcode,
        observed_at: observedAt,
        repricer: {
          observed_price: product.my_price,
          buybox_price: result.buyboxPrice,
          second_price: result.secondPrice,
          third_price: result.thirdPrice,
          rank: result.rank,
          has_multiple_seller: result.hasMultipleSeller,
        },
        buybox: {
          product_name: product.product_name,
          observed_price: product.my_price,
          buybox_price: result.buyboxPrice,
          second_price: result.secondPrice,
          third_price: result.thirdPrice,
          rank: result.rank,
          has_multiple_seller: result.hasMultipleSeller,
          min_price: product.min_price,
          net_profit: product.calculated_net_profit,
          buybox_seller: result.buyboxSeller,
          second_seller: result.secondSeller,
          third_seller: result.thirdSeller,
          seller_count: result.sellerCount,
          buybox_source: result.source,
        },
        competitors: visiblePrices.flatMap((price, rank) =>
          price > 0 ? [{ rank: rank + 1, price }] : [],
        ),
      });
      summary.successful++;
      if (result.buyboxPrice) summary.metadata.buyboxPriceFound++;
      if (result.secondPrice || result.thirdPrice)
        summary.metadata.competitorPriceFound++;
      if (result.rank) {
        summary.metadata.rankFound++;
        if (result.rank === 1) summary.metadata.rank1++;
        else if (result.rank === 2) summary.metadata.rank2++;
        else if (result.rank === 3) summary.metadata.rank3++;
        else summary.metadata.rankOther++;
      } else {
        summary.metadata.rankUnknown++;
      }
      summary.updatedBarcodes.push(product.barcode);
    };
    const processBatch = async (batch) => {
      summary.metadata.requests++;
      const observedAt = new Date();
      try {
        const payload = await this.hepsiburada.getBuyboxOrders({
          skuList: batch,
        });
        summary.metadata.successRequests++;
        const variants = normalizeBuyboxOrders(payload);
        const strictVariants = new Map(
          normalizeBuyboxOrders(payload, { strictIdentity: true }).map((v) => [
            v.sku,
            v,
          ]),
        );
        summary.metadata.variantsReturned += variants.length;
        const variantsBySku = new Map(
          variants.map((variant) => [variant.sku, variant]),
        );
        const snapshots = [];
        for (const sku of batch) {
          const variant = variantsBySku.get(sku);
          if (!variant || !variant.buyboxOrders.length) {
            await recordSkuUnavailable(sku, "BUYBOX_NOT_RETURNED");
            continue;
          }
          for (const product of productsBySku.get(sku) || []) {
            const identity = this.hbPilot.scope(product, "identity");
            const orders =
              (identity.allowed ? strictVariants.get(sku) : variant)
                ?.buyboxOrders || [];
            // Strict pilot requires an actual matching permanent provider ID.
            // Legacy names remain available only outside this explicit pilot.
            const ownOrder = identity.allowed
              ? findOwnBuyboxOrder(orders, {
                  ownMerchantId: identity.entry.merchantId,
                })
              : orders.find((order) =>
                  ownSellerNames.has(normalizedSellerName(order.merchantName)),
                );
            const first = orders.find((order) => order.rank === 1) || orders[0];
            const second = orders.find((order) => order.rank === 2);
            const third = orders.find((order) => order.rank === 3);
            const result = {
              buyboxPrice: first?.price || null,
              buyboxSeller: first?.merchantName || null,
              secondPrice: second?.price || null,
              secondSeller: second?.merchantName || null,
              thirdPrice: third?.price || null,
              thirdSeller: third?.merchantName || null,
              sellerCount: orders.length,
              hasMultipleSeller: orders.length > 1,
              rank: ownOrder?.rank || null,
              source:
                this.hbPilot.identitySource(product) ||
                "HEPSIBURADA_OFFICIAL_API",
              identityConflict:
                identity.allowed &&
                (orders.filter(
                  (o) => merchantId(o.merchantId) === identity.entry.merchantId,
                ).length > 1 ||
                  orders.some(
                    (o) =>
                      merchantId(o.merchantId) === identity.entry.merchantId &&
                      o.identityConflict,
                  )),
            };
            await writeResult(product, result, observedAt, snapshots);
          }
        }
        mergeObservationCounters(
          summary.metadata.observationPersistence,
          await this.observations.persist("HEPSIBURADA", snapshots),
        );
      } catch (error) {
        summary.metadata.failedRequests++;
        const status = Number(error.status || error.httpStatus || 0);
        const code =
          status === 401
            ? "HTTP_401"
            : status === 403
              ? "HTTP_403"
              : status === 429
                ? "HTTP_429"
                : error.name === "AbortError"
                  ? "TIMEOUT"
                  : "BUYBOX_FETCH_FAILED";
        if (status === 401 || status === 403 || status === 429)
          summary.metadata.failFast = true;
        for (const sku of batch) {
          for (const product of productsBySku.get(sku) || []) {
            await recordError(product, code, error, { httpStatus: status });
          }
        }
      }
    };
    for (let index = 0; index < skuList.length; index += safeBatchSize) {
      if (summary.metadata.failFast) break;
      const batch = skuList.slice(index, index + safeBatchSize);
      await processBatch(batch);
      if (!summary.metadata.failFast && index + safeBatchSize < skuList.length)
        await sleep(delayMs);
    }
    summary.metadata.durationMs = Date.now() - started;
    summary.failedBarcodes = [...new Set(summary.failedBarcodes)];
    await this.audit.integration({
      integration: "HEPSIBURADA",
      level: summary.failed ? "WARN" : "INFO",
      operation: "OFFICIAL_BUYBOX_SYNC_SUMMARY",
      message: `HB official buybox sync: ${summary.successful}/${summary.metadata.totalProducts}`,
      details: summary.metadata,
    });
    logger.info("observation_persistence_summary", {
      marketplace: "HEPSIBURADA",
      heartbeatMinutes:
        this.observations.heartbeatMinutes ?? env.observationHeartbeatMinutes,
      enabled: this.observations.enabled ?? env.observationDedupEnabled,
      tables: summary.metadata.observationPersistence,
    });
    return summary;
  }

  async adaptiveBuybox({ limit = 120 } = {}) {
    const due = (
      await this.db.query(
        `SELECT p.barcode,p.has_multiple_seller,p.auto_update,
                COALESCE(ps.mode,'MANUAL') mode,
                COALESCE(ps.auto_update,p.auto_update,FALSE) setting_auto_update
         FROM products p
         LEFT JOIN product_settings ps
           ON ps.marketplace=p.marketplace AND ps.barcode=p.barcode
         WHERE p.marketplace='TRENDYOL' AND p.is_active=TRUE
           AND COALESCE(ps.adaptive_sync_enabled,TRUE)=TRUE
           AND COALESCE(
             ps.next_buybox_sync_at,
             p.buybox_updated_at,
             '-infinity'::timestamptz
           )<=NOW()
         ORDER BY COALESCE(ps.next_buybox_sync_at,p.buybox_updated_at) NULLS FIRST
         LIMIT $1`,
        [Math.min(Math.max(Number(limit) || 120, 1), 500)],
      )
    ).rows;
    if (!due.length)
      return { processed: 0, successful: 0, failed: 0, metadata: { due: 0 } };
    const result = await this.buybox(due.map((row) => row.barcode));
    const updated = new Set(result.updatedBarcodes || []);
    for (const product of due) {
      if (!updated.has(product.barcode)) {
        await this.db.query(
          `INSERT INTO product_settings(
             marketplace,barcode,adaptive_sync_enabled,adaptive_sync_minutes,
             next_buybox_sync_at,updated_at
           )VALUES('TRENDYOL',$1,TRUE,5,NOW()+INTERVAL '5 minutes',NOW())
           ON CONFLICT(marketplace,barcode)WHERE barcode IS NOT NULL
           DO UPDATE SET adaptive_sync_minutes=5,
             next_buybox_sync_at=NOW()+INTERVAL '5 minutes',updated_at=NOW()`,
          [product.barcode],
        );
        continue;
      }
      const stats = (
        await this.db.query(
          `SELECT COUNT(*) observations,
                  COUNT(DISTINCT buybox_price) price_states,
                  COUNT(DISTINCT rank) rank_states
           FROM repricer_observations
           WHERE marketplace='TRENDYOL' AND barcode=$1
             AND observed_at>NOW()-INTERVAL '24 hours'`,
          [product.barcode],
        )
      ).rows[0];
      const priceStates = Number(stats.price_states || 0);
      const rankStates = Number(stats.rank_states || 0);
      const automatic =
        product.mode === "AUTOMATIC" && Boolean(product.setting_auto_update);
      let minutes;
      if (automatic && (priceStates >= 8 || rankStates >= 5)) minutes = 1;
      else if (automatic && (priceStates >= 4 || rankStates >= 3)) minutes = 5;
      else if (automatic && product.has_multiple_seller) minutes = 15;
      else if (automatic) minutes = 60;
      else if (priceStates >= 4 || rankStates >= 3) minutes = 60;
      else if (product.has_multiple_seller) minutes = 360;
      else minutes = 1440;
      const score = Math.min(
        100,
        priceStates * 8 +
          rankStates * 12 +
          (product.has_multiple_seller ? 10 : 0),
      );
      await this.db.query(
        `INSERT INTO product_settings(
           marketplace,barcode,adaptive_sync_enabled,adaptive_sync_minutes,
           next_buybox_sync_at,competition_score,updated_at
         )VALUES('TRENDYOL',$1,TRUE,$2::integer,NOW()+(($3::text||' minutes')::interval),$4,NOW())
         ON CONFLICT(marketplace,barcode)WHERE barcode IS NOT NULL
         DO UPDATE SET adaptive_sync_minutes=EXCLUDED.adaptive_sync_minutes,
           next_buybox_sync_at=EXCLUDED.next_buybox_sync_at,
           competition_score=EXCLUDED.competition_score,updated_at=NOW()`,
        [product.barcode, minutes, String(minutes), score],
      );
    }
    return {
      ...result,
      metadata: {
        due: due.length,
        adaptive: true,
      },
    };
  }

  async verifyPriceAction(action) {
    const batchResponse = await this.trendyol.getBatchResult(action.batch_id);
    const item = (batchResponse.items || []).find((candidate) => {
      const request = candidate.requestItem || candidate.request || {};
      return String(request.barcode || "") === String(action.barcode);
    });
    const itemStatus = String(item?.status || "IN_PROGRESS").toUpperCase();
    if (itemStatus === "FAILED")
      return {
        status: "FAILED",
        error: (item.failureReasons || ["Trendyol batch işlemi başarısız"])
          .map((reason) =>
            typeof reason === "string"
              ? reason
              : reason.message || JSON.stringify(reason),
          )
          .join("; "),
        batchResponse,
      };
    if (itemStatus !== "SUCCESS") return { status: "PENDING", batchResponse };

    const marketProduct = await this.trendyol.getProductByBarcode(
      action.barcode,
    );
    if (!marketProduct)
      return {
        status: "PENDING",
        error: "Trendyol ürün fiyatı henüz okunamadı",
        batchResponse,
      };
    const observedPrice = roundMoney(marketProduct.salePrice);
    if (observedPrice !== roundMoney(action.proposed_price))
      return {
        status: "MISMATCH",
        error: `Beklenen fiyat ${roundMoney(action.proposed_price)}, görülen fiyat ${observedPrice}`,
        batchResponse,
        marketProduct,
      };
    return {
      status: "VERIFIED",
      batchResponse,
      marketProduct,
      observedPrice,
    };
  }

  async health() {
    return {
      configured: this.trendyol.configured(),
      supplierIdConfigured: Boolean(env.trendyolSupplierId),
    };
  }
}

module.exports = { SyncService, hepsiburadaVerifiedCatalogGtin };

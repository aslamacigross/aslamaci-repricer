const test = require("node:test");
const assert = require("node:assert/strict");
const { TrendyolService } = require("../../src/services/trendyol.service");
const { SyncService } = require("../../src/services/sync.service");
const {
  HepsiburadaService,
} = require("../../src/services/hepsiburada.service");

test("Trendyol dry-run hic HTTP cagrisi yapmaz", async () => {
  let calls = 0;
  const service = new TrendyolService({
    fetch: async () => {
      calls++;
    },
  });
  const result = await service.updatePrices(
    [{ barcode: "1", salePrice: 100 }],
    { dryRun: true },
  );
  assert.equal(result.dryRun, true);
  assert.equal(calls, 0);
});

test("Trendyol fiyat servisi canli modda dogru endpoint ve payload kullanir", async () => {
  let request;
  const service = new TrendyolService({
    baseUrl: "https://trendyol.test/integration",
    fetch: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        text: async () => JSON.stringify({ batchRequestId: "batch-1" }),
      };
    },
  });
  const result = await service.updatePrices(
    [{ barcode: "8690609598109", salePrice: 312.28, listPrice: 312.28 }],
    { dryRun: false },
  );
  assert.equal(result.batchRequestId, "batch-1");
  assert.match(request.url, /products\/price-and-inventory$/);
  assert.deepEqual(JSON.parse(request.options.body), {
    items: [
      {
        barcode: "8690609598109",
        salePrice: 312.28,
        listPrice: 312.28,
      },
    ],
  });
});

test("Trendyol tekil urun fiyati barkod filtresiyle okunur", async () => {
  let requestedUrl;
  const service = new TrendyolService({
    baseUrl: "https://trendyol.test/integration",
    fetch: async (url) => {
      requestedUrl = url;
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            page: 0,
            totalPages: 1,
            content: [
              {
                title: "Menekşe Konsantre Yumuşatıcı",
                brand: { id: 1, name: "Actisoft" },
                category: { id: 2354, name: "Yumuşatıcı" },
                variants: [
                  {
                    barcode: "8690609598109",
                    price: {
                      salePrice: 312.28,
                      listPrice: 320,
                      priceSeenByCustomer: 312.28,
                    },
                    stock: { quantity: 4 },
                    commission: 17,
                    onSale: true,
                    archived: false,
                    locked: false,
                    images: [{ url: "/ty1/product/media/menekse.jpg" }],
                  },
                ],
              },
            ],
          }),
      };
    },
  });
  const product = await service.getProductByBarcode("8690609598109");
  assert.equal(product.salePrice, 312.28);
  assert.equal(product.quantity, 4);
  assert.equal(product.brand, "Actisoft");
  assert.equal(product.categoryId, 2354);
  assert.equal(product.commission, 17);
  assert.equal(product.onSale, true);
  assert.equal(
    product.productImageUrl,
    "https://cdn.dsmcdn.com/ty1/product/media/menekse.jpg",
  );
  assert.match(requestedUrl, /barcode=8690609598109/);
  assert.match(requestedUrl, /products\/approved/);
});

test("Trendyol kargo faturasi servisleri dogru finans endpointlerini kullanir", async () => {
  const requests = [];
  const service = new TrendyolService({
    baseUrl: "https://trendyol.test/integration",
    fetch: async (url) => {
      requests.push(url);
      return {
        ok: true,
        text: async () => JSON.stringify({ content: [], last: true }),
      };
    },
  });

  await service.listOtherFinancials({
    startDate: 1,
    endDate: 2,
    transactionType: "DeductionInvoices",
  });
  await service.listCargoInvoiceItems("KARGO/2026 07");

  assert.match(requests[0], /otherfinancials\?/);
  assert.match(requests[0], /transactionType=DeductionInvoices/);
  assert.match(
    requests[1],
    /cargo-invoice\/KARGO%2F2026%2007\/items\?page=0&size=500/,
  );
});

// Model a successful INSERT … RETURNING in the existing provider fixtures.
// Real pool, locking and rollback behavior are covered by the PostgreSQL suite.
function listingSync(options) {
  const { db } = options;
  const query = async (sql, params) => {
    const result = await db.query(sql, params);
    if (/INSERT INTO products\s*\(/i.test(sql)) {
      assert.match(sql, /RETURNING my_price/);
      return { rows: [{ product_name: params[1] }], rowCount: 1 };
    }
    return result;
  };
  return new SyncService({
    ...options,
    db: { query, connect: async () => ({ query, release() {} }) },
    costEngine: {
      recalculate: async (ids) => ({ processed: [].concat(ids).length }),
    },
  });
}

test("urun sync sadece gercekten satilabilir urunleri aktif tutar", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {
      listProducts: async () => ({
        last: true,
        content: [
          {
            barcode: "ACTIVE",
            title: "Aktif ürün",
            salePrice: 100,
            listPrice: 100,
            quantity: 2,
            commission: 17,
            productImageUrl: "https://cdn.test/active.jpg",
            archived: false,
            locked: false,
            onSale: true,
            approved: true,
          },
          {
            barcode: "NO_STOCK",
            title: "Stoksuz ürün",
            salePrice: 100,
            listPrice: 100,
            quantity: 0,
            commission: 17,
            archived: false,
            locked: false,
            onSale: true,
            approved: true,
          },
          {
            barcode: "NOT_ON_SALE",
            title: "Satışta olmayan ürün",
            salePrice: 100,
            listPrice: 100,
            quantity: 2,
            commission: 17,
            archived: false,
            locked: false,
            onSale: false,
            approved: true,
          },
        ],
      }),
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.products();
  assert.equal(result.processed, 3);
  const upserts = queries.filter((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upserts[0].params[5], "https://cdn.test/active.jpg");
  assert.equal(upserts[0].params[13], 17);
  assert.equal(upserts[0].params[14], true);
  assert.equal(upserts[1].params[14], false);
  assert.equal(upserts[2].params[14], false);
  const staleUpdate = queries.find((query) =>
    String(query.sql).includes("NOT (barcode=ANY"),
  );
  assert.deepEqual(staleUpdate.params[0], [
    "ACTIVE",
    "NO_STOCK",
    "NOT_ON_SALE",
  ]);
});

test("Hepsiburada listing sync urunleri ayri marketplace olarak yazar", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HB-SKU-1",
          productName: "Hepsiburada Ürünü",
          brand: "Marka",
          categoryName: "Kategori",
          categoryId: 123,
          price: 199.9,
          listPrice: 219.9,
          availableStock: 4,
          status: "ACTIVE",
          commissionRate: 15,
          buybox: { price: 205, rank: 2 },
          listingId: "listing-1",
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  assert.equal(result.processed, 1);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.match(upsert.sql, /'HEPSIBURADA'/);
  assert.equal(upsert.params[0], "HB-SKU-1");
  assert.equal(upsert.params[7], 199.9);
  assert.equal(upsert.params[13], 15);
  assert.equal(upsert.params[14], null);
  assert.equal(upsert.params[17], null);
  assert.equal(upsert.params[18], null);
  assert.equal(upsert.params[19], true);
  assert.equal(upsert.params[22], "HB-SKU-1");
  assert.equal(upsert.params[23], null);
  assert.equal(upsert.params[24], "listing-1");
});

test("Hepsiburada listing sync resmi komisyon servisi sonucunu urune yazar", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HB-SKU-COMMISSION",
          hbSku: "HBV-COMMISSION",
          productName: "Komisyonlu Ürün",
          price: 250,
          availableStock: 3,
          isSalable: true,
        },
      ],
      fetchCommissions: async (skus) => {
        assert.ok(skus.includes("HB-SKU-COMMISSION"));
        return [{ merchantSku: "HB-SKU-COMMISSION", commissionRate: 18.5 }];
      },
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (
          String(sql).includes("FROM products") &&
          String(sql).includes("marketplace='TRENDYOL'")
        )
          return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[13], 18.5);
  assert.equal(result.metadata.hepsiburadaCommissionCount, 1);
  assert.equal(result.metadata.hepsiburadaCommissionError, null);
});

test("Hepsiburada listing sync alternatif komisyon SKU alanlarini eslestirir", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HB-MERCHANT-ALT",
          hbSku: "HBV-ALT",
          price: 250,
          availableStock: 3,
          isSalable: true,
        },
      ],
      fetchCommissions: async () => [
        { merchantStockCode: "HB-MERCHANT-ALT", commissionPercentage: 16.5 },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[13], 16.5);
  assert.equal(result.metadata.hepsiburadaCommissionMatched, 1);
  assert.equal(result.metadata.hepsiburadaCommissionMissing, 0);
});

test("Hepsiburada listing sync eksik katalog alanlarini Trendyol barkodundan tamamlamaz", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "8690609598109",
          hbSku: "HBV-CATALOG-1",
          price: 312.28,
          availableStock: 5,
          status: "ACTIVE",
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  assert.equal(result.processed, 1);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[1], null);
  assert.equal(upsert.params[2], null);
  assert.equal(upsert.params[3], null);
  assert.equal(upsert.params[4], null);
  assert.equal(upsert.params[5], null);
  assert.equal(upsert.params[22], "8690609598109");
  assert.equal(upsert.params[23], "HBV-CATALOG-1");
  assert.equal(
    queries.some((query) =>
      String(query.sql).includes("marketplace='TRENDYOL'"),
    ),
    false,
  );
});

test("Hepsiburada listing sync yalniz kaynakli EAN alanini katalog GTIN olarak kaydeder", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HB-MERCHANT-SKU-1",
          hbSku: "HBV-CATALOG-1",
          price: 499,
          availableStock: 4,
          isSalable: true,
        },
        {
          merchantSku: "HB-MERCHANT-SKU-2",
          hbSku: "HBV-CATALOG-2",
          price: 199,
          availableStock: 0,
          isSalable: false,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          merchantSku: "HB-MERCHANT-SKU-1",
          hbSku: "HBV-CATALOG-1",
          barcode: "HB-MERCHANT-SKU-1",
          ean: "4006381333931",
          productName: "Hepsiburada Katalog Ürünü",
          brand: "Harras",
          categoryName: "Çay",
          categoryId: 987,
          images: ["https://cdn.test/hb.jpg"],
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (
          String(sql).includes("FROM products") &&
          String(sql).includes("marketplace='TRENDYOL'")
        )
          return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  assert.equal(result.processed, 2);
  assert.equal(result.metadata.hepsiburadaCatalogProducts, 1);
  const upserts = queries.filter((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upserts.length, 2);
  assert.equal(upserts[0].params[1], "Hepsiburada Katalog Ürünü");
  assert.equal(upserts[0].params[2], "Harras");
  assert.equal(upserts[0].params[3], "Çay");
  assert.equal(upserts[0].params[4], "987");
  assert.equal(upserts[1].params[0], "HB-MERCHANT-SKU-2");
  assert.equal(upserts[1].params[1], null);
  assert.equal(upserts[1].params[7], 199);
  assert.equal(upserts[0].params[5], "https://cdn.test/hb.jpg");
  assert.equal(upserts[0].params[6], "HBV-CATALOG-1");
  assert.equal(upserts[0].params[20], "4006381333931");
  assert.equal(upserts[0].params[21], "HEPSIBURADA_CATALOG_API:ean");
  assert.equal(upserts[0].params[22], "HB-MERCHANT-SKU-1");
  assert.equal(upserts[0].params[23], "HBV-CATALOG-1");
  assert.equal(upserts[0].params[19], true);
});

test("Hepsiburada listing sync katalog gorsel objelerini URL olarak normalize eder", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HB-MERCHANT-SKU-IMAGE",
          hbSku: "HBV-IMAGE",
          price: 99,
          availableStock: 2,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          merchantSku: "HB-MERCHANT-SKU-IMAGE",
          hbSku: "HBV-IMAGE",
          productName: "Görselli Ürün",
          brand: "Marka",
          categoryName: "Kategori",
          categoryId: 111,
          images: [
            { url: "https://productimages.hepsiburada.net/s/1/{size}/x.jpg" },
          ],
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (
          String(sql).includes("FROM products") &&
          String(sql).includes("marketplace='TRENDYOL'")
        )
          return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    },
  });

  await sync.hepsiburadaProducts();

  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(
    upsert.params[5],
    "https://productimages.hepsiburada.net/s/1/500/x.jpg",
  );
});

test("Hepsiburada sync listingleri ana urun kaynagi yapar ve katalogla zenginlestirir", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "SELLER-SKU-1",
          hepsiburadaSku: "HBV-1",
          productId: "HB-PRODUCT-1",
          price: 100,
          availableStock: 3,
          isSalable: true,
        },
        {
          merchantSku: "SELLER-SKU-2",
          hepsiburadaSku: "HBV-2",
          price: 200,
          availableStock: 0,
          isSalable: false,
        },
        {
          merchantSku: "LISTING-ONLY-OLD",
          hepsiburadaSku: "HBV-OLD",
          price: 999,
          availableStock: 9,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          merchantSku: "CATALOG-SKU-1",
          hbSku: "HBV-1",
          productId: "HB-PRODUCT-1",
          productName: "Katalog Ürünü 1",
          brand: "Marka 1",
          categoryName: "Kategori 1",
          categoryId: 101,
          images: ["https://cdn.test/one.jpg"],
        },
        {
          merchantSku: "SELLER-SKU-2",
          hbSku: "HBV-2",
          productName: "Katalog Ürünü 2",
          brand: "Marka 2",
          categoryName: "Kategori 2",
          categoryId: 102,
          images: ["https://cdn.test/two.jpg"],
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (
          String(sql).includes("FROM products") &&
          String(sql).includes("marketplace='TRENDYOL'")
        )
          return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  assert.equal(result.processed, 3);
  assert.equal(result.metadata.hepsiburadaCatalogProducts, 2);
  const upserts = queries.filter((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upserts.length, 3);
  assert.equal(upserts[0].params[0], "SELLER-SKU-1");
  assert.equal(upserts[0].params[1], "Katalog Ürünü 1");
  assert.equal(upserts[0].params[2], "Marka 1");
  assert.equal(upserts[0].params[5], "https://cdn.test/one.jpg");
  assert.equal(upserts[0].params[6], "HBV-1");
  assert.equal(upserts[0].params[7], 100);
  assert.equal(upserts[0].params[9], 3);
  assert.equal(upserts[0].params[19], true);
  assert.equal(upserts[1].params[0], "SELLER-SKU-2");
  assert.equal(upserts[1].params[1], "Katalog Ürünü 2");
  assert.equal(upserts[1].params[19], false);
  assert.equal(upserts[2].params[0], "LISTING-ONLY-OLD");
  assert.equal(upserts[2].params[1], null);
  assert.equal(upserts[2].params[7], 999);
  const staleUpdate = queries.find(
    (query) =>
      String(query.sql).includes("marketplace='HEPSIBURADA'") &&
      String(query.sql).includes("NOT (barcode=ANY"),
  );
  assert.deepEqual(staleUpdate.params[0], [
    "SELLER-SKU-1",
    "SELLER-SKU-2",
    "LISTING-ONLY-OLD",
  ]);
});

test("Hepsiburada listing sync kismi katalogda eksik kalan listing icin tekil metadata sorgular", async () => {
  const queries = [];
  const metadataCalls = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "SELLER-MISSING",
          hbSku: "HBV-MISSING",
          price: 119,
          availableStock: 8,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          merchantSku: "UNRELATED",
          hbSku: "HBV-OTHER",
          productName: "Başka Ürün",
        },
      ],
      getMerchantProductMetadata: async (input) => {
        metadataCalls.push(input);
        return {
          merchantSku: "SELLER-MISSING",
          hbSku: "HBV-MISSING",
          productName: "Tekil Tamamlanan Ürün",
          brand: "Harras",
          categoryName: "Çay",
          categoryId: 789,
          images: ["https://cdn.test/missing.jpg"],
        };
      },
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  assert.equal(result.processed, 1);
  assert.equal(result.metadata.hepsiburadaCatalogProducts, 2);
  assert.equal(result.metadata.hepsiburadaCatalogLookupCount, 1);
  assert.deepEqual(metadataCalls, [
    {
      merchantSku: "SELLER-MISSING",
      hbSku: "HBV-MISSING",
      barcode: "",
    },
  ]);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[1], "Tekil Tamamlanan Ürün");
  assert.equal(upsert.params[2], "Harras");
  assert.equal(upsert.params[3], "Çay");
  assert.equal(upsert.params[4], "789");
  assert.equal(upsert.params[5], "https://cdn.test/missing.jpg");
});

test("Hepsiburada listing sync bos bulk metadata icin detay metadata sorgular", async () => {
  const queries = [];
  const metadataCalls = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HARRASCEYLON2",
          hbSku: "HBV-CEYLON-2",
          price: 399,
          availableStock: 6,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          merchantSku: "HARRASCEYLON2",
          hbSku: "HBV-CEYLON-2",
        },
      ],
      getMerchantProductMetadata: async (input) => {
        metadataCalls.push(input);
        return {
          merchantSku: "HARRASCEYLON2",
          hbSku: "HBV-CEYLON-2",
          productName: "Harras Ceylon Çayı 500 g x 2",
          brand: "Harras",
          categoryName: "Çay",
          categoryId: 987,
          images: ["https://cdn.test/ceylon.jpg"],
        };
      },
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  assert.equal(result.processed, 1);
  assert.equal(result.metadata.hepsiburadaCatalogProducts, 2);
  assert.equal(result.metadata.hepsiburadaCatalogLookupCount, 1);
  assert.deepEqual(metadataCalls, [
    {
      merchantSku: "HARRASCEYLON2",
      hbSku: "HBV-CEYLON-2",
      barcode: "",
    },
  ]);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[1], "Harras Ceylon Çayı 500 g x 2");
  assert.equal(upsert.params[2], "Harras");
  assert.equal(upsert.params[3], "Çay");
  assert.equal(upsert.params[4], "987");
  assert.equal(upsert.params[5], "https://cdn.test/ceylon.jpg");
});

test("Hepsiburada listing sync platform SKU yerine satici stok kodunu anahtar yapar", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          sku: "HBCV0000ULKER",
          stockCode: "ULKERKAKAO1KG",
          price: 299,
          availableStock: 8,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          hbSku: "HBCV0000ULKER",
          productName: "Ülker Toz Kakao 1 kg",
          brand: "Ülker",
          categoryName: "Kakao",
          categoryId: 1001,
          images: ["https://cdn.test/ulker-kakao.jpg"],
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();

  assert.equal(result.processed, 1);
  assert.equal(result.metadata.hepsiburadaMerchantKeyCount, 1);
  assert.equal(result.metadata.hepsiburadaPlatformKeyFallbackCount, 0);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[0], "ULKERKAKAO1KG");
  assert.equal(upsert.params[1], "Ülker Toz Kakao 1 kg");
  assert.equal(upsert.params[2], "Ülker");
  assert.equal(upsert.params[6], "HBCV0000ULKER");
  assert.equal(upsert.params[22], "ULKERKAKAO1KG");
  assert.equal(upsert.params[23], "HBCV0000ULKER");
});

test("Hepsiburada listing sync bulk katalog bos ise tekil metadata sorgular", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HB-MERCHANT-SKU-1",
          hbSku: "HBV-CATALOG-1",
          price: 499,
          availableStock: 4,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [],
      getMerchantProductMetadata: async ({ merchantSku, hbSku }) => ({
        merchantSku,
        hbSku,
        productName: "Tekil Katalog Ürünü",
        brand: "Ülker",
        categoryName: "Kakao",
        categoryId: 654,
        images: ["https://cdn.test/single.jpg"],
      }),
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (
          String(sql).includes("FROM products") &&
          String(sql).includes("marketplace='TRENDYOL'")
        )
          return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();
  assert.equal(result.metadata.hepsiburadaCatalogProducts, 1);
  assert.equal(result.metadata.hepsiburadaCatalogLookupCount, 1);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[1], "Tekil Katalog Ürünü");
  assert.equal(upsert.params[2], "Ülker");
  assert.equal(upsert.params[3], "Kakao");
  assert.equal(upsert.params[4], "654");
  assert.equal(upsert.params[5], "https://cdn.test/single.jpg");
});

test("Hepsiburada listing sync platform-only kimlik icin katalog lookup spamlemez", async () => {
  const queries = [];
  let metadataCalls = 0;
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          sku: "HBCV00008MIZH2",
          price: 499,
          availableStock: 4,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [],
      getMerchantProductMetadata: async () => {
        metadataCalls++;
        return null;
      },
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();

  assert.equal(result.processed, 1);
  assert.equal(metadataCalls, 0);
  assert.equal(result.metadata.hepsiburadaCatalogLookupCount, 0);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[0], "HBCV00008MIZH2");
  assert.equal(upsert.params[1], null);
  assert.equal(upsert.params[6], "HBCV00008MIZH2");
  assert.equal(upsert.params[23], "HBCV00008MIZH2");
});

test("Hepsiburada listing sync matched katalog bilgisinden urun adini tamamlar", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          sku: "HBCV0000MATCHED",
          price: 349,
          availableStock: 5,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          merchantSku: "CATALOG-ROW-ONLY",
          matchedHbProductInfo: [
            {
              hbSku: "HBCV0000MATCHED",
              productName: "Harras Tereyağlı Kurabiye 180 g",
              brand: "Harras",
              images: ["https://cdn.test/matched.jpg"],
            },
          ],
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();

  assert.equal(result.processed, 1);
  assert.equal(result.metadata.hepsiburadaCatalogProducts, 1);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[0], "HBCV0000MATCHED");
  assert.equal(upsert.params[1], "Harras Tereyağlı Kurabiye 180 g");
  assert.equal(upsert.params[2], "Harras");
  assert.equal(upsert.params[5], "https://cdn.test/matched.jpg");
  assert.equal(upsert.params[6], "HBCV0000MATCHED");
});

test("Hepsiburada katalog sayfalari yalniz matched HB SKU ile farklilassa erken kesilmez", async () => {
  const requestedPages = [];
  const service = new HepsiburadaService({
    fetch: async (url) => {
      const page = Number(new URL(url).searchParams.get("page"));
      requestedPages.push(page);
      const rowsByPage = {
        0: [
          {
            merchantSku: "",
            matchedHbProductInfo: [
              {
                hbSku: "HBCV0000PAGE1",
                productName: "Harras Ceylon Çayı 500 g",
              },
            ],
          },
        ],
        1: [
          {
            merchantSku: "",
            matchedHbProductInfo: [
              {
                hbSku: "HBCV0000PAGE2",
                productName: "Ülker Toz Kakao 1 kg",
              },
            ],
          },
        ],
        2: [
          {
            merchantSku: "",
            matchedHbProductInfo: [
              {
                hbSku: "HBCV0000PAGE2",
                productName: "Ülker Toz Kakao 1 kg",
              },
            ],
          },
        ],
      };
      return {
        ok: true,
        text: async () =>
          JSON.stringify({
            data: rowsByPage[page] || [],
          }),
      };
    },
    productBaseUrl: "https://mpop.test/product/api",
  });

  const rows = await service.fetchAllMerchantProducts({
    pageSize: 1,
    maxPages: 5,
  });

  assert.deepEqual(requestedPages, [0, 1, 2]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].matchedHbProductInfo[0].hbSku, "HBCV0000PAGE1");
  assert.equal(rows[1].matchedHbProductInfo[0].hbSku, "HBCV0000PAGE2");
});

test("Hepsiburada listing sync matched katalog listesinden dogru HB SKU satirini secer", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          sku: "HBCV0000SECOND",
          price: 229,
          availableStock: 7,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [
        {
          merchantSku: "CATALOG-MULTI-MATCH",
          matchedHbProductInfo: [
            {
              hbSku: "HBCV0000FIRST",
              productName: "Yanlış İlk Ürün",
              brand: "Yanlış Marka",
              images: ["https://cdn.test/first.jpg"],
            },
            {
              hbSku: "HBCV0000SECOND",
              productName: "Actisoft Sıvı Bulaşık Deterjanı 750 ml",
              brand: "Actisoft",
              categoryName: "Bulaşık Deterjanı",
              categoryId: 12345,
              images: ["https://cdn.test/second.jpg"],
            },
          ],
        },
      ],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 0 };
      },
    },
  });

  const result = await sync.hepsiburadaProducts();

  assert.equal(result.processed, 1);
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.equal(upsert.params[0], "HBCV0000SECOND");
  assert.equal(upsert.params[1], "Actisoft Sıvı Bulaşık Deterjanı 750 ml");
  assert.equal(upsert.params[2], "Actisoft");
  assert.equal(upsert.params[3], "Bulaşık Deterjanı");
  assert.equal(upsert.params[4], "12345");
  assert.equal(upsert.params[5], "https://cdn.test/second.jpg");
  assert.equal(upsert.params[6], "HBCV0000SECOND");
});

test("Hepsiburada listing sync bos katalog alanlariyla mevcut urun bilgisini ezmez", async () => {
  const queries = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () => [
        {
          merchantSku: "HB-MERCHANT-SKU-1",
          hbSku: "HBV-CATALOG-1",
          price: 499,
          availableStock: 4,
          isSalable: true,
        },
      ],
      fetchAllMerchantProducts: async () => [],
    },
    db: {
      query: async (sql, params) => {
        queries.push({ sql, params });
        if (
          String(sql).includes("FROM products") &&
          String(sql).includes("marketplace='TRENDYOL'")
        )
          return { rows: [], rowCount: 0 };
        return { rows: [], rowCount: 0 };
      },
    },
  });

  await sync.hepsiburadaProducts();
  const upsert = queries.find((query) =>
    String(query.sql).includes("INSERT INTO products"),
  );
  assert.match(
    upsert.sql,
    /product_name=COALESCE\(NULLIF\(EXCLUDED\.product_name,''\),products\.product_name\)/,
  );
  assert.match(
    upsert.sql,
    /product_image_url=COALESCE\(NULLIF\(EXCLUDED\.product_image_url,''\),products\.product_image_url\)/,
  );
});

test("Trendyol GET istegi gecici hatada geri cekilmeyle yeniden denenir", async () => {
  let calls = 0;
  const delays = [];
  const service = new TrendyolService({
    retryAttempts: 3,
    retryBaseDelayMs: 5,
    sleep: async (ms) => delays.push(ms),
    fetch: async () => {
      calls++;
      if (calls < 3)
        return { ok: false, status: 503, text: async () => "temporary" };
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ items: [] }),
      };
    },
  });
  const result = await service.getBatchResult("batch-1");
  assert.deepEqual(result, { items: [] });
  assert.equal(calls, 3);
  assert.deepEqual(delays, [5, 10]);
});

test("fiyat aksiyonu batch ve magazadaki fiyat birlikte dogrulaninca tamamlanir", async () => {
  const sync = new SyncService({
    db: {},
    audit: {},
    trendyol: {
      getBatchResult: async () => ({
        items: [
          {
            requestItem: { barcode: "8690609598109" },
            status: "SUCCESS",
            failureReasons: [],
          },
        ],
      }),
      getProductByBarcode: async () => ({
        barcode: "8690609598109",
        salePrice: 312.28,
      }),
    },
  });
  const result = await sync.verifyPriceAction({
    barcode: "8690609598109",
    batch_id: "batch-1",
    proposed_price: 312.28,
  });
  assert.equal(result.status, "VERIFIED");
  assert.equal(result.observedPrice, 312.28);
});
test("HB sync isolates merchant and SKU rates, never falls back to a stale rate after a conflict", async () => {
  const saved = [];
  const sync = listingSync({
    audit: {},
    trendyol: {},
    hepsiburada: {
      configured: () => true,
      fetchAllListings: async () =>
        Array.from({ length: 11 }, (_, i) => i + 1).map((n) => ({
          ...(n === 6
            ? { commissionRate: 20.4, commissionVatIncluded: true }
            : {}),
          merchantSku: "M" + n,
          hbSku: "H" + n,
          price: 260,
          availableStock: 3,
          isSalable: true,
        })),
      fetchCommissions: async () => [
        { sku: "H1", commissionRate: 13 },
        { merchantSku: "M2", hbSku: "H9", commissionRate: 15 },
        { sku: "H3", commissionRate: 22 },
        { sku: "H3", commissionRate: 18 },
        { merchantSku: "M4", commissionRate: 0 },
        { sku: "H7", commission: { rate: 13, vatIncluded: false } },
        { sku: "H8", rate: 15, commissionRate: 22 },
        { sku: "H999", merchantSku: "M9", commissionRate: 17 },
        { sku: "H10", commissionRate: 15, commission: { vatIncluded: true } },
        { sku: "H11", commissionRate: true },
      ],
    },
    db: {
      query: async (sql, params) => {
        if (sql.includes("INSERT INTO products")) {
          assert.doesNotMatch(sql, /commission_rate=COALESCE/);
          saved.push(params[13]);
        }
        return { rows: [], rowCount: 0 };
      },
    },
  });
  await sync.hepsiburadaProducts();
  assert.deepEqual(saved, [
    13,
    null,
    null,
    null,
    null,
    null,
    13,
    null,
    null,
    null,
    null,
  ]);
});

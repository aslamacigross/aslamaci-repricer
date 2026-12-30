const express = require("express");
const { asyncRoute, AppError } = require("../utils/errors");
const { requestMarket, revision, stale } = require("../domain/product-context");
const { pagination } = require("../validators/common");

const strategies = new Set([
  "Manuel",
  "Sadece İzle",
  "Temkinli",
  "Normal",
  "Agresif",
  "Kâr Koru",
  "Buybox Odaklı",
  "Öğrenen Pilot",
]);
const modes = new Set(["MANUAL", "MONITOR", "AUTOMATIC"]);
const numericSettings = [
  "price_cut_tl",
  "max_increase_tl",
  "max_single_change_pct",
  "max_daily_change_pct",
  "minimum_profit_tl",
  "minimum_profit_pct",
  "minimum_margin_pct",
  "minimum_price",
  "maximum_price",
  "min_undercut_tl",
  "max_undercut_tl",
  "min_change_interval_minutes",
  "daily_action_limit",
  "buybox_max_age_minutes",
];

function validateSettings(input = {}) {
  if (input.strategy !== undefined && !strategies.has(input.strategy))
    throw new AppError("Geçersiz repricer stratejisi", 400, "VALIDATION_ERROR");
  if (input.mode !== undefined && !modes.has(input.mode))
    throw new AppError("Geçersiz çalışma modu", 400, "VALIDATION_ERROR");
  for (const field of [
    "daily_action_limit",
    "min_change_interval_minutes",
    "max_single_change_pct",
    "max_increase_tl",
  ]) {
    const v = input[field];
    if (v == null) continue;
    if (
      !["string", "number"].includes(typeof v) ||
      !String(v).trim() ||
      (["daily_action_limit", "min_change_interval_minutes"].includes(field) &&
        (!Number.isInteger(Number(v)) || Number(v) > 2147483647))
    )
      throw new AppError(
        "Süre ve adet alanları negatif olmayan tam sayı, limitler geçerli sayı olmalı",
        400,
        "VALIDATION_ERROR",
      );
  }
  for (const field of numericSettings) {
    if (input[field] == null || input[field] === "") continue;
    if (!Number.isFinite(Number(input[field])) || Number(input[field]) < 0)
      throw new AppError(
        `${field} sıfır veya pozitif sayı olmalı`,
        400,
        "VALIDATION_ERROR",
      );
  }
  if (
    input.minimum_price != null &&
    input.maximum_price != null &&
    Number(input.maximum_price) < Number(input.minimum_price)
  )
    throw new AppError(
      "Maksimum fiyat minimum fiyattan küçük olamaz",
      400,
      "VALIDATION_ERROR",
    );
  return input;
}

function productFilters(query = {}) {
  return {
    ...query,
    active: query.active == null ? undefined : query.active === "true",
    stocked: query.stocked == null ? undefined : query.stocked === "true",
    autoUpdate:
      query.autoUpdate == null ? undefined : query.autoUpdate === "true",
  };
}

function bulkTarget(body = {}) {
  if (
    body.barcodes !== undefined &&
    (!Array.isArray(body.barcodes) ||
      !body.barcodes.length ||
      body.barcodes.some((x) => typeof x !== "string" || !x.trim()))
  )
    stale();
  if (
    body.barcodes === undefined &&
    (!body.filters ||
      typeof body.filters !== "object" ||
      Array.isArray(body.filters))
  )
    stale();
  const barcodes = Array.isArray(body.barcodes)
    ? body.barcodes.map(String).filter(Boolean)
    : [];
  return {
    barcodes,
    filters: productFilters(body.filters || {}),
  };
}

function normalizeImageUrl(url, market) {
  if (typeof url !== "string") return null;
  const value = url.trim().replace("{size}", "500");
  if (!value || /[\u0000-\u001f\\]/.test(value)) return null;
  // HB may supply only a filename. Never guess a CDN path from another market.
  if (!/^(?:https?:)?\/\//i.test(value) && market !== "TRENDYOL") return null;
  try {
    const u = new URL(value, "https://cdn.dsmcdn.com/");
    if (
      !["http:", "https:"].includes(u.protocol) ||
      u.username ||
      u.password ||
      u.port ||
      !["productimages.hepsiburada.net", "cdn.dsmcdn.com"].includes(u.hostname)
    )
      return null;
    u.protocol = "https:";
    return u.toString();
  } catch {
    return null;
  }
}

function productsRoutes({ products, costEngine, audit, repricer }) {
  const r = express.Router();
  const marketplace = requestMarket;
  r.get(
    "/",
    asyncRoute(async (req, res) => {
      const page = pagination(req.query);
      const filters = productFilters({ ...req.query, ...page });
      res.json({ status: "ok", ...(await products.list(filters)) });
    }),
  );
  r.post(
    "/bulk-settings/preview",
    asyncRoute(async (req, res) => {
      const settings = validateSettings(req.body.settings || {});
      const target = {
        ...bulkTarget(req.body),
        marketplace: marketplace(req, true),
      };
      const data = await products.previewBulkSettings(target, settings);
      res.json({ status: "ok", data: { ...data, settings } });
    }),
  );
  r.post(
    "/bulk-settings/apply",
    asyncRoute(async (req, res) => {
      const settings = validateSettings(req.body.settings || {});
      if (!Object.keys(settings).length)
        throw new AppError("En az bir ayar seçilmeli", 400, "VALIDATION_ERROR");
      const target = {
        ...bulkTarget(req.body),
        marketplace: marketplace(req, true),
      };
      const preview = await products.previewBulkSettings(target, settings);
      if (req.body.revision !== preview.revision) stale();
      if (!preview.total)
        throw new AppError("Uygulanacak ürün bulunamadı", 400, "NO_TARGETS");
      const data = await products.bulkUpdateSettings({
        target,
        input: settings,
        actor: req.user.username,
        expected: req.body.revision,
        async afterWrite(client, updated) {
          if (settings.minimum_profit_tl !== undefined) {
            for (const barcode of updated.barcodes)
              await costEngine.recalculate(barcode, client, target.marketplace);
          }
          await audit.record(
            {
              actor: req.user.username,
              action: "PRODUCT_SETTINGS_BULK_UPDATED",
              entityType: "product",
              entityId: "bulk",
              before: preview,
              after: {
                marketplace: target.marketplace,
                settings,
                updated: updated.updated,
                sample: updated.sample,
              },
              ip: req.ip,
              requestId: req.id,
            },
            client,
          );
        },
      });
      res.json({ status: "ok", data: { ...data, preview } });
    }),
  );
  r.get(
    "/:barcode/image",
    asyncRoute(async (req, res) => {
      const market = marketplace(req, true);
      const item = await products.get(req.params.barcode, market);
      if (
        !item ||
        item.marketplace !== market ||
        item.barcode !== req.params.barcode
      )
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      const imageUrl = normalizeImageUrl(item.product_image_url, market);
      if (!imageUrl)
        throw new AppError("Ürün görseli bulunamadı", 404, "IMAGE_NOT_FOUND");
      const response = await fetch(imageUrl, {
        redirect: "error",
        signal: AbortSignal.timeout(8000),
        headers: {
          "User-Agent":
            "Mozilla/5.0 (compatible; AslamaciERP/2.0; +https://aslamaci-repricer-production.up.railway.app)",
          Accept:
            "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
        },
      }).catch(() => null);
      if (response?.status === 404 || response?.status === 410)
        throw new AppError("Ürün görseli bulunamadı", 404, "IMAGE_NOT_FOUND");
      if (!response?.ok)
        throw new AppError("Ürün görseli alınamadı", 502, "IMAGE_FETCH_FAILED");
      const contentType = response.headers.get("content-type") || "";
      if (!/^image\/(?:png|jpe?g|avif|webp|gif|apng)(?:;|$)/i.test(contentType))
        throw new AppError(
          "Ürün görseli geçersiz formatta",
          502,
          "IMAGE_INVALID_CONTENT_TYPE",
        );
      const bytes = await response.arrayBuffer().catch(() => null);
      if (!bytes?.byteLength)
        throw new AppError("Ürün görseli alınamadı", 502, "IMAGE_FETCH_FAILED");
      const buffer = Buffer.from(bytes);
      res.set({
        "Content-Type": contentType,
        "Cache-Control": "private, max-age=86400",
      });
      res.send(buffer);
    }),
  );
  r.get(
    "/:barcode",
    asyncRoute(async (req, res) => {
      const item = await products.get(req.params.barcode, marketplace(req));
      if (!item)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      res.json({ status: "ok", data: item, revision: revision(item) });
    }),
  );
  r.patch(
    "/:barcode",
    asyncRoute(async (req, res) => {
      const market = marketplace(req, true);
      const {
        barcode,
        marketplace: scope,
        revision: expected,
        ...fields
      } = req.body;
      const input = validateSettings(fields);
      // Legacy partial updates contain only individual fields, not a full drawer snapshot.
      if (
        (barcode !== undefined ||
          fields.updated_at !== undefined ||
          fields.id !== undefined) &&
        (!expected || !scope || barcode !== req.params.barcode)
      )
        stale();
      const data = await products.withProduct(
        req.params.barcode,
        market,
        expected,
        async (client, before) => {
          const after = await products.updateSettings(
            req.params.barcode,
            input,
            market,
            client,
          );
          if (input.minimum_profit_tl !== undefined)
            await costEngine.recalculate(req.params.barcode, client, market);
          await audit.record(
            {
              actor: req.user.username,
              action: "PRODUCT_SETTINGS_UPDATED",
              entityType: "product",
              entityId: req.params.barcode,
              before: before.settings,
              after,
              ip: req.ip,
              requestId: req.id,
            },
            client,
          );
          return after;
        },
      );
      res.json({ status: "ok", data });
    }),
  );
  r.get(
    "/:barcode/cost-breakdown",
    asyncRoute(async (req, res) => {
      const data = await products.breakdown(
        req.params.barcode,
        marketplace(req),
      );
      if (!data)
        throw new AppError("Ürün bulunamadı", 404, "PRODUCT_NOT_FOUND");
      res.json({ status: "ok", data, revision: revision(data.product) });
    }),
  );
  for (const [type, path] of [
    ["buybox", "buybox-history"],
    ["price", "price-history"],
    ["repricer", "repricer-history"],
  ])
    r.get(
      `/:barcode/${path}`,
      asyncRoute(async (req, res) =>
        res.json({
          status: "ok",
          items: await products.history(
            req.params.barcode,
            type,
            marketplace(req),
          ),
        }),
      ),
    );
  r.post(
    "/:barcode/recalculate",
    asyncRoute(async (req, res) => {
      const data = await costEngine.recalculate(
        req.params.barcode,
        undefined,
        marketplace(req),
      );
      await audit.record({
        actor: req.user.username,
        action: "PRODUCT_COST_RECALCULATED",
        entityType: "product",
        entityId: req.params.barcode,
        after: data,
        ip: req.ip,
        requestId: req.id,
      });
      res.json({ status: "ok", data });
    }),
  );
  r.post(
    "/:barcode/manual-price-action",
    asyncRoute(async (req, res) => {
      const price = Number(req.body.price);
      if (!Number.isFinite(price) || price <= 0)
        throw new AppError("Geçerli fiyat zorunlu", 400, "INVALID_PRICE");
      const market = marketplace(req, true);
      if (!req.body.revision || req.body.barcode !== req.params.barcode)
        stale();
      const data = await products.withProduct(
        req.params.barcode,
        market,
        req.body.revision,
        async (client) => {
          const created = await repricer.manualAction(
            req.params.barcode,
            price,
            req.user.username,
            { marketplace: market, client, drawerRevision: req.body.revision },
          );
          await audit.record(
            {
              actor: req.user.username,
              action: "MANUAL_PRICE_ACTION_CREATED",
              entityType: "repricer_action",
              entityId: String(created.id),
              after: {
                marketplace: market,
                barcode: req.params.barcode,
                price,
                status: created.status,
              },
              ip: req.ip,
              requestId: req.id,
            },
            client,
          );
          return created;
        },
      );
      res.status(201).json({ status: "ok", data });
    }),
  );
  return r;
}
module.exports = { productsRoutes };

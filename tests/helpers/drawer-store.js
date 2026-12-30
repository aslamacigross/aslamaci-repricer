const express = require("express");
const { createDisposablePostgres } = require("./disposable-postgres");
const { migrate } = require("../../src/db/migrate");
const {
  ProductRepository,
} = require("../../src/repositories/product.repository");
const {
  ActionRepository,
} = require("../../src/repositories/action.repository");
const {
  SettingsRepository,
} = require("../../src/repositories/settings.repository");
const { AuditRepository } = require("../../src/repositories/audit.repository");
const { RepricerService } = require("../../src/services/repricer.service");
const { CostEngineService } = require("../../src/services/cost-engine.service");
const { productsRoutes } = require("../../src/routes/products.routes");

async function drawerStore() {
  const db = await createDisposablePostgres();
  try {
    await migrate("up", db);
    await db.query(`
      INSERT INTO system_settings(key,value) VALUES
        ('default_carrier_trendyol','"TEST"'), ('default_carrier_hepsiburada','"TEST"'),
        ('global_dry_run','true'), ('global_max_price_change_pct','0'), ('global_max_daily_decrease_pct','0')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value;
      INSERT INTO shipping_costs(marketplace,carrier,desi_kg,cost_ex_vat,cost_inc_vat) VALUES
        ('TRENDYOL','TEST',1,80,96),('HEPSIBURADA','TEST',1,80,96);
      INSERT INTO products(marketplace,barcode,product_name,product_image_url,my_price,min_price,buybox_price,rank,
        buybox_updated_at,commission_rate,is_active,on_sale,auto_update,data_complete,stock_quantity,
        calculated_product_cost,calculated_shipping_cost,desi,packaging_cost,service_fee,target_profit,
        calculated_net_profit,calculated_total_cost,locked,archived,approved)
      SELECT m,b,m||'-'||b,
        CASE WHEN m='HEPSIBURADA' THEN 'file.jpg' ELSE '/ty.jpg' END,
        1000,700,1000,1,NOW(),17,true,true,true,true,9,200,96,1,20,20,
        CASE WHEN m='HEPSIBURADA' THEN 300 ELSE 60 END,460,540,false,false,true
      FROM (VALUES ('TRENDYOL'),('HEPSIBURADA')) mp(m) CROSS JOIN (VALUES('X'),('Y'),('K/V')) codes(b);
      INSERT INTO product_settings(marketplace,barcode,mode,strategy,minimum_profit_tl,daily_action_limit,max_single_change_pct,auto_update)
        SELECT marketplace,barcode,'AUTOMATIC','Agresif',target_profit,0,0,true FROM products;
    `);
    const app = express(),
      products = new ProductRepository(db),
      audit = new AuditRepository(db);
    const repricer = new RepricerService({
      db,
      settings: new SettingsRepository(db),
      actions: new ActionRepository(db),
    });
    app.use(express.json(), (req, res, next) => {
      req.user = { username: "fixture" };
      next();
    });
    app.use(
      "/api/products",
      productsRoutes({
        products,
        audit,
        repricer,
        costEngine: new CostEngineService(db),
      }),
    );
    app.use((err, req, res, next) =>
      res
        .status(err.status || err.statusCode || 500)
        .json({ code: err.code, message: err.message }),
    );
    return { db, products, app, audit, repricer };
  } catch (error) {
    await db.end();
    throw error;
  }
}
module.exports = { drawerStore };

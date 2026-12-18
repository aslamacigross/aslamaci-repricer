const test = require("node:test");
const assert = require("node:assert/strict");
const { migrate } = require("../../src/db/migrate");
const { createDisposablePostgres } = require("../helpers/disposable-postgres");
const { financeCohorts } = require("../../src/services/finance-cohorts");

test(
  "orders, settlements, returns and invoices aggregate once and preserve unknown profit",
  {
    skip: process.env.ASLAMACI_HB_DATABASE !== "postgres",
  },
  async () => {
    const db = await createDisposablePostgres();
    try {
      await migrate("up", db);
      await db.query(`
      INSERT INTO marketplace_orders(marketplace,external_order_number,external_package_id,status,order_date,gross_revenue,
        commission_total,shipping_total,service_fee_total,product_cost_total)
      VALUES
        ('HEPSIBURADA','both','P1','DELIVERED','2026-12-05T21:05Z',400,80,30,10,180),
        ('HEPSIBURADA','both','P2','DELIVERED','2026-12-05T21:05Z',200,40,15,5,90),
        ('HEPSIBURADA','detail','P1','DELIVERED','2026-12-06T10:00Z',800,100,40,15,350),
        ('HEPSIBURADA','return','P1','DELIVERED','2026-12-06T10:00Z',450,50,30,10,200),
        ('HEPSIBURADA','unknown','P1','DELIVERED','2026-12-06T10:00Z',500,50,30,10,0),
        ('HEPSIBURADA','void','P1','CANCELLED','2026-12-06T10:00Z',500,50,30,10,200),
        ('TRENDYOL','both','P1','DELIVERED','2026-12-06T10:00Z',1000,50,30,10,200);
      INSERT INTO marketplace_order_items(order_id,external_line_id,quantity,product_unit_cost,product_cost)
      SELECT id,'line',2,product_cost_total/2,product_cost_total FROM marketplace_orders WHERE external_package_id='P2'
      UNION ALL
      SELECT id,'line1',1,product_cost_total*.6,product_cost_total*.6 FROM marketplace_orders WHERE external_package_id='P1'
      UNION ALL
      SELECT id,'line2',1,product_cost_total*.4,product_cost_total*.4 FROM marketplace_orders WHERE external_package_id='P1';
      INSERT INTO marketplace_financial_transactions(marketplace,external_transaction_id,external_order_number,transaction_type,order_date,
        transaction_date,amount,commission_amount)
      VALUES
        ('HEPSIBURADA','1','both','Sale','2026-12-06T10:00Z','2026-12-07T10:00Z',600,120),
        ('HEPSIBURADA','2','both','Coupon','2026-12-06T10:00Z','2026-12-07T10:00Z',-20,4),
        ('HEPSIBURADA','3','ledger','Sale','2026-12-06T10:00Z','2026-12-07T10:00Z',100,20),
        ('HEPSIBURADA','4','return','Sale','2026-12-06T10:00Z','2026-12-07T10:00Z',450,50),
        ('HEPSIBURADA','5','return','Return','2026-12-06T10:00Z','2026-12-15T10:00Z',-50,5),
        ('TRENDYOL','1','both','Sale','2026-12-06T10:00Z','2026-12-06T10:00Z',999,80);
      INSERT INTO marketplace_cargo_charges(marketplace,invoice_serial_number,parcel_unique_id,external_order_number,
        shipment_package_type,invoice_date,amount)
      VALUES ('HEPSIBURADA','I1','P1','both','OUTBOUND','2026-12-18',30),
             ('HEPSIBURADA','I2','P2','both','OUTBOUND','2026-12-19',15),
             ('HEPSIBURADA','I3','P3','return','RETURN','2026-12-19',10),
             ('TRENDYOL','I1','P1','both','OUTBOUND','2026-12-18',100);
    `);
      const r = await financeCohorts(db, {
        marketplace: "HEPSIBURADA",
        startDate: "2026-12-06",
        endDate: "2026-12-06",
        snapshotsSince: "2026-07-22",
      });
      assert.deepEqual(r.settlement_observed, {
        order_count: 3,
        net_sales: 1080,
        provider_commission: 181,
        billed_shipping_order_count: 2,
        billed_shipping: 55,
        return_order_count: 1,
      });
      assert.deepEqual(r.order_matching, {
        order_count: 2,
        with_snapshot_and_billed_shipping_without_returns: 1,
      });
      assert.equal(r.operational_estimate.detail_order_count, 5);
      assert.equal(r.operational_estimate.order_count, 2);
      assert.equal(r.operational_estimate.contribution_before_packaging, 445);
      assert.equal(r.realized.contribution, null);
      assert.equal(r.realized.status, "PARTIAL");
      assert.equal(r.realized.fully_reconciled_order_count, 0);
    } finally {
      await db.end();
    }
  },
);

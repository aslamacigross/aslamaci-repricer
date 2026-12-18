const { roundMoney } = require("../utils/numbers");

async function financeCohorts(
  db,
  { marketplace, startDate, endDate, snapshotsSince },
) {
  const {
    rows: [totals = {}],
  } = await db.query(
    `WITH detail AS (
       SELECT o.external_order_number AS order_number,
         BOOL_AND(UPPER(COALESCE(o.status,'')) NOT IN
           ('','CANCELLED','CANCELLEDBYCUSTOMER','RETURNED','UNSUPPLIED')) AS active,
         BOOL_AND(oi.complete AND o.product_cost_total>0
           AND o.order_date >= ($4::date::timestamp AT TIME ZONE 'Europe/Istanbul')) AS cost_known,
         BOOL_AND(o.shipping_total>0 AND o.service_fee_total>0) AS modeled_expenses_known,
         SUM(o.gross_revenue) AS revenue,SUM(o.commission_total) AS commission,
         SUM(o.shipping_total) AS shipping,SUM(o.service_fee_total) AS service,
         SUM(o.product_cost_total) AS goods
       FROM marketplace_orders o
       CROSS JOIN LATERAL (
         SELECT COUNT(*)>0 AND COALESCE(BOOL_AND(i.quantity>0 AND
            i.product_unit_cost>0 AND i.product_cost>0),FALSE)
            AND ROUND(SUM(i.product_cost),2)=o.product_cost_total AS complete
         FROM marketplace_order_items i WHERE i.order_id=o.id
       ) oi
       WHERE o.marketplace=$1 AND o.external_order_number<>''
         AND o.order_date >= ($2::date::timestamp AT TIME ZONE 'Europe/Istanbul')
         AND o.order_date < (($3::date+1)::timestamp AT TIME ZONE 'Europe/Istanbul')
       GROUP BY o.external_order_number
     ), events AS (
       SELECT external_order_number AS order_number,transaction_type AS kind,
         amount,commission_amount
       FROM marketplace_financial_transactions
       WHERE marketplace=$1 AND NULLIF(external_order_number,'') IS NOT NULL
         AND order_date >= ($2::date::timestamp AT TIME ZONE 'Europe/Istanbul')
         AND order_date < (($3::date+1)::timestamp AT TIME ZONE 'Europe/Istanbul')
     ), settlement AS (
       SELECT order_number,COUNT(*) FILTER(WHERE kind IN('Sale','Satış'))>0 AS has_sale,
         COUNT(*) FILTER(WHERE kind IN('Return','İade','Iade'))>0 AS has_return,
         SUM(amount) FILTER (WHERE kind IN(
           'Sale','Satış','Return','İade','Iade','Kupon','Coupon','İndirim','Indirim',
           'Discount','TyDiscount','TyCoupon','Kupon İptal','CouponCancel','İndirim İptal',
           'Indirim Iptal','DiscountCancel','TyDiscountCancel','TyCouponCancel')) AS net_sales,
         SUM(CASE
           WHEN kind IN('Sale','Satış') THEN commission_amount
           WHEN kind IN('Return','İade','Iade') THEN -commission_amount
           WHEN kind IN('Kupon','Coupon','İndirim','Indirim','Discount','TyDiscount','TyCoupon',
                        'Kupon İptal','CouponCancel','İndirim İptal','Indirim Iptal',
                        'DiscountCancel','TyDiscountCancel','TyCouponCancel')
             THEN CASE WHEN amount<0 THEN -commission_amount ELSE commission_amount END
           ELSE 0 END) AS recorded_commission
       FROM events GROUP BY order_number
     ), recon AS (
       SELECT s.*,d.order_number IS NOT NULL AS has_detail,d.cost_known,
         c.amount AS billed_shipping,c.invoice_count
       FROM settlement s LEFT JOIN detail d USING(order_number)
       CROSS JOIN LATERAL (
         SELECT SUM(ch.amount) AS amount,COUNT(*) AS invoice_count
         FROM marketplace_cargo_charges ch
         WHERE ch.marketplace=$1 AND ch.external_order_number=s.order_number
       ) c
       WHERE s.has_sale
     ), estimate AS (
       SELECT d.*,
         (d.active AND d.cost_known AND d.modeled_expenses_known AND
          NOT COALESCE(s.has_return,FALSE)) AS usable
       FROM detail d LEFT JOIN settlement s USING(order_number)
     )
     SELECT
       (SELECT COUNT(*)::int FROM detail) AS detail_orders,
       (SELECT COUNT(*)::int FROM estimate WHERE usable) AS estimate_orders,
       (SELECT SUM(revenue) FROM estimate WHERE usable) AS estimate_sales,
       (SELECT SUM(commission) FROM estimate WHERE usable) AS estimate_commission,
       (SELECT SUM(shipping) FROM estimate WHERE usable) AS estimate_shipping,
       (SELECT SUM(service) FROM estimate WHERE usable) AS estimate_service,
       (SELECT SUM(goods) FROM estimate WHERE usable) AS estimate_goods,
       (SELECT COUNT(*)::int FROM recon) AS settlement_orders,
       (SELECT SUM(net_sales) FROM recon) AS settlement_sales,
       (SELECT SUM(recorded_commission) FROM recon) AS settlement_commission,
       (SELECT COUNT(*)::int FROM recon WHERE invoice_count>0) AS billed_orders,
       (SELECT SUM(billed_shipping) FROM recon WHERE invoice_count>0) AS billed_shipping,
       (SELECT COUNT(*)::int FROM recon WHERE has_detail) AS matched_orders,
       (SELECT COUNT(*)::int FROM recon WHERE has_detail AND cost_known AND invoice_count>0
           AND NOT has_return) AS matched_cost_cargo_orders,
       (SELECT COUNT(*)::int FROM recon WHERE has_return) AS settlement_return_orders`,
    [marketplace, startDate, endDate, snapshotsSince],
  );
  const number = (value) => (value == null ? null : Number(value));
  const estimateCount = Number(totals.estimate_orders || 0);
  const estimate = {
    order_count: estimateCount,
    detail_order_count: Number(totals.detail_orders || 0),
    net_sales: number(totals.estimate_sales),
    commission: number(totals.estimate_commission),
    shipping: number(totals.estimate_shipping),
    service_fee: number(totals.estimate_service),
    product_cost: number(totals.estimate_goods),
    contribution_before_packaging: null,
  };
  if (estimateCount)
    estimate.contribution_before_packaging = roundMoney(
      estimate.net_sales -
        estimate.commission -
        estimate.shipping -
        estimate.service_fee -
        estimate.product_cost,
    );
  const count = Number(totals.settlement_orders || 0);
  return {
    scope: "ORDER_NUMBER_EUROPE_ISTANBUL",
    operational_estimate: estimate,
    settlement_observed: {
      order_count: count,
      net_sales: number(totals.settlement_sales),
      provider_commission: number(totals.settlement_commission),
      billed_shipping_order_count: Number(totals.billed_orders || 0),
      billed_shipping: number(totals.billed_shipping),
      return_order_count: Number(totals.settlement_return_orders || 0),
    },
    order_matching: {
      order_count: Number(totals.matched_orders || 0),
      with_snapshot_and_billed_shipping_without_returns: Number(
        totals.matched_cost_cargo_orders || 0,
      ),
    },
    realized: {
      status: count ? "PARTIAL" : "UNKNOWN",
      contribution: null,
      fully_reconciled_order_count: 0,
      unresolved: [
        "ORDER_LEVEL_FINAL_DEDUCTIONS",
        "PACKAGING_AND_ACQUISITION_EVIDENCE",
        "RETURN_ALLOCATION",
      ],
    },
  };
}

module.exports = { financeCohorts };

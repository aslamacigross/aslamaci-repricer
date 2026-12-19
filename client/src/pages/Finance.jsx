import React, { useMemo, useState } from "react";
import {
  Banknote,
  CreditCard,
  History,
  RefreshCw,
  Save,
  TrendingUp,
  Truck,
} from "lucide-react";
import {
  Bar,
  BarChart,
  Cell,
  CartesianGrid,
  Line,
  LineChart,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { get, post, put } from "../lib/api";
import {
  Badge,
  Button,
  ErrorState,
  Field,
  Loading,
  PageHeader,
  useRemote,
} from "../components/ui";
import DataTable, { money } from "../components/DataTable";

function monthInIstanbul(date = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Istanbul",
    year: "numeric",
    month: "2-digit",
  }).formatToParts(date);
  const values = Object.fromEntries(
    parts.map(({ type, value }) => [type, value]),
  );
  return `${values.year}-${values.month}`;
}

const currentMonth = monthInIstanbul();
const currentYear = currentMonth.slice(0, 4);
const expenseColors = ["#b4232a", "#d6831f", "#146c94", "#725aa3", "#59645e"];

export default function Finance({ notify, marketplace = "TRENDYOL" }) {
  const [scope, setScope] = useState("month");
  const [month, setMonth] = useState(currentMonth);
  const [year, setYear] = useState(currentYear);
  const [startDate, setStartDate] = useState("2025-12-15");
  const [endDate, setEndDate] = useState(new Date().toISOString().slice(0, 10));
  const [syncing, setSyncing] = useState(false);
  const [backfilling, setBackfilling] = useState(false);
  const reportPath = useMemo(() => {
    const params = new URLSearchParams({ marketplace, scope });
    if (scope === "month") params.set("month", month);
    if (scope === "year") params.set("year", year);
    if (scope === "range") {
      params.set("start_date", startDate);
      params.set("end_date", endDate);
    }
    return `/api/finance/monthly?${params.toString()}`;
  }, [endDate, marketplace, month, scope, startDate, year]);
  const { data, loading, error, reload } = useRemote(
    () => get(reportPath),
    [reportPath],
  );
  const report = data?.data;
  const diagnostics = report?.diagnostics;
  const [packaging, setPackaging] = useState("");
  const packagingValue =
    packaging === "" ? report?.summary?.packaging || 0 : packaging;
  const hasCostDetail =
    report?.summary?.cost_source === "CURRENT_PRODUCT_COST_FALLBACK" ||
    report?.coverage?.profitability_complete ||
    Number(report?.summary?.product_cost || 0) > 0;
  const cards = useMemo(
    () =>
      report
        ? [
            [
              "Net satış",
              report.summary.sales_revenue,
              TrendingUp,
              "info",
              true,
            ],
            ["Komisyon", report.summary.commission, Banknote, "warning", true],
            [
              "Kargo",
              report.summary.shipping,
              Truck,
              "warning",
              report.shipping?.order_count > 0 ||
                report.coverage.profitability_complete,
            ],
            [
              "Ürün alış maliyeti",
              report.summary.product_cost,
              CreditCard,
              "warning",
              hasCostDetail,
            ],
            [
              "Hizmet bedeli",
              report.summary.service_fee,
              CreditCard,
              "warning",
              hasCostDetail,
            ],
            [
              "Tahmini katkı (ambalaj öncesi)",
              report.contribution?.operational_estimate
                ?.contribution_before_packaging,
              Banknote,
              "info",
              report.contribution?.operational_estimate
                ?.contribution_before_packaging != null,
            ],
            [
              "Gerçekleşmiş katkı kârı",
              report.contribution?.realized?.contribution,
              Banknote,
              "success",
              report.contribution?.realized?.contribution != null,
              report.contribution?.realized?.status === "PARTIAL"
                ? "Kısmi mutabakat"
                : "Bilinmiyor",
            ],
          ]
        : [],
    [hasCostDetail, report],
  );
  const expenseBreakdown = useMemo(() => {
    if (!report) return [];
    const exactItems = [
      { name: "Komisyon", value: Number(report.summary.commission) },
      { name: "Ambalaj", value: Number(report.summary.packaging) },
      ...(report.shipping?.order_count > 0
        ? [{ name: "Kargo", value: Number(report.summary.shipping) }]
        : []),
    ];
    const detailedItems = [
      { name: "Ürün alış", value: Number(report.summary.product_cost) },
      ...(report.shipping?.order_count > 0
        ? []
        : [{ name: "Kargo", value: Number(report.summary.shipping) }]),
      { name: "Hizmet", value: Number(report.summary.service_fee) },
    ];
    return [...exactItems, ...(hasCostDetail ? detailedItems : [])].filter(
      (item) => item.value > 0,
    );
  }, [hasCostDetail, report]);

  async function sync() {
    setSyncing(true);
    try {
      await post("/api/finance/sync", { marketplace });
      await reload();
      notify("Sipariş ve finans kayıtları yenilendi");
    } catch (nextError) {
      notify(nextError.message, "error");
    } finally {
      setSyncing(false);
    }
  }

  async function backfillHistory() {
    setBackfilling(true);
    try {
      await post("/api/finance/history/backfill", { marketplace });
      await reload();
      notify("15 Aralık 2025'ten itibaren finans geçmişi tamamlandı");
    } catch (nextError) {
      notify(nextError.message, "error");
    } finally {
      setBackfilling(false);
    }
  }

  async function savePackaging() {
    try {
      await put("/api/finance/packaging", {
        month,
        amount: Number(packagingValue),
        marketplace,
      });
      setPackaging("");
      await reload();
      notify("Aylık ambalaj gideri kaydedildi");
    } catch (nextError) {
      notify(nextError.message, "error");
    }
  }

  if (loading) return <Loading />;
  if (error) return <ErrorState error={error} retry={reload} />;
  return (
    <>
      <PageHeader
        title="Satış & Kâr"
        description={`${marketplace === "TRENDYOL" ? "Trendyol" : "Hepsiburada"} sipariş, nakit ihtiyacı ve aylık mutabakatı`}
        actions={
          <>
            {marketplace === "TRENDYOL" && (
              <Button
                icon={History}
                variant="secondary"
                onClick={backfillHistory}
                disabled={backfilling}
              >
                {backfilling ? "Geçmiş tamamlanıyor" : "Geçmişi tamamla"}
              </Button>
            )}
            <Button icon={RefreshCw} onClick={sync} disabled={syncing}>
              {syncing ? "Finans verisi çekiliyor" : "Siparişleri yenile"}
            </Button>
          </>
        }
      />
      <div className="toolbar finance-toolbar">
        <Field label="Görünüm">
          <select
            value={scope}
            onChange={(event) => setScope(event.target.value)}
          >
            <option value="month">Aylık</option>
            <option value="range">Tarih aralığı</option>
            <option value="year">Yıllık</option>
            <option value="all">Tüm zamanlar</option>
          </select>
        </Field>
        {scope === "month" && (
          <Field label="Rapor ayı">
            <input
              type="month"
              value={month}
              onChange={(event) => setMonth(event.target.value)}
            />
          </Field>
        )}
        {scope === "range" && (
          <>
            <Field label="Başlangıç">
              <input
                type="date"
                value={startDate}
                onChange={(event) => setStartDate(event.target.value)}
              />
            </Field>
            <Field label="Bitiş">
              <input
                type="date"
                value={endDate}
                onChange={(event) => setEndDate(event.target.value)}
              />
            </Field>
          </>
        )}
        {scope === "year" && (
          <Field label="Yıl">
            <input
              type="number"
              min="2025"
              max="2100"
              step="1"
              value={year}
              onChange={(event) => setYear(event.target.value)}
            />
          </Field>
        )}
        {scope === "month" ? (
          <>
            <Field label="Aylık ambalaj gideri">
              <input
                type="number"
                min="0"
                step="0.01"
                value={packagingValue}
                onChange={(event) => setPackaging(event.target.value)}
              />
            </Field>
            <Button icon={Save} variant="secondary" onClick={savePackaging}>
              Ambalajı kaydet
            </Button>
          </>
        ) : (
          <Badge tone="info">
            Ambalaj toplamı: {money(report.summary.packaging)}
          </Badge>
        )}
        <Badge tone="info">{report.range?.label || report.period}</Badge>
        <Badge tone={report.transactions.length ? "success" : "warning"}>
          {report.transactions.length
            ? "Finansal hareketler var"
            : "Settlement bekleniyor"}
        </Badge>
        <Badge
          tone={
            report.coverage.status === "COMPLETE"
              ? "success"
              : report.coverage.status === "NO_DATA"
                ? "neutral"
                : "warning"
          }
        >
          {report.coverage.status === "NO_DATA"
            ? "Bu ay satış verisi yok"
            : report.coverage.status === "COMPLETE"
              ? "Sipariş detayı tam"
              : "Satış geçmişi var, kâr detayı kısmi"}
        </Badge>
      </div>
      {report.summary.sales_source === "SETTLEMENT" && (
        <div className="notice notice-info">
          <strong>Finans kayıtlarıyla doğrulanan satış</strong>
          <p>
            İptal sonrası satış {money(report.summary.settlement_gross_sales)},
            iade {money(Math.abs(report.summary.settlement_returns))}, indirim
            ve kupon {money(Math.abs(report.summary.settlement_discounts))}.
          </p>
        </div>
      )}
      {report.contribution && (
        <div className="notice notice-info">
          <strong>Sipariş kapsamı</strong>
          <p>
            Hakediş satış kaydı{" "}
            {report.contribution.settlement_observed.order_count} sipariş.
            Sipariş detayı ile eşleşen{" "}
            {report.contribution.order_matching.order_count}. Tahmine dahil{" "}
            {report.contribution.operational_estimate.order_count}/
            {report.contribution.operational_estimate.detail_order_count}. Tam
            mutabakatlı{" "}
            {report.contribution.realized.fully_reconciled_order_count}.
          </p>
        </div>
      )}
      {["CURRENT_PRODUCT_COST_FALLBACK", "MIXED_CURRENT_AND_SNAPSHOT"].includes(
        report.summary.cost_source,
      ) && (
        <div className="notice notice-info">
          <strong>Geçmiş alış maliyeti güncel maliyetle tamamlandı</strong>
          <p>
            15.12.2025 - 21.07.2026 arası satışlar bugünkü mapping ve maliyet
            kalemleriyle hesaplanıyor. 22.07.2026 sonrası siparişlerde sipariş
            anındaki maliyet snapshotı kullanılır.
          </p>
        </div>
      )}
      {report.shipping?.order_count > 0 && (
        <div className="notice notice-info">
          <strong>Sipariş kargo mutabakatı</strong>
          <p>
            {report.shipping.billed_orders} sipariş kargo faturasıyla,{" "}
            {report.shipping.estimated_orders} sipariş barkod mapping desisiyle
            hesaplandı. {report.shipping.missing_orders} siparişte kargo bilgisi
            eksik.
          </p>
        </div>
      )}
      <section className="kpi-grid finance-kpis">
        {cards.map(
          ([label, value, Icon, tone, available, unavailableLabel]) => (
            <div className={`kpi kpi-${tone}`} key={label}>
              <div>
                <span>{label}</span>
                <strong>
                  {available
                    ? money(value)
                    : unavailableLabel || "Detay bekliyor"}
                </strong>
              </div>
              <Icon />
            </div>
          ),
        )}
      </section>
      {diagnostics && (
        <section className="panel table-panel finance-diagnostics">
          <header>
            <div>
              <h2>Mutabakat teşhisi</h2>
              <span>{diagnostics.summary.formula}</span>
            </div>
          </header>
          <div className="kpi-grid finance-kpis">
            {[
              ["İade toplamı", Math.abs(diagnostics.summary.returns || 0)],
              ["İade kargo", diagnostics.summary.return_shipping],
              [
                "Tahmini iade kargo",
                diagnostics.summary.estimated_return_orders,
                "adet",
              ],
              ["Eksik maliyet satırı", diagnostics.summary.missing_cost_lines],
            ].map(([label, value, suffix]) => (
              <div className="kpi kpi-warning" key={label}>
                <div>
                  <span>{label}</span>
                  <strong>
                    {suffix ? `${value} ${suffix}` : money(value)}
                  </strong>
                </div>
              </div>
            ))}
          </div>
          <DataTable
            columns={[
              { key: "barcode", label: "Barkod" },
              { key: "product_name", label: "Ürün" },
              { key: "sale_quantity", label: "Satış adet" },
              { key: "return_quantity", label: "İade adet" },
              {
                key: "sale_revenue",
                label: "Satış",
                render: (row) => money(row.sale_revenue),
              },
              {
                key: "return_amount",
                label: "İade",
                render: (row) => money(Math.abs(Number(row.return_amount))),
              },
              {
                key: "product_cost",
                label: "Ürün maliyeti",
                render: (row) => money(row.product_cost),
              },
              {
                key: "service_fee",
                label: "Hizmet",
                render: (row) => money(row.service_fee),
              },
              {
                key: "commission",
                label: "Komisyon",
                render: (row) => money(row.commission),
              },
              {
                key: "missing_cost_lines",
                label: "Eksik maliyet",
                render: (row) =>
                  Number(row.missing_cost_lines || 0) > 0 ? (
                    <Badge tone="danger">{row.missing_cost_lines}</Badge>
                  ) : (
                    "-"
                  ),
              },
            ]}
            rows={diagnostics.products || []}
            columnVisibilityKey="finance-reconciliation-products"
            exportFileName={`finance-reconciliation-${report.period}`}
          />
        </section>
      )}
      <section className="dashboard-grid">
        <div className="panel chart-panel">
          <header>
            <h2>Günlük satış ve kâr</h2>
            <span>{report.summary.sales_order_count} sipariş</span>
          </header>
          <ResponsiveContainer width="100%" height={290}>
            <LineChart data={report.charts.daily}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="day" tick={{ fontSize: 10 }} />
              <YAxis />
              <Tooltip formatter={(value) => money(value)} />
              <Line dataKey="revenue" name="Ciro" stroke="#146c94" />
              <Line dataKey="profit" name="Kâr" stroke="#21845f" />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div className="panel chart-panel">
          <header>
            <h2>Saat bazlı sipariş</h2>
            <span>Türkiye saati</span>
          </header>
          <ResponsiveContainer width="100%" height={290}>
            <BarChart data={report.charts.hourly}>
              <CartesianGrid strokeDasharray="3 3" vertical={false} />
              <XAxis dataKey="hour" tick={{ fontSize: 11 }} />
              <YAxis allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="orders" name="Sipariş" fill="#176b52" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </section>
      <section className="dashboard-grid finance-breakdown">
        <div className="panel chart-panel">
          <header>
            <h2>Kayıtlı ve tahmini giderler</h2>
            <span>Operasyonel nakit görünümü</span>
          </header>
          {expenseBreakdown.length ? (
            <div className="expense-layout">
              <ResponsiveContainer width="100%" height={250}>
                <PieChart>
                  <Pie
                    data={expenseBreakdown}
                    dataKey="value"
                    nameKey="name"
                    innerRadius={54}
                    outerRadius={88}
                  >
                    {expenseBreakdown.map((item, index) => (
                      <Cell
                        key={item.name}
                        fill={expenseColors[index % expenseColors.length]}
                      />
                    ))}
                  </Pie>
                  <Tooltip formatter={(value) => money(value)} />
                </PieChart>
              </ResponsiveContainer>
              <div className="expense-legend">
                {expenseBreakdown.map((item, index) => (
                  <div key={item.name}>
                    <span
                      style={{
                        background: expenseColors[index % expenseColors.length],
                      }}
                    />
                    <b>{item.name}</b>
                    <strong>{money(item.value)}</strong>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <p className="empty-copy">Bu ay için gider kaydı bulunmuyor.</p>
          )}
        </div>
        <div className="panel chart-panel">
          <header>
            <h2>Şehir dağılımı</h2>
            <span>En yüksek sipariş hacmi</span>
          </header>
          <ResponsiveContainer width="100%" height={290}>
            <BarChart data={report.charts.cities} layout="vertical">
              <CartesianGrid strokeDasharray="3 3" horizontal={false} />
              <XAxis type="number" allowDecimals={false} />
              <YAxis
                dataKey="city"
                type="category"
                width={92}
                tick={{ fontSize: 11 }}
              />
              <Tooltip />
              <Bar dataKey="orders" name="Sipariş" fill="#146c94" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      </section>
      <section className="dashboard-grid">
        <div className="panel table-panel finance-shipping-table">
          <header>
            <h2>Sipariş ve kargo desisi</h2>
            <span>{report.shipping?.order_count || 0} sipariş</span>
          </header>
          <DataTable
            columns={[
              { key: "order_number", label: "Sipariş" },
              {
                key: "order_date",
                label: "Sipariş tarihi",
                render: (row) =>
                  row.order_date
                    ? new Date(row.order_date).toLocaleDateString("tr-TR")
                    : "-",
              },
              { key: "products", label: "Ürünler" },
              {
                key: "sale_amount",
                label: "Satış",
                render: (row) => money(row.sale_amount),
              },
              {
                key: "billed_desi",
                label: "Kargodan alınan desi",
                render: (row) => row.billed_desi || "-",
              },
              {
                key: "estimated_desi",
                label: "Mapping desisi",
                render: (row) => row.estimated_desi || "-",
              },
              {
                key: "shipping_cost",
                label: "Kargo gideri",
                render: (row) => money(row.shipping_cost),
              },
              {
                key: "shipping_source",
                label: "Kaynak",
                render: (row) => (
                  <Badge
                    tone={
                      row.shipping_source === "BILLED"
                        ? "success"
                        : row.shipping_source === "MAPPED_ESTIMATE"
                          ? "warning"
                          : "danger"
                    }
                  >
                    {row.shipping_source === "BILLED"
                      ? "Faturalanan"
                      : row.shipping_source === "MAPPED_ESTIMATE"
                        ? "Mapping tahmini"
                        : "Eksik"}
                  </Badge>
                ),
              },
              {
                key: "shipping_missing_reason",
                label: "Eksik sebebi",
                render: (row) => {
                  if (!row.shipping_missing_reason) return "-";
                  const labels = {
                    MAPPING_DESI_EKSIK: "Mapping/desi eksik",
                    KARGO_TARIFESI_EKSIK: "Kargo tarifesi eksik",
                    KARGO_FATURASI_BEKLIYOR: "Fatura bekliyor",
                  };
                  return (
                    <Badge tone="warning">
                      {labels[row.shipping_missing_reason] ||
                        row.shipping_missing_reason}
                    </Badge>
                  );
                },
              },
            ]}
            rows={report.shipping?.items || []}
            columnVisibilityKey="finance-order-shipping"
          />
        </div>
      </section>
      <section className="dashboard-grid">
        <div className="panel table-panel">
          <header>
            <h2>En güçlü ürünler</h2>
          </header>
          <DataTable
            columns={[
              { key: "barcode", label: "Barkod" },
              { key: "product_name", label: "Ürün" },
              { key: "quantity", label: "Adet" },
              {
                key: "revenue",
                label: "Ciro",
                render: (row) => money(row.revenue),
              },
              {
                key: "contribution",
                label: "Katkı",
                render: (row) => money(row.contribution),
              },
            ]}
            rows={report.products}
            columnVisibilityKey="finance-products"
          />
        </div>
        <div className="panel finance-insights">
          <header>
            <h2>Akıllı analiz</h2>
          </header>
          {report.insights.length ? (
            report.insights.map((insight) => (
              <article key={insight.title}>
                <Badge tone={insight.tone}>{insight.title}</Badge>
                <p>{insight.text}</p>
              </article>
            ))
          ) : (
            <p>Bu ay için kritik bir operasyonel uyarı bulunmuyor.</p>
          )}
          <div className="notice notice-info">
            <strong>Mutabakat yöntemi</strong>
            <p>{report.methodology.transfer}</p>
            <p>{report.methodology.warning}</p>
            <p>{report.methodology.vat}</p>
          </div>
        </div>
      </section>
    </>
  );
}

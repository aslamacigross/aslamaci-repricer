import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  RefreshCw,
  SlidersHorizontal,
  Save,
  Calculator,
  History,
  ShieldAlert,
} from "lucide-react";
import { get, patch, post } from "../lib/api";
import DataTable, {
  economicValue,
  money,
  percent,
  date,
  downloadCsv,
} from "../components/DataTable";
import {
  PageHeader,
  SearchInput,
  IconButton,
  Button,
  Loading,
  ErrorState,
  Drawer,
  Badge,
  toneFor,
  Pagination,
  Field,
} from "../components/ui";
import { AtomicCostRecipeEditor } from "../components/CostManagement";
const columns = [
  {
    key: "product_image_url",
    label: "Görsel",
    width: 62,
    sortable: false,
    exportable: false,
    render: (r) => <ProductThumb product={r} />,
  },
  { key: "barcode", label: "Barkod" },
  {
    key: "marketplace_product_id",
    label: "Platform ID",
    render: (r) => r.marketplace_product_id || "-",
  },
  { key: "product_name", label: "Ürün", width: 310 },
  { key: "brand", label: "Marka" },
  { key: "category_name", label: "Kategori" },
  { key: "category_id", label: "Kategori ID" },
  { key: "stock_quantity", label: "Stok" },
  {
    key: "is_active",
    label: "Aktif",
    render: (r) => (
      <Badge tone={r.is_active ? "success" : "neutral"}>
        {r.is_active ? "Aktif" : "Pasif"}
      </Badge>
    ),
  },
  {
    key: "sale_state",
    label: "Satış durumu",
    render: (r) => (
      <Badge tone={r.is_active ? "success" : "warning"}>{saleState(r)}</Badge>
    ),
  },
  {
    key: "my_price",
    label: "Fiyat",
    render: (r) => (r.my_price > 0 ? money(r.my_price) : "Bilinmiyor"),
  },
  {
    key: "commission_rate",
    label: "Komisyon",
    render: (r) => percent(r.commission_rate),
  },
  { key: "desi", label: "Desi" },
  {
    key: "calculated_product_cost",
    label: "Ürün maliyeti",
    render: (r) =>
      r.calculated_product_cost == null
        ? "Bilinmiyor"
        : money(r.calculated_product_cost),
  },
  {
    key: "calculated_shipping_cost",
    label: "Kargo",
    render: (r) => money(r.calculated_shipping_cost),
  },
  {
    key: "packaging_cost",
    label: "Ambalaj",
    render: (r) => money(r.packaging_cost),
  },
  {
    key: "packaging_profile_name",
    label: "Ambalaj profili",
    render: (r) => r.packaging_profile_name || "Eski desi kuralı",
  },
  {
    key: "service_fee",
    label: "Hizmet",
    render: (r) => money(r.service_fee),
  },
  {
    key: "target_profit",
    label: "Minimum kâr",
    render: (r) => money(r.target_profit),
  },
  {
    key: "calculated_net_profit",
    label: "Net kâr",
    render: (r) =>
      economicValue(r, r.calculated_net_profit, (value) => (
        <span className={Number(value) < 0 ? "text-danger" : "text-success"}>
          {money(value)}
        </span>
      )),
  },
  {
    key: "calculated_net_margin",
    label: "Marj",
    render: (r) => economicValue(r, r.calculated_net_margin, percent),
  },
  {
    key: "min_price",
    label: "Min fiyat",
    render: (r) => economicValue(r, r.min_price, money, false),
  },
  {
    key: "buybox_price",
    label: "Buybox fiyatı",
    render: (r) => money(r.buybox_price),
  },
  { key: "rank", label: "Sıra", render: (r) => r.rank || "-" },
  {
    key: "auto_update",
    label: "Auto update",
    render: (r) => (
      <Badge tone={r.auto_update ? "success" : "neutral"}>
        {r.auto_update ? "Açık" : "Kapalı"}
      </Badge>
    ),
  },
  { key: "strategy", label: "Strateji" },
  {
    key: "learned_price_cut_tl",
    label: "Öğrenilen kırma",
    render: (r) => money(r.learned_price_cut_tl),
  },
  { key: "data_status", label: "Veri", badge: true },
  { key: "repricer_mode", label: "Mod", badge: true },
  {
    key: "blacklisted",
    label: "Fiyat kilidi",
    render: (r) =>
      r.blacklisted ? (
        <Badge tone="danger">Kilitli</Badge>
      ) : (
        <Badge tone="neutral">Yok</Badge>
      ),
  },
  { key: "last_action", label: "Son aksiyon", badge: true },
  {
    key: "updated_at",
    label: "Son güncelleme",
    render: (r) => date(r.updated_at),
  },
];

function ProductThumb({ product }) {
  const [failed, setFailed] = useState(false);
  const src =
    product?.product_image_url && product.marketplace
      ? `/api/products/${encodeURIComponent(product.barcode)}/image?marketplace=${product.marketplace}`
      : null;
  useEffect(() => setFailed(false), [src]);
  if (!src || failed)
    return <span className="product-thumb product-thumb-empty">-</span>;
  return (
    <img
      className="product-thumb"
      src={src}
      alt={product.product_name || "Ürün görseli"}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}

function saleState(product) {
  if (product.is_active) return "Satılabilir";
  if (product.approved === false) return "Onaysız";
  if (product.on_sale === false) return "Satışta değil";
  if (product.archived) return "Arşivli";
  if (product.locked) return "Kilitli";
  if (Number(product.stock_quantity || 0) <= 0) return "Stoksuz";
  if (Number(product.my_price || 0) <= 0) return "Fiyat yok";
  return "Pasif";
}
const initialFilters = {
  search: "",
  status: "",
  active: "",
  stocked: "",
  autoUpdate: "",
  mode: "",
  category: "",
  brand: "",
  page: 1,
  limit: 50,
};

export async function fetchAllProducts(filters, fetchPage = get) {
  const requestedLimit = 1000;
  const query = new URLSearchParams(
    Object.entries({ ...filters, page: 1, limit: requestedLimit }).filter(
      ([, value]) => value !== "",
    ),
  );
  const first = await fetchPage(`/api/products?${query}`);
  const items = [...first.items];
  const pageSize = Math.max(
    Number(first.limit) || first.items.length || requestedLimit,
    1,
  );
  const pages = Math.ceil(first.total / pageSize);
  for (let page = 2; page <= pages; page++) {
    query.set("page", page);
    items.push(...(await fetchPage(`/api/products?${query}`)).items);
  }
  return items;
}

export default function Products({ notify, marketplace = "TRENDYOL" }) {
  // Selection, draft and pending callbacks belong to a single market visit.
  return (
    <ProductList key={marketplace} notify={notify} marketplace={marketplace} />
  );
}

function sameListing(row, item, marketplace) {
  if (
    !row?.barcode ||
    !item ||
    row.barcode !== item.barcode ||
    item.marketplace !== marketplace ||
    (row.marketplace && row.marketplace !== marketplace)
  )
    return false;
  return ["id", "hb_sku", "merchant_sku", "marketplace_product_id"].every(
    (k) => row[k] == null || String(row[k]) === String(item[k]),
  );
}

function ProductList({ notify, marketplace }) {
  const [filters, setFilters] = useState(initialFilters),
    [result, setResult] = useState(null),
    [loading, setLoading] = useState(true),
    [error, setError] = useState(null),
    [selected, setSelected] = useState(null),
    [selectedIds, setSelectedIds] = useState([]),
    [bulkOpen, setBulkOpen] = useState(false),
    [detail, setDetail] = useState(null),
    [tab, setTab] = useState("cost"),
    [saving, setSaving] = useState(false);
  const listRequest = useRef({ id: 0, mounted: false, controller: null });
  const listScope = useRef({ filters, marketplace });
  const load = useCallback(async () => {
    const request = listRequest.current;
    if (!request.mounted) return;
    const id = ++request.id;
    request.controller?.abort();
    const controller = new AbortController();
    request.controller = controller;
    const { filters: currentFilters, marketplace: currentMarketplace } =
      listScope.current;
    const ownsRequest = () => request.mounted && request.id === id;
    setLoading(true);
    setError(null);
    try {
      const query = new URLSearchParams(
        Object.entries(currentFilters).filter(([, v]) => v !== ""),
      );
      query.set("marketplace", currentMarketplace);
      const next = await get(`/api/products?${query}`, {
        signal: controller.signal,
      });
      if (ownsRequest()) {
        if (
          next.items.some(
            (p) => p.marketplace && p.marketplace !== currentMarketplace,
          )
        )
          throw new Error("Ürün pazaryeri uyuşmuyor.");
        setResult({
          ...next,
          items: next.items.map((p) => ({
            ...p,
            marketplace: currentMarketplace,
          })),
        });
      }
    } catch (e) {
      if (ownsRequest() && e.name !== "AbortError") setError(e);
    } finally {
      if (ownsRequest()) setLoading(false);
    }
  }, []);
  // Invalidate at the committed selection change, not when the next debounce
  // fires. Abort is an optimization; ownership also rejects late mock/cache replies.
  useLayoutEffect(() => {
    const request = listRequest.current;
    request.mounted = true;
    listScope.current = { filters, marketplace };
    setLoading(true);
    setError(null);
    const id = setTimeout(load, filters.search ? 300 : 0);
    return () => {
      clearTimeout(id);
      request.mounted = false;
      request.id++;
      request.controller?.abort();
    };
  }, [filters, marketplace, load]);
  const visit = useRef(null);
  const write = useRef(null);
  useLayoutEffect(
    () => () => {
      visit.current?.controller.abort();
      visit.current = null;
    },
    [],
  );
  function close() {
    visit.current?.controller.abort();
    visit.current = null;
    setSelected(null);
    setDetail(null);
  }
  async function open(row) {
    if (!listRequest.current.mounted || !sameListing(row, row, marketplace))
      return;
    visit.current?.controller.abort();
    const token = { row, controller: new AbortController() };
    visit.current = token;
    setSelected(row);
    setDetail(null);
    setTab("cost");
    const uri = `/api/products/${encodeURIComponent(row.barcode)}`;
    const options = { signal: token.controller.signal };
    try {
      const [x, b] = await Promise.all([
        get(`${uri}?marketplace=${marketplace}`, options),
        get(`${uri}/cost-breakdown?marketplace=${marketplace}`, options),
      ]);
      if (visit.current !== token) return;
      if (
        !sameListing(row, x.data, marketplace) ||
        !sameListing(x.data, b.data?.product, marketplace) ||
        !x.revision ||
        x.revision !== b.revision ||
        [x.data.settings, b.data.product.settings].some(
          (s) =>
            s &&
            ((s.barcode != null && s.barcode !== row.barcode) ||
              (s.marketplace != null && s.marketplace !== marketplace)),
        )
      ) {
        throw new Error(
          "İlan veya maliyet bilgisi değişti. Ürünü tekrar açın.",
        );
      }
      setDetail({
        ...x.data,
        breakdown: b.data,
        revision: x.revision,
        visit: token,
      });
    } catch (e) {
      if (visit.current !== token) return;
      close();
      notify(e.message, "error");
    }
  }
  async function submit(kind, manualPrice) {
    const token = visit.current;
    if (
      write.current ||
      !token ||
      detail?.visit !== token ||
      !sameListing(token.row, detail, marketplace)
    )
      return;
    const manual = kind === "manual";
    if (
      manual &&
      !(Number.isFinite(Number(manualPrice)) && Number(manualPrice) > 0)
    ) {
      notify("Geçerli bir manuel fiyat girin.", "error");
      return;
    }
    const uri = `/api/products/${encodeURIComponent(token.row.barcode)}`;
    const identity = {
      marketplace,
      barcode: token.row.barcode,
      revision: detail.revision,
    };
    write.current = token;
    setSaving(true);
    try {
      if (manual) {
        await post(`${uri}/manual-price-action`, {
          price: Number(manualPrice),
          ...identity,
        });
      } else {
        await patch(`${uri}?marketplace=${marketplace}`, {
          ...detail.settings,
          ...identity,
        });
      }
      if (visit.current !== token) return;
      notify(
        manual
          ? "Manuel fiyat aksiyonu onaya gönderildi"
          : "Repricer ayarları kaydedildi",
      );
      if (!manual) {
        load();
        await open(token.row);
      }
    } catch (e) {
      if (visit.current === token) {
        if (e.code === "STALE_PRODUCT_CONTEXT") close();
        notify(e.message, "error");
      }
    } finally {
      if (write.current === token) {
        write.current = null;
        setSaving(false);
      }
    }
  }
  async function exportAll(exportColumns) {
    try {
      const items = await fetchAllProducts({ ...filters, marketplace });
      downloadCsv(exportColumns, items, "urunler");
      notify(`${items.length} ürün CSV dosyasına hazırlandı`);
    } catch (error) {
      notify(error.message, "error");
    }
  }
  return (
    <>
      <PageHeader
        title="Ürünler"
        description={`${marketplace === "TRENDYOL" ? "Trendyol" : "Hepsiburada"} maliyet, kârlılık, buybox ve repricer durumunu yönetin`}
        actions={
          <>
            <Button
              variant="secondary"
              icon={SlidersHorizontal}
              onClick={() => setBulkOpen(true)}
              disabled={!result?.total}
            >
              Toplu ayar
            </Button>
            <IconButton icon={RefreshCw} label="Yenile" onClick={load} />
          </>
        }
      />
      <div className="filters">
        <SearchInput
          value={filters.search}
          onChange={(search) => setFilters({ ...filters, search, page: 1 })}
          placeholder="Barkod veya ürün ara"
        />
        <input
          value={filters.brand}
          onChange={(e) =>
            setFilters({ ...filters, brand: e.target.value, page: 1 })
          }
          placeholder="Marka"
        />
        <input
          value={filters.category}
          onChange={(e) =>
            setFilters({ ...filters, category: e.target.value, page: 1 })
          }
          placeholder="Kategori adı veya ID"
        />
        <select
          value={filters.status}
          onChange={(e) =>
            setFilters({ ...filters, status: e.target.value, page: 1 })
          }
        >
          <option value="">Tüm durumlar</option>
          <option value="incomplete">Veri eksik</option>
          <option value="mapping_missing">Mapping eksik</option>
          <option value="cost_missing">Maliyet eksik</option>
          <option value="commission_missing">Komisyon eksik</option>
          <option value="shipping_missing">Kargo eksik</option>
          <option value="loss">Zararda</option>
          <option value="below_min">Minimum fiyat altı</option>
          <option value="buybox">Buybox bizde</option>
          <option value="outside_buybox">Buybox dışında</option>
        </select>
        <select
          value={filters.active}
          onChange={(e) =>
            setFilters({ ...filters, active: e.target.value, page: 1 })
          }
        >
          <option value="">Aktif / pasif</option>
          <option value="true">Aktif</option>
          <option value="false">Pasif</option>
        </select>
        <select
          value={filters.stocked}
          onChange={(e) =>
            setFilters({ ...filters, stocked: e.target.value, page: 1 })
          }
        >
          <option value="">Stok durumu</option>
          <option value="true">Stoklu</option>
          <option value="false">Stoksuz</option>
        </select>
        <select
          value={filters.autoUpdate}
          onChange={(e) =>
            setFilters({ ...filters, autoUpdate: e.target.value, page: 1 })
          }
        >
          <option value="">Tüm repricer modları</option>
          <option value="true">Auto update açık</option>
          <option value="false">Auto update kapalı</option>
        </select>
        <select
          value={filters.mode}
          onChange={(e) =>
            setFilters({ ...filters, mode: e.target.value, page: 1 })
          }
        >
          <option value="">Tüm çalışma modları</option>
          <option value="MANUAL">Manuel</option>
          <option value="MONITOR">Sadece izle</option>
          <option value="AUTOMATIC">Otomatik</option>
        </select>
      </div>
      <div className="panel table-panel">
        {loading ? (
          <Loading />
        ) : error ? (
          <ErrorState error={error} retry={load} />
        ) : (
          <>
            <DataTable
              columns={columns}
              rows={result.items}
              columnVisibilityKey="products"
              exportFileName="urunler"
              onExport={exportAll}
              onRowClick={open}
              selectedIds={selectedIds}
              onSelectionChange={setSelectedIds}
              rowKey={(row) => row.barcode}
            />
            <Pagination
              page={result.page}
              total={result.total}
              limit={result.limit}
              onChange={(page) => setFilters({ ...filters, page })}
            />
          </>
        )}
      </div>
      <BulkSettingsDrawer
        key={bulkOpen ? "open" : "closed"}
        open={bulkOpen}
        onClose={() => setBulkOpen(false)}
        selectedIds={selectedIds}
        filters={filters}
        total={result?.total || 0}
        notify={notify}
        marketplace={marketplace}
        onDone={() => {
          setSelectedIds([]);
          load();
        }}
      />
      <Drawer
        open={Boolean(selected)}
        onClose={close}
        title={selected?.product_name}
        wide
      >
        <div className="product-hero">
          <div>
            <span>{selected?.barcode}</span>
            <h3>
              {selected?.brand} · {selected?.category_name}
            </h3>
          </div>
          <Badge tone={toneFor(selected?.data_status)}>
            {selected?.data_status}
          </Badge>
        </div>
        {!detail ? (
          <Loading />
        ) : (
          <>
            <div className="metric-row">
              <div>
                <span>Mevcut fiyat</span>
                <b>
                  {detail.my_price > 0 ? money(detail.my_price) : "Bilinmiyor"}
                </b>
              </div>
              <div>
                <span>Minimum fiyat</span>
                <b>{economicValue(detail, detail.min_price, money, false)}</b>
              </div>
              <div>
                <span>Net kâr</span>
                <b>{economicValue(detail, detail.calculated_net_profit)}</b>
              </div>
              <div>
                <span>Buybox sırası</span>
                <b>{detail.rank || "-"}</b>
              </div>
            </div>
            <div className="tabs">
              <button
                className={tab === "cost" ? "active" : ""}
                onClick={() => setTab("cost")}
              >
                <Calculator />
                Maliyet
              </button>
              <button
                className={tab === "settings" ? "active" : ""}
                onClick={() => setTab("settings")}
              >
                <SlidersHorizontal />
                Repricer
              </button>
              <button
                className={tab === "history" ? "active" : ""}
                onClick={() => setTab("history")}
              >
                <History />
                Geçmiş
              </button>
            </div>
            {tab === "cost" && (
              <CostBreakdown
                data={detail.breakdown}
                marketplace={marketplace}
                notify={notify}
                onChanged={() => {
                  if (detail.visit === visit.current) open(selected);
                }}
              />
            )}{" "}
            {tab === "settings" && (
              <SettingsForm
                detail={detail}
                setDetail={setDetail}
                save={() => submit("settings")}
                sendManual={(price) => submit("manual", price)}
                saving={saving}
                notify={notify}
                marketplace={marketplace}
              />
            )}{" "}
            {tab === "history" && (
              <HistoryPanel
                barcode={detail.barcode}
                marketplace={marketplace}
              />
            )}
          </>
        )}
      </Drawer>
    </>
  );
}

const bulkDefaults = {
  mode: "MONITOR",
  strategy: "Öğrenen Pilot",
  auto_update: false,
  learning_enabled: true,
  price_cut_tl: "",
  max_increase_tl: "",
  max_single_change_pct: "",
  minimum_profit_tl: "",
  min_change_interval_minutes: "",
  daily_action_limit: "",
  blacklisted: false,
  note: "",
};

function cleanFilters(filters) {
  return Object.fromEntries(
    Object.entries(filters).filter(
      ([key, value]) => !["page", "limit"].includes(key) && value !== "",
    ),
  );
}

function cleanBulkSettings(form) {
  const settings = {
    mode: form.mode,
    strategy: form.strategy,
    auto_update: Boolean(form.auto_update),
    learning_enabled: Boolean(form.learning_enabled),
    blacklisted: Boolean(form.blacklisted),
  };
  if (form.note !== "" && form.note != null) settings.note = form.note;
  for (const key of [
    "price_cut_tl",
    "max_increase_tl",
    "max_single_change_pct",
    "minimum_profit_tl",
    "min_change_interval_minutes",
    "daily_action_limit",
  ]) {
    if (form[key] !== "" && form[key] != null)
      settings[key] = Number(form[key]);
  }
  return settings;
}

function BulkSettingsDrawer({
  open,
  onClose,
  selectedIds,
  filters,
  total,
  notify,
  onDone,
  marketplace,
}) {
  const [scope, setScope] = useState("selected"),
    [form, setForm] = useState(bulkDefaults),
    [barcodeText, setBarcodeText] = useState(""),
    [preview, setPreview] = useState(null),
    [loading, setLoading] = useState(false),
    [applying, setApplying] = useState(false);
  const seq = useRef(0);
  const sending = useRef(false);
  const [snapshot, setSnapshot] = useState("");
  useLayoutEffect(() => {
    if (open) {
      setScope(selectedIds.length ? "selected" : "filtered");
      setPreview(null);
    }
    return () => {
      seq.current += 1;
    };
  }, [open, selectedIds, filters, marketplace]);
  if (!open) return null;
  const pastedBarcodes = barcodeText
    .split(/[\s,;]+/)
    .map((value) => value.trim())
    .filter(Boolean);
  const targetCount =
    scope === "selected"
      ? selectedIds.length
      : scope === "barcodes"
        ? pastedBarcodes.length
        : total;
  const payload = {
    marketplace,
    settings: cleanBulkSettings(form),
    ...(scope === "selected"
      ? { barcodes: selectedIds }
      : scope === "barcodes"
        ? { barcodes: pastedBarcodes }
        : { filters: cleanFilters(filters) }),
  };
  const context = JSON.stringify(payload);
  function invalidate() {
    seq.current++;
    setPreview(null);
    setLoading(false);
  }
  const update = (key, value) => {
    setForm((current) => ({ ...current, [key]: value }));
    invalidate();
  };
  async function loadPreview() {
    if (loading || sending.current || !targetCount) return;
    const id = ++seq.current;
    setLoading(true);
    setPreview(null);
    try {
      const result = await post("/api/products/bulk-settings/preview", payload);
      if (seq.current !== id) return;
      setSnapshot(context);
      setPreview(result.data);
    } catch (error) {
      if (seq.current === id) notify(error.message, "error");
    } finally {
      if (seq.current === id) setLoading(false);
    }
  }
  const ready = Boolean(
    preview?.total && preview.revision && snapshot === context,
  );
  async function apply() {
    if (!ready || loading || sending.current) return;
    const id = ++seq.current;
    sending.current = true;
    setApplying(true);
    try {
      const result = await post("/api/products/bulk-settings/apply", {
        ...payload,
        revision: preview.revision,
      });
      if (seq.current !== id) return;
      notify(`${result.data.updated} ürün için repricer ayarı güncellendi`);
      onDone();
      onClose();
    } catch (error) {
      if (seq.current === id) {
        invalidate();
        notify(error.message, "error");
      }
    } finally {
      sending.current = false;
      setApplying(false);
    }
  }
  return (
    <Drawer open={open} onClose={onClose} title="Toplu repricer ayarı" wide>
      <div className="bulk-settings">
        <div className="info-banner warning">
          <ShieldAlert />
          <div>
            <strong>Toplu ayar fiyat göndermez</strong>
            <p>
              Bu işlem ürün ayarlarını değiştirir. Dry-run açıkken gerçek
              Trendyol fiyatı gönderilmez.
            </p>
          </div>
        </div>
        <div className="scope-switch">
          <label>
            <input
              type="radio"
              checked={scope === "selected"}
              disabled={!selectedIds.length}
              onChange={() => {
                setScope("selected");
                invalidate();
              }}
            />
            <span>Seçili ürünler ({selectedIds.length})</span>
          </label>
          <label>
            <input
              type="radio"
              checked={scope === "barcodes"}
              onChange={() => {
                setScope("barcodes");
                invalidate();
              }}
            />
            <span>Barkod listesi ({pastedBarcodes.length})</span>
          </label>
          <label>
            <input
              type="radio"
              checked={scope === "filtered"}
              onChange={() => {
                setScope("filtered");
                invalidate();
              }}
            />
            <span>Filtrelenen tüm ürünler ({total})</span>
          </label>
        </div>
        {scope === "barcodes" && (
          <Field label="Barkod listesi">
            <textarea
              rows={8}
              value={barcodeText}
              placeholder="Her satıra bir barkod yazın veya listeyi direkt yapıştırın"
              onChange={(event) => {
                setBarcodeText(event.target.value);
                invalidate();
              }}
            />
          </Field>
        )}
        <div className="form-grid">
          <Field label="Çalışma modu">
            <select
              value={form.mode}
              onChange={(event) => update("mode", event.target.value)}
            >
              <option value="MANUAL">Manuel</option>
              <option value="MONITOR">Sadece izle</option>
              <option value="AUTOMATIC">Otomatik</option>
            </select>
          </Field>
          <Field label="Strateji">
            <select
              value={form.strategy}
              onChange={(event) => update("strategy", event.target.value)}
            >
              {[
                "Manuel",
                "Sadece İzle",
                "Temkinli",
                "Normal",
                "Agresif",
                "Kâr Koru",
                "Buybox Odaklı",
                "Öğrenen Pilot",
              ].map((strategy) => (
                <option key={strategy}>{strategy}</option>
              ))}
            </select>
          </Field>
          {[
            ["price_cut_tl", "Fiyat kırma TL"],
            ["max_increase_tl", "Artış tavanı TL (0 sınırsız)"],
            ["max_single_change_pct", "Tek işlem limiti % (0 sınırsız)"],

            ["minimum_profit_tl", "Minimum kâr TL"],
            [
              "min_change_interval_minutes",
              "Fiyat değişiminden sonra bekleme (dk, 0 kapalı)",
            ],
            ["daily_action_limit", "Günlük aksiyon adedi (0 sınırsız)"],
          ].map(([key, label]) => (
            <Field key={key} label={label}>
              <input
                type="number"
                step={
                  [
                    "daily_action_limit",
                    "min_change_interval_minutes",
                  ].includes(key)
                    ? "1"
                    : "0.01"
                }
                min="0"
                value={form[key]}
                placeholder="Değiştirme"
                onChange={(event) => update(key, event.target.value)}
              />
            </Field>
          ))}
          <label className="toggle">
            <input
              type="checkbox"
              checked={form.auto_update}
              onChange={(event) => update("auto_update", event.target.checked)}
            />
            <span />
            Auto update
          </label>
          <label className="toggle">
            <input
              type="checkbox"
              checked={form.learning_enabled}
              onChange={(event) =>
                update("learning_enabled", event.target.checked)
              }
            />
            <span />
            Öğrenmeye dahil
          </label>
          <label className="toggle toggle-danger">
            <input
              type="checkbox"
              checked={form.blacklisted}
              onChange={(event) => update("blacklisted", event.target.checked)}
            />
            <span />
            Özel komisyon kilidi
          </label>
          <Field label="Kilit notu">
            <input
              value={form.note}
              placeholder="Örn. Trendyol özel komisyon"
              onChange={(event) => update("note", event.target.value)}
            />
          </Field>
        </div>
        <div className="bulk-actions">
          <Button
            variant="secondary"
            icon={Calculator}
            onClick={loadPreview}
            disabled={!targetCount || loading || applying}
          >
            {loading ? "Önizleniyor" : "Önizle"}
          </Button>
          <Button
            icon={Save}
            onClick={apply}
            disabled={!ready || loading || applying}
          >
            {applying ? "Uygulanıyor" : "Uygula"}
          </Button>
        </div>
        {preview && (
          <div className="bulk-preview">
            <div className="metric-row">
              <div>
                <span>Etkilenecek ürün</span>
                <b>{preview.total}</b>
              </div>
              <div>
                <span>Verisi tam</span>
                <b>{preview.complete}</b>
              </div>
              <div>
                <span>Stoklu</span>
                <b>{preview.stocked}</b>
              </div>
              <div>
                <span>Aktif</span>
                <b>{preview.active}</b>
              </div>
            </div>
            <div className="compact-kv">
              <span>Veri eksik</span>
              <b>{preview.incomplete}</b>
              <span>Mapping eksik</span>
              <b>{preview.mappingMissing}</b>
              <span>Komisyon eksik</span>
              <b>{preview.commissionMissing}</b>
              <span>Zararda</span>
              <b>{preview.lossMaking}</b>
              <span>Minimum fiyat altı</span>
              <b>{preview.belowMin}</b>
            </div>
            <h3>Örnek ürünler</h3>
            <div className="table-wrap compact-table">
              <table>
                <thead>
                  <tr>
                    <th>Barkod</th>
                    <th>Ürün</th>
                    <th>Veri</th>
                    <th>Fiyat</th>
                    <th>Min</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.sample.map((item) => (
                    <tr key={item.barcode}>
                      <td>{item.barcode}</td>
                      <td>{item.product_name}</td>
                      <td>{item.data_status}</td>
                      <td>{money(item.my_price)}</td>
                      <td>{money(item.min_price)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}

export function CostBreakdown({ data, marketplace, notify, onChanged }) {
  const p = data.product;
  const cash = marketplace === "HEPSIBURADA" && p.hb_cash_economics;
  const cashUnknown = Boolean(cash?.blockers?.length);
  const cashApplied = cash?.version === "HB_CASH_RUNTIME_V1" && cash.applied;
  const cashCurrent =
    cashApplied &&
    Number(cash.commission?.commissionBase) === Number(p.my_price);
  const hb = marketplace === "HEPSIBURADA";
  const priceCents = Math.round(Number(p.my_price) * 100);
  const netCents = Math.round(
    (priceCents * Math.round(Number(p.commission_rate) * 10000)) / 1000000,
  );
  const taxCents = Math.round(netCents / 5);
  const commissionAmount = cashCurrent
    ? cash.commission.gross
    : hb
      ? (netCents + taxCents) / 100
      : netCents / 100;
  return (
    <div>
      <div className="formula">
        <strong>Minimum fiyat hesabı</strong>
        {p.data_status === "SUPPLIER_COST_UNKNOWN" ? (
          <code>Güncel tedarik maliyeti bilinmiyor.</code>
        ) : cashUnknown ? (
          <code>Nakit ekonomi UNKNOWN; güvenli fiyat doğrulanmadı.</code>
        ) : p.data_complete === false || !(p.min_price > 0) ? (
          <code>Güvenli minimum hesaplanamadı.</code>
        ) : cashApplied ? (
          <code>
            Nakit katkı tabanı: {money(p.min_price)} · Hedef kargo:{" "}
            {money(cash.targetShipping)} · Net SKU komisyonu:{" "}
            {percent(p.commission_rate)} + komisyon KDV’si %
            {cash.commissionModel?.vatRate}
          </code>
        ) : (
          <code>
            {hb ? (
              <>
                Net SKU komisyonu {percent(p.commission_rate)}, komisyon KDV’si
                %20. Minimum {money(p.min_price)}
              </>
            ) : (
              <>
                İlk güvenli fiyat {money(p.min_price)}. Kargo her adayın kendi
                fiyat aralığı ve desisiyle hesaplanır.
                {p.my_price >= Number(p.min_price) &&
                  p.calculated_net_profit != null &&
                  Number(p.calculated_net_profit) < Number(p.target_profit) &&
                  " Mevcut fiyatta hedef katkı sağlanmıyor."}
              </>
            )}
          </code>
        )}
      </div>
      {cash && (
        <div className="inline-warning">
          {cashUnknown
            ? "Ekonomik kanıt UNKNOWN."
            : cash.mode === "SHADOW"
              ? `SHADOW: fiyatlandırma yetkisi vermez. Nakit senaryo tabanı ${money(cash.minimum)}, katkı ${money(cash.contribution)}.`
              : `Ekonomik kanıt: ${cash.checkedAt || "UNKNOWN"}.`}
          {cash.blockers?.length
            ? ` Doğrulanamadı: ${cash.blockers.join(", ")}`
            : ""}
          {cashApplied && !cashCurrent
            ? " Fiyat değişti; komisyon kanıtı yenilenmeli."
            : ""}
        </div>
      )}
      <div className="breakdown-list">
        {[
          [
            "Ürün maliyeti",
            p.calculated_product_cost == null
              ? "Bilinmiyor"
              : money(p.calculated_product_cost),
          ],
          [
            "Mevcut fiyatta kargo (KDV dahil)",
            p.calculated_shipping_cost > 0
              ? money(p.calculated_shipping_cost)
              : "Bilinmiyor",
          ],
          [
            "Ambalaj",
            `${money(p.packaging_cost)} · ${p.packaging_profile_name || "Eski desi kuralı"}`,
          ],
          ["Hizmet bedeli", money(p.service_fee)],
          [
            cashCurrent || hb
              ? `Brüt komisyon (${percent(p.commission_rate)} + KDV)`
              : `Komisyon (${percent(p.commission_rate)})`,
            cashUnknown ||
            (cashApplied && !cashCurrent) ||
            !(Number(p.my_price) > 0) ||
            !(Number(p.commission_rate) > 0)
              ? "UNKNOWN"
              : money(commissionAmount),
          ],
          ...(hb &&
          !cashApplied &&
          !cashUnknown &&
          p.my_price > 0 &&
          p.commission_rate > 0
            ? [
                ["Net komisyon", money(netCents / 100)],
                ["Komisyon KDV’si (brüt tutara dahil)", money(taxCents / 100)],
              ]
            : []),
          ...(cashCurrent
            ? [
                [
                  "Komisyon KDV’si (brüt tutara dahil)",
                  money(cash.commission.vat),
                ],
                ["Diğer doğrulanmış giderler", money(cash.otherVerifiedCosts)],
              ]
            : []),
          ["Hedef kâr", money(p.target_profit)],
        ].map(([l, v]) => (
          <div key={l}>
            <span>{l}</span>
            <b>{v}</b>
          </div>
        ))}
      </div>
      <AtomicCostRecipeEditor
        marketplace={marketplace}
        barcode={p.barcode}
        mappings={data.mappings}
        product={p}
        notify={notify}
        onChanged={onChanged}
      />
    </div>
  );
}
export function SettingsForm({
  detail,
  setDetail,
  save,
  sendManual,
  saving,
  notify,
  marketplace,
}) {
  const [timing, setTiming] = useState(null);
  useEffect(() => {
    let active = true;
    setTiming(null);
    Promise.all([get("/api/jobs"), get("/api/repricer/settings")])
      .then(([jobs, policy]) => {
        const hb = marketplace === "HEPSIBURADA";
        const find = (name) => jobs.items.find((x) => x.name === name);
        if (active)
          setTiming({
            marketplace,
            job: find(
              hb ? "run-auto-hepsiburada-repricer" : "run-auto-repricer",
            ),
            bb: find(hb ? "sync-hepsiburada-buybox" : "sync-buybox"),
            own: find(hb ? "sync-hepsiburada-products" : "sync-products"),
            policy: policy.data,
          });
      })
      .catch(() => {
        if (active) setTiming({ marketplace });
      });
    return () => {
      active = false;
    };
  }, [marketplace]);
  const [manualPrice, setManualPrice] = useState(detail.my_price);
  const s = detail.settings || {
    strategy: "Manuel",
    mode: "MANUAL",
    auto_update: false,
    price_cut_tl: 0.1,
    max_increase_tl: 10,
    max_single_change_pct: 15,
    max_daily_change_pct: 15,
    minimum_profit_tl: 40,
    minimum_profit_pct: 0,
    minimum_margin_pct: 0,
    min_undercut_tl: 0.1,
    max_undercut_tl: 75,
    min_change_interval_minutes: 30,
    daily_action_limit: 3,
    buybox_max_age_minutes: 20,
    blacklisted: false,
    learning_enabled: true,
  };
  const interval = (job) =>
    !job
      ? "bilinmiyor"
      : !job.enabled
        ? "kapalı"
        : job.schedule_type === "INTERVAL" && job.schedule_minutes > 0
          ? job.schedule_minutes + " dk"
          : "aralık tanımlı değil";
  const invalid = [s.min_change_interval_minutes, s.daily_action_limit].some(
    (n) => n != null && (!Number.isInteger(Number(n)) || Number(n) < 0),
  );
  const policy = timing?.marketplace === marketplace ? timing.policy : null;
  const update = (key, value) =>
    setDetail({ ...detail, settings: { ...s, [key]: value } });
  function manual() {
    if (!saving) return sendManual?.(manualPrice);
  }
  return (
    <div className="form-grid">
      <section style={{ gridColumn: "1 / -1" }} aria-label="Etkin zamanlama">
        <strong>
          {marketplace === "HEPSIBURADA" ? "Hepsiburada" : "Trendyol"} ·
          otomatik değerlendirme
        </strong>
        {policy ? (
          <>
            <p>
              Repricer {interval(timing.job)} · Buybox {interval(timing.bb)} ·
              ürün fiyatı eşitleme {interval(timing.own)}. İş süresi ve kuyruk
              gecikme yaratabilir.
            </p>
            <p>
              {s.mode === "AUTOMATIC" &&
              s.auto_update &&
              timing.job?.enabled &&
              !s.blacklisted &&
              !detail.locked &&
              policy.repricerEnabled &&
              !policy.dryRun
                ? "Otomatik değerlendirme seçili. Gate, güncel veri ve açık işlem kontrolleri geçerli."
                : "Ürün, job veya genel ayarlardan biri otomatik gönderime kapalı."}{" "}
              Buybox geçerliliği {policy.buyboxMaxAgeMinutes} dk. Günlük
              otomatik düşüş{" "}
              {policy.maxDailyDecreasePct > 0
                ? "%" + policy.maxDailyDecreasePct
                : "sınırsız"}
              .
            </p>
            <p>
              Tek işlem oranı %{s.max_single_change_pct ?? policy.maxChangePct}{" "}
              ({s.max_single_change_pct == null ? "genel" : "ürün"}).{" "}
              {policy.unlimitedIncrease || s.unlimited_increase
                ? "Genel veya ürün artış serbest ayarı etkin. TL tavanı uygulanmaz, kâr yoklaması adımlı kalır."
                : "Artışta ürün TL tavanı veya boşsa genel değer ve öğrenilmiş adım dikkate alınır."}
            </p>
          </>
        ) : (
          <p>Etkin iş aralığı doğrulanamadı.</p>
        )}
        <p>
          Bekleme ERP fiyatı doğruladığı anda başlar. Sorgulama sıklığını
          değiştirmez. Boş bırakılırsa bekleme 30 dk ve günlük adet 3 olur. Adet
          veritabanı gününde, otomatik günlük düşüş Türkiye gününde sayılır.
          Bağlı otomatik geri dönüş bekleme ve adetten muaftır. Minimuma
          toparlama bu muafiyeti kullanmaz.
        </p>
        {invalid && (
          <p role="alert">
            Bekleme ve adet için negatif olmayan tam sayı girin.
          </p>
        )}
      </section>
      <Field label="Çalışma modu">
        <select
          value={s.mode || "MANUAL"}
          onChange={(e) => update("mode", e.target.value)}
        >
          <option value="MANUAL">Manuel</option>
          <option value="MONITOR">Sadece izle</option>
          <option value="AUTOMATIC">Otomatik</option>
        </select>
      </Field>
      <Field label="Strateji">
        <select
          value={s.strategy || "Manuel"}
          onChange={(e) => update("strategy", e.target.value)}
        >
          {[
            "Manuel",
            "Sadece İzle",
            "Temkinli",
            "Normal",
            "Agresif",
            "Kâr Koru",
            "Buybox Odaklı",
            "Öğrenen Pilot",
          ].map((x) => (
            <option key={x}>{x}</option>
          ))}
        </select>
      </Field>
      {[
        ["price_cut_tl", "Fiyat kırma TL"],
        ["max_increase_tl", "Artış tavanı TL (0 sınırsız)"],
        ["max_single_change_pct", "Tek işlem limiti % (0 sınırsız)"],

        ["minimum_profit_tl", "Minimum kâr TL"],
        ["minimum_profit_pct", "Minimum kâr %"],
        ["minimum_margin_pct", "Minimum marj %"],
        ["minimum_price", "Özel minimum fiyat"],
        ["maximum_price", "Maksimum fiyat"],
        ["min_undercut_tl", "Minimum fiyat kırma TL"],
        ["max_undercut_tl", "Maksimum fiyat kırma TL"],
        [
          "min_change_interval_minutes",
          "Fiyat değişiminden sonra bekleme (dk, 0 kapalı)",
        ],
        ["daily_action_limit", "Günlük aksiyon adedi (0 sınırsız)"],
      ].map(([key, label]) => (
        <Field key={key} label={label}>
          <input
            type="number"
            step={
              ["daily_action_limit", "min_change_interval_minutes"].includes(
                key,
              )
                ? "1"
                : "0.01"
            }
            min="0"
            value={s[key] ?? ""}
            onChange={(e) =>
              update(key, e.target.value === "" ? null : Number(e.target.value))
            }
          />
        </Field>
      ))}
      <label className="toggle">
        <input
          type="checkbox"
          checked={Boolean(s.auto_update)}
          onChange={(e) => update("auto_update", e.target.checked)}
        />
        <span />
        Auto update
      </label>
      <label className="toggle">
        <input
          type="checkbox"
          checked={Boolean(s.learning_enabled)}
          onChange={(e) => update("learning_enabled", e.target.checked)}
        />
        <span />
        Öğrenmeye dahil
      </label>
      <label className="toggle toggle-danger">
        <input
          type="checkbox"
          checked={Boolean(s.blacklisted)}
          onChange={(e) => update("blacklisted", e.target.checked)}
        />
        <span />
        Özel komisyon kilidi
      </label>
      <Field label="Kilit / not">
        <input
          value={s.note || ""}
          placeholder="Örn. Trendyol özel komisyon"
          onChange={(e) => update("note", e.target.value)}
        />
      </Field>
      <div className="manual-price">
        <Field label="Manuel fiyat aksiyonu">
          <input
            type="number"
            step="0.01"
            value={manualPrice}
            onChange={(e) => setManualPrice(e.target.value)}
          />
        </Field>
        <Button variant="secondary" onClick={manual} disabled={saving}>
          Onaya gönder
        </Button>
      </div>
      <div className="form-actions">
        <Button icon={Save} onClick={save} disabled={saving || invalid}>
          {saving ? "Kaydediliyor" : "Ayarları kaydet"}
        </Button>
      </div>
    </div>
  );
}
function HistoryPanel({ barcode, marketplace }) {
  const [data, setData] = useState(null),
    [type, setType] = useState("repricer");
  const [error, setError] = useState(null);
  useEffect(() => {
    const controller = new AbortController();
    const uri = `/api/products/${encodeURIComponent(barcode)}`;
    Promise.all(
      ["price", "buybox", "repricer"].map((kind) =>
        get(`${uri}/${kind}-history?marketplace=${marketplace}`, {
          signal: controller.signal,
        }),
      ),
    )
      .then(([p, b, r]) => {
        if (!controller.signal.aborted)
          setData({ price: p.items, buybox: b.items, repricer: r.items });
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e);
      });
    return () => controller.abort();
  }, [barcode, marketplace]);
  if (error) return <ErrorState error={error} />;
  if (!data) return <Loading />;
  const tabs = [
    ["repricer", "Repricer aksiyonları"],
    ["price", "Fiyat geçmişi"],
    ["buybox", "Buybox geçmişi"],
  ];
  return (
    <div>
      <div className="tabs history-tabs">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            className={type === key ? "active" : ""}
            onClick={() => setType(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="timeline">
        {type === "repricer" &&
          data.repricer.slice(0, 50).map((x) => (
            <div key={x.id}>
              <span />
              <section>
                <header>
                  <Badge tone={toneFor(x.status)}>{x.status}</Badge>
                  <time>{date(x.created_at)}</time>
                </header>
                <strong>
                  {x.action}: {money(x.old_price)} → {money(x.proposed_price)}
                </strong>
                <p>
                  {x.reason} · Hedef sıra: {x.target_rank || "-"}
                </p>
              </section>
            </div>
          ))}
        {type === "price" &&
          data.price.slice(0, 50).map((x) => (
            <div key={x.id}>
              <span />
              <section>
                <header>
                  <Badge tone="info">{x.action || "FİYAT"}</Badge>
                  <time>{date(x.created_at)}</time>
                </header>
                <strong>
                  {money(x.old_price)} → {money(x.new_price)}
                </strong>
                <p>Buybox: {money(x.buybox_price)}</p>
              </section>
            </div>
          ))}
        {type === "buybox" &&
          data.buybox.slice(0, 50).map((x) => (
            <div key={x.id}>
              <span />
              <section>
                <header>
                  <Badge tone={Number(x.rank) === 1 ? "success" : "warning"}>
                    {x.rank ? `${x.rank}. sıra` : "Sıra yok"}
                  </Badge>
                  <time>{date(x.observed_at)}</time>
                </header>
                <strong>
                  Biz: {money(x.observed_price)} · Buybox:{" "}
                  {money(x.buybox_price)}
                </strong>
                <p>
                  2. fiyat {money(x.second_price)} · 3. fiyat{" "}
                  {money(x.third_price)}
                </p>
              </section>
            </div>
          ))}
        {!data[type].length && (
          <div className="inline-warning">
            <ShieldAlert />
            Bu ürün için seçilen geçmiş türünde henüz kayıt yok.
          </div>
        )}
      </div>
    </div>
  );
}

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Archive,
  Check,
  ExternalLink,
  Pencil,
  Plus,
  RotateCcw,
  Scissors,
  Trash2,
} from "lucide-react";
import { get, post } from "../lib/api";
import { date, money } from "./DataTable";
import {
  Badge,
  Button,
  Empty,
  Field,
  Loading,
  Modal,
  Pagination,
  SearchInput,
} from "./ui";

export const SUPPLIERS = [
  { code: "FILE_MARKET", label: "File" },
  { code: "BIZIM_MARKET", label: "Bizim" },
  { code: "BIM", label: "BİM" },
  { code: "ROSSMANN", label: "Rossmann" },
  { code: "GRATIS", label: "Gratis" },
  { code: "WATSONS", label: "Watsons" },
  { code: "OTHER", label: "Diğer" },
];

const REASONS = [
  "Yeni mapping / İlk maliyet eşlemesi",
  "Yanlış maliyet eşleşmesi",
  "Manuel kaydı canlı ürüne geçiriyorum",
  "Supplier ürünü yenilendi/değişti",
  "Duplicate/eski kayıt kaldırılıyor",
  "Ürün varyantlarını ayırıyorum",
  "Diğer",
];

const DEFAULT_REASON = "Yanlış maliyet eşleşmesi";
const NEW_MAPPING_REASON = "Yeni mapping / İlk maliyet eşlemesi";

const REFRESHABLE_PREVIEW_ERRORS = new Set([
  "STALE_PREVIEW",
  "SOURCE_MAPPING_REQUIRED",
  "TARGET_MAPPING_EXISTS",
  "LAST_PRODUCT_COST_COMPONENT",
  "SUPPLIER_OFFER_ALREADY_LINKED",
  "SUPPLIER_OFFER_LEGACY_LINK_CONFLICT",
  "SUPPLIER_OFFER_NOT_AVAILABLE",
  "SUPPLIER_OFFER_PRICE_INVALID",
  "SUPPLIER_OFFER_STALE",
]);

const COST_ACTIONS = [
  {
    value: "REASSIGN",
    label: "Bu ürünün maliyetini değiştir",
    help: "Yalnız bu marketplace ürününün bağlı olduğu maliyet kalemini değiştirir.",
  },
  {
    value: "ADD",
    label: "+ Bir fiziki ürün daha bağla",
    help: "Mevcut bileşenleri koruyarak bu marketplace ürününe yeni bir fiziki ürün ekler.",
  },
  {
    value: "SOURCE",
    label: "Tedarikçi kaynağını değiştir",
    help: "Ürün eşleşmesi aynı kalır; maliyetin takip edildiği tedarikçi kaynağı değişir.",
  },
  {
    value: "REPLACEMENT",
    label: "Eski tedarikçi kaydını yenisiyle eşleştir",
    help: "Aynı fiziksel ürünün eski ve yeni tedarikçi kayıtlarını birbirine bağlar.",
  },
  {
    value: "REPLACE",
    label: "Tüm mappingleri başka maliyet kalemine taşı",
    help: "Bu maliyet kalemini kullanan tüm ürünleri tek bir yeni maliyet kalemine taşır.",
  },
  {
    value: "SPLIT",
    label: "Mappingleri farklı maliyetlere ayır",
    help: "Bu maliyet kalemini kullanan ürünleri birden fazla doğru maliyet kalemine dağıtır.",
  },
];

function operationId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `cost-${Date.now()}-${Math.random().toString(16).slice(2)}`;
}

function errorMessage(error) {
  const messages = {
    STALE_PREVIEW:
      "Bu kayıt siz önizlemeyi açtıktan sonra değişti. Güncel bilgileri yeniden yükleyin.",
    INCOMPLETE_SPLIT: "Bütün ürünleri bir hedef maliyet kalemine atamalısınız.",
    COST_ITEM_IN_USE:
      "Bu maliyet daha önce kullanıldığı için kalıcı silinemez. Kaldır/Arşivle seçeneğini kullanın.",
    SOURCE_MAPPING_REQUIRED: "Değiştirilecek mevcut maliyet satırını seçin.",
    TARGET_MAPPING_EXISTS:
      "Bu fiziki ürün zaten bağlı. Adedini değiştirebilirsiniz.",
    LAST_PRODUCT_COST_COMPONENT:
      "Son maliyet bileşeni kaldırılamaz. Açık unmap akışını kullanın.",
    SUPPLIER_OFFER_ALREADY_LINKED:
      "Bu tedarikçi ürünü siz önizlemeyi açtıktan sonra başka bir maliyet kalemine bağlandı. Sonuçları yenileyin.",
    SUPPLIER_OFFER_LEGACY_LINK_CONFLICT:
      "Bu tedarikçi ürününde incelenmesi gereken eski bir bağlantı var.",
  };
  return messages[error?.code] || error?.message || "İşlem tamamlanamadı";
}

function sourceUrl(item) {
  return item.source_url || item.raw_data?.url || item.raw_data?.source_url;
}

const WARNING_MESSAGES = {
  TARGET_DESI_MISSING:
    "Bu maliyet kaleminde birim desi tanımlı değil. Maliyet Kalemleri ekranından birim desi tanımlayın.",
};

function quantityError(value) {
  if (value === "" || value == null) return "Ürün adedi zorunludur.";
  const number = Number(value);
  if (!Number.isFinite(number) || !Number.isInteger(number))
    return "Ürün adedi tam sayı olmalıdır.";
  if (number < 1) return "Ürün adedi en az 1 olmalıdır.";
  return "";
}

function desi(value) {
  return Number(value || 0).toLocaleString("tr-TR", {
    maximumFractionDigits: 4,
  });
}

function unitDesiError(value) {
  if (value === "" || value == null) return "Birim desi zorunludur.";
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0)
    return "Birim desi pozitif sayı olmalıdır.";
  return "";
}

export function CanonicalDesiEditor({
  costItemId,
  itemCode,
  unitDesi,
  quantity = 1,
  product,
  knownMappings,
  notify,
  onSaved,
}) {
  const [draft, setDraft] = useState(String(unitDesi ?? ""));
  const [persisted, setPersisted] = useState(Number(unitDesi || 0));
  const [mappings, setMappings] = useState(knownMappings || []);
  const [loadingImpact, setLoadingImpact] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [validation, setValidation] = useState("");

  useEffect(() => {
    setDraft(String(unitDesi ?? ""));
    setPersisted(Number(unitDesi || 0));
    setValidation("");
    setConfirming(false);
  }, [costItemId, itemCode, unitDesi]);

  useEffect(() => {
    if (Array.isArray(knownMappings)) {
      setMappings(knownMappings);
      return undefined;
    }
    if (!costItemId) {
      setMappings([]);
      return undefined;
    }
    let active = true;
    setLoadingImpact(true);
    get(`/api/cost-integrity/cost-items/${costItemId}/context`)
      .then((response) => active && setMappings(response.data?.mappings || []))
      .catch((error) => notify?.(errorMessage(error), "error"))
      .finally(() => active && setLoadingImpact(false));
    return () => {
      active = false;
    };
  }, [costItemId, knownMappings]);

  if (!costItemId || !itemCode) return null;
  const numericDesi = Number(draft);
  const numericQuantity = Number(quantity);
  const validQuantity =
    Number.isInteger(numericQuantity) && numericQuantity >= 1;
  const error = unitDesiError(draft);
  const changed = !error && numericDesi !== persisted;
  const marketplaceCounts = mappings.reduce(
    (counts, mapping) => ({
      ...counts,
      [mapping.marketplace]: (counts[mapping.marketplace] || 0) + 1,
    }),
    {},
  );
  const totalDesi =
    !error && validQuantity ? Math.ceil(numericDesi * numericQuantity) : null;
  const hasOverride = product?.manual_desi_override != null;

  function prepare() {
    setValidation(error);
    if (error) {
      notify?.(error, "error");
      return;
    }
    setConfirming(true);
  }

  async function save() {
    setSaving(true);
    try {
      const response = await post(
        `/api/cost-items/desi-review/${encodeURIComponent(itemCode)}/resolve`,
        { unit_desi: numericDesi },
      );
      const saved = response.data;
      setPersisted(Number(saved.unit_desi));
      setDraft(String(saved.unit_desi));
      setConfirming(false);
      setValidation("");
      onSaved?.(saved);
      notify?.("Ortak birim desi güncellendi");
    } catch (saveError) {
      notify?.(errorMessage(saveError), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="canonical-desi-editor">
      <div className="canonical-desi-heading">
        <div>
          <strong>Ambalaj / Kargo</strong>
          <small>Bu alan maliyet kaleminin ortak birim desisidir.</small>
        </div>
        {loadingImpact && <small>Etki hesaplanıyor...</small>}
      </div>
      <div className="canonical-desi-fields">
        <Field label="Birim desi">
          <input
            aria-label="Canonical birim desi"
            type="number"
            min="0.01"
            step="0.01"
            inputMode="decimal"
            value={draft}
            onChange={(event) => {
              setDraft(event.target.value);
              setValidation("");
            }}
          />
        </Field>
        <div className="canonical-desi-total">
          <span>Toplam desi</span>
          <b>
            {totalDesi == null
              ? "Geçerli birim desi girin"
              : `ceil(${desi(numericDesi)} × ${numericQuantity}) = ${desi(totalDesi)}`}
          </b>
        </div>
      </div>
      {validation && <p className="cost-selector-error">{validation}</p>}
      {hasOverride && (
        <p className="cost-selector-warning">
          Bu üründe manuel desi override aktif:{" "}
          {desi(product.manual_desi_override)}. Canonical desi güncellense de
          override otomatik kaldırılmaz.
        </p>
      )}
      <Button
        variant="secondary"
        disabled={!changed || saving}
        onClick={prepare}
      >
        Desiyi güncelle
      </Button>
      {confirming && (
        <Modal
          open
          onClose={() => setConfirming(false)}
          title="Ortak birim desiyi güncelle"
        >
          <div className="modal-body">
            <div className="cost-change-summary">
              <span>Mevcut birim desi</span>
              <b>{desi(persisted)}</b>
              <span>Yeni birim desi</span>
              <b>{desi(numericDesi)}</b>
              <span>Bu mapping için toplam desi</span>
              <b>{desi(totalDesi)}</b>
            </div>
            {mappings.length > 0 && (
              <div className="info-banner canonical-desi-impact">
                <div>
                  <strong>
                    Bu desi maliyet kaleminin ortak birim desisidir.
                  </strong>
                  <p>
                    Trendyol: {marketplaceCounts.TRENDYOL || 0} mapping ·
                    Hepsiburada: {marketplaceCounts.HEPSIBURADA || 0} mapping
                  </p>
                </div>
              </div>
            )}
            {hasOverride && (
              <p className="cost-selector-warning">
                Bu üründeki {desi(product.manual_desi_override)} manuel desi
                override değeri korunacaktır.
              </p>
            )}
          </div>
          <div className="modal-actions">
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              İptal
            </Button>
            <Button disabled={saving} onClick={save}>
              Desiyi güncelle
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function QuantityPackagingSummary({
  quantity,
  unitCost,
  unitDesi,
  product,
  recipe = [],
  sourceMapping = null,
}) {
  const numericQuantity = Number(quantity);
  const validQuantity =
    Number.isInteger(numericQuantity) && numericQuantity >= 1;
  const numericUnitCost = Number(unitCost || 0);
  const numericUnitDesi = Number(unitDesi || 0);
  const calculatedDesi = validQuantity ? numericQuantity * numericUnitDesi : 0;
  const componentCost = validQuantity ? numericQuantity * numericUnitCost : 0;
  const recipeCost = recipe.reduce(
    (total, row) =>
      total +
      Number(row.quantity) *
        Number(row.effective_unit_cost ?? row.unit_cost ?? 0),
    0,
  );
  const recipeDesi = recipe.reduce(
    (total, row) =>
      total +
      Number(
        row.line_desi ?? Number(row.quantity) * Number(row.unit_desi || 0),
      ),
    0,
  );
  const replacedCost = sourceMapping
    ? Number(sourceMapping.quantity) *
      Number(sourceMapping.effective_unit_cost ?? sourceMapping.unit_cost ?? 0)
    : 0;
  const replacedDesi = sourceMapping
    ? Number(
        sourceMapping.line_desi ??
          Number(sourceMapping.quantity) * Number(sourceMapping.unit_desi || 0),
      )
    : 0;
  const targetRecipeCost = recipeCost - replacedCost + componentCost;
  const targetRecipeDesi = recipeDesi - replacedDesi + calculatedDesi;
  const hasOverride = product?.manual_desi_override != null;

  return (
    <div
      className="assignment-calculation"
      aria-label="Maliyet ve ambalaj özeti"
    >
      <div>
        <span>Birim maliyet</span>
        <b>{money(numericUnitCost)}</b>
      </div>
      <div>
        <span>Ürün adedi</span>
        <b>{validQuantity ? numericQuantity : "-"}</b>
      </div>
      <div className="assignment-total">
        <span>Toplam ürün maliyeti</span>
        <b>
          {validQuantity ? money(targetRecipeCost) : "Geçerli ürün adedi girin"}
        </b>
        {validQuantity && (
          <small>
            {`${numericQuantity} × ${money(numericUnitCost)} = ${money(componentCost)}`}
          </small>
        )}
      </div>
      <div>
        <span>Birim desi</span>
        <b>{numericUnitDesi > 0 ? desi(numericUnitDesi) : "Tanımlı değil"}</b>
      </div>
      <div>
        <span>Mapping toplam desi</span>
        <b>
          {numericUnitDesi > 0 && validQuantity
            ? `${desi(numericUnitDesi)} × ${numericQuantity} = ${desi(calculatedDesi)}`
            : "-"}
        </b>
      </div>
      <div>
        <span>Mevcut kargoda kullanılan desi</span>
        <b>
          {hasOverride
            ? `${desi(product.manual_desi_override)} · Manuel override`
            : product?.desi != null
              ? desi(product.desi)
              : "Mapping kaydedilince hesaplanır"}
        </b>
      </div>
      <div>
        <span>Değişiklik sonrası tahmini desi</span>
        <b>
          {hasOverride
            ? `${desi(product.manual_desi_override)} · Manuel override korunur`
            : numericUnitDesi > 0 && validQuantity
              ? desi(Math.ceil(targetRecipeDesi))
              : "-"}
        </b>
      </div>
      {product?.packaging_profile_name && (
        <div className="assignment-total">
          <span>Mevcut ambalaj profili</span>
          <b>{product.packaging_profile_name}</b>
        </div>
      )}
      {numericUnitDesi <= 0 && (
        <p className="cost-selector-warning assignment-total">
          Desi tanımlı değil. Maliyet Kalemleri ekranından birim desi
          tanımlayın.
        </p>
      )}
    </div>
  );
}

export function CostSelector({
  onSelect,
  onCreateFromOffer,
  createPreviewBusy = false,
  selectedId,
  allowManual = true,
  requireCanonical = true,
  onManualSubmit,
  initialSupplier = "FILE_MARKET",
}) {
  const [supplier, setSupplier] = useState(initialSupplier);
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [result, setResult] = useState(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [manualOpen, setManualOpen] = useState(false);
  const requestSequence = useRef(0);

  function resetResults() {
    requestSequence.current += 1;
    setResult(null);
    setLoading(true);
    setError("");
  }

  useEffect(() => {
    const requestId = ++requestSequence.current;
    let active = true;
    const current = () => active && requestSequence.current === requestId;
    const timer = setTimeout(async () => {
      setLoading(true);
      setError("");
      try {
        const params = new URLSearchParams({
          page: String(page),
          limit: "20",
          view: "selector",
        });
        if (search.trim()) params.set("search", search.trim());
        const response = await get(
          `/api/supplier-price-pools/${supplier}/items?${params}`,
        );
        if (current()) setResult(response.data);
      } catch (nextError) {
        if (current()) setError(errorMessage(nextError));
      } finally {
        if (current()) setLoading(false);
      }
    }, 250);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [supplier, search, page]);

  const offers = new Map();
  for (const item of result?.items || []) {
    if (!offers.has(item.id)) offers.set(item.id, []);
    offers.get(item.id).push(item);
  }
  const cards = Array.from(offers.values(), (rows) => {
    // Keep all usable legacy choices when an offer has multiple cost links.
    // A canonical owner may repeat across legacy rows, but is a single choice.
    const choices = new Map();
    for (const row of rows) {
      if (
        row.canonical_cost_item_id &&
        (!row.selection_state || row.selection_state === "LINKED")
      ) {
        choices.set(row.canonical_cost_item_id, row);
      }
    }
    return choices.size ? [...choices.values()] : [rows[0]];
  });

  return (
    <div className="cost-selector" data-testid="shared-cost-selector">
      <div className="cost-selector-controls">
        <Field label="Tedarikçi">
          <select
            aria-label="Tedarikçi"
            value={supplier}
            onChange={(event) => {
              resetResults();
              setSupplier(event.target.value);
              setPage(1);
              setSearch("");
              setManualOpen(false);
            }}
          >
            {SUPPLIERS.map((item) => (
              <option value={item.code} key={item.code}>
                {item.label}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Ürün">
          <SearchInput
            value={search}
            onChange={(value) => {
              if (value === search) return;
              resetResults();
              setSearch(value);
              setPage(1);
            }}
            placeholder="Ürün, barkod veya supplier kodu ara"
          />
        </Field>
      </div>
      {supplier === "OTHER" && allowManual && onManualSubmit && (
        <Button
          variant="secondary"
          icon={Pencil}
          onClick={() => setManualOpen((value) => !value)}
        >
          Manuel maliyet oluştur
        </Button>
      )}
      {manualOpen && (
        <ManualCostForm
          onCancel={() => setManualOpen(false)}
          onSubmit={onManualSubmit}
        />
      )}
      {loading && !result ? (
        <Loading label="Tedarikçi ürünleri aranıyor" />
      ) : error ? (
        <p className="cost-selector-error">{error}</p>
      ) : !cards.length ? (
        <Empty label="Bu aramayla eşleşen ürün yok" />
      ) : (
        <div className="cost-offer-results">
          {cards.map(([item, ...alternatives]) => {
            const inferredState = item.canonical_cost_item_id
              ? "LINKED"
              : (item.offer_type || "LIVE") === "LIVE" &&
                  item.availability === "AVAILABLE" &&
                  !item.stale &&
                  Number(item.current_price) > 0
                ? "UNLINKED_ELIGIBLE"
                : "BLOCKED";
            const selectionState = item.selection_state || inferredState;
            const linked = selectionState === "LINKED";
            const identityOnly = selectionState === "IDENTITY_ONLY";
            const historicalPrice =
              item.supplier_code === "GRATIS" &&
              (item.availability !== "AVAILABLE" ||
                item.raw_data?.historical_price_only);
            const canCreate =
              requireCanonical &&
              (selectionState === "UNLINKED_ELIGIBLE" || identityOnly) &&
              Boolean(onCreateFromOffer);
            const blocked =
              selectionState === "BLOCKED" ||
              (requireCanonical &&
                (selectionState === "UNLINKED_ELIGIBLE" || identityOnly) &&
                !onCreateFromOffer);
            const url = sourceUrl(item);
            return (
              <article
                className={
                  Number(selectedId) === Number(item.id) ? "selected" : ""
                }
                key={item.id}
              >
                <div>
                  <strong>{item.product_name}</strong>
                  <small>
                    {item.brand || item.source_key} ·{" "}
                    {historicalPrice ? "Son gözlenen: " : ""}
                    {(historicalPrice
                      ? (item.current_price ?? item.previous_price)
                      : item.current_price) == null
                      ? "Fiyat bilinmiyor"
                      : money(item.current_price ?? item.previous_price)}
                  </small>
                  <div className="cost-offer-badges">
                    <Badge
                      tone={item.offer_type === "MANUAL" ? "warning" : "info"}
                    >
                      {item.offer_type || "LIVE"}
                    </Badge>
                    <Badge
                      tone={
                        item.availability === "AVAILABLE" ? "success" : "danger"
                      }
                    >
                      {item.availability === "AVAILABLE"
                        ? "AVAILABLE"
                        : "UNAVAILABLE"}
                    </Badge>
                    <Badge tone={item.stale ? "warning" : "success"}>
                      {item.stale ? "KONTROL GEREKİYOR" : "GÜNCEL"}
                    </Badge>
                    {item.is_selected && <Badge tone="success">SELECTED</Badge>}
                  </div>
                  <small>
                    Son görüldü: {date(item.checked_at || item.last_seen_at)}
                  </small>
                  {!alternatives.length && item.linked_unit_desi != null && (
                    <small>
                      Birim desi:{" "}
                      {Number(item.linked_unit_desi) > 0
                        ? desi(item.linked_unit_desi)
                        : "Tanımlı değil"}
                    </small>
                  )}
                  {historicalPrice && (
                    <small>Güncel satın alma maliyeti doğrulanmadı.</small>
                  )}
                  {canCreate && (
                    <small className="cost-selector-warning">
                      Bu tedarikçi ürünü henüz bir maliyet kalemine bağlı değil.
                    </small>
                  )}
                  {blocked && (
                    <small className="cost-selector-warning">
                      {item.selection_block_reason ||
                        (selectionState === "UNLINKED_ELIGIBLE"
                          ? "Bu tedarikçi ürünü henüz bir maliyet kalemine bağlı değil. Bu işlem yalnız mevcut maliyet kalemlerini kullanır."
                          : "Bu tedarikçi ürünü bu işlem için kullanılamaz.")}
                    </small>
                  )}
                  {linked &&
                    !alternatives.length &&
                    item.linked_cost_item_name && (
                      <small>Canonical: {item.linked_cost_item_name}</small>
                    )}
                </div>
                <div className="cost-offer-actions">
                  {url && (
                    <a href={url} target="_blank" rel="noreferrer">
                      <ExternalLink size={16} /> Kaynağı aç
                    </a>
                  )}
                  {alternatives.length ? (
                    <div role="group" aria-label="Bağlı maliyet kalemleri">
                      {[item, ...alternatives].map((choice) => (
                        <Button
                          key={choice.canonical_cost_item_id}
                          variant="secondary"
                          onClick={() => onSelect(choice)}
                        >
                          Seç: {choice.linked_cost_item_name} ·{" "}
                          {choice.canonical_item_code}
                        </Button>
                      ))}
                    </div>
                  ) : (
                    <Button
                      variant={item.is_selected ? "secondary" : "primary"}
                      disabled={blocked || (canCreate && createPreviewBusy)}
                      onClick={() =>
                        canCreate ? onCreateFromOffer?.(item) : onSelect(item)
                      }
                    >
                      {canCreate
                        ? createPreviewBusy
                          ? "Önizleme hazırlanıyor"
                          : identityOnly
                            ? "Ürün kimliğini eşle"
                            : "Yeni maliyet kalemi oluştur ve seç"
                        : "Seç"}
                    </Button>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      )}
      {result && (
        <Pagination
          page={result.page || page}
          total={result.total || 0}
          limit={result.limit || 20}
          onChange={(nextPage) => {
            resetResults();
            setPage(nextPage);
          }}
        />
      )}
    </div>
  );
}

function ManualCostForm({ initial, onCancel, onSubmit, showDesi = true }) {
  const [form, setForm] = useState({
    itemName: initial?.itemName || "",
    unitCost: initial?.unitCost || "",
    unitDesi: initial?.unitDesi || 0,
    physicalSupplierCode: initial?.physicalSupplierCode || "OTHER",
    checkedAt: initial?.checkedAt
      ? String(initial.checkedAt).slice(0, 10)
      : new Date().toISOString().slice(0, 10),
  });
  const set = (key, value) =>
    setForm((current) => ({ ...current, [key]: value }));
  return (
    <div className="manual-cost-form">
      <Field label="Fiziki tedarikçi">
        <select
          value={form.physicalSupplierCode}
          onChange={(event) => set("physicalSupplierCode", event.target.value)}
        >
          {SUPPLIERS.map((supplier) => (
            <option value={supplier.code} key={supplier.code}>
              {supplier.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Ürün adı">
        <input
          value={form.itemName}
          onChange={(e) => set("itemName", e.target.value)}
        />
      </Field>
      <Field label="Fiyat">
        <input
          type="number"
          min="0.01"
          step="0.01"
          value={form.unitCost}
          onChange={(e) => set("unitCost", e.target.value)}
        />
      </Field>
      {showDesi && (
        <Field label="Birim desi">
          <input
            type="number"
            min="0"
            step="0.0001"
            value={form.unitDesi}
            onChange={(e) => set("unitDesi", e.target.value)}
          />
        </Field>
      )}
      <Field label="Son kontrol tarihi">
        <input
          type="date"
          value={form.checkedAt}
          onChange={(e) => set("checkedAt", e.target.value)}
        />
      </Field>
      <div className="drawer-actions">
        {onCancel && (
          <Button variant="secondary" onClick={onCancel}>
            Vazgeç
          </Button>
        )}
        <Button
          icon={Check}
          disabled={
            !form.itemName || !(Number(form.unitCost) > 0) || !form.checkedAt
          }
          onClick={() =>
            onSubmit({
              ...form,
              unitCost: Number(form.unitCost),
              unitDesi: Number(form.unitDesi),
            })
          }
        >
          Önizle
        </Button>
      </div>
    </div>
  );
}

export function ImpactPreviewModal({ preview, busy, onClose, onConfirm }) {
  const [reason, setReason] = useState(DEFAULT_REASON);
  const [customReason, setCustomReason] = useState("");
  useEffect(() => {
    const isFirstMapping = [
      "ASSIGN_PRODUCT_COST",
      "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN",
    ].includes(preview?.operationType);
    setReason(isFirstMapping ? NEW_MAPPING_REASON : DEFAULT_REASON);
    setCustomReason("");
  }, [preview?.operationType, preview?.previewFingerprint]);
  if (!preview) return null;
  const impact = preview.impact || {};
  const hasAssignmentCalculation = impact.targetQuantity != null;
  const finalReason = reason === "Diğer" ? customReason.trim() : reason;
  return (
    <Modal open onClose={onClose} title="İşlem önizlemesi">
      <div className="cost-impact-preview">
        <Badge tone="info">{preview.operationType}</Badge>
        {impact.createsCanonicalCostItem && (
          <div className="info-banner create-canonical-summary">
            <div>
              <strong>Yeni maliyet kalemi oluşturulacak</strong>
              <p>
                {impact.supplierCode} · {impact.supplierProductName} ·{" "}
                {money(impact.targetUnitCost)}
              </p>
              <small>Yeni maliyet kalemi: {impact.canonicalItemName}</small>
            </div>
          </div>
        )}
        <div className="metric-row">
          <div>
            <span>Trendyol</span>
            <b>{impact.byMarketplace?.TRENDYOL || 0}</b>
          </div>
          <div>
            <span>Hepsiburada</span>
            <b>{impact.byMarketplace?.HEPSIBURADA || 0}</b>
          </div>
          <div>
            <span>Mapping</span>
            <b>{impact.mappingCount || 0}</b>
          </div>
          <div>
            <span>Aktif ürün</span>
            <b>{impact.activeProductCount || 0}</b>
          </div>
        </div>
        {impact.currentRecipe && (
          <div className="recipe-comparison">
            <p>
              {impact.marketplace} · {impact.barcode}
            </p>
            {[
              ["Mevcut recipe", impact.currentRecipe, impact.currentTotals],
              ["Önerilen recipe", impact.proposedRecipe, impact.proposedTotals],
            ].map(([label, rows, totals]) => (
              <section key={label} aria-label={label}>
                <h3>{label}</h3>
                {rows.map((row, index) => (
                  <p key={index}>
                    {row.itemName} · {row.quantity} × {money(row.unitCost)} ={" "}
                    {money(row.lineCost)}
                  </p>
                ))}
                <strong>Toplam ürün maliyeti: {money(totals.cost)}</strong>
                <p>Etkin desi: {desi(totals.effectiveDesi)}</p>
              </section>
            ))}
            {impact.manualDesiOverride != null && (
              <p>
                Manuel desi override: {desi(impact.manualDesiOverride)} ·
                korunur
              </p>
            )}
          </div>
        )}
        {impact.currentRecipe ? null : impact.removesComponent ? (
          <div className="cost-change-summary assignment-preview-summary">
            <span>Kaldırılacak bileşen</span>
            <b>{impact.componentName}</b>
            <span>Bileşen maliyeti</span>
            <b>
              {impact.currentQuantity} × {money(impact.currentUnitCost)} ={" "}
              {money(impact.currentLineCost)}
            </b>
            <span>Mevcut toplam ürün maliyeti</span>
            <b>{money(impact.recipeCurrentCost)}</b>
            <span>Yeni toplam ürün maliyeti</span>
            <b>{money(impact.recipeTargetCost)}</b>
            {impact.manualDesiOverride != null && (
              <>
                <span>Kargoda kullanılan desi</span>
                <b>
                  {desi(impact.manualDesiOverride)} · Manuel override korunur
                </b>
              </>
            )}
          </div>
        ) : hasAssignmentCalculation ? (
          <div className="cost-change-summary assignment-preview-summary">
            {impact.currentQuantity != null && (
              <>
                <span>Mevcut ürün maliyeti</span>
                <b>
                  {impact.currentQuantity} × {money(impact.currentUnitCost)} ={" "}
                  {money(impact.currentLineCost)}
                </b>
              </>
            )}
            <span>Birim maliyet</span>
            <b>{money(impact.targetUnitCost)}</b>
            <span>Ürün adedi</span>
            <b>{impact.targetQuantity}</b>
            <span>
              {impact.recipeTargetCost != null
                ? "Bileşen toplamı"
                : "Toplam ürün maliyeti"}
            </span>
            <b>
              {impact.targetQuantity} × {money(impact.targetUnitCost)} ={" "}
              {money(impact.targetLineCost)}
            </b>
            {impact.recipeTargetCost != null && (
              <>
                <span>Mevcut toplam ürün maliyeti</span>
                <b>{money(impact.recipeCurrentCost)}</b>
                <span>Yeni toplam ürün maliyeti</span>
                <b>{money(impact.recipeTargetCost)}</b>
              </>
            )}
            <span>Birim desi</span>
            <b>
              {Number(impact.targetUnitDesi) > 0
                ? desi(impact.targetUnitDesi)
                : "Tanımlı değil"}
            </b>
            <span>Mapping toplam desi</span>
            <b>
              {Number(impact.targetUnitDesi) > 0
                ? `${desi(impact.targetUnitDesi)} × ${impact.targetQuantity} = ${desi(impact.targetTotalDesi)}`
                : "-"}
            </b>
            {impact.manualDesiOverride != null && (
              <>
                <span>Kargoda kullanılan desi</span>
                <b>{desi(impact.manualDesiOverride)} · Manuel override</b>
              </>
            )}
            {impact.targetEffectiveProductDesi != null && (
              <>
                <span>Değişiklik sonrası tahmini desi</span>
                <b>
                  {desi(impact.targetEffectiveProductDesi)}
                  {impact.manualDesiOverride != null
                    ? " · Manuel override korunur"
                    : ""}
                </b>
              </>
            )}
            {impact.packagingProfileName && (
              <>
                <span>Mevcut ambalaj profili</span>
                <b>{impact.packagingProfileName}</b>
              </>
            )}
          </div>
        ) : (
          <div className="cost-change-summary">
            <span>Mevcut maliyet</span>
            <b>{money(impact.currentUnitCost)}</b>
            <span>Yeni maliyet</span>
            <b>{money(impact.targetUnitCost)}</b>
          </div>
        )}
        {(impact.mappings || []).map((mapping) => (
          <div
            className="mapping-row"
            key={mapping.id || `${mapping.marketplace}:${mapping.barcode}`}
          >
            <div>
              <strong>{mapping.productName || mapping.barcode}</strong>
              <small>
                {mapping.marketplace} · {mapping.barcode} · {mapping.quantity}{" "}
                adet
              </small>
            </div>
          </div>
        ))}
        {(preview.warnings || []).map((warning) => (
          <p className="cost-selector-warning" key={warning}>
            {WARNING_MESSAGES[warning] || warning}
          </p>
        ))}
        <Field label="Neden">
          <select
            value={reason}
            onChange={(event) => setReason(event.target.value)}
          >
            {REASONS.map((item) => (
              <option key={item}>{item}</option>
            ))}
          </select>
        </Field>
        {reason === "Diğer" && (
          <Field label="Açıklama">
            <textarea
              rows={3}
              value={customReason}
              onChange={(event) => setCustomReason(event.target.value)}
            />
          </Field>
        )}
        <div className="modal-actions">
          <Button variant="secondary" onClick={onClose}>
            İptal
          </Button>
          <Button
            disabled={busy || !finalReason}
            onClick={() => onConfirm(finalReason)}
          >
            {busy
              ? "Uygulanıyor"
              : impact.createsCanonicalCostItem
                ? "Oluştur ve eşleştir"
                : "Onayla"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function useOperation({ notify, onChanged, onConflict }) {
  const [preview, setPreview] = useState(null);
  const [busy, setBusy] = useState(false);
  const [lastOperation, setLastOperation] = useState(null);
  const [refreshKey, setRefreshKey] = useState(0);

  async function open(operationType, payload) {
    setBusy(true);
    try {
      const response = await post("/api/cost-integrity/preview", {
        operationType,
        payload,
      });
      setPreview({ ...response.data, idempotencyKey: operationId() });
    } catch (error) {
      notify?.(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }

  async function apply(reason) {
    setBusy(true);
    try {
      const response = await post("/api/cost-integrity/apply", {
        operationType: preview.operationType,
        payload: preview.payload,
        previewFingerprint: preview.previewFingerprint,
        confirmedMappingCount: preview.impact?.mappingCount || 0,
        idempotencyKey: preview.idempotencyKey,
        reason,
      });
      setLastOperation({
        ...response.data,
        reversalIdempotencyKey: operationId(),
      });
      setPreview(null);
      notify?.("İşlem başarıyla tamamlandı");
      await onChanged?.();
    } catch (error) {
      notify?.(errorMessage(error), "error");
      if (REFRESHABLE_PREVIEW_ERRORS.has(error?.code)) {
        setPreview(null);
        setRefreshKey((value) => value + 1);
        onConflict?.();
        try {
          await onChanged?.();
        } catch {
          // The primary conflict is already visible; selector remount refreshes it.
        }
      }
    } finally {
      setBusy(false);
    }
  }

  async function undo() {
    if (!lastOperation?.id) return;
    setBusy(true);
    try {
      await post(`/api/cost-integrity/operations/${lastOperation.id}/reverse`, {
        reason: "Son panel işlemi geri alındı",
        idempotencyKey: lastOperation.reversalIdempotencyKey,
      });
      setLastOperation(null);
      notify?.("İşlem geri alındı");
      await onChanged?.();
    } catch (error) {
      notify?.(errorMessage(error), "error");
    } finally {
      setBusy(false);
    }
  }
  return {
    preview,
    busy,
    lastOperation,
    refreshKey,
    open,
    apply,
    undo,
    close: () => setPreview(null),
  };
}

function AssignmentControls({
  quantity,
  onQuantityChange,
  error,
  unitCost,
  unitDesi,
  costItemId,
  itemCode,
  mappings,
  product,
  targetName,
  onPreview,
  disabled,
  notify,
  createCanonical = false,
  draftItemName,
  onDraftItemNameChange,
  draftUnitDesi,
  onDraftUnitDesiChange,
  recipe,
  sourceMapping,
  draftOnly = false,
}) {
  const [resolvedUnitDesi, setResolvedUnitDesi] = useState(unitDesi);
  useEffect(() => setResolvedUnitDesi(unitDesi), [costItemId, unitDesi]);
  const effectiveUnitDesi = createCanonical ? draftUnitDesi : resolvedUnitDesi;
  return (
    <div className="assignment-controls">
      {targetName && (
        <div className="assignment-target">
          <span>Seçilen maliyet kalemi</span>
          <strong>{targetName}</strong>
        </div>
      )}
      <Field label="Ürün Adedi">
        <input
          aria-label="Ürün Adedi"
          type="number"
          min="1"
          step="1"
          inputMode="numeric"
          value={quantity}
          onChange={(event) => onQuantityChange(event.target.value)}
        />
      </Field>
      {error && <p className="cost-selector-error">{error}</p>}
      {createCanonical ? (
        <div className="new-canonical-fields">
          <div className="canonical-desi-heading">
            <div>
              <strong>Yeni maliyet kalemi</strong>
              <small>
                Teknik maliyet kodu güvenli biçimde otomatik oluşturulur.
              </small>
            </div>
          </div>
          <Field label="Maliyet kalemi adı">
            <input
              aria-label="Maliyet kalemi adı"
              value={draftItemName}
              onChange={(event) => onDraftItemNameChange(event.target.value)}
            />
          </Field>
          <Field label="Birim desi">
            <input
              aria-label="Yeni canonical birim desi"
              type="number"
              min="0"
              step="0.01"
              inputMode="decimal"
              value={draftUnitDesi}
              onChange={(event) => onDraftUnitDesiChange(event.target.value)}
            />
          </Field>
          <small>
            Birim desi canonical maliyet kaleminde ortak tutulur; quantity ile
            ayrı alanlardır.
          </small>
        </div>
      ) : draftOnly ? (
        <small>
          Canonical birim desi: {desi(resolvedUnitDesi)} · ortak kayıt değişmez
        </small>
      ) : (
        <CanonicalDesiEditor
          costItemId={costItemId}
          itemCode={itemCode}
          unitDesi={resolvedUnitDesi}
          quantity={quantity}
          product={product}
          knownMappings={mappings}
          notify={notify}
          onSaved={(item) => setResolvedUnitDesi(item.unit_desi)}
        />
      )}
      {draftOnly ? (
        <small>
          Fiyat kademesi, maliyet ve desi tam recipe önizlemesinde hesaplanır.
        </small>
      ) : (
        <QuantityPackagingSummary
          quantity={quantity}
          unitCost={unitCost}
          unitDesi={effectiveUnitDesi}
          product={product}
          recipe={recipe}
          sourceMapping={sourceMapping}
        />
      )}
      <Button disabled={disabled} onClick={onPreview}>
        {draftOnly ? "Taslağa ekle" : "Değişikliği önizle"}
      </Button>
    </div>
  );
}

export function CostAssignmentEditor({
  onStage,
  onDraftQuantityChange,
  draftDirty = false,
  marketplace,
  barcode,
  mappings = [],
  product,
  onChanged,
  notify,
}) {
  const [mappingId, setMappingId] = useState(mappings[0]?.id || "");
  const [context, setContext] = useState(null);
  const [mode, setMode] = useState("REASSIGN");
  const [quantity, setQuantity] = useState(String(mappings[0]?.quantity ?? 1));
  const [quantityDrafts, setQuantityDrafts] = useState({});
  const [quantityValidation, setQuantityValidation] = useState("");
  const [targetOffer, setTargetOffer] = useState(null);
  const [draftItemName, setDraftItemName] = useState("");
  const [draftUnitDesi, setDraftUnitDesi] = useState("");
  const createPreviewPending = useRef(false);
  const [splitAssignments, setSplitAssignments] = useState({});
  const [splitActiveMappingId, setSplitActiveMappingId] = useState(null);
  const persistedOperation = useOperation({
    notify,
    onChanged,
    onConflict: () => {
      setTargetOffer(null);
      setDraftItemName("");
      setDraftUnitDesi("");
    },
  });
  const operation = !onStage
    ? persistedOperation
    : {
        ...persistedOperation,
        undo: () => {
          if (draftDirty) {
            notify?.(
              "Önce recipe taslağını kaydedin veya iptal edin.",
              "error",
            );
            return;
          }
          return persistedOperation.undo();
        },
        open: (type, payload) => {
          if (
            [
              "ASSIGN_PRODUCT_COST",
              "REASSIGN_PRODUCT_COST",
              "REMOVE_PRODUCT_COST_COMPONENT",
              "CREATE_MANUAL_COST",
              "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN",
            ].includes(type)
          )
            return onStage(type, payload, {
              targetOffer,
              current,
              mapping,
              mode,
            });
          if (draftDirty) {
            notify?.(
              "Önce recipe taslağını kaydedin veya iptal edin.",
              "error",
            );
            return;
          }
          return persistedOperation.open(type, payload);
        },
      };
  const mapping = mappings.find((row) => Number(row.id) === Number(mappingId));
  const totalProductCost = mappings.reduce(
    (total, row) =>
      total +
      Number(
        row.line_cost ??
          Number(row.quantity) *
            Number(row.effective_unit_cost ?? row.unit_cost ?? 0),
      ),
    0,
  );

  useEffect(() => {
    setQuantityDrafts(
      Object.fromEntries(mappings.map((row) => [row.id, String(row.quantity)])),
    );
  }, [mappings]);

  useEffect(() => {
    if (!mappings.some((row) => Number(row.id) === Number(mappingId)))
      setMappingId(mappings[0]?.id || "");
  }, [mappings, mappingId]);

  useEffect(() => {
    setQuantity(String(mapping?.quantity ?? 1));
    setQuantityValidation("");
    setTargetOffer(null);
    setDraftItemName("");
    setDraftUnitDesi("");
  }, [mapping?.id, mapping?.quantity]);

  useEffect(() => {
    setTargetOffer(null);
  }, [mode]);

  useEffect(() => {
    let active = true;
    setContext(null);
    if (!mapping?.cost_item_id) return undefined;
    get(`/api/cost-integrity/cost-items/${mapping.cost_item_id}/context`)
      .then((response) => active && setContext(response.data))
      .catch((error) => notify?.(errorMessage(error), "error"));
    return () => {
      active = false;
    };
  }, [mapping?.cost_item_id]);

  const selectedOffer = context?.supplierOffers?.find(
    (offer) => offer.is_selected,
  );
  const current = context?.costItem;
  const changeMode = (nextMode) => {
    setMode(nextMode);
    if (nextMode === "ADD") setQuantity("1");
  };
  const checkedQuantity = () => {
    const message = quantityError(quantity);
    setQuantityValidation(message);
    if (message) {
      notify?.(message, "error");
      return null;
    }
    return Number(quantity);
  };
  const assignmentPreview = ({
    offer = targetOffer,
    itemName = draftItemName,
    unitDesi = draftUnitDesi,
  } = {}) => {
    const normalizedQuantity = checkedQuantity();
    if (normalizedQuantity == null) return;
    if (!mapping && !offer) {
      notify?.("Önce bir maliyet kalemi seçin.", "error");
      return;
    }
    const adding = mode === "ADD";
    const createsCanonical = Boolean(offer?.createCanonical);
    return operation.open(
      createsCanonical
        ? "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN"
        : adding
          ? "ASSIGN_PRODUCT_COST"
          : mapping
            ? "REASSIGN_PRODUCT_COST"
            : "ASSIGN_PRODUCT_COST",
      {
        marketplace,
        barcode,
        ...(createsCanonical
          ? {
              supplierOfferId: offer.id,
              itemName,
              unitDesi: unitDesi === "" ? 0 : Number(unitDesi),
              ...(adding ? { addToRecipe: true } : {}),
              ...(mapping && !adding
                ? { sourceCostItemId: mapping.cost_item_id }
                : {}),
            }
          : mapping && !adding
            ? {
                sourceCostItemId: mapping.cost_item_id,
                targetCostItemId:
                  offer?.canonical_cost_item_id || mapping.cost_item_id,
              }
            : { targetCostItemId: offer.canonical_cost_item_id }),
        quantity: normalizedQuantity,
      },
    );
  };
  const createFromOffer = async (offer) => {
    if (createPreviewPending.current) return;
    const target = { ...offer, createCanonical: true };
    const itemName = offer.product_name || "";
    const unitDesi = String(offer.estimated_unit_desi ?? offer.unit_desi ?? "");
    setTargetOffer(target);
    setDraftItemName(itemName);
    setDraftUnitDesi(unitDesi);
    setQuantityValidation("");
    if (onStage) return;
    createPreviewPending.current = true;
    try {
      await assignmentPreview({ offer: target, itemName, unitDesi });
    } finally {
      createPreviewPending.current = false;
    }
  };
  const openTarget = (offer) => {
    if (mode === "SOURCE") {
      if (
        offer.canonical_cost_item_id &&
        Number(offer.canonical_cost_item_id) !== Number(current.id)
      ) {
        notify?.(
          "Bu ürün başka bir maliyet kalemine bağlı. Bu ürünün maliyetini değiştir akışını kullanın.",
          "error",
        );
        return;
      }
      if (
        selectedOffer?.offer_type !== "MANUAL" &&
        Number(offer.canonical_cost_item_id) !== Number(current.id)
      ) {
        notify?.(
          "Kaynak değişimi için bu maliyet kalemine bağlı bir teklif seçin.",
          "error",
        );
        return;
      }
      return operation.open(
        selectedOffer?.offer_type === "MANUAL"
          ? "MANUAL_TO_LIVE"
          : "CHANGE_SELECTED_OFFER",
        { costItemId: current.id, targetSupplierOfferId: offer.id },
      );
    }
    if (mode === "REPLACEMENT") {
      if (
        offer.canonical_cost_item_id &&
        Number(offer.canonical_cost_item_id) !== Number(current.id)
      ) {
        notify?.(
          "Bu ürün başka bir maliyet kalemine bağlı. Tüm mappingleri başka maliyet kalemine taşı akışını kullanın.",
          "error",
        );
        return;
      }
      return operation.open("REPLACE_SUPPLIER_OFFER", {
        costItemId: current.id,
        oldSupplierOfferId: selectedOffer?.supplier_offer_id,
        newSupplierOfferId: offer.id,
      });
    }
    if (mode === "REPLACE")
      return operation.open("REPLACE_COST_ITEM", {
        sourceCostItemId: current.id,
        targetCostItemId: offer.canonical_cost_item_id,
      });
    if (mode === "SPLIT") {
      if (!context?.mappings?.length) return;
      const activeMapping =
        context.mappings.find(
          (row) => Number(row.id) === Number(splitActiveMappingId),
        ) ||
        context.mappings.find((row) => !splitAssignments[row.id]) ||
        context.mappings[0];
      setSplitAssignments((value) => ({
        ...value,
        [activeMapping.id]: Number(offer.canonical_cost_item_id),
      }));
      setSplitActiveMappingId(null);
      return;
    }
    setTargetOffer(offer);
    setQuantityValidation("");
  };

  const manualPreview = (form) => {
    const normalizedQuantity = checkedQuantity();
    if (normalizedQuantity == null) return;
    operation.open("CREATE_MANUAL_COST", {
      marketplace,
      barcode,
      sourceCostItemId: mode === "ADD" ? null : mapping?.cost_item_id || null,
      addToRecipe: mode === "ADD",
      itemCode: `MANUAL_${barcode}_${Date.now()}`
        .replace(/[^A-Z0-9_]/gi, "_")
        .toUpperCase(),
      itemName: form.itemName,
      unitCost: form.unitCost,
      unitDesi: form.unitDesi,
      quantity: normalizedQuantity,
      physicalSupplierCode: form.physicalSupplierCode,
      checkedAt: form.checkedAt,
    });
  };

  const previewQuantityChange = (row) => {
    const draft = quantityDrafts[row.id];
    const message = quantityError(draft);
    if (message) {
      notify?.(message, "error");
      return;
    }
    operation.open("REASSIGN_PRODUCT_COST", {
      marketplace,
      barcode,
      ...(onStage ? { draftMappingId: row.id } : {}),
      sourceCostItemId: row.cost_item_id,
      targetCostItemId: row.cost_item_id,
      quantity: Number(draft),
    });
  };

  const editManual = (form) =>
    operation.open("EDIT_MANUAL_COST", {
      costItemId: current.id,
      supplierOfferId: selectedOffer.supplier_offer_id,
      ...form,
    });

  const previewSplit = () => {
    const assignments = (context?.mappings || []).map((row) => ({
      mappingId: Number(row.id),
      targetCostItemId: Number(splitAssignments[row.id]),
    }));
    if (assignments.some((row) => !row.targetCostItemId)) {
      notify?.(
        "Bütün ürünleri bir hedef maliyet kalemine atamalısınız.",
        "error",
      );
      return;
    }
    operation.open("SPLIT_COST_MAPPINGS", {
      sourceCostItemId: current.id,
      assignments,
    });
  };

  if (!mapping)
    return (
      <section className="cost-management-panel">
        <Empty label="Bu ürünün maliyet mappingi yok" />
        <CostSelector
          key={`unmapped-${operation.refreshKey}`}
          selectedId={targetOffer?.id}
          onSelect={(selected) => {
            setTargetOffer({ ...selected, createCanonical: false });
            setDraftItemName("");
            setDraftUnitDesi("");
            setQuantityValidation("");
          }}
          onCreateFromOffer={createFromOffer}
          createPreviewBusy={operation.busy}
          onManualSubmit={manualPreview}
        />
        <AssignmentControls
          draftOnly={Boolean(onStage)}
          quantity={quantity}
          onQuantityChange={(value) => {
            setQuantity(value);
            setQuantityValidation("");
          }}
          error={quantityValidation}
          unitCost={targetOffer?.linked_unit_cost ?? targetOffer?.current_price}
          unitDesi={targetOffer?.linked_unit_desi}
          costItemId={targetOffer?.canonical_cost_item_id}
          itemCode={targetOffer?.canonical_item_code}
          product={product}
          targetName={
            targetOffer?.linked_cost_item_name || targetOffer?.product_name
          }
          onPreview={assignmentPreview}
          disabled={
            !targetOffer ||
            (targetOffer.createCanonical && !draftItemName.trim()) ||
            (targetOffer.createCanonical &&
              draftUnitDesi !== "" &&
              (!Number.isFinite(Number(draftUnitDesi)) ||
                Number(draftUnitDesi) < 0))
          }
          notify={notify}
          createCanonical={Boolean(targetOffer?.createCanonical)}
          draftItemName={draftItemName}
          onDraftItemNameChange={setDraftItemName}
          draftUnitDesi={draftUnitDesi}
          onDraftUnitDesiChange={setDraftUnitDesi}
          recipe={mappings}
        />
        {operation.lastOperation && (
          <div className="cost-operation-success">
            <span>İşlem başarıyla tamamlandı.</span>
            <Button
              variant="secondary"
              icon={RotateCcw}
              disabled={operation.busy}
              onClick={operation.undo}
            >
              Geri al
            </Button>
          </div>
        )}
        <ImpactPreviewModal
          preview={operation.preview}
          busy={operation.busy}
          onClose={operation.close}
          onConfirm={operation.apply}
        />
      </section>
    );
  return (
    <section className="cost-management-panel">
      <div className="cost-components-heading">
        <div>
          <h3>Maliyet bileşenleri</h3>
          <small>Her fiziki ürün ve adedi bağımsız yönetilir.</small>
        </div>
        <strong>
          {onStage && draftDirty
            ? "Taslak recipe · maliyet önizlemede hesaplanır"
            : mappings.some((row) => row.supplier_cost_status === "UNKNOWN")
              ? "Toplam ürün maliyeti bilinmiyor"
              : `Toplam ürün maliyeti: ${money(totalProductCost)}`}
        </strong>
      </div>
      <div className="cost-component-list">
        {mappings.map((row) => {
          const draft = quantityDrafts[row.id] ?? String(row.quantity);
          const draftError = quantityError(draft);
          const unchanged = Number(draft) === Number(row.quantity);
          const costUnknown = row.supplier_cost_status === "UNKNOWN";
          const tier = row.supplier_price_tier;
          const memberPrice =
            tier?.type === "GRATIS_GOLD_PLATINUM_ONLINE"
              ? tier.program === "GRATIS_CARD"
                ? "Gratis Kart"
                : "Gratis Gold & Platinum"
              : null;
          return (
            <article className="cost-component-card" key={row.id}>
              <div className="cost-component-main">
                <strong>{row.item_name || row.cost_item_code}</strong>
                <small>{row.cost_item_code}</small>
                <span>
                  Birim maliyet:{" "}
                  {costUnknown
                    ? "Bilinmiyor"
                    : money(row.effective_unit_cost ?? row.unit_cost)}
                </span>
                {!costUnknown && memberPrice && (
                  <small>{memberPrice} · online üyelik fiyatı</small>
                )}
                {costUnknown ? (
                  <span>Güncel satın alma teklifi doğrulanmadı.</span>
                ) : onStage && draftDirty ? (
                  <span>Bileşen toplamı recipe önizlemesinde hesaplanır.</span>
                ) : (
                  <span>
                    Bileşen toplamı:{" "}
                    <b>{`${Number(row.quantity)} × ${money(
                      row.effective_unit_cost ?? row.unit_cost,
                    )} = ${money(
                      row.line_cost ??
                        Number(row.quantity) *
                          Number(row.effective_unit_cost ?? row.unit_cost ?? 0),
                    )}`}</b>
                  </span>
                )}
              </div>
              <Field label="Adet">
                <input
                  aria-label={`${row.item_name || row.cost_item_code} adedi`}
                  type="number"
                  min="1"
                  step="1"
                  inputMode="numeric"
                  value={draft}
                  onChange={(event) => {
                    setQuantityDrafts((currentDrafts) => ({
                      ...currentDrafts,
                      [row.id]: event.target.value,
                    }));
                    onDraftQuantityChange?.(row.id, event.target.value);
                  }}
                />
              </Field>
              <div className="cost-component-actions">
                <Button
                  variant="secondary"
                  disabled={Boolean(draftError) || unchanged}
                  onClick={() => previewQuantityChange(row)}
                >
                  Adedi güncelle
                </Button>
                <Button
                  variant="secondary"
                  onClick={() => {
                    setMappingId(row.id);
                    setMode("REASSIGN");
                  }}
                >
                  Bu bileşeni değiştir
                </Button>
                <Button
                  variant="danger"
                  icon={Trash2}
                  disabled={mappings.length <= 1}
                  onClick={() =>
                    operation.open("REMOVE_PRODUCT_COST_COMPONENT", {
                      marketplace,
                      barcode,
                      mappingId: Number(row.id),
                    })
                  }
                >
                  Bileşeni kaldır
                </Button>
              </div>
              {draftError && (
                <p className="cost-selector-error">{draftError}</p>
              )}
            </article>
          );
        })}
      </div>
      <Button variant="secondary" icon={Plus} onClick={() => changeMode("ADD")}>
        + Bir fiziki ürün daha bağla
      </Button>
      <div className="cost-current-summary">
        <div>
          <span>Mevcut maliyet</span>
          <strong>
            {current?.item_name || mapping.item_name || mapping.cost_item_code}
          </strong>
          <small>
            {selectedOffer
              ? `${selectedOffer.offer_type || "LIVE"} · ${selectedOffer.physical_supplier_code || selectedOffer.supplier_code}`
              : "Seçili supplier kaynağı yok"}
          </small>
        </div>
        <b>{money(current?.unit_cost || mapping.unit_cost)}</b>
      </div>
      {mappings.length > 1 && (
        <Field label="Düzenlenecek mapping">
          <select
            value={mappingId}
            onChange={(event) => setMappingId(event.target.value)}
          >
            {mappings.map((row) => (
              <option value={row.id} key={row.id}>
                {row.item_name || row.cost_item_code} · {row.quantity} adet
              </option>
            ))}
          </select>
        </Field>
      )}
      <div className="cost-operation-tabs" role="tablist">
        {COST_ACTIONS.slice(0, 3).map((action) => (
          <button
            key={action.value}
            className={mode === action.value ? "active" : ""}
            onClick={() => changeMode(action.value)}
          >
            {action.label}
          </button>
        ))}
      </div>
      <details
        className="cost-more-actions"
        open={COST_ACTIONS.slice(3).some((action) => action.value === mode)}
      >
        <summary>Diğer maliyet işlemleri</summary>
        <div className="cost-operation-tabs" role="tablist">
          {COST_ACTIONS.slice(3).map((action) => (
            <button
              key={action.value}
              className={mode === action.value ? "active" : ""}
              onClick={() => changeMode(action.value)}
            >
              {action.label}
            </button>
          ))}
        </div>
      </details>
      <p className="cost-action-help">
        {COST_ACTIONS.find((action) => action.value === mode)?.help}
      </p>
      {mode === "ADD" && (
        <AssignmentControls
          draftOnly={Boolean(onStage)}
          quantity={quantity}
          onQuantityChange={(value) => {
            setQuantity(value);
            setQuantityValidation("");
          }}
          error={quantityValidation}
          unitCost={targetOffer?.linked_unit_cost ?? targetOffer?.current_price}
          unitDesi={targetOffer?.linked_unit_desi}
          costItemId={targetOffer?.canonical_cost_item_id}
          itemCode={targetOffer?.canonical_item_code}
          product={product}
          targetName={
            targetOffer?.linked_cost_item_name || targetOffer?.product_name
          }
          onPreview={assignmentPreview}
          disabled={
            !targetOffer ||
            (targetOffer.createCanonical && !draftItemName.trim()) ||
            (targetOffer.createCanonical &&
              draftUnitDesi !== "" &&
              (!Number.isFinite(Number(draftUnitDesi)) ||
                Number(draftUnitDesi) < 0))
          }
          notify={notify}
          createCanonical={Boolean(targetOffer?.createCanonical)}
          draftItemName={draftItemName}
          onDraftItemNameChange={setDraftItemName}
          draftUnitDesi={draftUnitDesi}
          onDraftUnitDesiChange={setDraftUnitDesi}
          recipe={mappings}
        />
      )}
      {mode === "REASSIGN" && (
        <AssignmentControls
          draftOnly={Boolean(onStage)}
          quantity={quantity}
          onQuantityChange={(value) => {
            setQuantity(value);
            setQuantityValidation("");
          }}
          error={quantityValidation}
          unitCost={
            targetOffer?.linked_unit_cost ??
            targetOffer?.current_price ??
            current?.unit_cost ??
            mapping.unit_cost
          }
          unitDesi={
            targetOffer?.linked_unit_desi ??
            current?.unit_desi ??
            mapping.unit_desi
          }
          costItemId={targetOffer?.canonical_cost_item_id || current?.id}
          itemCode={targetOffer?.canonical_item_code || current?.item_code}
          mappings={
            !targetOffer ||
            Number(targetOffer.canonical_cost_item_id) === Number(current?.id)
              ? context?.mappings
              : undefined
          }
          product={product}
          targetName={
            targetOffer?.linked_cost_item_name ||
            targetOffer?.product_name ||
            current?.item_name ||
            mapping.item_name
          }
          onPreview={assignmentPreview}
          disabled={
            (!current && !targetOffer) ||
            (!targetOffer && Number(quantity) === Number(mapping.quantity))
          }
          notify={notify}
          createCanonical={Boolean(targetOffer?.createCanonical)}
          draftItemName={draftItemName}
          onDraftItemNameChange={setDraftItemName}
          draftUnitDesi={draftUnitDesi}
          onDraftUnitDesiChange={setDraftUnitDesi}
          recipe={mappings}
          sourceMapping={mapping}
        />
      )}
      {mode === "SPLIT" && (
        <div className="split-mapping-list">
          {(context?.mappings || []).map((row) => (
            <button
              key={row.id}
              className={`${splitAssignments[row.id] ? "assigned" : ""} ${Number(splitActiveMappingId) === Number(row.id) ? "active" : ""}`}
              onClick={() => setSplitActiveMappingId(row.id)}
            >
              <span>
                {row.marketplace} · {row.product_name || row.barcode}
              </span>
              <b>{row.quantity} adet</b>
              <small>
                {Number(splitActiveMappingId) === Number(row.id)
                  ? "Bu mapping için aşağıdan hedef seçin"
                  : splitAssignments[row.id]
                    ? `Hedef #${splitAssignments[row.id]}`
                    : "Hedef seçilmedi"}
              </small>
            </button>
          ))}
          <p>
            Bir mappinge dokunun, ardından aşağıdan doğru hedef maliyeti seçin.
          </p>
        </div>
      )}
      {!context && mapping?.cost_item_id ? (
        <Loading label="Maliyet bağlantıları yükleniyor" />
      ) : (
        <CostSelector
          key={`mapped-${operation.refreshKey}`}
          onSelect={openTarget}
          onCreateFromOffer={
            ["ADD", "REASSIGN"].includes(mode) ? createFromOffer : undefined
          }
          createPreviewBusy={operation.busy}
          selectedId={targetOffer?.id}
          requireCanonical={!["SOURCE", "REPLACEMENT"].includes(mode)}
          onManualSubmit={manualPreview}
        />
      )}
      {mode === "SPLIT" && (
        <Button icon={Scissors} onClick={previewSplit}>
          Ayırmayı önizle
        </Button>
      )}
      {selectedOffer?.offer_type === "MANUAL" && (
        <details className="manual-edit-details">
          <summary>Manuel maliyeti düzenle</summary>
          <ManualCostForm
            initial={{
              itemName: current.item_name,
              unitCost: current.unit_cost,
              physicalSupplierCode: selectedOffer.physical_supplier_code,
              checkedAt: selectedOffer.checked_at,
            }}
            showDesi={false}
            onSubmit={editManual}
          />
        </details>
      )}
      <div className="cost-danger-actions">
        <Button
          variant="secondary"
          icon={Archive}
          disabled={!current || Boolean(context?.mappings?.length)}
          onClick={() =>
            operation.open("ARCHIVE_COST_ITEM", { costItemId: current.id })
          }
        >
          Kaldır
        </Button>
        {context?.hardDeleteEligibility?.eligible && (
          <Button
            variant="danger"
            icon={Trash2}
            onClick={() =>
              operation.open("HARD_DELETE_COST_ITEM", {
                costItemId: current.id,
              })
            }
          >
            Kalıcı sil
          </Button>
        )}
      </div>
      {context && !context.hardDeleteEligibility?.eligible && (
        <small>
          Bu kayıt daha önce kullanıldığı için kalıcı silinemez; arşivlenebilir.
        </small>
      )}
      {Boolean(context?.mappings?.length) && (
        <small>
          Kaldırmadan önce mappingleri ayırın veya başka maliyet kalemine
          taşıyın.
        </small>
      )}
      {operation.lastOperation &&
        operation.lastOperation.operation_type !== "HARD_DELETE_COST_ITEM" && (
          <div className="cost-operation-success">
            <span>İşlem başarıyla tamamlandı.</span>
            <Button
              variant="secondary"
              icon={RotateCcw}
              disabled={operation.busy}
              onClick={operation.undo}
            >
              Geri al
            </Button>
          </div>
        )}
      <ImpactPreviewModal
        preview={operation.preview}
        busy={operation.busy}
        onClose={operation.close}
        onConfirm={operation.apply}
      />
    </section>
  );
}

// Products uses this wrapper exclusively. Component controls stage locally;
// the only mapping write path is the complete recipe operation below.
export function AtomicCostRecipeEditor(props) {
  const { marketplace, barcode, mappings = [], notify, onChanged } = props;
  const initial = (rows) =>
    rows.map((row) => ({
      ...row,
      _component: {
        costItemId: Number(row.cost_item_id),
        quantity: Number(row.quantity),
      },
    }));
  const [draft, setDraft] = useState(() => initial(mappings));
  const [dirty, setDirty] = useState(false);
  const nextId = useRef(-1);
  useEffect(() => {
    // Background refresh cannot silently overwrite an in-progress recipe.
    if (!dirty) setDraft(initial(mappings));
  }, [mappings, dirty]);
  const operation = useOperation({
    notify,
    onChanged: async () => {
      setDirty(false);
      await onChanged?.();
    },
  });
  const stage = (type, payload, meta) => {
    let rows = [...draft];
    if (type === "REMOVE_PRODUCT_COST_COMPONENT") {
      if (rows.length <= 1) return;
      rows = rows.filter((row) => Number(row.id) !== Number(payload.mappingId));
    } else {
      const quantity = Number(payload.quantity);
      const source =
        payload.draftMappingId != null
          ? rows.find(
              (row) => Number(row.id) === Number(payload.draftMappingId),
            )
          : payload.sourceCostItemId != null
            ? rows.find(
                (row) =>
                  Number(row.cost_item_id) === Number(payload.sourceCostItemId),
              )
            : type === "REASSIGN_PRODUCT_COST" ||
                (type.startsWith("CREATE_") && meta.mode !== "ADD")
              ? rows.find((row) => row.id === meta.mapping?.id)
              : null;
      let component, item;
      if (type === "CREATE_MANUAL_COST") {
        component = Object.fromEntries(
          [
            "itemCode",
            "itemName",
            "unitCost",
            "unitDesi",
            "physicalSupplierCode",
            "checkedAt",
            "quantity",
          ].map((key) => [key, payload[key]]),
        );
        item = {
          item_name: payload.itemName,
          unit_cost: Number(payload.unitCost),
          unit_desi: Number(payload.unitDesi),
        };
      } else if (type === "CREATE_COST_ITEM_FROM_OFFER_AND_ASSIGN") {
        component = {
          supplierOfferId: payload.supplierOfferId,
          itemName: payload.itemName,
          unitDesi: payload.unitDesi,
          quantity,
        };
        item = {
          item_name: payload.itemName,
          unit_cost: Number(meta.targetOffer?.current_price),
          unit_desi: Number(payload.unitDesi),
        };
      } else {
        const costItemId = payload.targetCostItemId ?? source?.cost_item_id;
        component =
          source?._component && !costItemId
            ? { ...source._component, quantity }
            : { costItemId: Number(costItemId), quantity };
        const existing = rows.find(
          (row) => Number(row.cost_item_id) === Number(costItemId),
        );
        item = existing || {
          cost_item_id: Number(costItemId),
          cost_item_code: meta.targetOffer?.canonical_item_code,
          item_name:
            meta.targetOffer?.linked_cost_item_name || meta.current?.item_name,
          unit_cost: Number(
            meta.targetOffer?.linked_unit_cost ?? meta.current?.unit_cost,
          ),
          unit_desi: Number(
            meta.targetOffer?.linked_unit_desi ?? meta.current?.unit_desi ?? 0,
          ),
        };
      }
      const identity = (value) =>
        value.costItemId
          ? `item:${value.costItemId}`
          : value.supplierOfferId
            ? `offer:${value.supplierOfferId}`
            : `manual:${value.itemCode}`;
      if (
        rows.some(
          (row) =>
            row.id !== source?.id &&
            identity(row._component) === identity(component),
        )
      ) {
        notify?.(
          "Bu fiziki ürün zaten bağlı. Adedini değiştirebilirsiniz.",
          "error",
        );
        return;
      }
      const row = {
        ...item,
        id: source?.id ?? nextId.current--,
        quantity,
        effective_unit_cost: null,
        line_cost: quantity * Number(item.unit_cost),
        _component: component,
      };
      rows = source
        ? rows.map((existing) => (existing.id === source.id ? row : existing))
        : [...rows, row];
    }
    setDraft(rows);
    setDirty(true);
  };
  const cancel = () => {
    setDraft(initial(mappings));
    setDirty(false);
    operation.close();
  };
  return (
    <div>
      <CostAssignmentEditor
        {...props}
        mappings={draft}
        onStage={stage}
        onDraftQuantityChange={(id, value) => {
          setDraft((rows) =>
            rows.map((row) =>
              row.id !== id
                ? row
                : {
                    ...row,
                    quantity: value,
                    line_cost: Number(value) * Number(row.unit_cost),
                    _component: { ...row._component, quantity: value },
                  },
            ),
          );
          setDirty(true);
        }}
        draftDirty={dirty}
      />
      <div className="cost-component-actions">
        <Button
          disabled={
            !dirty ||
            operation.busy ||
            draft.some((row) => quantityError(row._component.quantity))
          }
          onClick={() =>
            operation.open("REPLACE_PRODUCT_COST_RECIPE", {
              marketplace,
              barcode,
              components: draft.map((row) => ({
                ...row._component,
                quantity: Number(row._component.quantity),
              })),
            })
          }
        >
          Recipe değişikliklerini önizle
        </Button>
        <Button
          variant="secondary"
          disabled={!dirty || operation.busy}
          onClick={cancel}
        >
          Taslağı iptal et
        </Button>
        {operation.lastOperation && (
          <Button disabled={operation.busy || dirty} onClick={operation.undo}>
            Recipe işlemini geri al
          </Button>
        )}
      </div>
      {dirty && (
        <p>Değişiklikler taslakta. Tam recipe onaylanana kadar kaydedilmez.</p>
      )}
      <ImpactPreviewModal
        preview={operation.preview}
        busy={operation.busy}
        onClose={operation.close}
        onConfirm={operation.apply}
      />
    </div>
  );
}

# Railway Deployment

## Önerilen Topoloji

Tek Railway servisi kullanılır. Build sırasında React derlenir, runtime sırasında Express hem API'yi hem statik frontend'i sunar. PostgreSQL mevcut Railway database servisidir.

## ERP 3.0 Kalıcı Yayın Kuralları

- Canlı yayın yalnız authoritative Railway `preview-v2` ERP servisine, ayrı
  kullanıcı onaylı exact GitHub SHA pin'iyle yapılır. `release/preview-v2-r1`
  normal FF-only ilerletilir. Railway staged değişikliği yalnız o servisin
  exact pin alanını içerir. Production ve `release/production` ayrıdır.
- Exact kaynak, test manifesti, FF ancestry, etkin Railway ayarları, ortam
  izolasyonu, sağlık, staged değişiklikler, migration ledger ve operasyonel
  engeller kontrol edilir. Yeni yedek gerekiyorsa yalnız bütün preflight
  kontrolleri geçtikten sonra alınır. Yayın kararı aşağıdaki risk tablosuna
  göre kaydedilir.
- Migration, runtime restart döngüsünden ayrı ve yetkili tek pre-deploy
  aktörüyle çalışır. Yeni migration eklenirken pre-deploy ledger ve runtime
  şema doğrulaması birlikte güncellenir. Runner kilidi pending kontrolünden
  önce alır. Başarısız pre-deploy yayını durdurur. Kontrollü yeni onaydan önce
  gerçek ledger ve şema okunur. Kör retry ve otomatik DOWN kullanılmaz.
- Preview-v2 runtime verify-only ve `SKIP_MIGRATIONS=true` ile başlar.
  Normal runtime toparlanması `ON_FAILURE / 3` ile sürer. Railway 60 saniye
  drain ve sağlık/readiness kontrolleri korunur.
- Fiyatlı yayınlarda [kalıcı gate ve dispatch mutabakatı](docs/price-dispatch-drain.md)
  uygulanır. Eski worker kaldırılmadan veya yeni belirsiz gönderim varsa
  normal fiyat gönderimine dönülmez.

## Risk bazlı yedek kararı

| İşlem | Yayın şartı |
| --- | --- |
| Lokal geliştirme, test ve salt okunur kontrol | Yedek gerekmez. |
| Şema değişikliği ve geri döndürülemez yazım içermeyen düşük riskli yayın | En çok 24 saatlik doğrulanmış ve erişilebilir yedek, işleme uygun RPO ve kanıtlanmış güvenli rollback varsa mevcut yedek kullanılabilir. Şema ve receipt uyumu ile sıfır pending migration doğrulanır. |
| Kritik migration, toplu veri dönüşümü, silme veya geri döndürülemez yazım | Taze, tutarlı ve doğrulanmış şifreli yedek şart. Snapshot zamanı, manifest, SHA256, arşiv bütünlüğü ve geçerli geri yükleme yolu kaydedilir. |
| RPO aşılmış veya geri dönüş kanıtı yetersiz | NO-GO. Eksik yedek veya geri dönüş kanıtı giderilmeden yayın yapılmaz. |

24 saat, tutarlı DB snapshot zamanından yayın anına kadar ölçülür. Uygun iş RPO'su daha kısaysa o süre uygulanır.
DB restore, sağlayıcı tarafından uygulanmış fiyatı geri almaz. Geri dönüş
kararında provider receipt ve fiyat mutabakatı ayrıca değerlendirilir.

R6 için tercih edilen aday günlük Railway incremental ve haftalık bağımsız
AES-256 lokal yedektir. Sıkıştırmayı sağlayıcı tarafında yapıp yalnız
sıkıştırılmış dump'ı aktarma seçeneği korunur. Tahmin 6,34–13,96 USD/ay.
Native snapshot tutarlılığı, gerçek depolama maliyeti, retention, RPO ve
uçtan uca RTO kontrollü pilotta doğrulandıktan sonra ayrı onayla
etkinleştirilir. [Maliyet ve pilot ayrıntıları](docs/backup-policy-proposal.md)

## Tarihsel V2 Preview Sırası

1. `feature/aslamaci-erp-v2` branch'i GitHub'a push edilir.
2. Pull request branch'inden Railway preview environment oluşturulur.
3. Production PostgreSQL'in doğrudan kopyası kullanılacaksa önce snapshot/backup alınır; tercihen ayrı preview DB kullanılır.
4. Aşağıdaki V2 environment değişkenleri preview'a eklenir.
5. `DRY_RUN=true` ve `REPRICER_ENABLED=false` doğrulanır.
6. Deploy health check `/health` yeşil olana kadar beklenir.
7. Login, dashboard, ürün detayı, Menekşe kırılımı, buybox sync, repricer preview ve dry-run aksiyonu test edilir.
8. `003_learning_contracts_and_operations` migrationının eski pilot aksiyonlarını koruduğu ve rollback ilişkilerini eklediği doğrulanır.
9. `004_market_price_verification` migrationının tek işlem limitini mevcut günlük limitten taşıdığı ve bekleyen aksiyonları değiştirmediği doğrulanır.
10. `005_operational_controls` migrationı ve `/ready` yanıtı doğrulanır; bakım modu kapalı bırakılır.
11. `024_product_publishing_and_channel_transfer` ayrı preview DB'de up/down
    test edilir; `/ready` bu migrationı beklemelidir.
12. `025_product_opportunity_engine` ile
    `026_ai_content_and_listing_health` ayrı preview DB'de sırasıyla up/down
    test edilir; `/ready` son olarak `026_ai_content_and_listing_health` bekler.
13. `PRODUCT_PUBLISHING_ENABLED=false`, `CONTENT_AUTO_UPDATE_ENABLED=false` ve
    `OPPORTUNITY_AUTO_PUBLISH_ENABLED=false` doğrulanır.

## Tarihsel V2 Preview Kabulü

- URL: `https://aslamaci-repricer-preview-v2.up.railway.app`
- Railway environment: `preview-v2`
- Ayrı PostgreSQL servisi kullanılır; production DB'ye migration veya write yapılmamıştır.
- Güvenlik: `DRY_RUN=true`, `REPRICER_ENABLED=false`, `JOBS_ENABLED=false`.
- Product V2 ile 768 Trendyol varyantı ve buybox servisiyle 717 barkod read-only API çağrılarıyla senkronize edildi.
- Menekşe (`8690609598109`) panelde 312,28 TL minimum fiyat ve `COMPLETE` durumuyla doğrulandı.
- Manuel aksiyon `PENDING -> APPROVED -> DRY_RUN` akışını tamamladı; Trendyol fiyatı ve ürünün 322,00 TL mevcut fiyatı değişmedi.
- Desktop ile 390x844 mobil dashboard/ürün ekranları görsel olarak doğrulandı.
- `004_market_price_verification` migrationı uygulandı; ürün detayında ayrı tek işlem/günlük değişim alanları görüldü.
- Product V2 ürün sync jobu 6,3 saniyede `SUCCESS`, 768 işlenen ve 0 hata sonucu verdi.
- Panel güvenlik anahtarları tekrar doğrulandı: dry-run açık; global repricer kapalı.

### 6cf32b8 Teknik Kabul Kaydı

- GitHub commit status bağlamı: `efficient-spontaneity - aslamaci-repricer`.
- Railway project: `efficient-spontaneity`
  (`95a38fbb-ab50-4a99-8c2d-4751e8e56f62`).
- Environment: `preview-v2`
  (`c21381be-7ccf-44b6-a871-3be189c8c57b`).
- Service: `aslamaci-repricer`
  (`2bafa2bd-38f8-4421-a3f2-107fecba125e`).
- Deployment: `c3289cb4-fbf9-44f2-8835-fbd942047b74`; durum `SUCCESS`.
- Bu durum yalnız build sonucu değildir. Preview domainindeki `/version`, release
  `6cf32b8`, version `2.9.0`, `dryRun=true` döndürdü; `/ready` migration
  `026_ai_content_and_listing_health` ile `ready` döndürdü.
- Production domain `/version` yanıtı V2 öncesi
  `2026-07-10-learning-buybox-pilot` sürümüdür ve `/ready` endpointi yoktur.
  Dolayısıyla bu deployment production service/environment'a ait değildir.
- Kabul turunda production deploy, production migration veya pazaryeri mutasyonu
  çalıştırılmadı. Preview dry-run dışında fiyat, stok, ürün veya içerik çağrısı
  yapılmadı.
- Railway `preview-v2` service değişkenlerinde `PRODUCT_PUBLISHING_ENABLED`,
  `CONTENT_AUTO_UPDATE_ENABLED` ve `OPPORTUNITY_AUTO_PUBLISH_ENABLED` açıkça
  tanımlı değildir. Runtime bunları doğrulanmış kod varsayılanıyla `false` okur;
  migration `022` aynı üç DB ayarını da `false` seed eder. Credential veya
  secret değeri okunmadı ya da raporlanmadı.

## Geçerli Preview-v2 Railway Ayarları

`railway.toml` azami 120 saniyelik preview-v2 pre-deploy ve verify-only
runtime komutunu içerir. Uygulamanın health kontrolü `/health`, readiness
kontrolü `/ready` üzerinden izlenir. Etkin deployment manifesti canlı kabul
sırasında doğrulanır.

Hash'li `/assets` dosyaları uzun süre immutable cache edilir; `index.html` ve SPA fallback yanıtı `no-store` olduğu için yeni release tarayıcıda eski uygulama kabuğuna takılmaz.

## Yeni Environment Variables

Zorunlu:

- `ADMIN_USERNAME`
- `ADMIN_PASSWORD_HASH` veya `ADMIN_PASSWORD`
- `SESSION_SECRET`
- `TY_STOREFRONT_CODE=TR`

Önerilen production değerleri:

```text
NODE_ENV=production
DRY_RUN=true
REPRICER_ENABLED=false
JOBS_ENABLED=true
PRODUCT_PUBLISHING_ENABLED=false
CONTENT_AUTO_UPDATE_ENABLED=false
OPPORTUNITY_AUTO_PUBLISH_ENABLED=false
DEFAULT_MAX_INCREASE_TL=10
ALLOWED_ORIGIN=https://<preview-veya-production-domain>
```

Hepsiburada read-only sipariş bağlantısı için:

```text
HEPSIBURADA_ENV=sit
HB_MERCHANT_ID=<satici-id>
HB_USERNAME=<opsiyonel-entegrasyon-kullanici-adi>
HB_INTEGRATOR_KEY=<Railway-secret>
HEPSIBURADA_USER_AGENT=<developer-username>
HEPSIBURADA_MUTATIONS_ENABLED=false
```

Servis anahtarı repo, ekran görüntüsü veya loga yazılmaz. `HB_PASSWORD` yalnız Hepsiburada hesabı servis anahtarından ayrı bir API parolası veriyorsa kullanılır. Test bilgileri için `HEPSIBURADA_ENV=sit`, canlı bilgiler için `HEPSIBURADA_ENV=production` seçilir.

Hepsiburada katalog, komisyon, buybox ve fiyat yazma yolları tam hesap yetkileri ve adapter implementasyonu doğrulanana kadar kilitli kalır. Sadece entegratör anahtarı bu kilidi açmaz; Merchant ID, ilgili API erişimleri ve açık kullanıcı onayı birlikte gerekir. Canlıya geçiş için Hepsiburada canlı Merchant Panel > Yardım Merkezi > API Entegrasyon Teknik Destek üzerinden production API erişimi talep edilmelidir.

Parola hash'i yerelde üretilir:

```bash
pnpm hash-password "en-az-12-karakter-guvenli-parola"
```

Çıktı Railway'de `ADMIN_PASSWORD_HASH` değeridir. Düz parola repo veya loga yazılmaz.

## Deploy Sonrası Smoke Test

- `GET /health`: DB connected
- `GET /ready`: son migration uygulanmış ve durum `ready`
- Login ve logout
- Dashboard KPI ve grafikler
- Üst pazaryeri seçicisinde Trendyol ve Hepsiburada arasında geçiş; iki tarafta sayıların ve kayıtların karışmaması
- Ürün arama, filtre ve detay drawer
- `8690609598109` maliyet kırılımı: yaklaşık 312,28 TL
- Mapping validation ve test transaction
- Buybox sync job
- Repricer preview
- Onay + apply: sonuç `DRY_RUN`, Trendyol çağrısı yok
- Mock/canlı olmayan doğrulama: pazar fiyatı eski fiyatla uyuşmazsa gönderim bloklanır
- Batch kabulünden sonra doğrulama gelene kadar ürün fiyatı değişmez
- Başarılı fixture aksiyonunda geri alma isteği: yeni `ROLLBACK/PENDING` kayıt, doğrudan API çağrısı yok
- Dry-run kapatma denemesi: ikinci canlı-mod onayı olmadan `409`
- Job geçmişi ve audit log
- Günlük sağlık raporu ve desi kontrol kuyruğu
- File/Bizim/BİM joblarının `DAILY 00:00 Europe/Istanbul` görünümü
- `Satış & Kâr` sipariş sync ve aylık ambalaj kaydı
- Hepsiburada kargo tarifesi importu; 0-4500 desi ve platform `HEPSIBURADA`
- Hepsiburada Sistem Ayarları: varsayılan kargo `hepsiJET`, hizmet bedeli KDV dahil `10,50 TL`
- Hepsiburada sepet baremleri: 0-199,99 ve 200-399,99 aralıklarında 14 ayrı kayıt
- Hepsiburada repricer denemesi: `MARKETPLACE_CREDENTIALS_MISSING`; Trendyol fiyat çağrısı yok
- Ürün Yayınlama: taslak ve adapter doğrulaması `mutationPerformed=false`
- Kanal Aktarımı: aynı idempotency key ikinci batch oluşturmaz
- Entegrasyonlar: Trendyol hazır, Hepsiburada credential bekliyor;
  Pazarama/İdefix/N11/PTTAVM pasif skeleton
- Ürün Fırsatları: reçete onayı otomatik yayın veya barkod tahsisi yapmaz
- İçerik Stüdyosu: `MOCK_DRAFT`, diff, snapshot ve onay; gönderim dry-run sonucu
  `mutationPerformed=false`
- Listing Sağlığı: kanıt, öneri, beklenen etki ve KPI gösterilir
- Mobil sidebar ve tablolar
- `pnpm test:ui` ve `pnpm test:e2e`

## Ayrı Production Ortamı

ERP 3.0 release train, `preview-v2` ile sınırlıdır. Railway `production`
ve GitHub `release/production` ayrı kalır. Bu ortama yönelik bir değişiklik
ayrı bir kapsam ve yetki gerektirir.

# Implementation Status

Son güncelleme: 2026-12-20 (Europe/Istanbul)

## ERP 3.0 Release Train — 6 Aralık 2026

Canlı canonical, Railway `preview-v2` ve GitHub `release/preview-v2-r1`.
Exact SHA `d333b087e4e518ff3a9228d0af0ab0f4d3541176`, Railway deployment
`402329a0-ff12-4ddd-94bb-661fd260f05e`. Ayrı Railway `production` ortamı
`release/production` ve `d1e30d13c21f4e8504601b99fcf909b23fd55295` üzerinde.
Canlı sıra R1 → R2A → R2B → R4A → birleşik R3A + R4D → açık R3B/C ve R4B/C → R5 → R6.
Lokal hazırlık bağımsız yürüyebilir.

| Sıra | Tamamlanma kriteri | Kod | Test | Canlı | Bağımlılık / bloker | Sonraki aksiyon |
| --- | --- | --- | --- | --- | --- | --- |
| R1 Gate + File Market | İlk geçiş mutabakatı, kapalı gate ve selector kabulü, otomasyonların geri yüklenmesi | Exact `6fac7f8` | Birleşik regresyon ve canlı kabul geçti | **LIVE ACCEPTED** | AES-256 yedek, HTTP 503 gate kanıtı, geçici bariyerler kaldırıldı, TY/HB doğal akış doğrulandı, ledger 042/44 | [Sonraki yayınlarda kalıcı gate](docs/price-dispatch-drain.md) |
| R2A Single Migrator | Tek migration aktörü ve R1 uyumluluğu | Exact `e8f447f` | Gerçek PG 239, backend 1019, frontend 101 ve canlı kabul geçti | **LIVE ACCEPTED** | R2A kabulünde 042/44 ve sıfır pending. Eski R1 kaldırıldı | R2B yayını tamamlandı |
| R2B HB 044 | Tek aktörle kontrollü 044/45, nullable şema, CASH OFF | Exact `3a43bd8` | Önceki 244 PG / 1023 backend / 101 frontend ve hedefli 6 + 5 korundu. Canlı şema ve UI doğrulandı | **LIVE ACCEPTED** | 044/45, sıfır pending, CASH OFF, AES-256 yedek, gate açık, TY/HB doğal job başarılı | R4A yayını tamamlandı |
| R4A HB 429 backpressure | Merchant kapasitesi, güvenli bekleme ve yeniden doğrulama | Exact `03bda1e` | Gerçek PG 225, odaklı backend 52, frontend 57 ve lint/build geçti | **LIVE ACCEPTED** | 044/45, sıfır pending, gate açık, beş doğal HB upload ve listing doğrulandı, yeni UNKNOWN/audit debt yok | R3A Economic Evidence Engine ve yedek maliyeti değerlendirmesi |
| R3A HB ekonomik kanıt | Exact SKU kanıtı, süreli profil, güvenli cache ve nakit katkı karşılaştırması | R3A `0e486dc` birleşik adayın ancestry’sinde | Gerçek PG, odaklı backend ve OFF regresyonları geçti | **CANLI**, CASH OFF | Altı SKU için mevcut fiyat komisyonu doğrulandı. Pilot için komisyon KDV/avantaj koşulları, kampanya/matrah, gider ve alınabilir miktar kanıtı açık | [Kanıtı tamamla ve ayrı R3B SHADOW onayı al](docs/hepsiburada-economic-evidence.md) |
| R3B SHADOW / R3C ENFORCE | Doğrulanmış pilot kanıtı ve ayrı aktivasyon kabulü | Açık | Daycare mevcut fiyat 668,99 TL, authenticated komisyon %17 | Kapalı | Merchant KDV, matrah ve finansman kapsamı açık. Hedef oranı R3C için ayrı | Normal kargo tarifesi. Geçici HepsiJET muafiyeti fiyat kuralına veya pilot kapısına girmez |
| R4D Scheduler Idempotency Fix | Tamamlanmış karar tekrar apply listesine girmez. Yeni karar, açık aksiyon ve executor güvenliği korunur | Lokal `3690708`, R3A ile birleşik aday | Gerçek PG 251, backend 115, lint ve build geçti | **CANLI**, 24 saat doğal kabul PASS | İlk 24 saat 592/592 TY ve 126/126 HB, DUPLICATE_APPLY sıfır | [Kabul planı](docs/r4d-scheduler-idempotency.md) |
| R4B fiyat uyumu | Dış fiyat değişikliğinden sonra yalnız etkilenen AUTO SKU değerlendirilir | Lokal bba75ae | Yeniden inceleme ve gerçek PG lifecycle 88/88 | Bekliyor | Güncel Buybox doğal akışla yenilenir | Şemasız exact adayda, ayrı yayın onayı bekliyor |
| Günlük düşüş | %0 kapalı, pozitif değer otomatik günlük alt fiyat sınırı | Lokal f29dbc3 | Odaklı backend 104/104 | Canlı ayar korunuyor | Global tek işlem %0 ve ayrı günlük %100 aynı kayıt işleminden geliyor | Açık kullanıcı tercihi %0. Canlı ayar değişikliği ayrı onay |
| R4C tarihsel recovery | Exact ticket ve makbuz kanıtı, SKU izolasyonu | Lokal 915dd88, terminal mutasyon kapalı | Recovery ve lifecycle 121/121 | Bekliyor | 75 UNKNOWN korunuyor. Sağlayıcı tarafında eski POST sonucu kanıtlanmadan kapanış uygulanamaz | Salt okunur tanı exact şemasız adayda, gerçek recovery ayrı açık |
| R5A Gratis | Nullable kimlik ve kanıtlı üyelik maliyeti | Lokal bdd6203, 045 adayı | 044→045 PG, lock/rollback ve NULL mapping geçti | Bekliyor | Eski verifier 045 defterine dönemez. Platinum+ doğrulandı, yetkili güncel teklif kapsamı izleniyor | 045 uyumlu bridge 3fc6dd2 ve taze üyelik kanıtı d26e2e5 lokal. Son canonical ile birleşik kabul ve ayrı migration onayı gerekli |
| R5B Finance | Sipariş bazında aynı kapsam ve gerçekleşmiş/tahmini ayrımı | Lokal fdd5263 | Odaklı backend 20/20, gerçek PG çoklu satır/iade/fatura | Bekliyor | Nihai sipariş gider, mahsup, ambalaj ve iade dağıtımı kanıtı açık | Şemasız exact adaya dahil. Gerçekleşmiş katkı tam gider kanıtı yokken PARTIAL/UNKNOWN |
| R5 Rossmann / Repricer V3 | İzinli Rossmann erişimi ve V3 kabulü | Bağımsız kapanış işleri açık | Birleşik kabul açık | Bekliyor | İzin ve güvenlik kanıtı | Her paketi ayrı doğrula |
| R6 ERP 3.0 kabulü | Birleşik sistem kabulü, Railway maliyeti, performans, storage, günlük şifreli yedek ve geri dönüş kanıtı, sürüm yayını | Kapanış adayı bekliyor | Uçtan uca kabul açık | Bekliyor | R1–R5 ve kalıcı günlük yedek otomasyonu | Birleşik sürüm adayını doğrula, onayla ve yayınla |

18 Aralık 2026 R3A + R4D canlı deployment SUCCESS. Gate 14:13:17–14:16:27
TSİ kapalı kaldı ve açık şekilde 24 saat gözleme geçti. İlk doğal örnekte
iki TY ve bir HB job başarılı, DUPLICATE_APPLY 0, yeni UNKNOWN 0,
makbuz açığı ve audit borcu 0. CASH OFF ve ekonomik cache yazımı 0.
Products/File Market canlı API kontrolleri geçti. Nihai kabul en erken
19 Aralık 14:16:27 TSİ. R3B Daycare Tropikal x2 için %17 mevcut fiyat
komisyonu ve maliyet yenilendi. Hedef fiyat kademesi, KDV, matrah ve
kampanya finansmanı kanıtları açık. Bölgesel tedarik bilgisi yalnız risk notudur.

19 Aralık takip çalışmasında gate açık, TY/HB otomasyonları 1/10 dk.
24 saat penceresi en erken 19 Aralık 14:16:27 TSİ kapanır. Günlük düşüşte
doküman %5 migration seed’ini, audit ise aynı patch içinde genel %0 ve
günlük %100 değerlerini gösteriyor. Lokal düzeltme ayrı günlük alanı
uyguluyor. %0 sınırı kapatır ve ekonomik tabanlar sürer.

Trendyol Harras 8695632365478 salt okunur takipte 1.071,53 TL, ERP
tabanı 1.231,43 TL ve model katkısı −84,11 TL. #54910 makbuzsuz
SENDING olarak korunuyor. Ayrı ticari koruma kararı açık.

### 20 Aralık — Şemasız birleşik canlı geçiş

Preview-v2 exact `d333b087e4e518ff3a9228d0af0ab0f4d3541176` yayında.
Önceki replica kaldırıldı, production ayrımı, 044/45 ve sıfır pending
korundu. Gate 15:43:10–15:46:51 TSİ arasında 221,112 saniye kapalı kaldı.
Ayrı günlük limit %100 → %0. Genel tek işlem %0 ve diğer kullanıcı ayarları
korundu. DB ve audit kanıtı `6127406`. 15:20:05 TSİ AES-256 snapshot,
5.183.286.412 bayt, SHA256/TOC/tam decode doğrulandı. Finance PARTIAL
sipariş kohortu, salt okunur Recovery, Products ve File Market API geçti.
TY/HB ilk doğal çalışma gözlemi devam ediyor.

### 20 Aralık — R3A/R4D 24 saat doğal kabul

18 Aralık 14:16:27–19 Aralık 14:16:27 TSİ exact kesiti geçti. 592 TY
ve 126 HB işi başarılı, DUPLICATE_APPLY sıfır. Canlı takipte yeni UNKNOWN,
makbuz açığı ve audit borcu yok. Gate açık. 75 tarihsel UNKNOWN korunuyor.
Exact şemasız `d333b087e4e518ff3a9228d0af0ab0f4d3541176` preflight'ında
kaynak ve ortam izolasyonu doğrulandı. Yayın bu kontrol sırasında yapılmadı.
Güncel HB dış upload teyidi ve tek şifreli yedek kaldı.

### Kalıcı kapsam ve tedarikçi fiyatı kararı — 19 Aralık

Kök [AGENTS.md](AGENTS.md) ile [Kalıcı Proje Kuralları](docs/MASTER_RULES.md)
çalışma kapsamı, kullanıcı onayı ve tedarikçi fiyatı politikasını bağlar.
Güncel fiyat ve doğru reçete ekonomik hesap için kullanılır. Bölgesel
teslimat veya satın alınabilir adet kanıtı R3B ve Harras maliyet hesabında
zorunlu değildir. R3B için komisyon/KDV, matrah ve kampanya finansmanı
kanıtı korunur. HepsiJET muafiyeti ERP fiyatına ve kuponuna yansıtılmaz.
Tedarikçi politikası ve günlük limit yayını ayrı yetki kapsamlarındadır.

Kalıcı karar commit'i `d40250a3c3473a7283969fd3d08369a2de883f71`.
Gratis kaynak fiyatı düzeltmesi `75e7afffa7e3eca78f9cdef6ea579a0d2a04fe55`,
HB salt okunur ekonomik profil düzeltmesi `8a7fc70314958e7272d4fda61d7756077cab447e`.
Her ikisi bağımsız lokal commit'tir. Gratis gerçek PG ve hedefli test 28/28,
UI 101/101. HB gerçek PG/profil ve Floor Recovery regresyonu 59/59.

Şemasız exact `d333b08` yalnız 24 saatlik R3A/R4D kabulü başarılı olursa
preview-v2 için onaylıdır. 19 Aralık 03:41 TSİ kontrolü, nihai kabulün en
erken 14:16:27 TSİ yapılabileceğini doğrular. Gate açık, sıfır ticket,
ledger 044/45 ve sıfır pending. Günlük değer %100, tek işlem değeri %0.
Bu kontrol sırasında yayın veya ayar değişikliği yapılmadı.

045 ve forward recovery'nin yeni canonical ile birleşik testleri, şemasız
yayının ilk canlı kabulünün ardından yürütülür. Önceki 045 commit'leri ve
ileri toparlanma kanıtı korunuyor.

### Sonraki yayın hazırlığı — 19 Aralık

- Şemasız aday `d333b087e4e518ff3a9228d0af0ab0f4d3541176`, R4B,
  ayrı günlük sınır, R4C salt okunur tanı ve R5B Finance'i içerir.
  Migration ağacı ve Railway config canlı canonical ile aynıdır.
  Önceki `b524905` Finance'siz fallback olarak korunuyor.
- Günlük sınır için ayrı canlı onaydan sonra yalnız
  `global_max_daily_decrease_pct` anahtarı sayısal 0 yapılacak.
  Genel tek işlem ayarı değişmeyecek. Canlıda şu an genel %0 ve günlük %100.
- 045 ileri toparlanma ayrı binary. Üyelik politikasında son tarih
  bilinmeden doğrulanmış güncel fiyat değerlendirilebilir. Taze yetkili
  toplu teklif kapsamı izleniyor.
  [Tedarikçi maliyet kuralı](REPRICER_RULES.md#master-rule--tedarikçi-maliyeti-ve-kampanyalar)
- Harras için 1.231,45 TL, 225 TL/birim referansına dayalı modeldir. Bağlı File
  fiyatı güncel değil. Üst limit üç bilgisi operasyonel risk notudur.
  #54910 hâlâ UNKNOWN. Ticari müdahale bekliyor.
- R6 için mevcut telemetride iş süresi ve loglar aynı trafik saatlerinde
  karşılaştırılacak. Ölçülmemiş Railway tasarrufu plan hesabına yazılmayacak.

R2B 044 pre-deploy sırasında tek kez uygulandı. R4A pre-deploy 044/45 ledger’ı
ve mevcut şemayı değişiklik olmadan doğruladı. ERP başlangıcı ledger
doğrulaması yapıyor ve startup migration kapalı. Normal Railway restart
ON_FAILURE / 3, drain 60 sn. HB CASH ve Floor Recovery kapalı.

21 Kasım AES-256 lokal yedeği ve başarılı restore provası kabul kanıtıdır.
Onaylı yayın kuralı düşük riskli, şema değişmeyen yayınlarda doğrulanmış
24 saatlik yedeğe yalnız RPO ve güvenli rollback kanıtıyla izin verir. Kritik
yazım ve migration için taze doğrulanmış şifreli yedek gerekir. R6 adayı
günlük Railway incremental ve haftalık bağımsız AES-256 arşivdir. Tutarlılık,
maliyet, retention, RPO ve uçtan uca RTO için kontrollü pilot bekleniyor.
37,88 GB depolama ölçümü ayrı optimizasyon işidir.
[Yayın kuralları](DEPLOYMENT.md#risk-bazlı-yedek-kararı)
[Kesintide devam](RUNBOOK.md#yayın-hazırlığı-ve-kesintide-devam)

## Onaylı stratejik yol haritası — 19 Kasım 2026

Canlı durum ve yayın sırası üstteki Release Train panosundan izlenir.
Yüzdesel proje tamamlanma tahmini ölçülmüş kabul metriği değildir.

### Önce ERP 3.0 tamamlanacak

1. HB ekonomik doğruluğu ve katalog ölçeklendirmesi: OFF altyapı canlı;
   şema/SHADOW adayının yerel doğrulaması, taze kanıt ve ayrı aktivasyon onayları gerekli.
2. File Market fiziksel ürün seçimi: R1 canlı kabulü tamamlandı. Dört kart /
   bir kayıt ekranı tarihsel hata kanıtıdır.
3. Gratis stok dışı katalog kimliği/mapping ve Gold & Platinum teklifleri.
4. Finance gerçek katkı kârı ve aynı orderID kohortu doğruluğu.
5. Repricer güvenliği, tarihsel recovery ve kalıcı dispatch gate/bounded drain/fencing.
6. Rossmann izinli veri erişimi ve supplier veri bütünlüğü.
7. Repricer V3 final optimizasyonu; ekonomik güvenlik ön koşuldur.
8. Railway maliyet optimizasyonu, performans, storage, backup, log ve final sistem kabulü.

Gratis geliştirmesi güncel canonical release üzerinden bağımsız ilerleyebilir.
Ortak Products/CostSelector değişiklikleri merge öncesi birlikte sınanır.
Ayrı işler tek büyük branch'te birleştirilmez. Yeni kapsam ERP 3.0 kapanışını geciktirmemeli.

### ERP 3.1 — pazaryeri ve tedarikçi genişlemesi

ERP 3.1 yalnız ERP 3.0 R6 **LIVE ACCEPTED** sonrasında başlar. N11, PTTAVM,
Pazarama ve İdefix için, sağlayıcı API yetenekleri ölçüsünde Trendyol ve
Hepsiburada ile işlevsel paralellik hedeflenir. Mion mevcut merkezi
tedarikçi, katalog, fiyat, stok, kampanya, mapping ve maliyet mimarisine
entegre edilir. Amazon TR, Ozon ve Shopify ayrı entegrasyon gündeminde
kalır.

### ERP 3.5 — ticari zekâ

Fiyat esnekliği, müşteri davranışı, toplam katkı kârı optimizasyonu, hero ürün
keşfi, tedarik fırsatları, gün/saat/sezon ve pazaryerleri arası ticari strateji.
Bu fazda uygulanmaz.

### ERP 4.0 — otonom e-ticaret yönetimi

Fiziki operasyonlar dışında, kullanıcının tanımladığı ekonomik ve operasyonel
sınırlar içinde kendini optimize eden işletme. Başarı ölçütleri: daha yüksek
toplam katkı kârı, daha az fiziki operasyon/yönetim mesaisi, daha düşük ticari
risk ve sürdürülebilir ölçek. Bu fazda uygulanmaz.

### Açık korumalar / tamamlandı sayılmayacak işler

Harras P0; #54910/#95699/#1118735 ve uzun belirsiz #1559598/#1490882;
#2098714/#2183342 exact tarihsel UNKNOWN envanter mutabakatı kaydedildi, DB statüleri korunuyor; günlük fiyat düşüş
limiti politikası; Trendyol fiyat salınımı; Finance kohortu;
Gratis iki sorunu; Rossmann 403; dış POST–DB atomikliği ve tarihsel recovery.
R1 kalıcı gate ve drain canlı kabulü panoda kayıtlıdır. Yaşa bağlı terminalizasyon veya
eski hedefi yeniden POST etme yok. Manuel SKU, reçete, mapping ve supplier
kaynakları korunur. IMAGE_FETCH_FAILED/502 ve pg concurrent-query uyarıları
ayrı düşük öncelikli incelemedir; UI kökenli oldukları kanıtlanmadı.

HB şema/aktivasyon planı: [HB schema & SHADOW readiness](docs/hb-schema-shadow-readiness.md).
Canlı migration, fiyat yetkisi, canonical merge/push/deploy ve aktivasyonlar ayrı onay gerektirir.

---

## Çoklu Pazaryeri İşletim Sistemi

- [x] Phase 1: Merkezi marketplace registry
- [x] Phase 1: Ortak adapter ve capability sözleşmesi
- [x] Phase 1: Trendyol hazır, Hepsiburada credential bekleyen adapter kaydı
- [x] Phase 1: Pazarama, İdefix, N11 ve PTTAVM skeleton adapterları
- [x] Phase 1: Secret göstermeyen Entegrasyonlar sayfası ve bağlantı testi
- [x] Phase 1: Credential eksik jobların güvenli skip sözleşmesi
- [x] Phase 1: Ürün/içerik/fırsat yayın anahtarlarının kapalı güvenlik varsayılanı
- [x] Phase 2: Merkezi PIM, reçete/listing modeli ve kimlik katmanları
- [x] Phase 2: Katalog eşleşmesi ve listing barkodu havuzu
- [x] Phase 3-4: Dry-run ürün yayınlama ve kanal aktarımı
- [x] Phase 5: Ürün/bundle fırsat motoru
- [x] Phase 6: AI İçerik Stüdyosu ve Listing Sağlığı
- [x] Phase 7: Tam panel, E2E kabul ve dokümantasyon

## 6cf32b8 Merge Öncesi Teknik Kabul

- [x] Railway success statusunun project `efficient-spontaneity`, environment
  `preview-v2`, service `aslamaci-repricer` deploymentına ait olduğu
  doğrulandı; build-only veya production statusu değildir
- [x] Preview `/version`: `2.9.0`, release `6cf32b8`, `dryRun=true`
- [x] Preview `/ready`: `026_ai_content_and_listing_health` uygulanmış
- [x] Production endpointi V2 öncesi
  `2026-07-10-learning-buybox-pilot` sürümünde; bu turda production deploy,
  migration veya gerçek pazaryeri mutasyonu yok
- [x] Preview Railway değişkenlerinde üç yayın bayrağı tanımlı değil; kod
  varsayılanları ve DB seedleri `false`
- [x] Kanal transferi idempotency anahtarı draft öncesine taşındı; batch, draft
  ve item aynı transaction içinde
- [x] İkinci aynı istekte `1 batch + 1 item + 1 draft` kaldığını doğrulayan
  gerçek PostgreSQL backend E2E
- [x] Adapter capability kontrolü fail-closed; bilinmeyen operation
  `CAPABILITY_NOT_SUPPORTED`
- [x] Katalog eşleştirme hard hacim/gramaj/paket/varyant/bundle kilitleri ve
  fuzzy ürün adı/aile yardımcı sinyaliyle hibrit hale getirildi
- [x] `1,5 L` / `1500 ml` normalizasyonu ve Menekşe regresyon testleri
- [x] Katalog barkodu, seller listing barkodu, seller SKU ve marketplace product
  ID adapter resolver sözleşmesiyle ayrıldı
- [x] Hepsiburada kimlik semantiği credentials ve resmi cevap gelene kadar
  `semanticsVerified=false` ve mutasyon kapalı
- [x] Demo UI E2E: 13/13 Playwright, `scripts/demo-server.js`
- [x] Gerçek backend E2E: 2/2 Express + geçici PGlite PostgreSQL
- [x] Backend unit/integration/regression: 247/247
- [x] React: 35/35
- [x] Migration up/idempotent up/down/up round-trip: başarılı
- [x] ESLint, Prettier, Node syntax ve production build: başarılı

## Tamamlanan

- [x] Mevcut cost code/mapping verisini silmeden idempotent PIM bootstrap
- [x] Fiziksel ürün, reçete ve marketplace listing kimliklerinin ayrılması
- [x] Deterministik bundle fingerprint ve duplicate reçete engeli
- [x] Açıklanabilir katalog eşleşme skoru ve kritik paket/varyant kilitleri
- [x] Önizleme ile rezervasyonu ayıran listing barkodu havuzu
- [x] Ana Katalog, Reçeteler & Bundle ve Listing Barkodları panel sayfaları
- [x] `024_product_publishing_and_channel_transfer` up/down migrationı
- [x] Kategori, zorunlu özellik, marka ve katalog eşleşmesi doğrulaması
- [x] Pazaryeri bazlı minimum fiyat ve ekonomik 1/2/3. sıra hedefleme
- [x] Açık reçete onayı, yayın taslağı ve adapter payload dry-run doğrulaması
- [x] İdempotent kanal aktarımı ve ürün bazlı hazır/engelli sınıflandırması
- [x] Ürün Yayınlama ve Kanal Aktarımı panel sayfaları
- [x] Phase 3-4 doğrulaması: 219 backend ve 29 React testi, ESLint ve build başarılı
- [x] `025_product_opportunity_engine` up/down migrationı
- [x] Açıklanabilir fırsat puanı, veri yeterliliği ve sinyal katkıları
- [x] Eksik tekli, kanal, paket, karma bundle, buybox, düşük rekabet ve yüksek marj fırsatları
- [x] Deterministik bundle sınırları, fingerprint ve duplicate engeli
- [x] İnsan onaylı reçete, ret geçmişi ve katalog araması workflow'u
- [x] Ürün Fırsatları paneli, filtreler, CSV, ayrıntı ve eksik veri görünümü
- [x] Phase 5 doğrulaması: 230 backend ve 32 React testi, ESLint ve build başarılı
- [x] `026_ai_content_and_listing_health` up/down migrationı
- [x] Sağlayıcıdan bağımsız, anahtarsız deterministic mock/draft içerik adapterı
- [x] PIM kaynak gerçekleri, provenance, paket adedi ve desteklenmeyen iddia güvenlik kontrolleri
- [x] İçerik diff, insan onayı, dry-run yayın ve yeniden onay isteyen rollback önizlemesi
- [x] Açıklanabilir listing kalite puanı, kanıt, öneri, beklenen etki ve ölçülecek KPI
- [x] İçerik Stüdyosu ve Listing Sağlığı panel ekranları
- [x] Phase 6 doğrulaması: 240 backend ve 35 React testi, migration up/down,
  ESLint ve production build başarılı
- [x] Demo fixture üzerinde Entegrasyonlar, PIM, yayın, kanal aktarımı, fırsat,
  İçerik Stüdyosu ve Listing Sağlığı gerçek REST/UI akışları
- [x] 13 Playwright E2E senaryosu; desktop ve 390x844 mobil görsel kabul
- [x] Sürüm `2.9.0`, readiness `026_ai_content_and_listing_health`
- [x] Zorunlu mimari, güvenlik, deploy, runbook ve model dokümantasyonu

- [x] Repo, git geçmişi ve canlı endpoint envanteri
- [x] `feature/aslamaci-erp-v2` branch oluşturulması
- [x] V2 package script ve environment taslağı
- [x] İnce `index.js` bootstrap
- [x] Environment, database, sayı ve hata yardımcıları
- [x] Merkezi maliyet/minimum fiyat fonksiyonları
- [x] İlk repricer öneri ve safety fonksiyonları
- [x] Kalıcı proje bağlamı ve durum dosyaları
- [x] Geriye uyumlu, versioned ve down destekli migrationlar
- [x] Repository/service katmanı
- [x] Google Sheets bağı V2 runtime'dan tamamen kaldırıldı
- [x] Trendyol entegrasyonu ve dry-run action servisi
- [x] Trendyol Product V2 ürün okuma uyumluluğu
- [x] Gönderim öncesi gerçek pazar fiyatı eşleştirmesi
- [x] Batch item + pazar fiyatı doğrulanmadan DB fiyatını değiştirmeme
- [x] Ayrı tek işlem ve günlük toplam fiyat değişim limitleri
- [x] Rank bazlı 1/2/3. sıra optimizasyonu ve kademeli artış/düşüş
- [x] Taze buybox verisiyle 5/15/60 dakika hedef sıra sonucu
- [x] Güvenli ve yeniden onaylanan fiyat geri alma akışı
- [x] REST API, admin auth, Helmet, CSRF, rate limit, audit ve error handling
- [x] Dry-run/global repricer değişiminde API seviyesinde canlı-mod onayı
- [x] Background joblar ve PostgreSQL advisory lock
- [x] React/Vite web panel ve mobil responsive düzen
- [x] Ürün, maliyet, mapping, komisyon, kargo, buybox, repricer, aksiyon, öğrenme, job, log ve ayar sayfaları
- [x] Unit/integration/regression testleri: 181/181 başarılı
- [x] `004` migration ve atomik fiyat doğrulamasının gerçek PostgreSQL motorunda up/down testi
- [x] Menekşe fixture: 312,28 TL
- [x] Production frontend build ve code splitting
- [x] ESLint kontrolü
- [x] README, mimari, DB, deploy, repricer ve runbook dokümantasyonu
- [x] Railway build/start/health yapılandırması
- [x] Railway `preview-v2` deployment ve ayrı PostgreSQL doğrulaması
- [x] Panel kaynaklı transaction'lı mapping replace + hesaplama
- [x] 768 ürün ve 717 buybox kaydıyla preview API kabul turu
- [x] Menekşe manuel fiyat aksiyonu: `PENDING -> APPROVED -> DRY_RUN`, fiyat değişmedi
- [x] Desktop ve 390x844 mobil görsel kabul turu
- [x] Preview güvenlik anahtarlarının dry-run açık, repricer/job otomasyonu kapalı bırakılması
- [x] Product V2 Railway preview sync kabulü: 768 başarılı, 0 hatalı kayıt
- [x] `004` migration alanlarının preview ürün detayında görsel doğrulaması
- [x] Preview panel ayarlarında dry-run açık, repricer otomasyonu kapalı son kontrolü
- [x] Kuruş ve oran ölçekli tam sayı para motoru
- [x] `005_operational_controls`, bakım modu ve migration-aware `/ready`
- [x] Barkod kapsamlı güvenli toplu mapping önizleme ve benzer mapping çoğaltma
- [x] Maliyet kalemi kullanım/geçmişi ve komisyon değişiklik geçmişi
- [x] Eksik komisyon/kargo tarifesi uyarıları ve kargo maliyeti hesaplayıcı
- [x] Kalıcı tablo kolon görünürlüğü
- [x] Buybox geçmiş grafiği ve öğrenme/strateji dashboard grafikleri
- [x] Fiyat aksiyonunu minimum fiyat korumasıyla düzenleyip onaylama
- [x] Seçili aksiyona özel sonuç tekrar kontrolü
- [x] React bileşen testleri: 21/21 başarılı
- [x] Chrome masaüstü/mobil uçtan uca testleri: 8/8 başarılı
- [x] Backend testleri: 181/181 başarılı
- [x] Sıfır maliyet/desili cost item mappinglerinin `Maliyet eksik` ayrımı ve kayıt engeli
- [x] Railway preview son kabulü: branch HEAD, `/health`, `/ready` ve `/version` eşleşmesi başarılı
- [x] Panel kabuğunda `no-store`, hash'li statik dosyalarda uzun süreli immutable cache kontrolü
- [x] Gerçek preview verisinde buybox geçmiş grafiği, aksiyon listesi ve güvenli sistem ayarlarının son görsel kontrolü
- [x] Tüm operasyon tablolarında filtrelenmiş CSV dışa aktarma
- [x] API sayfa limiti küçülse bile Ürün CSV aktarımında bütün sayfaların birleştirilmesi
- [x] Railway preview'da Ürün ve Buybox CSV aktarımlarının 768/768 kayıtla doğrulanması
- [x] Transaction'lı toplu maliyet kalemi upsert ve panel akışı
- [x] Mapping, Buybox ve fiyat aksiyonlarında üretim hacmine uygun sayfalama
- [x] Öğrenme Merkezi son denemeler, strateji puanı ve sonraki adım çekmecesi
- [x] Ürünlerde manuel/sadece izle/otomatik mod ve ayrıntılı eksik veri filtreleri
- [x] Dashboard dry-run, global repricer, ürün sync ve buybox sync görünürlüğü
- [x] Maliyet, mapping, kargo, barem ve ambalaj silmelerinde onay penceresi
- [x] `009_remove_google_sheets_dependency` migrationı ile Sheets import/export job ve ayarlarının kaldırılması
- [x] GitHub draft pull request: [#1 Aşlamacı ERP V2 production web panel](https://github.com/aslamacigross/aslamaci-repricer/pull/1)
- [x] `011_file_market_mapping_automation` migrationı ve geri alma migrationı
- [x] File Market güncel/önceki fiyat havuzu ve gözlem geçmişi
- [x] 65 hedef marka maliyet kalemi için alternatif arama ve kategori taraması
- [x] İlk hedefli fiyat toplama turu: yalnız Harras, Actisoft ve Daycare markalarından 151 ürün
- [x] Manuel mapping geçmişi, ürün adı, marka, kategori, gramaj ve paket adedi kullanan öneri motoru
- [x] Yüksek / kontrol gerekli / düşük güven bantları ve açıklanabilir kanıtlar
- [x] Kardeş File varyantı fiyatını uyarı rozetiyle ve en fazla kontrol düzeyinde önerme
- [x] Onay ile uygulamayı ayıran toplu önizleme, parmak izi ve transaction güvenliği
- [x] 30 günden eski File fiyatını maliyet güncellemesinde engelleme
- [x] Akıllı mapping ve File havuzu için masaüstü/mobil panel
- [x] Mapping önerisi üretme jobu; varsayılan kapalı
- [x] Preview fiyat havuzu kabulü: 151 File ürünü, yalnız Harras/Actisoft/Daycare
- [x] Gerçek preview öneri kabulü: 33 aday; 2 yüksek, 17 kontrol, 14 düşük güven
- [x] Kardeş varyant kabulü: 13 uyarılı öneri ve hatalı `x 300` paket adedi bulunmaması
- [x] `012_mapping_feedback_learning` migrationı ve geri alma migrationı
- [x] Immutable mapping onay/ret olay günlüğü ve panelde karar geçmişi
- [x] Örüntü bazlı onay/ret profiliyle sınırlı ve açıklanabilir güven skoru öğrenmesi
- [x] `014_supplier_price_pools` çoklu tedarikçi migrationı ve geri alma migrationı
- [x] File Market, Bizim Toptan ve BİM için birbirinden bağımsız fiyat havuzları
- [x] Bizim Toptan dondurulmuş gıda hariç canlı web katalog tarayıcısı
- [x] BİM/Yemeksepeti dondurulmuş gıda hariç canlı GraphQL katalog yenilemesi
- [x] Tedarikçi bazlı öneri filtresi ve farklı havuzların tek reçetede karışmasını engelleme
- [x] Tedarikçi ürünlerinde tahmini kesirli birim desi ve güven göstergesi
- [x] Nihai ürün desisinin toplam mapping sonrasında yukarı yuvarlanması
- [x] Bebek bezi kilo aralığı ve kâğıt gramajını desi ağırlığı sanmayan korumalar
- [x] Bizim canlı katalogda dondurulmuş kategori satırlarının güvenli dışlanması
- [x] `015_supplier_bulk_price_tiers` migrationı ile tedarikçi bazlı çoklu alım fiyat kademeleri
- [x] Bizim Toptan HTML'inden çoklu fiyat kademesi otomatik yakalama ve panelden manuel kademe düzenleme
- [x] Mapping önerisi ve uygulamasında ürün adedine göre uygun çoklu birim fiyatın seçilmesi
- [x] `016_bim_market_live_sync` migrationı, panel yenileme butonu ve varsayılan kapalı günlük BİM jobu
- [x] `017_operations_finance_and_safety` migrationı ve geri alma migrationı
- [x] File, Bizim ve BİM için her gece 00:00 Europe/Istanbul canlı fiyat yenileme planı
- [x] Tedarikçi fiyat değişikliğini cost code, mapping maliyeti ve minimum fiyat hesabına taşıma
- [x] Bizim çoklu alım fiyatını barkoda özel effective unit cost olarak koruma
- [x] Güvenli desi tahmini, inceleme kuyruğu ve manuel çözüm API'si
- [x] Günlük sistem sağlık taraması ve panel sağlık özeti
- [x] Trendyol sipariş/settlement senkronu ve aylık Satış & Kâr paneli
- [x] Aylık manuel ambalaj gideri, operasyonel kâr ve Bekir'e aktarılacak tutar hesabı
- [x] Günlük/saatlik/şehir/ürün/gider analizi ve kural tabanlı akıllı uyarılar
- [x] Barkod rekabetine göre 1-1440 dakika arası uyarlanabilir buybox senkronu
- [x] Başarısız buybox okumasını 5 dakika sonra tekrar kuyruğa alma
- [x] Tarihsel %5 migration seed’i ve yukarı yönde isteğe bağlı limitsiz adım. Güncel günlük politika Release Train tablosunda.
- [x] Hepsiburada salt-okunur sipariş ve bağlantı sağlığı istemcisi
- [x] Hepsiburada `SIT`/`production` ortam ayrımı, developer `User-Agent`, endpoint override ve secret göstermeyen runtime durumu
- [x] Hepsiburada 13.07.2026 kargo PDF'inin 4.501 desi ve 11 taşıyıcıyla yapılandırılmış tarife importu
- [x] Trendyol/Hepsiburada segmentli aylık finans görünümü
- [x] Tek panelde global Trendyol/Hepsiburada seçimi
- [x] Ürün, mapping, komisyon, kargo, finans, dashboard, buybox, aksiyon ve öğrenme sorgularında pazaryeri izolasyonu
- [x] Aynı barkodun iki pazaryerindeki mapping ve desi hesaplarının bağımsız regresyon testi
- [x] Hepsiburada varsayılan `hepsiJET`, KDV dahil `10,50 TL` hizmet bedeli ve ayrı sepet baremleri
- [x] Hepsiburada aksiyonunun Trendyol fiyat servisine gidemediğini kanıtlayan sert entegrasyon kilidi
- [x] Backend testleri: 181/181; React testleri: 21/21; Chrome E2E testleri: 8/8; ESLint ve production build başarılı
- [x] Satış & Kâr aylık raporundaki tüm PostgreSQL sonuç kolonları açık ve güvenli takma adlarla doğrulandı
- [x] Başarılı tekrar denemede eski hata durumunu temizleyen ortak UI veri yükleyici regresyon testi
- [x] Trendyol settlement senkronunda 15 günlük API sınırına uygun parçalı tarih aralığı ve sayfalama
- [x] `019_trendyol_finance_history` ile 15 Aralık 2025'ten itibaren güvenli settlement geçmişi tamamlama
- [x] Aylık finans sorgularında Türkiye saati ay sınırı ve sipariş tarihi kullanımı
- [x] İade, kupon ve indirim komisyon düzeltmeleri dahil Haziran 2026 Trendyol mutabakatı
- [x] `020_trendyol_cargo_reconciliation` ile gerçek Trendyol kargo faturası tutarı ve kargodan alınan desi senkronu
- [x] Kargo faturası yokken eksiksiz barkod mapping desisinden güvenli sipariş kargo tahmini
- [x] Satış & Kâr ekranında sipariş bazlı faturalanan/mapping tahmini/eksik kargo kaynağı ayrımı
- [x] Railway preview kabulü: sürüm `2.8.0`, required migration `020`, 210 başarılı kargo fatura satırı ve gerçek desili sipariş doğrulaması
- [ ] Eski aylarda ürün adedi, iptal kırılımı ve geçmiş maliyet/kâr kesinliği için Trendyol panel raporu içe aktarma

## PR Öncesi Kapsam Denetimi

- [x] Şartnamedeki backend, migration, job, güvenlik ve entegrasyon maddeleri kaynak kod ve testlerle eşleştirildi
- [x] Şartnamedeki panel sayfaları, kolonlar, filtreler, durumlar ve günlük yönetim akışları yeniden denetlendi
- [x] Menekşe 312,28 TL, mapping atomic replace ve repricer safety regresyonları yeniden geçti
- [x] Desktop, mobil, CSV, toplu maliyet ve öğrenme detayı Chrome akışları geçti
- [x] Kullanıcı açık onayından sonra tek draft pull request oluşturulması

## Kullanıcı İncelemesi

- Preview'da 33 öneri kullanıcı incelemesine hazırdır; hiçbir öneri onaylanmadı veya mappinge uygulanmadı.

## Dış Ortamda Bekleyen

- [ ] Production DB backup/snapshot ve production dry-run migration/deploy (PR merge sonrasında ayrı işlem)
- [ ] Railway preview deneme planı sona ermeden kalıcı plan veya ortam kapatma kararı
- [ ] Railway preview'a `HEPSIBURADA_ENV=sit`, `HB_MERCHANT_ID`, gizli `HB_PASSWORD` veya `HB_INTEGRATOR_KEY` ve `HEPSIBURADA_USER_AGENT` tanımlayıp salt-okunur bağlantı testi
- [ ] Hepsiburada gerçek sipariş cevabıyla alan eşlemesini doğrulama ve komisyon/hizmet kesintisi mutabakatı
- [ ] Hepsiburada canlı Merchant Panel üzerinden production API erişimi talep edip gelen production credential ile read-only bağlantıyı doğrulama
- [ ] Hepsiburada katalog/buybox/fiyat endpointleri resmi cevap örnekleriyle tamamlanınca adapter capability'lerini tek tek açma
- [ ] Global dry-run kapatma ve canlı Trendyol repricer başlatma için ayrı kullanıcı onayı ve pilot kabulü

## Güvenlik Durumu

- Gerçek Trendyol fiyat çağrısı yapılmadı.
- Production veritabanına migration veya write yapılmadı.
- Preview'da Trendyol ürün/buybox verisi yalnızca read-only çekildi; manuel fiyat aksiyonu `DRY_RUN` durumunda tamamlandı ve fiyat değişmedi.
- Preview'da `DRY_RUN=true`, `REPRICER_ENABLED=false`, `JOBS_ENABLED=false` bırakıldı; Sheets sync ayarı ve jobları V2'den kaldırıldı.
- Akıllı mapping geliştirmesi Trendyol fiyat endpointlerini çağırmaz; öneri onayı tek başına mapping veya maliyet verisini değiştirmez.
- Çoklu tedarikçi fiyat kademeleri yalnız maliyet havuzu ve mapping maliyet kalemi hesabını etkiler; Trendyol fiyat gönderimi yapmaz.
- Global migration varsayılanı dry-run açık, repricer kapalıdır; bu iki korumayı riskli yöne çevirmek ayrıca canlı-mod onayı ister.
- Eski gerçek fiyat GET endpointi devre dışıdır.
- Hepsiburada servis anahtarı repository, log ve test fixture'larına yazılmadı.
- Hepsiburada sipariş adaptörü salt-okunurdur. Test credential'ı `HEPSIBURADA_ENV=sit` ile, canlı credential `HEPSIBURADA_ENV=production` ile kullanılır. Diğer ekranlar ve veri modeli platform bazında hazırdır; katalog/buybox/fiyat adaptörü resmi endpoint doğrulaması ve açık kullanıcı onayı gelene kadar sert kilitlidir.

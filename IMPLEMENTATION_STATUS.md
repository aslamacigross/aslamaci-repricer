# Implementation Status

Son güncelleme: 2026-12-25 (Europe/Istanbul)

## ERP 3.0 Release Train — 25 Aralık 2026

Canlı canonical, Railway `preview-v2` ve GitHub `release/preview-v2-r1`.
Exact SHA `5274d096e6e300695da3062e57d5b9effd62265e`, Railway deployment
`390a009b-f936-42c9-a4eb-769808092bb2`. Ayrı Railway `production` ortamı
`release/production` ve `d1e30d13c21f4e8504601b99fcf909b23fd55295` üzerinde.
Canlı sıra R1 → R2A → R2B → R4A → birleşik R3A + R4D → R4B ve R4C tanı → Gratis 045 → katalog geneli üyelik ve açık aksiyon görünümü → A2.
Lokal hazırlık bağımsız yürüyebilir.

| Sıra | Tamamlanma kriteri | Kod | Test | Canlı | Bağımlılık / bloker | Sonraki aksiyon |
| --- | --- | --- | --- | --- | --- | --- |
| R1 Gate + File Market | İlk geçiş mutabakatı, kapalı gate ve selector kabulü, otomasyonların geri yüklenmesi | Exact `6fac7f8` | Birleşik regresyon ve canlı kabul geçti | **LIVE ACCEPTED** | AES-256 yedek, HTTP 503 gate kanıtı, geçici bariyerler kaldırıldı, TY/HB doğal akış doğrulandı, ledger 042/44 | [Sonraki yayınlarda kalıcı gate](docs/price-dispatch-drain.md) |
| R2A Single Migrator | Tek migration aktörü ve R1 uyumluluğu | Exact `e8f447f` | Gerçek PG 239, backend 1019, frontend 101 ve canlı kabul geçti | **LIVE ACCEPTED** | R2A kabulünde 042/44 ve sıfır pending. Eski R1 kaldırıldı | R2B yayını tamamlandı |
| R2B HB 044 | Tek aktörle kontrollü 044/45, nullable şema, CASH OFF | Exact `3a43bd8` | Önceki 244 PG / 1023 backend / 101 frontend ve hedefli 6 + 5 korundu. Canlı şema ve UI doğrulandı | **LIVE ACCEPTED** | 044/45, sıfır pending, CASH OFF, AES-256 yedek, gate açık, TY/HB doğal job başarılı | R4A yayını tamamlandı |
| R4A HB 429 backpressure | Merchant kapasitesi, güvenli bekleme ve yeniden doğrulama | Exact `03bda1e` | Gerçek PG 225, odaklı backend 52, frontend 57 ve lint/build geçti | **LIVE ACCEPTED** | 044/45, sıfır pending, gate açık, beş doğal HB upload ve listing doğrulandı, yeni UNKNOWN/audit debt yok | R3A Economic Evidence Engine ve yedek maliyeti değerlendirmesi |
| R3A HB ekonomik kanıt | Güncel kimlik, kanıt ve izole kıyas | 0e486dc birleşik sürümde | Kabul edildi | **CANLI**, CASH OFF | HB API komisyonu kullanıcı politikasında net. KDV bir kez | R3B ve C kapsamları ayrı |
| Ekonomi | TY Tablo 2, HB güncel standart, eski onay güvenliği | 84f78ea geri çekildi | Yerel doğrulama | A2 eski model | Canlı uygulama yetkisi yok | 02.45 ve 02.54 yalnız A2 salt okunur kabul |
| P0 eski minimum onayı | Önceki artış hedefi yeni tabanın altında uygulanmamalı | Bağımsız 2413e4f, birleşik a1a5e32 | PG ve mock 175/175 ve 213/213 | **YEREL, YAYIN YETKİSİ YOK** | A2 ve ekonomik adayda tekrar üretildi. Devirde boş kuyruk gelecekteki değişimleri kapsamaz | Ekonomi kabulü sonrası önce bu riski ve 26 ürünü değerlendir |
| R4D Scheduler Idempotency Fix | Tamamlanmış karar tekrar apply listesine girmez. Yeni karar, açık aksiyon ve executor güvenliği korunur | Lokal `3690708`, R3A ile birleşik aday | Gerçek PG 251, backend 115, lint ve build geçti | **CANLI**, 24 saat doğal kabul PASS | İlk 24 saat 592/592 TY ve 126/126 HB, DUPLICATE_APPLY sıfır | [Kabul planı](docs/r4d-scheduler-idempotency.md) |
| R4B fiyat uyumu | Dış fiyat değişikliğinden sonra yalnız etkilenen AUTO SKU değerlendirilir | Exact birleşik `d333b08` | Gerçek PG lifecycle ve birleşik regresyon geçti | **CANLI** | Güncel Buybox doğal akışla yenilenir | Şemasız yayın kabulü tamamlandı |
| Günlük düşüş | %0 kapalı, pozitif değer otomatik günlük alt fiyat sınırı | Lokal f29dbc3 | Odaklı backend 104/104 | **CANLI**, günlük %0 | Genel tek işlem %0 aynen korundu | Audit `6127406`, API ve DB doğrulandı |
| R4C tarihsel recovery | Güncel karar, ayrı sahiplik ve geç fiyat kontrolü | 8f66970 üzerine yerel 9b6e6bb | 986ec4c PG dahil 588/588, son hedefli 177/177 | Kapalı | 76 korunuyor, ilk kesitte 31 koşullu aday, 1 eski geri dönüş sahipliği | Yeni yayın ve etkinleştirme ayrı karardır |
| Rakipten bağımsız taban | Yalnız AUTO ve doğrulanmış kendi ilanı için minimuma yükseliş | eb3c8d0 | 0db9d2e PG dahil 570/570, son hedefli 159/159 | Yerel | İlk kesitte HB için iki ek aday | Mevcut ekonomik yayına dahil edilmez |
| R5A Gratis | Katalog ve geçerli üyelik maliyetinin mevcut reçeteye aktarımı | A2 önceki fbf4245 davranışını korur, 045 uyumlu forward a9b87a7 | Doğal #377502 SUCCESS. 13.010 tarama, 10.560 indirimli teklif, 101/101 maliyet ve taban farkı | **KATALOG VE ÜYELİK DOĞRULANDI** | 10216718 1.300/780 TL eşlenmemiş. Ayrı 10216716 eşlenmiş. 2.442 Kart eşit fiyat. İki tarihsel mapping kapalı | NULL kimlik ve daha ucuz Kart örneği doğalda oluşmadı |
| R5B Finance | ERP 3.0 kapanış kapsamı dışında | Canlı orderID `fdd5263` ve lokal `1ee605c` korunur | Önceki kanıt korunur | **DEFERRED BY USER** | Kullanıcı aylık kârlılığı ERP dışında yürütüyor | Kullanıcı açıkça yeniden talep ederse ele al |
| R5 Rossmann / Repricer V3 | İzinli erişim ve güvenli optimizasyon | Yerel adaptif C fe5d3d2 | 633/633 ve son hedefli 121/121 | V3 kapalı | Rossmann izinli kaynak bekliyor | Rank-1 TY 208→172 hedef. Canlı kazanç iddiası yok |
| R6 ERP 3.0 kabulü | Performans, veri güvenliği, depolama, yedek otomasyonu ve geri dönüş, final sistem kabulü | Telemetri korundu | Uçtan uca kabul açık | Bekliyor | Finance ve tasarruf tutarı kapanış kriteri değil | Günlük artımlı ve haftalık bağımsız AES-256 adayını kontrollü doğrula |
| A2 ayar ve performans | Açık 0 değerleri ve doğal çalışma | 5274d09 | İlk kabul geçti | Gate son okuma açık | 1.886 ayar, 48 MANUAL, 4 pasif ve 5 yeni ürün kontrolü | 02.54 TSİ itibarıyla 24 saatlik kabul |
| Tek seferlik desi | Fiziksel birim, bağlı reçete ve taşıyıcı kapsamı | 91b90c5 aracı, yeni manifest d9b3b46 | PG18 ileri/tekrar/geri/tekrar 11/0/11/0 | Uygulanmadı | 20 aralıkta veri var, 657 kod, 11 öneri, 44 bağlantı | D ekonomisinde 6 yeni taban riski. Yalnız ayrı onayla |

## Tarihsel durum — 25 Aralık 2026 · iptal edilen yayın hazırlığı

**01.13 TSİ öncelik güncellemesi.** Fiyat güvenliği P0. O saatte yetkili olan 84f78ea için izin daha sonra geri çekildi. Taban değişimi sonrası eski artışın gönderilmesini önleyen bağımsız yerel aday 2413e4f, mevcut 9b6e6bb ile FF uyumlu yeni birleşim a1a5e32. Taban ve Recovery aktivasyonu yok. Ekonomik yayından sonra katalog yeniden okunacak. 25 Aralık 00.37 kesitindeki 26 negatif katkılı üründen başlangıçta 11 açık işlem, 1 BUYBOX_MISSING, 14 başka önizleme engeli olmayan kayıt vardı. 01.13.19 kontrolünde dokuz TY işlemi A2 altında SUCCESS ve makbuzlu, ikisi tarihsel UNKNOWN. Bu kontrol ekonomik sürümün canlı sonucu değildir. 350, 17 ve 26 ürün grupları ayrı izlenir.

Saat 00.37 TSİ kesitiyle 1.938 aktif ürün, 1.490 hesaplanabilir. Ekonomik aday ile 356 taban altı, 26 negatif katkı. 24 Aralık'taki sabit gruplar 345/350 ve 17/17. Bunlar yerel hesaplamadır. Uygulama ve sonraki gerçek ilan doğrulaması ayrı izlenir. Kanıt dizini evidence/erp30-next-release/economy-floor/portable. A2 gözlemi sürerken canlı yazım yapılmadı. Recovery, taban istisnası, V3 ve tek seferlik desi yetki dışı.

## Tarihsel durum — 24 Aralık 2026 03.27 TSİ

A2 SUCCESS, 045/46, pending 0. Gate 215,876 saniye kapalı kaldı. Açılış sonrası 14 TY ve 3 HB doğal iş başarılı. 572 yeni TY makbuzu, 556 doğrulama, 16 bekleyen. HB fiyat gönderimi gözlenmedi. Yeni UNKNOWN, makbuz açığı veya audit borcu gözlenmedi. %0 genel ve günlük yüzde ayarları aynı. Yalnız onaylı ayar listesi ve preview-v2 değişti. Yedek tekrarlanmadı.

Canlı ve yerel model ayrı. 02.56.58 TSİ kesitinde 1.939 aktif ürün, 1.493 tam ekonomi. Mevcut 9 taban altı, yeni yerel ekonomiyle 350. Negatif katkı 1→17. Öncelik desteksiz normal kargo ve HB KDV hesabının kontrollü yayın kararıdır. Recovery, V3 ve tek seferlik desi canlıda açılmadı. Kalıcı kanıt dizini evidence/erp30-next-release/a2-live/portable. Karar kaydı 7259c4c. Finance DEFERRED BY USER. Sonraki sürümler başlatılmadı.

## Tarihsel durum — 24 Aralık 2026 01.56 TSİ

Kalıcılık ve kapsam kararı a967682. Güncel yerel kanıt dizini evidence/erp30-next-release/adaptive-train/portable. GitHub ve preview-v2 fbf4245, 045/46. Gate açık ve ticket 0. Kullanıcı ayarları değiştirilmedi. 76 tarihsel UNKNOWN, 64 aktif AUTO ve 32 açık işlem engeli. Eşit hedef tek başına veto oluşturmaz. Yeni bağımsız karar için gerçek sahiplik ve güncel ekonomik kontroller gerekir. Altı HB ürünü için yeniden hesaplanan tabanlar aynı SKU güncel net oranına dayanır.

HB son 24 saatte 124 işte 0, gerçek 48 saatte 249 işte 9 deneme. Son aktif AUTO kesitinde 516 koru, 96 engellenen hareket. Genel dispatch arızası kanıtlanmadı. A ve A2 yerelde aynı çıktıyla 100 satırlı Buybox zincirinde 105 → 6 SQL, Products sayfasında 1.296 → 50 son aksiyon araması. Son iki Gratis doğrulaması tamam, ilgili 37/37 TY SUCCESS. NULL ve daha ucuz Kart doğal örnekleri beklemede. 10216716 ve 10216718 ayrıdır.

Önerilen ilk aday 5274d096e6e300695da3062e57d5b9effd62265e, mevcut kapalı ekonomik modlarla. Sadece performans ve limit için 03c85db6adf1b09c6c2621d78acbc0a6c9a7ab23. R3B tekil kıyas, B bağımsız recovery, R3C ve D canlı aktivasyon yetkisi yok. Canlı desi değişmedi. Yeni tek seferlik manifest 5faa99eaaa4492bf59da8fa41fa07da6bd14ec1a46a8fcd0f9f8f517f2869b71. R6 kabulünden sonra 3.1 öncesi salt okunur UI ve Cost Code incelemesi, Excel kararları ve snapshot koruması korunur.

## Tarihsel durum — 24 Aralık 2026 00.40 TSİ

Canlı sürüm ve ayarlarda değişiklik yapılmadı. TSİ 23.52–00.38 değerlendirmesinde Buybox 105 SQL, beş istekte 5,07–5,79 sn. Products iki SQL ile 0,51–22,57 sn. Tek sebep saptanmadı. İlk dört TY istisnasının üçü SUCCESS, biri bağlı geri dönüşü doğrulanmış REVERTED. Önceki desi ve UNKNOWN envanteri karşılaştırma amacıyla aşağıda tutuldu. Güncel rapor ve yerel commit manifesti economic-final/portable dizinindedir.

24 Aralık Gratis 00.32.20–00.35.57 TSİ, 137 sayfa ve 0 eksik. 73 fiziksel kodda avantajlı teklif görüldü. Veri eksiği olan iki bağlantıda UNKNOWN korunuyor. 91b90c5 desi analizi orta güveni yüksek olarak kaydetmez. Tek seferlik 11 kod önerisi aktif edilmedi. Kayıtların canlı değişimi, SHADOW için gereken yeni yayın ve V3 onaysızdır. Önceki 737bd60, 983a5e7 ve ddf9293 belgeleri korunur.

## Tarihsel durum — 23 Aralık 2026

Birleşik şemasız yayın ve ilk doğal operasyon kabulü tamamlandı. 045/46, pending 0. Gate 168,04 saniye kapalı kaldı. 22.30 TSİ kesitinde açık, sıfır ticket. TY 9/9, HB 2/2 başarılı. TY 302 makbuz, HB yeni fiyat gönderimi gözlenmedi. Yeni UNKNOWN veya audit açığı yok. Genel ve günlük limit %0. CASH, SHADOW, ENFORCE ve Floor Recovery kapalı.

Trendyol Harras Uç Yaprak Çay 500 g × 4, 8695632365478, #54910 için manuel işlem önerisi geri çekildi. Bu ürün genel otomatik toparlama için kabul örneği. İki gözlem önceki POST sonucunu ispatlamaz. 75 eski kayıt ve yalnız bu envantere eklenen #2271581 korundu. Fiziksel birim desi önerisi b7c16d4 lokal, 7 kod ve 15 reçete için kontrollü uygulama kararı bekler. Yeni yerel çalışmalar canlı SHA dışında.

Aşağıdaki eski kesitler tarihsel kanıttır. Güncel ticari hükümler için [Master Rules](docs/MASTER_RULES.md) ve yukarıdaki tablo geçerlidir.

## Tarihsel durum — 21 Aralık 2026

R3A/R4D 24 saatlik doğal kabul tamamlandı. R4B ve şemasız paket canlı
kabul edildi. Genel tek işlem ve günlük düşüş sınırları %0. Rutin HB
dış yükleme teyidi kaldırıldı. Otomatik kapasite, makbuz ve kuyruk
kontrolleri sürüyor. Tedarikçi satın alınabilir adet, sepet, bölge,
stok ve kesin kampanya bitişi geçerli fiyatın kullanımına ön koşul değil.

Gratis 045 exact `4d9c284f1bafedc3f4119a8515d29b1db8653f75`
preview-v2'de yayında, ledger 045/46 ve pending 0. Gate 156,899 sn sonra
açıldı. Audit `6146200` ile NULL kimlik yazımı ve 10216718 için
doğrulanmış Platinum+ teklif kaydı etkin. 1.200 TL normal ve 600 TL
üyelik teklifi selector API'de ayrı. 01:50 TSİ okumada aktivasyon
sonrası doğal Gratis sync ve NULL fiyat satırı henüz oluşmadı. Bu
nedenle R5A **LIVE PARTIAL**. Finance PARTIAL, File Market, Products
ve salt okunur Recovery smoke geçti.

İlk doğal kabul TY 2 başarılı iş ve 68 başarılı item,
HB 1 başarılı iş. Yeni açıklanamayan UNKNOWN,
makbuz açığı ve audit borcu sıfır, 75 tarihsel kayıt korundu. CASH ve
Floor OFF, boş pilot. Production ayrı. Forward recovery `a9b87a7e6629861997fd49870040ef26c066266c`
045 ile uyumlu olarak hazır.

İlk sonraki aksiyon 22 Aralık 00:30 TSİ doğal Gratis sync sonrasında
NULL kimlik selector, doğrulanmış üyelik maliyeti ve mevcut mapping varsa
reçete/minimum fiyat yansımasını salt okunur kontrol etmek. Ardından mevcut
ERP 3.0 kapsamı sırasıyla R3B/C ekonomik kanıt ve ayrı aktivasyon,
R4C gerçek recovery, Harras P0,
Rossmann izinli erişim, Repricer V3 final optimizasyonu ve R6 performans,
Railway maliyeti, yedek ve final kabul. Bu çalışma alanları ayrı açık.

## Tarihsel 045 sonrası çalışma durumu — 21 Aralık 2026

Gate açık ve TY/HB 1/10 dakika. 045 sonrası salt okunur örneklemde yeni
makbuzsuz gönderim veya audit borcu gözlenmedi. 75 tarihsel UNKNOWN korundu.
İlk 045 sonrası Gratis senkronu henüz gelmedi. Lokal katalog adayı
`67676fd412ce0106f075f98820bd63b44fe38d39` normal sync üzerinden açık
Gold & Platinum ve Gratis Kart fiyatlarını SKU başına kural girmeden
değerlendirir. Mamonde 10216718 için görülen 1.200/600 TL fiyatın
canlı mapping etkisi gözlenmedi.

Daycare için File reçetesi 2 × 154 TL doğrulandı. 668,99 TL satışta %17
authenticated oranı var. Güncel KDV, matrah ve kampanya finansmanı
kanıtlanana kadar SHADOW ve ENFORCE kapalı. Normal kargo tarifesi geçerli.

Harras P0, 8695632365478. Güncel Trendyol 1.071,53 TL. ERP −84,11 TL
model katkısı ve 1.231,43 TL taban gösteriyor. Bağlı File birim fiyatı
225 TL son olarak 30 Kasım’da gözlendi. 1.231,45 TL panel önerisi ancak
güncel 225 TL doğrulanırsa geçerlidir. Sonraki ticari karar ayrı manuel
koruma onayıdır. #54910 UNKNOWN ve SKU bariyeri korunuyor.

R6 için mevcut Railway CPU/RAM, SQL, storage ve ağ kanıtı korunuyor.
Bu turda yeni kaynak, canlı mutasyon veya yeni gider ölçümü yok.
İzinli Rossmann erişimi, Repricer V3, yedekleme ve final kabul açık.

## Tarihsel kapanış öncelik kararı — 21 Aralık 2026

Finance **DEFERRED BY USER**. Canlı ekran, orderID kohortu ve mevcut ekonomik
veri korunur. Lokal Finance adayı `1ee605c96bf83fa2a2ce47cef41bfdfa1a2987fb`
saklanır. Bir sonraki yayın ve ERP 3.0 final kabul kapsamına girmez. Yeni
geliştirme veya fatura-sipariş mutabakatı ancak yeni açık kullanıcı isteğiyle.

P0 minimum toparlama. 1.891 aktif AUTO SKU içinde 10 taban altı ürün.
Sekiz SKU'da ekonomik öneriye rağmen exact açık aksiyon engeli, bir SKU'da
Buybox ve bir SKU'da maliyet eksiği. Harras #54910 makbuzsuz SENDING,
yeni aksiyonu generation aşamasında engelliyor. 75 tarihsel UNKNOWN
korundu. Lokal UI ve API tanı düzeltmesi `31f0c8d`. Harras ürün maliyeti
kullanıcı teyidiyle 4 × 225 TL. TEX beş kayıtta p75 3 ve azami 4 desi.
1.256,60 TL 3 desi tabanı, 1.266,25 TL 4 desi tabanı. Ayrı panel
koruması için 1.266,27 TL önerisi. Fiyat, desi veya stok değişmedi.

Şemasız exact aday `fbf4245fd62baa74bc99314584dcc2328cb1d20f`.
P0 ekran tanısı, Gratis katalog üyelik fiyatları, operatör kontrollü
makbuz audit onarımı ve HB OFF ekonomik hazırlığı. Backend ve gerçek
PG 276/276, frontend 67/67, recovery PG 1/1, lint/build/diff PASS.
045 ve Railway yapısı aynı. Forward recovery `a9b87a7` korunur.
22 Aralık 00:30 TSİ doğal Gratis kabulü bekliyor. Canlı yayın ayrı onay.

HB Daycare Envanter paneli 668,99 TL satış, %17 KDV hariç ve 113,73 TL
net tutar. Mevcut fiyatta ekonomik kıyas hazır. R3B canlı aktivasyon
ayrı onay ve taze exact kapsam, R3C hedef fiyat komisyon kademesi
bekliyor. Etkinleştirme OFF.

Kargo raporunda 401 aktif SKU için karşılaştırılabilir doğrudan tek adet
ölçümü ve 27 dolaylı aday var. HepsiJET faturalanmış desi kapsamı eksik.
Rossmann yetkili fiyat feed'i, V3 güncel executor/ownership entegrasyonu
ve R6 zaman serili maliyet/restore kanıtı açık.

## Tarihsel yayın kayıtları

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
İlk doğal kabul geçti. TY 2/2, HB 1/1, 137 TY başarılı item ve 109 doğrulama.
Makbuz açığı, audit borcu ve yeni UNKNOWN yok. İlk kesitte canlı HB POST
veya R4B own-price drift örneği çıkmadı. 75 tarihsel kayıt korunuyor.

### Gratis 045 — yeni canonical üzerinde lokal adaylar

- 045 release `4d9c284f1bafedc3f4119a8515d29b1db8653f75`.
  Gerçek PostgreSQL içeren backend 189/189, frontend 105/105.
- 045 forward recovery `a9b87a7e6629861997fd49870040ef26c066266c`.
  Gerçek PostgreSQL içeren backend 190/190, frontend 105/105.
- İki adayda lint/build/diff geçti. Şema farkı yalnız 045 up/down.
  Aynı migration dosyaları. Forward recovery mevcut NULL kimlikleri
  korur. Yeni NULL yazımı ve üyelik fiyatı seçimi kapalı, geçerli normal
  fiyat kullanımı korunur. AGENTS ve kalıcı HB dış yükleme kuralı iki
  adayda da mevcut. Ayrı 045 canlı migration/aktivasyon onayı bekleniyor.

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
4. Finance **DEFERRED BY USER**. Canlı orderID iyileştirmesi ve altyapı korunur. ERP 3.0 kabul kapısı değildir.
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
limiti politikası; Trendyol fiyat salınımı;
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

## R6 canlı kabulünden sonra ve ERP 3.1 öncesi · salt okunur denetim

Yalnız plan. Kullanılmayan ve mükerrer sekme, bozuk düğme, arama ve filtre, UI/API/DB ayar uyumu, hız ve gereksiz API çağrıları incelenecek. Manuel maliyete karşı canlı teklif, kırık supplier bağlantıları, eksik/eski maliyet ve güncel satış fiyatları, tekrarlanan kod, yanlış ürün, ad, gramaj, miktar, mapping, bilinçli emsale doğrudan alternatif, kullanılmayan kayıt, aynı üründe maliyet farkı ve üyelik teklifleri değerlendirilecek. Mion entegrasyonu henüz yok, ayrı sınıflandırılacak.

Excel karar kitabı her satırda değişmez benzersiz öneri kimliği, ürün ve fiziksel kod, pazar, tam barkod ve SKU, mevcut mapping ve değer, önerilen mapping/değer, supplier ürün bağlantısı, gerekçe ve kanıt, güven, bağlı SKU, ekonomik etki, karar, kullanıcı notu ve alternatif değer/bağlantı içerir. Karar varsayılanı boş. Seçenekler ONAYLA, REDDET, MEVCUT HALİYLE KALSIN, TEKRAR İNCELE, MANUEL DÜZELTECEĞİM. Denetimde işlem yapılmaz. Geri gönderilen kitaptan yalnız açık onaylı satırlar ayrı uygulama talimatı ve güncel kayıt karşılaştırmasıyla işlenebilir. Değişmiş satırların üzerine yazılmaz.

R6 sonrası 3.1 öncesi incelemede Gratis Mamonde 10216716 ve TY 8809925134522 için 90 ml / 100 ml ayrımını kaydet. 10216718 ile birleştirme.

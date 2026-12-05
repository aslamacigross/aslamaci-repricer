# HB schema & SHADOW readiness — FAZ 2D.31A

19 Kasım 2026. Bu belge geliştirme/aktivasyon prosedürüdür; canlı uygulama
veya fiyat onayı değildir. Finansal fatura araştırması 2D.27'den devralınır.
Güncel ana strateji `IMPLEMENTATION_STATUS.md` içindedir.

## Şema adayı ve runner

`044_hb_cash_economy.up.sql` yalnız `products.hb_cash_economics JSONB NULL`
ekler. DEFAULT, indeks, backfill, status, fiyat, stok, policy, mapping, maliyet
veya aktivasyon değişikliği yoktur. DRAFT dosyası aynen korunur. Otomatik DOWN
dosyası verilmez: geçmiş ekonomik kanıtın silinmesi rollback yöntemi değildir.

Runner yalnız `.up.sql` dosyalarını tam dosya adına göre sıralar; ledger anahtarı
tam sürüm adıdır, kesintisiz sayısal sıra aranmaz. Kaynakta 001–042 toplam42;
bu adayla43 aktif migration olur. Canlı ledger'ın44 kaydı içinde tarihsel
`033_hepsiburada_listing_identifiers` ve `034_repricer_campaign_adjustments`
ayrıca bulunur. Bunlar farklı tam isimlerdir; silinmez/yeniden uygulanmaz.
Mevcut canlı042/44 üzerine yalnız044 uygulanınca beklenen ledger45 kayıttır.

043 recovery taslağı aktif değildir ve değiştirilmez. 044 numarası mevcut
envanterde cash için tek adaydır. Gelecekte043 aktif edilirse runner onu pending
olduğu için044'ten sonra da uygulayabilir; sıra numarası geçmiş uygulama sırası
garantisi değildir. Recovery ayrı semantic/migration review ister.

Runner her dosyada BEGIN → SQL → ledger INSERT → COMMIT yapar; hata ROLLBACK
olur. `SET LOCAL lock_timeout='5s'`, `statement_timeout='30s'` yalnız bu transaction
içindir. Kolon ekleme veriyi yeniden yazmayı gerektirmez, fakat ACCESS EXCLUSIVE
kilit ister. Uzun bir SELECT/transaction dahi engelleyebilir. Gerçek PG testinde
iki ayrı bağlantıyla kilit engeli55P03, ledger/şema rollback ve başarılı yeniden
çalıştırma sınanır. `IF NOT EXISTS` tekrar uygulamayı kolaylaştırır; farklı tipte
önceden var olan sütunun doğru olduğunu kanıtlamaz. Yayın öncesi tip/null/default
kontrolü zorunludur.

Canlı tablo boyutu/uzun transaction ve kilit kuyruğu bu fazda yeniden ölçülmedi;
yayın anında salt okunur `pg_total_relation_size`, `pg_stat_activity`, `pg_locks`
envanteri gerekir. Büyük tabloyu metadata-only işlemi diye risksiz ilan etmeyin.
Runner global migration ownership/advisory lock sağlamaz. Aynı anda iki startup
migrator çalıştırmayın: ADD IF NOT EXISTS ledger unique yarışını çözmez.

## Ayrı onaylı şema yayını için GO / NO-GO

1. Exact SHA, source manifest, temiz worktree, aktif dosya envanteri ve canlı
   ledger yeniden kontrol edilir.043 aktif değil; beklenmeyen migration varsa STOP.
2. Geri yüklenebilir PostgreSQL backup/snapshot ve restore prosedürü doğrulanır.
   Sadece backup alındı demek restore kanıtı değildir.
3. Release/push/deploy **ve canlı migration** için açık onay alınır. Bu aday
   deploy edildiğinde startup runner044'ü otomatik uygular; OFF modu migration'ı
   engellemez. Şema onayı olmadan deploy edilmez.
4. Tek migration aktörü ve eski/yeni worker geçiş sırası belirlenir. Mevcut
   geçici yalnız fiyat-job kısıtlama prosedürü ayrı operasyon onayı ister;
   verification/sipariş/stok/supplier korunur. Kesin drain/fencing garantisi yoktur.
5. Kilit/statement timeout olursa transaction rollback kanıtı incelenir; kör
   retry, timeout kaldırma veya eski migrationları yeniden uygulama yapılmaz.
6. Başarılı işlemden sonra ledger044 tek kayıt, canlı toplam45, sütun JSONB,
   nullable/defaultNULL, eski satırlardaNULL ve öncesi/sonrası fiyat/mapping/policy
   sentinel karşılaştırması doğrulanır. CASH OFF/boş kapsam korunur.

Eski canonical binary'nin repository sorguları yeni nullable sütunla uyumludur;
bu şema uyumluluğu eski worker'ın ENFORCE ekonomik sözleşmesini uyguladığını
göstermez. Karışık sürüm aktivasyonu desteklenmez. Başarısızlıkta kolon/kanıt
korunarak OFF ve ileri düzeltme tercih edilir; otomatik downgrade/price rollback
yoktur. Eski binary'ye dönüş ayrı onay ve pending receipt incelemesi ister.
Mevcut `migrate down` eski DOWN dosyalarını işletebilir; bu operasyonel runbook'ta
kullanılmaz,044 için geri alma sağlamaz.

## SHADOW sözleşmesi

Varsayılanlar değişmedi: CASH OFF, CASH_ALLOWLIST=[], CASH_CONTRACT=null,
worker protocol boş; identity/floor flag'leri false, pilot listesi[].
SHADOW yalnız exact merchant/SKU kapsamı ve yeterli kanıtla karşılaştırma üretir.
Legacy scalar min/profit ve normal repricer'ın mevcut izinleri değişmez.
**SHADOW normal HB repricer'ı durdurmaz.** Yeni fiyat yetkisi vermez; eski normal
yetkiler altında işlem yine mümkün olabilir. Bu nedenle SHADOW'u fiyat gönderimi
olmayan genel bakım modu olarak kullanmayın.

Cache/comparison ayrı alanlarda ham oran, net/KDV/brüt komisyon, legacy ve cash
katkı/minimum, hedef kargo, ekonomik version, revision, fingerprint, checkedAt,
expiresAt ve kanıtları taşır. Eksik kanıt blockers/UNKNOWN olur; sıfır değildir.
`pricingAuthorized=false` tek başına yetki kapısı değildir: current scope/mode,
action snapshot version/revision/fingerprint ve normal safety birlikte kontrol edilir.

SHADOW snapshot'ı ENFORCE'a çevrilemez: mode/policy revision değişince yeni preview
gerekir. ENFORCE'da5dk matrah,24saat gider veya diğer kanıt süresi dolarsa POST
öncesi fail-closed; sessiz legacy fallback yoktur. UNKNOWN ENFORCE cache min/profit
alanlarınıNULL/data incomplete olarak tutar. Eski applied ENFORCE cache ile OFF,
kapsam dışı veya SHADOW'a dönülürken açık cost refresh/normalizasyon gerekir.
Gönderilmiş AWAITING_RESULT receipt doğrulaması mode kapansa da devam eder.

## Pilot kanıt durumu ve ekonomik örnek

İlk **inceleme adayı** HARRASCEYLON2 / HBCV0000H9KXKJ: küçük teorik fiyat farkı,
aynı fiziksel üründen iki adet içeren reçetesi ve incelemede açık aksiyon olmaması.
Henüz onaylı exact tuple veya uygun pilot değildir.

19 Kasım erken saatli READ-ONLY DB gözlemleri (anlık provider fiyatı değildir):

| merchantSku / hbSku | DB fiyatı | Fiziksel maliyet | Legacy katkı | +KDV senaryo katkısı |
|---|---:|---:|---:|---:|
| HARRASCEYLON2 / HBCV0000H9KXKJ |729,99|#391×2,450,00|43,50|18,68|
|8695471124202 / ZYULKER0182203|499,00|#348×1,310,00|−8,22|−25,19|
|OBACAYEARLGREYDEMLİKPOSET / HBCV0000GH0UCP|498,99|#8×4,300,00|1,77|−15,20|

Oran depoda%17; net komisyona%20 hizmet KDV'si eklendiği senaryodur. Komisyon
yuvarlama NET_THEN_VAT_2DP ile; diğer giderler DB94,20 kargo/5 ambalaj/13,19 hizmet
varsayımıdır. Tablo gerçekleşmiş zarar veya güncel fiyat önerisi değildir. İlk
adayda bu varsayımlar ve aynı hedef kargo doğrulanırsa50TL katkı için yaklaşık
769,34TL gerekir; eski minimum737,82TL'dir. Destination kargo yeniden çözülmeden
bu değer gönderim hedefi yapılamaz. UNKNOWN diğer giderler sıfır kabul edilmez.

Eksikler: gerçek MerchantID ve authenticated own-listing, taze SKU commission GET,
runtime merchant-scoped sözleşme revizyonu/hash/geçerlilik,5dk no-campaign matrahı,
24saat gider profili ve satın alınabilir supplier fiyatı. #391 File offer555
last_seen mevcut, checked_atNULL; raw limit3, bundle2 birim. Bu, süresiz stok/fiyat
ve satın alma garantisi değildir. #348 ve#8 Bizim tier gözlemleri de aktivasyon
anında yeniden doğrulanır. Mağaza alias/kargo carisi kimlik kanıtı değildir.

Bu eksiklerle **SHADOW pilot BLOCKED, exact pilot tuple belirlenmedi, ENFORCE
BLOCKED**. Kanıtı tamamlamak için flag/contract doldurulmadı. Üç adayda açık
aksiyon bulunmaması tek başına uygunluk değildir.

## Ayrı onaylı aktivasyon sırası

1. Onaylı şema yayını tamamlanır, çalışan bütün scheduler/executor/sync worker'lar
   aynı SHA'da doğrulanır. Protocol beyanı gerçek process/fencing kanıtı sayılmaz.
2. Tek exact MerchantID+merchantSku+hbSku ve güncel listing/rate/recipe/supplier,
   kampanya matrahı/gider/tarife kanıtı toplanır. Herhangi UNKNOWN'da NO-GO.
3. Ayrı onayla tek-SKU SHADOW: legacy/cash karşılaştırması, expiration, version,
   fingerprint ve gider farkı incelenir. Legacy repricer izni bağımsız sürer.
4. Ayrı ENFORCE onayı: o an doğrulanmış tek hedef/fiyat üst sınırı, maksimumTL/%
   değişim,50TL veya daha sıkı hedef katkı ve süreli gözlem penceresi yazılır.
   Mevcut kanıt yokken keyfi ticari üst sınır/fiyat onayı üretilmez.
5. Onaylanan hedefte kargo yeniden hesaplanır; taze evidence ve yeni preview,
   approval/executor/receipt aynı ekonomik sürümü taşır. Provider sonucu/own listing
   doğrulanmadanSUCCESS kabul edilmez. Tek başarı sürekli otomasyon kanıtı değildir.
6. STOP: identity/rate/base/expense/source uyuşmazlığı, eski worker, stale proof,
   kâr tabanı ihlali, yeni makbuzsuzSENDING/audit debt, tekrarlı/belirsiz provider
   sonucu. Yeni dispatch yetkisinin kaldırılması ayrı onaylı scope/mode kontrolüyle
   yapılır; gönderilmiş doğrulama sürer. Eski hedef replay/terminalize edilmez.
   OFF'a dönüş sonrası scalar cache normalizasyonu ayrıca doğrulanır.

Floor Recovery bu pilota otomatik katılmaz. BUYBOX_MISSING istisnası ayrıca kendi
flag/exact scope/diğer güvenlik koşullarını gerektirir.271/10 tarihsel risk sayıları
bulk repricing listesi değildir; doğrulanan zarar riski için ayrı tek-SKU ticari
koruma onayı gerekir. Harras TY#54910 ayrı P0'dır.

## FAZ 2D.31C — sürdürülebilir katalog tasarımı (uygulama değil)

1. Authenticated merchant/SKU commission GET: exact tuple, kaynak endpoint/ham
   yanıt hash'i, effective rate zamanı, observedAt, expiry ve uyuşmazlık durumu.
   Provider VAT boolean üretmez; sözleşme/KDV kanıtı ayrı version/hash/geçerliliktir.
2. Matrah/kampanya kaynağı keşfi: gerçek izinli provider/panel sözleşmesiyle
   hangi indirim kime ait ve hangi matraha komisyon uygulandığı belirlenir.
   Mevcut readCommission/readListing bu alanları tek başına sağlamaz. Kampanya
   kredisi bilinmiyorsa fiyat tabanından indirilmez. Listeleme fiyatının matrah
   üst sınırı ve tüm zorunlu gider sınırı belgelenirse konservatif hesap mümkün;
   matrah/ek giderin kendisi bilinmiyorsa UNKNOWN kalır. TTL uzatmak kanıt değildir.
3. Gider profili: tarife/desi/ambalaj/hizmet/zorunlu diğer kalemlerin source ve
   effective tarihlerine bağlı exact SKU türetilmiş profil. Manuel sonsuz süreli
   varsayım yerine izinli otomatik yenileme; erişilemeyen kaynağın blocker'ı açık.
4. Rate-limitli GET kuyruğu, tek uçuşlu cache, jitter/backoff ve hata bütçesi.
   Kimlik/source kapsamı farklı veriler ortak cache anahtarına alınmaz. Son taze
   kanıt saklanır ama expiry sonrası fiyat yetkisi vermez.
5. Supplier/canonical recipe, rate, politika, sözleşme, kampanya, gider/tarife
   değişiminde revision invalidation. Snapshot fingerprint bu girdilerin canonical
   versiyonunu içerir. İstek sürerken değişim eski sonucun yazılmasını engeller.
6. DB transaction içinde revision compare-and-set + atomic scalar/JSON cache;
   hesap iş kuyruğu ile dispatch iş kuyruğu ayrıdır. Bütün katalog değerlemesi
   bütün kataloğa fiyat izni değildir. Yeniden fiyatlandırma kendi scope/onay,
   cooldown/idempotency/own-listing ve current evidence kapılarından geçer.
7. UNKNOWN coverage, expiry/source erişim, negatif/target-altı katkı, cache drift,
   receipt/audit debt alarmları; proven/partial/unknown açık ayrılır. Finansal
   gerçekleşmiş komisyon tutarına ikinci KDV eklenmez.

Sonraki dar paket önce kanıt edinim/persistence/invalidation ve yalnız hesaplama
coverage'ı olmalıdır. En çok3 sınırı bu fazda kaldırılmaz; katalogya yetki veren
tasarım ayrıca test/onay ister. API'de bulunmayan kampanya/matrah verisi için
provider erişimi gerçek bağımlılıktır; manuel5dk kanıtla yüzlerce SKU otomasyonu
tamamlandı denemez.

## Paralel işler

Recovery/container/action repository, UNKNOWN terminal/ownership sözleşmesi
bu pakete katılmadı. Gelecekte ayrı integration branch ve lifecycle regresyonu
gerekir. File Market ve Gratis güncel canonical'den bağımsız başlayabilir;
HB ölçeklendirmesi bekletmez. Bu şema branch'i ile runtime ortak dosyalarında
metin değişikliği yoktur; aktif migration/global roadmap envanteri her merge'de
yeniden kontrol edilir. Drain/fencing ve dış POST–DB atomikliği halen açık borçtur.

# R3A — Hepsiburada ekonomik kanıtı

R3A mevcut HB nakit katkı modelini ve 044 JSONB sütununu kullanır. İç servis
yalnız açıkça çağrıldığında çalışır. Startup, scheduler, repricer, API rotaları
ve worker'lar bu servisi kendiliğinden çağırmaz. R3A bir fiyat yetkisi üretmez.
CASH OFF, boş pilot kapsamı ve Floor Recovery OFF bu fazın canlı durumudur.

## Toplama ve doğrulama

- Girdi HEPSIBURADA, merchant ID, merchant SKU ve HB SKU'dan oluşan exact kimliktir.
  Merchant, mevcut connector kimliğiyle eşleşir. Bir tur en fazla üç SKU toplar.
  İlan ve komisyon için mevcut authenticated GET yolları kullanılır. Aynı
  doğrulanmış istek tek uçuşta birleştirilir. Çağrılar en az 350 ms aralıklı,
  0–100 ms jitter'lıdır. Başarılı okuma cache'i süreç başına 12 anahtarla ve
  60 saniyeyle sınırlıdır. 429'da okuma cache'i boşalır ve provider
  Retry-After bilgisiyle merchant cooldown uygulanır. Bu kontrol R4A upload
  rezervasyonlarından bağımsızdır.
- İlan ve authenticated komisyon ERP snapshot'ıyla karşılaştırılır. Orijinal
  komisyon oranı korunur. Vergi dahil/hariç semantiği ve yuvarlama mevcut
  sürümlü nakit komisyon sözleşmesinden gelir. İndirimli komisyon koşulu
  ayrı kanıt gerektirir. Sözleşme veya provider kanıtı eksik ya da çelişkili
  olduğunda ilgili alan UNKNOWN, STALE veya CONFLICT kalır.
- Kampanya için exact SKU, geçerlilik, revizyon ve finansmanı doğrulayan
  belge izi gerekir. İlan fiyatı; müşterinin ödediği fiyat, HB payı ve
  satıcı payının toplamına kuruş seviyesinde eşit olmalıdır. HB'nin finanse
  ettiği pay satıcı gelirinde kalır. Satıcı payı yalnız bir kez gelirden
  düşer. Provider `pricings` destekleyici sinyaldir. Paylaşımı veya matrahı
  tek başına kanıtlamaz. Belirsiz saat dilimi ve çelişen kampanya kanıtı
  hesabı kapatır.
- Reçete ve maliyet, yürürlükteki doğrulama yolu üzerinden okunur. Bağlantılı
  teklif ve fiyat tazeliği korunur. Satın alınabilir miktar, geçerli ve
  aynı teklif/fiyat kapsamındaki ayrı doğrulanmış kanıttan gelir. Sipariş
  üst sınırı veya AVAILABLE etiketi tek başına miktar güvencesi değildir.
- Kargo, desi, tarife, paketleme, hizmet, doğrulanmış diğer gider ve minimum
  katkı ayrı izlenir. Mevcut katkı ve senaryo minimumu farklı alanlardır.
  Minimumda hedef fiyatın gerçek kargo baremi kullanılır. Satıcı payının
  hedef fiyata nasıl taşınacağı bilinmiyorsa gözlenen nakit katkı
  hesaplanabilir, minimum UNKNOWN kalır. Finance hesap yolu bu modelden
  komisyon veya destek eklemez.

## Cache sözleşmesi

`collect(scopes)` varsayılan olarak yalnız okur. Testlerde veya ayrıca
yetkilendirilmiş bir kullanımda `persist: true`, mevcut JSONB içindeki
`r3aEvidence` anahtarını yazar. CASH alanları ve fiyat scalar'ları korunur.
Her profilde kimlik, kaynak, gözlem ve bitiş zamanı, policy revision, giriş
fingerprint'i ve profil fingerprint'i bulunur. Kanıtlara göre en erken
expiry uygulanır. Liste/komisyon/matrah penceresi en çok beş dakika,
incelenen gider ve tedarik kanıtı en çok 24 saattir.

GET'ler sırasında DB işlemi veya satır kilidi tutulmaz. Cache yazımından
önce ekonomik bağımlılıklar tekrar okunur. Satır kilidi, JSONB CAS ve
serialization çakışması kontrolü eşzamanlı yazıcının profilini korur.
`read(scope)` güncel kimliği, kaynak fingerprint'ini, revizyonu, kayıt
bütünlüğünü ve expiry'yi yeniden kontrol eder. Geçersiz profilin karşılaştırması
bastırılır. Toplama kaydı ve readback hiçbir zaman dispatch yetkisi üretmez.

## Pilot ve R3B geçişi

7 Aralık 2026 00:04 TSİ civarında exact üç SKU için ilan GET ve ERP SELECT
yapıldı. İlanlar eşleşti. Üç authenticated komisyon isteği
`HB_FLOOR_COMMISSION_UNVERIFIED` döndürdü. ERP %17, provider tarafından
doğrulanmış güncel oran olarak kullanılmadı. Üç ilanda da `pricings` boştu.
Bu gözlem, kampanya panelinin kapsamı ile matrahı doğrulamaz.

| Pilot | HB SKU | GET ilanı | ERP reçete maliyeti | Eksik kanıt |
| --- | --- | ---: | ---: | --- |
| HARRASCEYLON2 | HBCV0000H9KXKJ | 729,99 TL | 450 TL, 2 adet | Authenticated komisyon, SKU kampanya/matrah ve güncel gider profili, alınabilir tedarik teklifi |
| 8695471124202 | ZYULKER0182203 | 499 TL | 310 TL, 1 adet | Authenticated komisyon, kampanya/matrah, güncel gider ve bölge/adet bazlı tedarik |
| OBACAYEARLGREYDEMLİKPOSET | HBCV0000GH0UCP | 498,99 TL | 300 TL, 4 adet | Authenticated komisyon, kampanya/matrah, güncel gider ve bölge/adet bazlı tedarik |

Üç SKU'da ilgili sorguda açık fiyat aksiyonu yoktu. ERP 94,20 TL kargo,
5 TL ambalaj, 13,19 TL hizmet ve 50 TL hedef kaydetmişti. Bunlar
24 saatlik gider onayının yerine geçmez. Eski Harras senaryosundaki
729,99 TL, 73 TL HB desteği, %17 net komisyon, 148,92 TL brüt komisyon
ve 43,50 TL → 18,68 TL katkı farkı regresyon fixture'ıdır.

R3B için bir SKU'da exact kimliği, tarihli KDV sözleşmesini, güncel
authenticated komisyonu, kampanya finansmanı ve matrahı, alınabilir miktarı
ve giderleri tamamla. Sağlayıcıdan elde edilemeyen alanı exact tarihli ve
kaynaklı belgeyle doğrula. Yayın adayı ve gate/receipt mutabakatı kabul
edildikten sonra ayrı kullanıcı onayıyla tek SKU SHADOW çalıştırılabilir.
CASH legacy fiyatlandırması SHADOW sırasında aynı kalır ve R3A profili
dispatch için kullanılmaz. SHADOW kabulü güncel ve UNKNOWN kapsamının
raporlanmasını, eski/yeni farkın ve kargo bareminin açıklanmasını ve expiry
sonrası karşılaştırmanın kapanmasını gerektirir. ENFORCE ayrı faz ve onaydır.

Katalog ölçeği için mevcut authenticated GET'leri ve onaylı SKU bazlı
kanıt kaynaklarını artımlı yenile. Çok worker'lı yenileme için ortak bütçe
ve ownership kullan, kapsam/yaş dağılımını ölç, komisyon ve maliyet değişiminde
yenilemeyi önceliklendir. Kampanya veya satın alınabilir miktar için güvenilir
kaynak yoksa kapsama oranında UNKNOWN göster.

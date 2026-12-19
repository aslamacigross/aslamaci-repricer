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

## Canlı komisyon yanıtı

18 Aralık 2026 02:41–02:45 TSİ kontrolünde
`GET /commissions/merchantid/{merchantId}?skuList={hbSku}` çağrısı mevcut
Basic Auth ve entegratör User-Agent ile HTTP 200 döndürdü. Merchant ID
satıcı hesabını, `merchantSku` satıcı stok kimliğini ve
`hepsiburadaSku` HB listing kimliğini bağlar. Gerçek `commissions`
satırında `rate: 17`, ilanla eşleşen `price` ve `pricings: []` vardı.
Sıkı parser `rate` alanını okumadığı için ERP'nin 409
`HB_FLOOR_COMMISSION_UNVERIFIED` hatası oluşuyordu.

Düzeltilmiş parser altı exact SKU'da mevcut fiyatındaki %17 oranı okudu.
Yanıtta komisyon KDV alanı yoktu. `pricings: []` yalnız bu GET'lerde
pricing satırı dönmediğini gösterir. Panel kampanyası, indirim finansmanı,
matrah, avantajlı oran veya fiyat kademelerinin kapsamı bu gözlemle
doğrulanmaz. Aynı SKU için fiyat değişirse R3A güncel ilan ile teklif
fiyatını eşleştirir. Farklı hedef fiyatta geçerli oran bilinmiyorsa
minimum UNKNOWN kalır. Sabit oranla hesaplanan değer bu durumda yalnız
senaryodur. Eski Harras 43,50 → 18,68 TL örneği tarihsel regresyon
fixture'ı olarak korunur.
[HB listeleme ve komisyon kılavuzu](https://developers.hepsiburada.com/tr/companies/hepsiburada?category=baslangic&op=Listing+Bilgilerini+Sorgulama&product=listeleme&version=v1&view=endpoint)

## Pilot ve R3B geçişi

Üç önceki SKU ve üç alternatif için authenticated ilan/komisyon ile ERP
maliyet ve aksiyon kayıtları okundu. Bergamot SKU stok 0 ve satılamaz.
Daycare Tropikal x2 öne çıkan adaydır. Aktif ilanı, exact eşleşmesi, tek
reçetesi ve taze tedarik fiyatı vardır. Kontrolde açık fiyat aksiyonu 0.
File Market'in 3 adet sipariş üst sınırı, bölgeye teslim edilebilir 2
adet stoğu doğrulamaz.

Aşağıdaki nakit hesapları %20 komisyon KDV'sinin ilan fiyatı matrahına
eklenmesini, satıcı payı ile başka gider bulunmamasını ve %17 oranının
hedef fiyatta değişmemesini varsayar. Mevcut tarife ve hedef fiyatın kargo
baremi hesaplandı. Tutarlar TL'dir.

| Merchant SKU / HB SKU | İlan / stok | Eski → senaryo katkı | Eski → senaryo minimum | Hedef kargo |
| --- | ---: | ---: | ---: | ---: |
| HARRASCEYLON2 / HBCV0000H9KXKJ | 771,55 / 1996 | 50,00 → 23,77 | 771,55 → 804,51 | 94,20 |
| 8695471124202 / ZYULKER0182203 | 499,00 / 0 | −8,22 → −25,19 | 569,14 → 593,46 | 94,20 |
| OBACAYEARLGREYDEMLİKPOSET / HBCV0000GH0UCP | 498,99 / 20000 | 1,77 → −15,20 | 557,10 → 580,89 | 94,20 |
| TYBV9OL6JHWP3NPW75 / HBCV000064ILCO | 668,99 / 20000 | 124,87 → 102,12 | 578,78 → 603,51 | 94,20 |
| TYBU1CCWM847BYOQ14 / HBCV00009CEP83 | 398,99 / 19996 | 76,57 → 63,00 | 366,98 → 382,65 | 86,40 |
| TYBZYD61EOYRYN1O97 / HBCV0000CB7D7N | 649,05 / 20000 | 108,32 → 86,25 | 578,78 → 603,51 | 94,20 |

Daycare Tropikal'de ERP Buybox fiyat referansı 535,19 TL ile her iki
minimumun altında. Bu referans hedef olarak önerilmez. Harras'ta koşullu
taban 804,51 TL'ye yükseliyor ve güncel ilan bu tabanın altında kalıyor.
Gerçek karar için yeni hedefte komisyon, finansman ve geçerli kargo
baremi yeniden doğrulanmalıdır.

**R3B NO-GO.** Daycare Tropikal için mağazaya ait yürürlükteki
komisyon/KDV ve matrah belgesi ile SKU'nun kampanya hariç durumu veya
kampanya fiyatı, finansmanı, tarih ve avantajlı oran kademelerini gösteren
panel raporu gerekir. Aynı SKU için teslimat bölgesinde 2 adedin
satın alınabilirliği ve güncel gider profili de doğrulanmalıdır.
Belgeler doğrulanırsa ayrı kullanıcı onayıyla tek SKU SHADOW
karşılaştırması açılabilir. R3A ve SHADOW yeni fiyat gönderim yetkisi vermez.
CASH legacy fiyatlandırmasının çalışma durumu ayrı izlenir.

## Katalog ölçeğinde kanıt toplama

1. Authenticated listing taramasını mevcut merchant kapsamıyla sürdür.
   Komisyon GET'lerini en fazla 50 HB SKU ile grupla. Satırları exact
   merchant SKU/HB SKU, gözlenen fiyat ve zamana bağla. Fiyat, kampanya,
   kategori veya sözleşme değişiminde ilgili kanıtı yenile. Belgelenen
   limit altında ortak merchant bütçesi, cooldown ve jitter kullan.
2. İş Ortağım panelindeki şirket ve kategori tarife/sözleşmesi ile
   avantajlı komisyon, kampanya kapsamı ve finansman belgelerini sürümle.
   Erişim varsa sağlayıcının resmî Excel/CSV dışa aktarımını kullan.
   Toplu doğrulanabilir dosyada merchant, exact SKU veya doğrulanmış
   kategori, geçerlilik, fiyat sınırları ve finansör alanları bulunmalı.
   Eksik veya çakışan satır UNKNOWN kalır. Bu kontrolde panel login
   ekranına yönlendirdi ve mağazaya özel dışa aktarma doğrulanamadı.
3. Hesap hareketi, komisyon faturası ve sipariş satırı
   settlement mutabakatında kullanılabilir. Geçmiş işlemin gerçek kesintisi,
   hedef fiyatın gelecekteki tarifesinin kanıtı sayılmaz. Tedarik teklifi,
   bölge ve satın alınabilir miktar ile ayrı eşleşir.

[HB tarife ve satıcı bilgileri](https://www.hepsiburada.com/nasil-online-satis-yapilir)
[HB sipariş ve kesinti alanları](https://developers.hepsiburada.com/tr/companies/hepsiburada?category=baslangic&guide=siparis-entegrasyonu-onemli-bilgiler&product=siparis-olusturma-entegrasyonu&version=v1.0&view=guide)


## Tedarikçi fiyatı ve alım riski

R3B ekonomik profili, taze ve doğrulanmış exact reçete fiyatını kullanır.
Bölgesel teslimat, stok ve satın alınabilir adet bilgisi risk olarak kaydedilir.
Eksikliği veya düşük adet gözlemi ekonomik hesabı engellemez. Fiyat
uyuşmazlığı, eski fiyat, belirsiz reçete, komisyon/KDV, matrah ve gider
kapıları korunur. Profil salt okunur fiyat yetkisi üretmez. Floor Recovery
ve pazaryeri stok/gönderim korumaları kendi mevcut kurallarını uygular.

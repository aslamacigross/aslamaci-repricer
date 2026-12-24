# Aşlamacı ERP Kalıcı Proje Kuralları

## 25 Aralık 2026 · Kargo, fiyat güvenliği ve yetki düzeltmesi

Kullanıcı, önceki iki pazarda desteğin kapatılması kararını Trendyol için geri aldı. İki gün terminli mağazanın yurt içi uygun çıkışlarında taşıyıcıya özgü Tablo 2 geçerlidir. TEX, en çok 10 desi ve 200 TL altında 88,00 TL, 200–349,99 TL arasında 94,49 TL KDV dahil. 350 TL ve üzeri, 10 desi üzeri ve kapsam dışı paketlerde taşıyıcının normal tarifesi kullanılır. İlk aralığın pilot şartı yok. İkinci aralığı altı gerçekleşmiş kesinti destekliyor. Tablo 1 varsayılan olamaz. Geçmiş paket, sepet ve iade giderleri katalog hesabıyla değiştirilmez.

HB desteği kapalı. 28 Şubat 2027'ye kadarki ücretsiz HepsiJET avantajını fiyatlandırmaya katma. Normal taşıyıcı desi gideri KDV dahil kullanılır. Doğru SKU'nun güncel net komisyonuna %20 KDV bir kez eklenir. Brüt gider yeniden vergilendirilmez. Hedef fiyat kademesi, olası kupon, yeni pilot veya SKU faturası şartı yok. HB desteği satıcı gelirini düşürmez. TY komisyon semantiğini koru.

Her öneri, onay ve gönderim kendi fiyatının tarifesini ve güncel katkı hedefini sağlamalı. İlk güvenli fiyatın üstünde güvensiz aralık bulunabilir. Taban toparlaması aşağı yönlü hareket üretmez. Maliyet, komisyon, tarife, reçete, hedef veya ilan değişirse eski onayı taşıma. MANUAL, kullanıcı hedefleri, sıfır limitlerin anlamı, dispatch sahipliği, makbuz ve UNKNOWN güvenlikleri korunur.

84f78ea70c4270c9d2073e83fd622c7187732a0a için yayın yetkisi geri çekildi. 02.45 ve 02.54 TSİ yalnız A2 salt okunur kabul içindir. Yeni açık yetki olmadan uygulama, tarife importu, yedek, gate, push veya deployment yok. Önceki çelişen notlar tarihsel kayıttır.


Kullanıcının 19 Aralık 2026 tarihli kararı ERP 3.0, 3.1, 3.5, 4.0 ve daha
sonraki geliştirmeler için geçerlidir. Tarihsel kayıtlar korunur. Önceki
kararla uyuşmazlıkta kullanıcının en güncel açık kararı uygulanır ve
gerektiğinde fark kullanıcıya açıklanır.

## Kapsam ve yetki

- Görev başında onaylı kapsamı, mevcut durumu ve tamamlanma kriterini doğrula.
  Tamamlanmış çalışmayı yeniden geliştirme.
- Onaylı işin gerektirdiği teknik kararlar, düzeltmeler, regresyon testleri ve
  güvenlik kontrolleri mevcut yetkiyle yürütülür. Rutin teknik kararlar için
  yeni kullanıcı onayı veya görev gerekmez.
- Yeni ticari özellik, fiyat politikası, operasyonel kısıtlama, tedarik veya
  stok kontrolü, zorunlu kullanıcı iş akışı, entegrasyon, altyapı maliyeti,
  kapsam genişlemesi veya mevcut ticari tercih değişikliği açık onay gerektirir.
- Kapsam dışı öneride özelliği, faydasını, maliyet ve riskini, mevcut işle
  ilişkisini kısaca belirt. Onay verilene kadar öneriyi kod, migration,
  canlı ayar, zorunlu test veya kabul kriteri yapma. Öneri onaylı teslimatı
  durdurmaz ve kendiliğinden yol haritasına girmez.
- Raporda açık engelin dayanağını belirt. Geçerli dayanaklar onaylı kullanıcı
  gereksinimi, gerçek teknik bağımlılık, doğrulanmış platform kısıtlaması veya
  mevcut güvenlik gereksinimidir. Ajan tercihinden doğan engeli yetkili
  kapsamda kaynağında düzelt. Veri bütünlüğü ve ticari güvenliği koru.

## Tedarikçi fiyatı ve ekonomik kullanım

- Tüm tedarikçilerde güncel fiyatı oku, exact ürün kimliğini ve mapping'i koru.
  Kullanıcının yararlanabildiği doğrulanmış kampanyalı, üyelik, özel ve
  miktara bağlı teklifleri maliyete aktar. Normal fiyat ile teklif fiyatını
  ayrı sakla. Doğrulanmış Gratis Platinum+ üyeliğini hesap düzeyinde uygula.
- Tedarik ve satın alma kullanıcıya aittir. Bölgesel teslimat, fiziksel stok,
  satın alınabilir adet, sepet doğrulaması veya kesin bitiş tarihi, geçerli
  güncel fiyatın maliyete alınması için kanıt şartı değildir. Bu bilgiler
  varsa saklanır ve risk olarak gösterilebilir. Bilinen üyelik/kanal kapsamı
  veya fiyatın kendisine bağlı çoklu alım koşulu teklif seçiminde korunur.
- Kullanıcı tedarikçi fiyatı değişiminden sonraki başarılı senkronizasyona
  kadar oluşabilecek ticari riski kabul eder. Fiyat değişimini normal
  senkronizasyonda algıla. Etkilenen reçeteleri ve minimum fiyatı güncelle.
  AUTO ürünlerde mevcut repricer güvenliğiyle yeniden değerlendir.
  MANUAL politikasını koru.
- Okuma hatası, yanlış kimlik, bozuk, geçmiş veya geçersiz fiyat ve veri
  bütünlüğü sorunları mevcut korumalara tabidir. UNKNOWN fiyatı sıfıra
  dönüştürme. Pazaryeri stok, minimum katkı ve fiyat, komisyon, KDV, matrah,
  gider ve fiyat gönderim güvenliklerini koru.
- Gratis, HB R3B ve Harras hesaplamasında güncel fiyat ve doğru reçeteyi
  kullan. Tedarik riskini ayrı bildir. HepsiJET muafiyetinden ERP fiyat
  indirimi veya kupon üretme. Kullanıcı avantajı pazaryerinde yönetir.
  R3B modeli normal kargo tarifesini kullanır.

## Hepsiburada dış yüklemeleri

Kullanıcı aksini bildirmedikçe ERP dışındaki Hepsiburada fiyat, stok ve
envanter yüklemelerinde bekleyen veya devam eden işlem olmadığı kabul
edilir. Bu teyit her yayın veya bakım öncesinde tekrar istenmez. Durum
değişirse kullanıcı bildirir. Otomatik kapasite, makbuz, kuyruk ve aktif
işlem kontrolleri sürer. Yalnızca bu varsayımla çelişen somut bulgu
kullanıcıya iletilir.

## Sürüm ve kayıt

- Onaylı exact SHA ve canlı yetki sınırını koru. Yeni düzeltmeleri ayrı
  lokal adaylarda hazırla. Canlı mutasyon, migration ve deployment yalnız
  açık kullanıcı yetkisi içinde yapılır.
- Mevcut [yayın kuralları](../DEPLOYMENT.md), [runbook](../RUNBOOK.md),
  [repricer güvenliği](../REPRICER_RULES.md) ve [release train](../IMPLEMENTATION_STATUS.md)
  geçerlidir. Preview-v2 ve Production ayrıdır. Güncel checkpoint esas alınır.
- Dokümantasyon commit'ini onaylı exact release'in dışında tut. Sonraki
  yetkili canonical entegrasyonda bu commit'i koru. Yeni görev ve worktree
  için kök AGENTS.md referansını taşı.
- Ticari karar kaydı kullanıcı onayını, önceki ve yeni politikayı, etkilenen
  modülleri ve exact commit'i içerir. Raporda tamamlanan onaylı işleri,
  gerçek engelleri, varsa kapsam dışı önerileri, gereken kullanıcı kararlarını
  ve canlı işlemleri ayrı belirt.

### Karar kaydı — 19 Aralık 2026

Kullanıcı, geçerli fiyatın maliyete alınması için ek satın alma kanıtlarını
kaldırdı. Önceki ERP 3.0 politika kaydı `6025d2a`, fiziki adet ve
teslimat koşullarını ekonomik kullanım kapısında tutuyordu. Yeni karar
bu gereksinimlerin maliyet engeli olarak uygulandığı kapsamın yerine geçer.
Etkilenen alanlar supplier adapter/sync, Gratis teklif seçimi, mapping ve
reçete maliyeti, CostEngine, R3B kanıtı ve Harras ekonomik raporudur.
Bu belgenin eklendiği ayrı dokümantasyon commit'i kararın Git kaydıdır.
Ayrı uygulama commit'i ve yayın durumu çalışma checkpoint'inde tutulur.

### Karar kaydı — 22 Aralık 2026, ekonomik güvenlik ve kapsam

- Kullanıcı ürün raporlarında tek başına marka yerine mevcut tam adı,
  gramaj/hacmi, paket adedini, pazaryerini, tam barkod/SKU ve fiziksel
  cost_code bilgisini birlikte ister. Eksik özelliği tahmin etme. Aynı
  isim veya marka, kimlik ya da eşleme kanıtı değildir.
- Operasyonel gelir, satın alma maliyeti, kargo, hizmet, ambalaj, komisyon,
  diğer giderler, minimum fiyat ve katkı aynı KDV dahil nakit temele
  getirilir. Kaynak ve pazaryeri bazında KDV niteliğini doğrula. Brüt
  kaleme tekrar KDV ekleme. Net komisyonun geçerli KDV'sini bir kez ekle.
  Oran, matrah, net, KDV ve brütü ayrı göster. SKU ve pazaryeri kapsamı dışına
  genelleme. Bu mağazanın HB tarifesinde fiyat kademesi yok. HB semantiğini TY'ye taşıma. Eski
  net-only hesap, CASH OFF karşılaştırma referansıdır. Bu karar canlı
  aktivasyon değildir. Finance DEFERRED BY USER kalır.
- Trendyol 8695632365478, Harras Uç Yaprak Çay 500 g × 4, birim 225 TL,
  toplam 900 TL. Önceki manuel fiyat önerisi geri çekildi. Satış fiyatı,
  maliyet, reçete ve #54910 değişmez. Genel güvenli toparlama ve desi
  kuralları için doğal örnektir. Özel istisna ve eski POST tekrarı yoktur.
- Desi kalibrasyonu fiziksel cost_code biriminde, kesir korunarak yapılır.
  Reçete toplamını merkezde yuvarla. Taşıyıcı, ambalaj, sabit bileşenler,
  karma reçeteler ve her bağlı pazaryerinin etkisini birlikte değerlendir.
  Marketplace toplam override, alış maliyeti, kimlik, miktar, mapping veya
  tedarikçi bağı desi gerekçesiyle değişmez. Canlı liste ayrı onay gerektirir.
- Railway maliyeti ikincil önceliktir. Önceki 30–45 USD/ay araştırması
  hedef veya kapanış kriteri değildir. Hız, veri bütünlüğü, geçmiş,
  işlevler, güvenlik ya da performans pahasına tasarruf yapılmaz.
  Kanıtlı risksiz tasarruf yoksa sistemi koru. RAM/CPU, job ritmi,
  retention, silme, servis veya altyapı değişikliği yetkisi doğmaz.
- Önceki marka kısaltmaları, kanal varsayımları ve maliyet önceliği
  yukarıdaki kullanıcı kararıyla güncellendi. Etkilenen alanlar raporlar,
  CostEngine, repricer, HB kanıtı, R6 ve operasyon runbook'udur. Kararın
  ayrı dokümantasyon commit'i ve canlı kapsamı güncel checkpoint'tedir.

### Karar kaydı — 23 Aralık 2026 · ayar doğruluğu ve ekonomik güvenlik

- Her saklanan UI ayarı API, DB ve etkin çalışma davranışıyla uyuşur. Uygulanmayan seçenek, yanlış birim, görünmez varsayılan ve override bırakılmaz. Geçersiz değer açıklanır veya kayıt engellenir. Ürün bekleme süresi son fiyat değişiminden itibaren cooldown'dır. Pazar değerlendirmesi, Buybox, satıcı fiyat gözlemi ve doğrulama ayrı saatlerdir. Daha kısa geçerli cooldown yasaklanmaz.
- Fiyat hareketinin büyüklüğü veya günlük adedi tek başına genel ticari engel olmayacak. Etkin genel yüzde ve aksiyon adedi ayarlarında açıkça verilen 0 sınırsızdır. Eski 0 adet tüm kararları bloke ediyordu. Saklı pozitif özel ayarları silme. 300 TL dahil yüksek hedefler bilinçli tercihtir. Teknik kapasite, fiyat geçerliliği, minimum, katkı, güncel maliyet ve tarife, merchant, AUTO/MANUAL, fingerprint, gate, tekil sahiplik, receipt, verification ve idempotency aynen korunur.
- Makbuzsuz eski gönderimin sonucu UNKNOWN olarak korunur. Önceki yalnız taban kıyası yerine bütün yönlerde güncel bağımsız ekonomik değerlendirme yerelde hazırlanabilir. Eski hedef, onay veya gönderim yeniden kullanılmaz. Aktif iş, uyuşmazlık, yeni belirsizlik veya eksik kanıt gönderim yetkisi vermez. Canlı recovery yetkisi yok.
- HB API yüzdesi net, komisyon KDV'si %20 bir kez. Brüt kaynak tekrar vergilendirilmez. Tam HB finansmanı satıcı gelirini ve matrahı değiştirmez. Satıcı ve karma katkıda yalnız satıcının payı ikisini azaltır. Zaten düşülmüş fiyatı tekrar düşme. HB kupon kullanımını tahmin etme. Güncel SKU ve kademe oranını koru. TY ayrı. SHADOW kıyasının fiyat yetkisi yoktur. ENFORCE ve Floor Recovery kapalıdır.
- Desi tek seferlik manuel çalışma. Sürekli öğrenme, periyodik işlem veya yeni çalışma yükü ekleme. Beş örnek veya istatistik eşitliği zorunlu değil. Güvenilir fiziksel emsali destek olarak kullan. Düşüşte daha ihtiyatlı ol. 21 Aralık HBCV00009PSD6G 3 ve 10 desi aynı siparişin eşit olmayan iki paketi, standart ölçüm dışı.
- Actisoft Sensitive 3 litre 1500 ml × 2 doğru. Bulut Ay Işığı / Pembe farklı varyant ve bilinçli eş maliyetli emsal. Doğrudan teklif bulunursa incelemeye sun. Harras O.P.A Ceylon 300 g, geçmiş 500 g isimlendirmesinden veri güncelleme çıkarma.
- Etkilenen alanlar Products, ayarlar, repricer, recovery, HB CASH ve desi analizidir. Bu doküman commit'i ve uygulama adayları ayrı manifestte tutulur. Ayar, yayın ve aktivasyon izinlerini birbirine taşıma.

### Karar kaydı — 24 Aralık 2026 · uyarlanabilir repricer ve yayın hazırlığı

- Harras Glutensiz Proteinli Kırmızı Mercimek Makarnası Fusilli 3 × 240 g, HB HBCV0000IOX1QB için eski 30 dk, 3 adet, %15 istisnası kullanıcının kararıyla kaldırılacak. Standart AUTO ile 1 dk, 0 adet (sınırsız), %0. Eski binary üzerinde sıfır adet uygulanmaz. Tüm SKU'larda aradaki özel ayar değişiklikleri ve ekonomik hedefler korunur.
- UNKNOWN ile aynı tutar tek başına veto değildir. Önceki talebi, anahtarı ve insan onayını kullanmadan yeni karar ve gözlem, güncel ekonomi ve gerçek sahiplik kanıtı gereklidir. Tarihsel UNKNOWN saklanır. Yeni yetki verilmeden canlı etkinleştirme yok.
- TY ve HB taban fiyatında kullanılmamış kupon ihtimali maliyet oluşturmaz. Satıcı bu tercihi katkısından karşılar. Kuponu tahmin etme, yönetme veya tabanı artırma. Gerçekleşmiş kupon verileri korunur. Doğrudan ürün indirimi ve net ilan fiyatının etkisi ayrı belirlenir. Tam HB desteği matrah ve satıcı gelirini azaltmaz. API net komisyona %20 KDV yalnız bir kez eklenir. Brüt kaynağı tekrar vergilendirme. Normal kargo tarifesini koru.
- V3 için C yaklaşımı kabul edildi. Geçerli ve sahipliği doğrulanmış kazanma, kayıp ve pazar gözlemi ile güncel kargo ve katkı üzerinden uyarlanabilir keşif ve sıra koruma. Her zaman tabana inme veya sabit adım politikası yok. Ekonomik ve gönderim güvenlikleri korunur.
- Mamonde Gratis 10216716, TY 8809925134522 için 90 ml fiziksel kayıt ve 100 ml ilan uyuşmazlığı R6 sonrasındaki salt okunur denetime aittir. 10216718 farklı kimliktir. Kayıtlar değişmez.
- Bu kararlar limit, repricer, recovery, HB CASH ve proje planını ilgilendirir. Exact uygulama commit'leri adaptive-train teslim manifestindedir. Bu işte canlı yazım, aktivasyon ve yayın izni yoktur.

### 24 Aralık 2026 · Kesin işletme kararları · önceki çelişkili hükümleri geçersiz kılar

Kullanıcının doğruladığı faaliyet, sözleşme, çalışma biçimi ve operasyon bilgilerini somut ve doğrulanabilir karşı bulgu olmadıkça esas al. Olası platform özelliği, teorik risk veya istisna yeni iş kuralı, özellik, zorunlu doğrulama, migration, pilot, aktivasyon şartı, yayın engeli veya kapanış kriteri oluşturmaz. Kapsam dışı öneriler öneri olarak kalır. Aynı kanıtla kapanmış kararı tekrar açma. Gerçek hata, zorunlu veri eksikliği, veri tutarsızlığı veya platform çelişkisini kanıtıyla bildir. Yalnız ilgili işlemi gerektiği kadar sınırla. Bağımsız işleri sürdür. Bütünlük, tam maliyet, taban, katkı, yetki, dispatch sahipliği, mükerrer işlem ve API kapasitesi korunur.

HB bu mağazada fiyata bağlı komisyon kademesi kullanmıyor. Doğru SKU'nun güncel geçerli API oranı net olup mevcut ve hedef tüm fiyatlarda geçerlidir. Oran değişince normal senkronizasyon yeni oranı getirir. Matrah × net oran üzerinden net komisyon ve net komisyon üzerinden %20 KDV bir kez hesaplanır. Brüt gider tekrar vergilendirilmez. Mevcut para yuvarlamalarını koru. Gerçek eksik veya geçersiz oran fiyat yetkisi vermez. Ek hedef teklifi, kademe kanıtı, her ürün için fatura, ek pilot veya kupon tahmini istenmez. Standart taban ve kâr gerçek ilan fiyatı üzerinden hesaplanır. HB desteği gelir ve matrahı düşürmez. Muhtemel satıcı kuponu kullanıcı fedakârlığıdır. Bilinmeyen kampanya finansmanı standart tabanı UNKNOWN yapmaz. Zaten uygulanmış indirim tekrar düşülmez. Gerçekleşmiş siparişler ayrı korunur.

**Tarihsel karar, TY için yürürlükten kaldırıldı.** TY ve HB kargo barem desteği kapalı. Aynı gün kargo olarak işaretli ürün yok. Her iki pazarda KDV dahil normal taşıyıcı desi fiyatı kullanılır. HepsiJET geçici muafiyeti fiyatlara yansımaz. Yeni uygunluk otomasyonu yok. Bu karar önceki destekli tarife ve komisyon kademesi varsayımlarını CostEngine, taban, preview, repricer, onay, executor, recovery, V3 ve ekonomik göstergelerde kaldırır. Belgeler ve uygulama ayrı commitlerde kayıtlıdır. A2 exact kapsamına ekonomik kod eklenmez. Finance DEFERRED BY USER.


### 24 Aralık 2026 • Uygulama kaydı

- 7259c4c ile belgelenen işletme kararları geçerlidir. Önceki kampanya, hedef fiyat, üyelik veya tedarik isteğine dair tarihsel notlar ek yayın koşulu değildir.
- 5274d09 A2 canlıda. 1.885 standart AUTO kaydında yalnız günlük adet 10.000 → 0. Harras Glutensiz Proteinli Kırmızı Mercimek Makarnası Fusilli 3 × 240 g, HBCV0000IOX1QB için bekleme 30 → 1 dk, günlük adet 3 → 0 ve ürün yüzdesi 15 → 0 uygulandı. Minimum 50 TL. Dört pasif ve beş yeni ürün değiştirilmedi. Pozitif özel tercihler korunur.
- Desteksiz normal kargo f5832f4, HB komisyon 8473a6d, çelişkili komisyon kanıtı koruması dahil birleşik ekonomi 84f78ea ve bağımsız kararlarla birleşim 8f66970 yereldir. Canlı A2'de eski ekonomik hesap sürer. Yerel kodun varlığı etkinleştirme izni vermez.

### 25 Aralık 2026 · Rakip fiyatı olmadan taban koruması

Kullanıcının kararı TY ve HB için geçerlidir. Daha önce rakip Buybox kontrolü tabana toparlamayı da kesiyordu. AUTO ilanının doğru mağazaya ve SKU’ya ait güncel kendi fiyatı doğrulanmışsa, tam maliyet, reçete, gider, komisyon, kargo, minimum katkı ve özel politikalar geçerliyse rakip verisinin yokluğu veya eskiliği yalnız minimum altından güncel minimuma yükselişi engellemez. Hedef, pazaryeri hassasiyetinde yukarı yuvarlanan güvenli minimumdur. Olağan küçük hareket filtresi bu düzeltmeyi kesmez. Taban ve üstünde rakip yoksa fiyat korunur. Rakip olmadan düşüş, rekabet artışı, sıra koruma ve fiyat yoklaması yapılmaz.

Kendi ilanı belirsizse fiyat gönderilmez. Son kontrolde fiyat veya maliyet değiştiğinde eski hedef gönderilmez. Güncel verilerle yeniden değerlendirme gerekir. MANUAL, yetki, fiyat doğrulaması, ekonomik parmak izi, sahiplik, tekilleştirme, kapı, makbuz, açık işlem, denetim ve HB kapasite korumaları sürer. Geçmiş makbuzsuz gönderim UNKNOWN kalır. Yeni bağımsız kararın aynı tutara denk gelmesi tek başına veto veya yetki oluşturmaz. Eski onay, anahtar ve gönderim sahipliği kullanılamaz.

Bu değişiklik karar üretimi, önizleme, onay, zamanlayıcı ve executor için yerel 0db9d2e ile kayıtlıdır. Recovery birleşimi 986ec4c ayrıca korunur. Bu iki sürümün canlı aktivasyonu onaysızdır. Ekonomik sürüm için mevcut yetki yalnız 84f78ea70c4270c9d2073e83fd622c7187732a0a ve gerekli türetilmiş ekonomi alanlarıyla sınırlıdır. %0 genel değişim ve günlük düşüş ile açık 0 adet sınırsızdır. 100, 150, 200, 300 TL ve diğer özel minimum katkılar, MANUAL ve kullanıcıya özel kurallar korunur.

Ek teknik kontrol. Eski bir artışa ait onay, yeni minimum değiştiğinde yeni bir toparlama kararı yerine geçemez. İki pazarda da bağımsız taban adayının son sürümü eb3c8d0, Recovery ile birleşen yerel aday 9b6e6bb. Ekonomi exact sürümüne eklenmediler. Ekonomik geçişte eski aktarılabilir onayları doğal akışta ayır, kapalı kapıda tekrar kontrol et. Eski bir fiyatı veya onayı yeni hedefe taşıma.

### 25 Aralık 2026 · Ekonomi sonrası görev sırası

Kullanıcı eski minimuma göre onaylanmış artışın güncel tabanın altında gönderilmesini kritik fiyat güvenliği sorunu olarak sınıflandırdı. Geçiş kontrolü kalıcı düzeltme değildir. Ekonomik uygulama sonrası öncelik ilk doğal sonuçlar, P0 tekrar riski, sabit 26 negatif katkı örneği ve güncel katalog karşılaştırmasıdır. 11 açık işlem ile rakip verisi olmayan örnek ayrı takip edilir. Sonrasında General Recovery ve bağımsız taban adayı değerlendirilir. Bağımsız hotfix 2413e4f, birleşim a1a5e32. Bu karar yalnız yerel hazırlığı kapsar. Ekonomik 84f78ea dışında canlı yayın veya etkinleştirme yetkisi vermez.

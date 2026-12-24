# Repricer Kuralları

## 25 Aralık 2026 · Kargo, fiyat güvenliği ve yetki düzeltmesi

Kullanıcı, önceki iki pazarda desteğin kapatılması kararını Trendyol için geri aldı. İki gün terminli mağazanın yurt içi uygun çıkışlarında taşıyıcıya özgü Tablo 2 geçerlidir. TEX, en çok 10 desi ve 200 TL altında 88,00 TL, 200–349,99 TL arasında 94,49 TL KDV dahil. 350 TL ve üzeri, 10 desi üzeri ve kapsam dışı paketlerde taşıyıcının normal tarifesi kullanılır. İlk aralığın pilot şartı yok. İkinci aralığı altı gerçekleşmiş kesinti destekliyor. Tablo 1 varsayılan olamaz. Geçmiş paket, sepet ve iade giderleri katalog hesabıyla değiştirilmez.

HB desteği kapalı. 28 Şubat 2027'ye kadarki ücretsiz HepsiJET avantajını fiyatlandırmaya katma. Normal taşıyıcı desi gideri KDV dahil kullanılır. Doğru SKU'nun güncel net komisyonuna %20 KDV bir kez eklenir. Brüt gider yeniden vergilendirilmez. Hedef fiyat kademesi, olası kupon, yeni pilot veya SKU faturası şartı yok. HB desteği satıcı gelirini düşürmez. TY komisyon semantiğini koru.

Her öneri, onay ve gönderim kendi fiyatının tarifesini ve güncel katkı hedefini sağlamalı. İlk güvenli fiyatın üstünde güvensiz aralık bulunabilir. Taban toparlaması aşağı yönlü hareket üretmez. Maliyet, komisyon, tarife, reçete, hedef veya ilan değişirse eski onayı taşıma. MANUAL, kullanıcı hedefleri, sıfır limitlerin anlamı, dispatch sahipliği, makbuz ve UNKNOWN güvenlikleri korunur.

84f78ea70c4270c9d2073e83fd622c7187732a0a için yayın yetkisi geri çekildi. 02.45 ve 02.54 TSİ yalnız A2 salt okunur kabul içindir. Yeni açık yetki olmadan uygulama, tarife importu, yedek, gate, push veya deployment yok. Önceki çelişen notlar tarihsel kayıttır.


## Fiyat Yönü

- Önerilen fiyat mevcut fiyattan düşükse `FIYAT_DUSUR`.
- Önerilen fiyat yüksekse `FIYAT_ARTIR`.
- Ürün minimum fiyat altındaysa `MIN_FIYATA_TOPARLA`.
- Eşitse `KORU`.

Aksiyon etiketi matematiksel yönle merkezi domain fonksiyonunda üretilir.

## Hedef Sıra ve Kâr Optimizasyonu

- Ekonomik olarak mümkünse 1. sıra hedeflenir.
- Birinci sıra minimum fiyatın altındaysa 2., o da mümkün değilse 3. sıra denenir.
- Üst sıra güvenli değilse mevcut sırada, bilinen bir sonraki fiyatın kırma tutarı kadar altında mümkün olan en yüksek fiyat seçilir.
- `Kâr Koru` stratejisi mevcut sıradan yukarı çıkmayı denemez.
- `global_unlimited_increase=true` iken artışta sabit/yüzdesel tavan uygulanmaz; hedef bilinen bir sonraki sıra fiyatının kırma tutarı kadar altıdır. Düşüş tek işlem ve günlük yüzde sınırıyla kademelenir.
- Tek işlem için `max_single_change_pct` kullanılır. Eski `max_daily_change_pct` alanı tek başına günlük ret üretmez. Ayrı bir günlük artış yüzdesi etkin değildir.
- Canlıda iki genel yüzde 0. Canlı A2 ile açık 0 adet de sınırsızdır. Pozitif özel tercihler korunur. Eski sunucuda adet 0 tüm gönderimleri engelleyebildiği için yeni davranış doğrulanmadan ayar taşınmaz.
- Ürün bekleme dakikası doğrulanan son fiyat değişikliğinden sonra beklemedir. Pazar değerlendirme işi, Buybox, kendi ilan fiyatı, son GET ve gönderim doğrulaması bağımsızdır. Kullanıcıya etkin ayarı ve kaynağını göster.
- Tarihsel belirsizlikte yeni bağımsız kararın yerel hesabı geçmiş gönderimi doğrulamaz. Tekil sahiplik, taze maliyet ve minimum, insan onayı, gate, makbuz ve kapasite kuralları sürer. Canlı recovery izni yoktur.
- Günlük otomatik düşüş için ayrı alan `global_max_daily_decrease_pct` kullanılır. %0 günlük yüzdesel sınırı kapatır. Pozitif değer kullanıcının sınırıdır. Tek işlem sınırı ve minimum fiyat/kâr korumaları ayrı uygulanır. Günlük düşüş değeri canlıda %0. Yeni değişiklikler ayrıca yetkilendirilir.
- Karar, hedef sıra ve sınırı uygulayan kural aksiyon kaydına yazılır.

## Minimum Fiyat

Tarihsel 24 Aralık kararı. TY için 25 Aralık Tablo 2 kararı önceliklidir. Aşağıdaki eski desteksiz model yürürlükte değildir.

- TY ve HB için sepet tutarına bağlı kargo desteği kapalıdır. Mevcut taşıyıcının merkezi reçeteyle hesaplanan desi tarifesini KDV dahil bir kez kullan. HepsiJET muafiyeti yok. Fiyat değişince desi tarifesi bareme dönmez.
- Taban, ürün maliyeti, normal kargo, ambalaj, hizmet, komisyon ve hedef katkıyı karşılamalıdır. TY kendi komisyon sözleşmesinde kalır.
- HB için güncel SKU net oranını mevcut ve aday fiyatlarda kullan. Net komisyonu kuruşa yuvarla. Net tutarın %20 KDV'sini bir kez ekle. Brüt tutarı tekrar vergilendirme. Tabanı kuruş düzeyinde kontrol et.
- Gerçek ilan fiyatından muhtemel kupon veya HB tarafından sağlanan indirim düşme. Uygulanmış indirimleri çift sayma. Standart minimum için varsayımsal finansman veya hedef fiyat kademesi koşulu yok. Eksik gerçek maliyet ve geçersiz oran blokları korunur.

## Tedarikçi maliyeti ve kampanyalar

Güncel ticari karar için [Kalıcı Proje Kuralları](docs/MASTER_RULES.md)
belgesini uygula. Kaynakta görülen bölgesel teslimat, stok, satın alınabilir
adet veya kampanya bitişi bilgisi maliyet kanıtı için ek zorunluluk oluşturmaz.
Ürün kimliği, geçerli fiyat, teklif uygunluğu ve mevcut gönderim güvenliği
korunur.

## Otomatik Aksiyon Safety Gate

Her karar ve aksiyon bir `marketplace` taşır. Ürün, buybox, günlük limit, öğrenme ve fiyat doğrulama kayıtları aynı pazaryerinden değilse işlem yapılmaz. Hepsiburada canlı katalog/buybox/fiyat kimlikleri doğrulanana kadar bu pazaryerinde önizleme ve aksiyon üretme `MARKETPLACE_CREDENTIALS_MISSING` ile kilitlidir; Hepsiburada aksiyonu Trendyol fiyat servisine gönderilemez.

- Global repricer açık
- Global dry-run kapalı
- Ürün auto update açık
- Ürün aktif, satışta, stoklu ve kilitsiz
- Kara listede değil
- Maliyet verisi tam ve komisyon mevcut
- Minimum fiyat pozitif
- Öneri minimum fiyatın altında ve maksimum fiyatın üstünde değil
- Rekabete dayalı kararlar için Buybox verisi mevcut ve güncel olmalı.
- 25 Aralık kararı, TY ve HB için yalnız AUTO minimuma toparlamayı ayırır. Rakip verisi eksik veya eski olsa bile geçerli kendi ilan fiyatı güncel tabanın altındaysa ve ekonomi tamsa yalnız güncel minimuma yükselt. Küçük TL hareket filtresi bu adımı engellemez. Minimum ve üzerinde koru. Rakip gerektiren işlemleri, MANUAL ve özel kullanıcı kurallarını değiştirme.
- Son GET, kimlik, fiyat, maliyet, komisyon, tarife, reçete veya sahiplik tutarsızsa eski hedefi gönderme. Güncel kararı yeniden üret. Ticket, makbuz, açık işlem, HB kapasitesi ve güvenlik kontrolü sürer. Güncel minimum değişince eski artış onayını yeni bir toparlama gibi kullanma. Yerel eb3c8d0 ve birleşik 9b6e6bb, ekonomik 84f78ea yayınından ayrıdır.
- Cooldown dolmuş
- Günlük aksiyon ve değişim limiti aşılmamış
- Aksiyon değişimi anlamlı ve sınır içinde
- Zarar eden üründe otomatik düşüş yok
- Beklenen kâr negatif ve marj minimumun altında değil
- Başka açık aksiyon yok
- Aksiyondaki eski fiyat güncel DB fiyatıyla aynı
- Trendyol Product V2 ile okunan güncel fiyat aksiyondaki eski fiyatla aynı
- Aksiyon süresi dolmamış

Safety gate uygulama anında yeniden çalışır. Preview sonucu fiyat gönderme yetkisi değildir.

Manuel ve geri alma aksiyonları insan onayı nedeniyle `auto_update`, global repricer ve learning-pause kapılarını kullanmaz. Dry-run, aktif/stok, maliyet, minimum/maksimum fiyat, buybox güncelliği, kâr/marj, günlük limit, cooldown ve açık aksiyon kontrollerinin tamamı yine zorunludur.

Bekleyen aksiyonun fiyatı panelde değiştirilebilir. Düzenleme minimum fiyatın altına veya mevcut fiyatla aynı değere izin vermez; beklenen kâr/marjı yeniden hesaplar, kaynağı `MANUAL_EDIT` olarak audit kaydına yazar ve aksiyonu onaylar. Trendyol'a gönderim yine ayrı “Uygula” adımı ve tüm safety kontrolleri sonrasında mümkündür.

## Geri Alma

- Yalnızca sonucu doğrulanmış `SUCCESS` aksiyon geri alınabilir.
- Güncel ürün fiyatı asıl aksiyonun uygulanan fiyatıyla eşleşmelidir.
- Eski fiyata yeni `ROLLBACK` aksiyonu oluşturulur; doğrudan gönderim yapılmaz.
- Ters aksiyon ayrıca onaylanır ve uygulama anında safety gate yeniden çalışır.
- Batch item başarılı ve pazardaki fiyat doğrulandıktan sonra asıl kayıt `REVERTED` olur ve iki kayıt birbirine bağlanır.

## Öğrenme

- Sonuçlar 5, 15 ve 60 dakikada ölçülür.
- Önce batch item sonucu ve Trendyol'da görülen gerçek satış fiyatı doğrulanır; yalnızca batch ID almak başarı sayılmaz.
- Sonuç yazılmadan önce yalnızca ilgili barkodların buybox verisi yeniden çekilir; yenileme başarısızsa eski veriyle sonuç yazılmaz.
- Öğrenme aynı aksiyonu üç kez saymamak için 60. dakika sonucunda güncellenir.
- Başarılı en küçük fiyat kırma tercih edilir.
- Başarısız düşüşlerde adım en az 5 TL veya fiyatın yüzde 0,5'i kadar artırılır.
- Öğrenilen değer ürün min/max undercut sınırını aşmaz.
- Beş ardışık başarısızlıkta öğrenme duraklatılır.
- Başarısız fiyat artışlarında ürünün öğrenilmiş maksimum artışı azaltılır.
- Başarı hedeflenen sıraya göre ölçülür; ikinci veya üçüncü sıra hedefi de geçerli sonuçtur.
- Öğrenme hiçbir zaman minimum fiyat safety gate'ini geçersiz kılamaz.

## Production Varsayılanı

- `global_dry_run = true`
- `global_repricer_enabled = false`
- `global_max_daily_decrease_pct = 5`
- `global_unlimited_increase = true`
- Ürün `auto_update = false` varsayılanı

Bu üç anahtar migration tarafından kendiliğinden canlı moda çevrilmez.

Dry-run kapatma veya global repricer açma API seviyesinde `CANLI_FIYAT_MODUNU_AC` onayı gerektirir; panel bunu ayrı bir risk penceresiyle toplar.

### 25 Aralık 2026 · Eski minimuma bağlı onay, kritik fiyat güvenliği

Onay anı ile gönderim hazırlığı arasında minimum değişebilir. Kendi fiyatının yeni tabanın altında kalması, daha önce kabul edilmiş bir artışı kendiliğinden yeni bir toparlama adımı yapmaz. Etkin taban ürün minimumu ve özel SKU minimumunun büyüğüdür. Kilitli işlemin amacı ve dayandığı taban güncel kararla uyuşmalıdır. Son GET sırasında değişimi ayrıca mevcut ekonomik parmak izi kontrol eder. Daha önce gönderilmemiş eski kararı yeni fiyata çevirmek veya eski onayı taşımak yerine güncel bağımsız değerlendirme gerekir. Geçmiş makbuzsuz gönderime dokunulmaz.

Yerel uygulama 2413e4f. 9b6e6bb ile uyumlu birleşim a1a5e32. İkisi de ekonomik 84f78ea yayınının dışındadır. MANUAL kararı, artış adımı, özel hedefler ve gönderilmiş işlemler korunur.

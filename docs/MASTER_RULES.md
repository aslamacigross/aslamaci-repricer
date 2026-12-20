# Aşlamacı ERP Kalıcı Proje Kuralları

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

# Fiyat gönderimi ve yayın geçişi

TY ve HB otomatik scheduler, manuel job-run, HTTP repricer run-auto ve
HTTP action apply aynı iki
executor üzerinden fiyat gönderir. Üretim container'ındaki TY ve HB fiyat
transport'ları tek kullanımlık executor yetkisi ister. HB SIT test rotaları
kendi mevcut SIT kontrolüne bağlıdır. Sipariş, stok, supplier ve gönderilmiş
fiyatların doğrulaması fiyat gönderim kapısından geçmez.

Gate, mevcut `system_settings` tablosundaki `price_dispatch_gate_v1` kaydını
işlem başında kilitler. Apply yetkisi kontrol edilirken aynı işlemde worker ve
aksiyon kimliği taşıyan bir kayıt yazılır. Son fiyat kontrolünden sonra, dış
POST aynı satır kilidi altında başlatılır. Yanıt beklenirken kilit tutulmaz.
Kapatma yetkilendirmeden önce
gerçekleşirse POST yapılmaz ve varsa gönderilmemiş claim önceki onayıyla geri
bırakılır. Yetkilendirme önce tamamlanmışsa kapatma bu kaydı bekler. Daha önce commit edilmiş
gönderim kaydı, yetki işlemi yanıtı kaybolsa bile quiescence kararını engeller.
Durable kayıt, dış istek ve receipt veya
güvenli SENDING yazımı bitene kadar kalır.

CLI yalnız yetkili operatör bağlantısıyla kullanılır:

```sh
node scripts/price-dispatch-gate.js status
node scripts/price-dispatch-gate.js close
node scripts/price-dispatch-gate.js open
```

`closed` yeni yetki verilmediğini gösterir. `quiescent` için hem kapalı durum
hem de sıfır gönderim kaydı gerekir. Başarılı provider kabulü ve başarısız
yerel receipt yazımı ayrı inceleme gerektirir. İşlem zorla sonlandırılırsa
durable kayıt otomatik zaman aşımına uğramaz. Kayıttaki worker ve deployment
kimliğiyle process'in kesin kapandığı doğrulandıktan ve ilişkili aksiyonun
korunduğu incelendikten sonra operatör, ayrı onayla şu komutu kullanabilir:

```sh
node scripts/price-dispatch-gate.js retire TICKET OWNER --confirmed-worker-stopped
```

Bu işlem yalnız drain kaydını kaldırır. SENDING/UNKNOWN veya AWAITING_RESULT
aksiyonuna status değişikliği ya da ikinci gönderim yapmaz. Makbuz, audit borcu,
yeni SENDING ve provider sonucu belirsizliği ayrıca kontrol edilir. Tek başına
`quiescent` provider kabulü veya uygulanan fiyat anlamına gelmez.

## İlk yayın — NO-GO

Eski worker merkezi kayda katılmaz. Job disable, yalnız scheduler girişini
kapatır. Mevcut HTTP bakım modu tüm API yazmalarını etkiler ve middleware'i
geçmiş handler'ları saymaz. Fiyat yollarındaki bir anlık sıfır lock, sıfır
SENDING farkı veya tamamlanmış HTTP logları karşılıklı exclusion kanıtı
sağlamaz. Canlı eski worker'ın dış fiyat çağrısına eşlik eden bütün aktif
handler'ları gösterecek ve yeni girişleri durduracak doğrulanmış bir kontrol
bulunamadı.

Ayrı operasyon onayı gerektiren en dar geçiş, eski deployment'ın doğrudan
erişimini de kapsayacak şekilde `POST /api/actions/:id/apply`,
`POST /api/repricer/run-auto` ve fiyat job-run girişlerini
geçici olarak reddeden ve kabul edilmiş istekleri izleyebilen giriş katmanı
ile yalnız iki otomatik fiyat job'ının geçici kısıtlanmasıdır. Bu kontrol
canlıda doğrulanana ve mevcut istekler bittikten sonra makbuz/audit ile
mutabakat sağlanana kadar bootstrap NO-GO. Böyle bir kontrol devreye
alınamıyorsa daha geniş yazma bakım penceresi ve eski process'in kesin
quiescence kanıtı ayrıca tasarlanıp onaylanır. Uygulanmış gibi sayılmaz.

Kayıt henüz oluşturulmamışsa normal çalışma varsayılanı açıktır.
Bootstrap'ta yeni replica başlamadan önce ortak gate kapalı olmalı. Eski
worker önceden izole edilmiş ve boş olmalı. Yeni SHA, health/readiness,
`closed` ve `quiescent` durumu, 042/44 ledger ve eski replica'nın kaldırılması
doğrulandıktan sonra kaydedilen job ayarları geri yüklenir ve gate açılır.
Başlamış doğrulamalar ve tarihsel UNKNOWN kayıtları korunur.

## Gate'e katılan worker'larla sonraki yayın

1. Her replica'nın gate protokolüne katıldığını, aktif SHA'yı ve Railway
   teardown ayarlarını salt okunur doğrula. Başlangıç job ayarları ve
   tarihsel açık aksiyon envanterini kaydet.
2. Gate'i kapat. Otomasyon pause durumunu bildirirken verification çalışır.
   `quiescent` ve sıfır ticket görmeden yayınlama. Yeni belirsizlik, audit
   borcu veya sahipliği kanıtlanamayan kayıt varsa dur. Gözlemlenmiş eski
   UNKNOWN kayıtları SKU blokajlarını korur.
3. Gate kapalıyken exact aday ve sağlık sonuçlarını doğrula. Eski replica
   kalktıktan sonra gerekiyorsa geçici job ayarlarını geri yükle ve gate'i aç.
   Doğal TY/HB çalışma, receipt ve verification sonuçlarını karşılaştır.
4. Başarısızlıkta gate durumunu kapalı tutarak yeniden değerlendir. Eski
   gate'siz binary'ye otomatik dönüş yok.

Yeni process SIGTERM/SIGINT'te kendi kabulünü hemen durdurur. Dış POST ve
yerel makbuz için aktif apply promise'lerini ve HTTP kapanışını bekler.
Platform 60 sn drain, uygulama 50 sn bütçe kullanır. Mevcut canlı source ve
Railway servis override'larında açık drain süresi görülmedi. Railway
belgelerinde varsayılan 0 sn. Yeni 60 sn ayarı yalnız bu adayın kaynak
konfigürasyonuna eklendi. İlk yayında eski worker için hiçbir süre garantisi
vermez. Sonraki ortamda efektif ayar ve PID 1 sinyal teslimi doğrulanmalı.
Süre yetmezse durable ticket, mevcut SENDING ve receipt kanıtı korunur.
Provider kabulü ve yerel DB commit arasında atomik işlem yoktur.

## Sıra ve HB 429 takibi

Gate bootstrap ve canlı doğrulama geçtikten sonra File Market exact kaynak
ayrı entegrasyon paketine alınabilir. Orijinal File Market commit'i
`7001f674eda4dc1172605fa4546b83062e349527` değiştirilmez. Bu commit gate
yayınından sonra tek başına FF-only hedef olamaz. İki dalın ancestry'sini
koruyan ve selector blob'ları aynı kalan ayrı bir exact aday ve onay gerekir.
Tek migrator, HB 044, own-price drift ve recovery ayrı paketlerdir.

HB kapasite çalışmasında merchant bazlı durable pending upload görünümü,
status polling, sağlayıcının kanıtlanmış sınırına göre backpressure,
Retry-After, x-correlation-id ve redakte cevap kaynağı birlikte ele alınır.
Belirsiz POST körlemesine tekrarlanmaz. HTTP 429 sonrası SENDING korunur.
Gözlenen beş başarı artı bir 429, tek başına sabit bir limit seçmek için
yeterli kanıt değildir.

Kaynak: [Railway deployment teardown](https://docs.railway.com/deployments/deployment-teardown)

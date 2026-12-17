# ERP 3.0 yedek ve yayın politikası önerisi

Yayın karar matrisi ve kesintide devam kuralları onaylandı ve ana yayın
belgelerine işlendi. R6 mimarisi, maliyet aralığı ve işletim hedefleri
kontrollü pilotta doğrulanacak adaylardır.
[Yayın kuralları](../DEPLOYMENT.md#risk-bazlı-yedek-kararı)
[Operasyon runbook'u](../RUNBOOK.md#yayın-hazırlığı-ve-kesintide-devam)

## Ölçüm

Railway PostgreSQL servisinin `NETWORK_TX_GB` metriği, her dump'ın snapshot
dakikasından tamamlanma dakikasına kadar 60 saniyelik örnekler üzerinden
toplandı. Bütün pencerelerde örnekler tam. Bu servis metriği yedeğe
etiketlenmiş, faturalanmış public egress kalemi değildir. Komşu pencereler
üretim trafiğinin de ölçülebileceğini gösteriyor. Fatura düzeyinde bu beş
dump'a atfedilmiş ücret doğrulanamadı.

| Yedek | Snapshot TSİ | Dump | Arşiv GB | DB servis TX GB | TX × 0,05 USD |
| --- | --- | ---: | ---: | ---: | ---: |
| R1 | 04.12 03:37:35 | 26:09 | 4,71 | 22,49 | 1,12 USD |
| R2A | 06.12 01:55:56 | 28:44 | 4,77 | 22,79 | 1,14 USD |
| R2B ilk | 06.12 02:44:03 | 29:08 | 4,77 | 22,79 | 1,14 USD |
| R2B final | 06.12 15:59:23 | 18:30 | 4,79 | 22,29 | 1,11 USD |
| R4A | 06.12 16:54:13 | 29:20 | 4,79 | 22,82 | 1,14 USD |
| Toplam | | | | 113,18 | yaklaşık 5,66 USD |

Bunların beşi de önceki doğrulanmış AES-256 manifestleridir. Sıkıştırılmış
arşiv boyutu Mac'te üretilen dosyayı ölçer. Kaynak DB fiziksel boyutu ve
arşiv boyutu, egress faturası hesabında kullanılmadı. Önceki 21 Kasım
provada `pg_restore` 432,9 saniye sürdü. Bu süre tespit, anahtar erişimi,
servis hazırlığı ve bütünlük kabulünü kapsamaz. Bu fazda yeni backup, restore
veya kaynak kullanım deneyi yapılmadı.
[Railway tarifesi](https://docs.railway.com/pricing/plans)
[PostgreSQL 18 pg_dump](https://www.postgresql.org/docs/18/app-pgdump.html)

Railway'de bakılan PG volume için etkin backup schedule görülmedi. Eski
snapshot'lar ve 48,03 GB servis disk ölçümü günlük RPO kanıtı sağlamaz.
Railway native backup alanı, her arşivin benzersiz saklama miktarı üzerinden
volume tarifesiyle ücretlendirilir. 10/30/60 GB aşağıdaki senaryolardır.
Gerçek blok değişim hızı, hacim kotası, workspace faturası ve restore
davranışı etkinleştirme öncesinde ayrıca doğrulanmalıdır.
[Railway volume backup](https://docs.railway.com/volumes/backups)

## Alternatifler

| Seçenek | Tahmini ek aylık maliyet | RPO hedefi | RTO ve bağımlılık |
| --- | --- | --- | --- |
| Mevcut doğrudan AES-256 lokal yöntem, haftalık | 4,84–4,96 USD aktarım | ≤7 gün | Mac, Keychain ve yetkili DB bağlantısı. Bağımsız arşiv. Tam RTO hedefi ≤60 dk, işletim provasıyla ölçülecek |
| Mevcut doğrudan lokal yöntem, günlük | 33,43–34,23 USD aktarım, 30 gün | ≤24 saat | Aynı bağımlılıklar. Günlük iş başarısı, disk/anahtar erişimi ve restore kontrolü gerekir |
| Railway günlük incremental | 1,50 / 4,50 / 9,00 USD, 10/30/60 GB benzersiz alan | ≤24 saat | Railway ve aynı proje/ortam bağımlılığı. PG crash recovery ve izole restore provası geçene kadar RTO ve tutarlılık doğrulanmamış |
| Private runner'da önce sıkıştır, bağımsız arşive aktar, haftalık | 1,09–1,74 USD egress, 5–8 GB/iş varsayımı; compute ve çalışma alanı ayrıca | ≤7 gün | Yetkili private ağ ve runner, AES-256 lokal arşiv, Keychain. Egress ve restore pilotuyla doğrulanmadan devreye alınmaz |
| Kritik işlem öncesi taze bağımsız lokal yedek | İşlem başına yaklaşık 1,11–1,14 USD egress | Backup snapshot'ı; hedef ≤60 dk yaş | Gate ve değişiklik öncesi uyumlu geri dönüş noktası. Tam decode ve SHA256 |
| Şema değişmeyen düşük riskli yayında mevcut doğrulanmış arşiv | Yayın başına 0 USD yeni dump | Arşivin gerçek yaşı, önerilen en çok 24 saat | Arşiv ve rollback bağımlılığı yayına göre kanıtlanır. Mevcut kurala istisna için ayrı onay gerekir |

Öneri günlük Railway incremental ve haftalık bağımsız AES-256 lokal kopyayı
birlikte değerlendirmek. Örnek toplam 6,34–13,96 USD/ay, kritik yayın yedekleri
hariç. Birincil RPO hedefi 24 saat, bağımsız arşiv hedefi 7 gün. Başlangıç
hedefi günlük 6, haftalık 4 ve aylık 3 geri dönüş noktasıdır. Platform
saklama aralıkları, kota ve gerçek benzersiz blok tüketimi doğrulanarak
ayarlar ayrı onaya sunulur. Kritik şema değişikliğinden sonra en az bir
uyumlu bağımsız kopya korunur. İlk restore kabulü ve sonrasında üç ayda bir
ayrı, izole prova önerilir. Şema/araç/anahtar değişikliğinde prova öne çekilir.
Günlük kopya güvenli biçimde restore edilemiyorsa R6 günlük yedek kriteri
açık kalır. Alternatif günlük bağımsız arşiv veya ayrıca onaylanmış PITR'dır.
PITR, WAL aralığı ve geri yükleme sınanarak değerlendirilir. Bucket
depolama tarifesi 0,015 USD/GB-ay, fakat compute, WAL egress ve restore
kaynakları ayrıca ölçülmelidir.
[Railway volume backup](https://docs.railway.com/volumes/backups)
[Railway PostgreSQL PITR](https://docs.railway.com/volumes/point-in-time-recovery)
[Railway bucket billing](https://docs.railway.com/storage-buckets/billing)

## Onaylı yayın karar matrisi

| İşlem | Yedek kararı |
| --- | --- |
| Lokal geliştirme, disposable DB, canlı salt okunur kontrol | Yeni backup gerekmez. |
| Şema değişikliği ve geri döndürülemez yazım bulunmayan yayın | Düşük riskli yayında en çok 24 saatlik doğrulanmış arşiv erişilebilir, rollback şema/işlem/receipt durumu ile uyumlu, pending migration sıfır ve kayıp RPO içindeyse mevcut yedek kullanılabilir. Geri dönüş veya RPO koşulu sağlanmıyorsa NO-GO. |
| Migration, toplu dönüşüm veya silme, geri döndürülemez kritik yazım | Diğer preflight kontrolleri geçtikten sonra taze tutarlı şifreli backup, manifest/ToC/tam decode, geçerli restore yöntemi şart. |
| Güvenli geri dönüş kanıtı eksik veya RPO aşılıyor | Yedek/restore kanıtı tamamlanana kadar NO-GO. Fiyat provider'ında uygulanmış bir işlemi DB restore geri almaz. |

## Kesintide güvenli yayın

R4A gate'i 6 saat 18 dakika 38 saniye kapalı kaldı. Testler, exact SHA
ve patch incelemesi, provider ve migration mutabakatı, gerekli backup ve
onay gate açıkken bitirilir. İlerlemenin mümkün olduğu doğrulanınca
bakım penceresinin kalan süresi, komutlar, operatör erişimi ve kullanım
limiti gözden geçirilir. Uygun süre yoksa gate kapatılmaz.

Gate kapama öncesi ve her durum değişiminde checkpoint'e TSİ zaman,
exact SHA ve deployment, gate/ticket/handler/advisory lock, receipt ve
audit debt, dış upload teyidi, şema ve worker ile onay bitişi yazılır.
Operatör mevcut salt okunur gate durumunu runbook'tan kontrol edebilir.
Kesintide yalnız kalan iş için süreli resume yetkisi alınır. Mevcut gate,
deployment, worker, ledger ve makbuz kanıtı tekrar okunur. Güvenli ise
gate açma ve doğal operasyon kabulü tamamlanır. Sürenin dolması gate'i
otomatik açmaz. Bu öneri cron, watchdog veya yeni ücretli kaynak kurmaz.
[Dispatch gate runbook](price-dispatch-drain.md)

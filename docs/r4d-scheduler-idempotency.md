# R4D — Scheduler Idempotency Fix ve canlı kabul

## Karar yaşam döngüsü

Eski generate akışı, aynı idempotency anahtarında repository'den dönen
tamamlanmış satırı yeni karar listesine ve karar loguna ekliyordu.
Scheduler bu satırı apply'a veriyor, executor durum kontrolü POST'tan önce
`DUPLICATE_APPLY` dönüyordu. Gözlenen canlı örnekte 24 saatte 815 hata ve
382 aksiyon vardı. Örneklenen sekiz aksiyon makbuzlu SUCCESS durumundaydı.

Generate artık yalnız kendi INSERT işleminin kazandığı satırı döndürür.
PostgreSQL unique çakışması yeni satır veya karar logu üretmez.
Scheduler ayrıca generated listesinde PENDING ve APPROVED durumlarını
seçer. Mevcut açık otomatik aksiyonlar kendi sorgusundan alınır. Manuel
aksiyon ve reversal çağrılarının mevcut repository sözleşmesi korunur.
Executor atomik claim ve final kontrolleri sürer.

Mevcut anahtar marketplace, barkod, önceki ve önerilen fiyat, Buybox
fiyatı ve 15 dakikalık geçerlilik dilimiyle aynı kararı bağlar. Mevcut
HB pilot kanıt bileşenleri de korunur. Yeni rastgele değer, geçerlilik
kuralı veya anahtar sürümü eklenmedi. Buybox, güncel fiyat veya
ekonomik koşullar yeni fiyat kararı doğurduğunda güncel preview ve
güvenlik kuralları uygulanır. Süresi dolmuş karar bir sonraki mevcut
dilimde yeniden değerlendirilebilir. Açık SENDING/UNKNOWN ve
AWAITING_RESULT bu dilimler boyunca SKU blokajını sürdürür. Eski
aksiyon ve onayı yeni karara aktarılmaz.

## Lokal ölçüm

Aynı fixture ve tamamlanmış makbuzlu aksiyonla 200 TY job-handler döngüsü
gerçek PostgreSQL ve provider mock üzerinde koşuldu. Sayaç doğrudan
havuz ve transaction SQL çağrılarını kapsar. Scheduler timer ve
job-run yazımları ölçüme dahil değildir.

| 200 döngü | Önce | Sonra |
| --- | ---: | ---: |
| SQL çağrısı, BEGIN/COMMIT/ROLLBACK dahil | 4.400 | 1.200 |
| Apply listesine giren ve apply çağrısı | 200 | 0 |
| Job item hata kaydı | 200 | 0 |
| İlave provider mock POST | 0 | 0 |

SQL çağrısı fixture'da %72,7 azaldı. USD ve log baytı ölçülmedi.
Eşzamanlı iki generate işlemi tek satır ve tek karar kaydı üretti.
İki apply çağrısından biri makbuzlu POST yaptı. Diğerini executor
durum kontrolü reddetti. Değişen güncel ilan ve Buybox koşulları yeni
anahtar ve bağımsız makbuz oluşturdu.

## Birleşik R3A + R4D canlı kabul

1. Ayrı yayın onayından sonra exact SHA, FF ancestry, ledger 044/45 ve
   sıfır pending, manifest, CASH/Pilot/Floor OFF, preview-v2 pin
   izolasyonu ve güncel risk bazlı yedek koşulunu doğrula. R4D'nin
   düzelttiği eski scheduler tekrarları bilinen başlangıç bulgusudur.
   Yeni UNKNOWN, receipt/audit ve etkin handler/lock/ticket riskleri
   ayrıca değerlendirilir. [Yayın ve yedek kuralı](../DEPLOYMENT.md)
2. Harici HB upload teyidini yenile ve merchant kapasitesini mutabık
   hale getir. #2098714 ve #2183342 için önceki exact SKU izolasyon
   kanıtını kullan. İki kayıt UNKNOWN kalır ve 73 kayda ek dokümantasyon
   yalnız canlı kabul kanıtıyla yapılır.
3. Gate yalnız quiescence ve deployment geçişi süresince kapalı tutulur.
   Yeni exact worker sağlıklı, eski worker kaldırılmış, receipt/audit
   temiz ve ledger aynı olduğunda gate açılır. Ölçüm gate açıkken
   yapılır. [Dispatch gate runbook](price-dispatch-drain.md)
4. İlk doğal gözlemde TY ve HB iş süreleri/sonuçları, normal receipt
   ve verification, kapasite, açık UNKNOWN ve audit borcu, R3A cache
   yazımı olmaması ve kısa Products/File Market smoke doğrulanır.
   Tamamlanmış kararın tekrar aday olduğu yeterli örnek yoksa bu
   kontrol beklemede raporlanır. Yapay fiyat veya 429 kullanılmaz.
5. İlk 24 saatte gate açıkken en az 15 dakikalık birden fazla validity
   dilimini ve olağan TY gönderim/verification trafiğini kapsa. Job
   item metadata'da aynı tamamlanmış/receipt'li aksiyon için tekrar eden
   DUPLICATE_APPLY kümesi oluşmamalı. Tekil gerçek concurrency state
   guard sonucu ayrı incelenir. Yeni UNKNOWN ve receipt/audit açığı
   ayrıca değerlendirilir. Olağan trafik veya idempotency örneği
   yetersizse nihai kabul bekler.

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

## Release hazırlığı

Gate kapatılmadan önce risk bazlı yedek kararı, tüm uzun kontroller, operatör
erişimi, exact komutlar, bakım süresi ve resume checkpoint'i hazır olmalıdır.
Yeterli bakım süresi veya güvenli operatör devri yoksa gate kapatılmaz.
Gate açma kararı güncel worker, ticket ve receipt kanıtına dayanır. Bakım
süresi dolduğunda otomatik gate açma yapılmaz.
[Yedek kararı](../DEPLOYMENT.md#risk-bazlı-yedek-kararı)
[Kesintide devam](../RUNBOOK.md#yayın-hazırlığı-ve-kesintide-devam)

## İzole tarihsel UNKNOWN için yayın mutabakatı

Her aksiyon ayrı incelenir. Exact merchant, marketplace, SKU, barkod ve
aksiyon kimliği doğrulanır. Aktif ticket, handler, lock ve devam eden
gönderim bulunmadığı gösterilir. Aynı aksiyonun yeniden uygulanmasını ve
aynı SKU için çakışan yeni gönderimi önleyen korumalar canlı sürümde ve
exact adayda karşılaştırılır. Receipt ve audit sağlığı ile tekrar eden
veya sistemik bir hata belirtisi ayrıca kontrol edilir.

Bu şartları sağlayan aksiyon, kullanıcının onaylı kapsamı içinde exact
kimliği ve kanıtıyla yayın checkpoint'inin tarihsel UNKNOWN envanterine
eklenebilir. Provider sonucunun belirsizliği korunur. Aksiyon statüsü,
receipt, batch ve zaman alanları değiştirilmez. Statü veya recovery
davranışını değiştiren bir aday için bu mutabakat kullanılamaz. Eski fiyat
yeniden gönderilmez. Yeni her UNKNOWN ayrıca incelenir. Yaş, tek başına
mutabakat sağlamaz. Bir koşul karşılanmadığında veya sistemik hata
belirtisi varsa yayın NO-GO'dur.

## Tarihsel R1 ilk geçiş — ayrı canlı operasyon onayı

Eski worker iki fiyat job'ını advisory lock altında çalıştırır. Manuel apply
ve iki otomatik executor, provider POST öncesinde aynı DB'de aksiyonu
`SENDING` yapıp commit eder. Geçici iki DB trigger'ı bu sınırları korur.
Bunlar onaylı bakım penceresinde operatör tarafından kurulur ve kaldırılır.
Uygulama migration'ı değildir. Sipariş, stok, tedarikçi ve mevcut makbuz
işlemlerinin girişleri açık kalır. Genel bakım modu gerekmez.

1. **Hazırlık.** Exact R1 SHA ve aynı canonical başlangıcını doğrula.
   Railway ERP/PostgreSQL sağlığı, 042/44, 044 sütunu yokluğu ve temiz staged
   config kontrol edilir. Taze tutarlı AES-256 yedek, checksum ve manifest
   alınır. 21 Kasım restore kanıtını ilişkilendir. TY/HB job ayarlarını
   ve gate'in önceki durumunu kaydet. Açık aksiyon, makbuz, audit debt ve
   tarihsel UNKNOWN envanterini al. Nihai SHA, pencere ve aşağıdaki geçici DDL için tek operasyon onayı
   alındıktan sonra canlı adımlar başlar.
2. **Giriş izolasyonu.** Yalnız iki otomatik fiyat job'ını geçici devre dışı
   bırak. Ayrılmış PostgreSQL oturumunda aşağıdaki kurulum işlemini çalıştır.
   Her iki advisory lock alınmadan yeni fiyat claim bariyeri kurulmaz.
   Trigger'lar commit olunca oturum kaybında da kalır. Manuel fiyat
   job-run, `run-auto` ve doğrudan HTTP apply yeni gönderim başlatamaz.
   Eski worker'da geçici DB hatası beklenir. Etkin iki trigger katalogdan
   doğrulanır.
3. **Aktif işlem mutabakatı.** Bariyer commit'inden sonra `SENDING`
   envanterini tekrar sorgula. Commit'ten önce claim almış manuel işler
   makbuz veya kesin şekilde kaydedilmiş sonuçla bitene kadar izlenir.
   Makbuz yeni bir `AWAITING_RESULT` için yeterlidir. Yalnız daha önce
   handler'ı kapandığı kanıtlanmış tarihsel UNKNOWN kayıtları açık kalabilir.
   Yeni makbuzsuz SENDING, audit debt, eksik sahiplik kanıtı, tüketilemeyen
   job lock veya DDL lock hatası NO-GO. Sırf süre geçtiği için shutdown verme.
4. **Yayın.** R1 kaynaklarındaki CLI ile ortak gate'i `close` yap ve
   `closed=true`, `quiescent=true`, sıfır ticket doğrula. Bu adımlar
   sağlandığında onaylı exact SHA'ya lokal FF-only ve normal push yapılır.
   Railway auto-deploy beklenir. İki geçici trigger ve gate yeni worker
   başlarken kapalı kalır.
5. **Gate canlı doğrulaması.** Railway SUCCESS ve exact SHA, eski replica
   yokluğu, tek yeni replica, PostgreSQL/ERP sağlığı ve ledger 042/44
   doğrulanır. Etkin teardown değerleri kaydedilir. Manuel fiyat job-run
   girişinde yeni gate'in `503 PRICE_DISPATCH_PAUSED` cevabı gözlenir.
   Burada fiyat apply testi için yeni aksiyon oluşturulmaz.
6. **Normalleşme.** Yeni worker dışında fiyat yürütücüsü kalmadıysa ve gate
   hâlâ kapalı/quiescent ise yalnız iki geçici trigger ve işlevlerini
   kaldır. Kaydedilmiş TY/HB job değerlerini geri yükle. Gate kapalıyken
   verification çalışmasını kontrol et, sonra gate'i aç.
7. **Kabul.** Doğal TY/HB iş koşuları ve normal receipt/verification,
   sipariş/stok/tedarikçi sağlık durumu, TY/HB File selector ve Products
   kahve araması salt okunur doğrulanır. Yeni makbuzsuz gönderim veya audit
   debt görülürse yeniden kapat ve incelemeye al.
8. **Başarısızlık.** Push öncesinde eksik kanıt varsa yayınlama. Canonical
   eski SHA'da ve yeni worker oluşmadıysa, güvenli eski işleyişe dönüş
   kararıyla trigger'ları kaldırıp kaydedilen job ayarlarını ve önceki gate
   durumunu geri yükle. Yeni belirsizlik varsa kapalı tut.
   Push sonrası başarısızlıkta gate ve iki bariyer kapalı kalır. Fiyat
   job'larının gerçek durumunu kaydet. Sağlık ve worker sahipliği
   bilinmeden otomatik rollback veya gate açma yapılmaz. Bilinen UNKNOWN
   aksiyonlara statü yazma veya otomatik yeniden gönderim yapılmaz.

### Geçici bariyer kurulumu

Aşağıdaki SQL yalnız ayrı onaylı oturumda ve canonical kapsamı doğrulandıktan
sonra çalıştırılır. Lock alamazsa işlem rollback edilir. Bekleyen sorguların
önüne geçmek için uzun süre tablo kilidi tutulmaz.

```sql
BEGIN;
SET TRANSACTION ISOLATION LEVEL READ COMMITTED;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';
DO $$
BEGIN
  IF NOT pg_try_advisory_xact_lock(hashtext('aslamaci:run-auto-hepsiburada-repricer'))
     OR NOT pg_try_advisory_xact_lock(hashtext('aslamaci:run-auto-repricer')) THEN
    RAISE EXCEPTION 'R1 price job still active' USING ERRCODE = '55P03';
  END IF;
END
$$;
LOCK TABLE public.job_runs, public.repricer_actions IN SHARE ROW EXCLUSIVE MODE NOWAIT;
CREATE FUNCTION public.erp30_r1_hold_price_job() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.job_name IN ('run-auto-hepsiburada-repricer', 'run-auto-repricer') THEN
    RAISE EXCEPTION 'R1 price job maintenance' USING ERRCODE = '55000';
  END IF;
  RETURN NEW;
END
$$;
CREATE FUNCTION public.erp30_r1_hold_price_claim() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.marketplace IN ('TRENDYOL', 'HEPSIBURADA') AND NEW.status = 'SENDING' THEN
    IF TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'SENDING' THEN
      RAISE EXCEPTION 'R1 price dispatch maintenance' USING ERRCODE = '55000';
    END IF;
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER erp30_r1_hold_price_job BEFORE INSERT ON public.job_runs
  FOR EACH ROW EXECUTE FUNCTION public.erp30_r1_hold_price_job();
CREATE TRIGGER erp30_r1_hold_price_claim BEFORE INSERT OR UPDATE
  ON public.repricer_actions FOR EACH ROW
  EXECUTE FUNCTION public.erp30_r1_hold_price_claim();
COMMIT;
```

### Geçici bariyer kaldırma

Yalnız geçiş prosedüründeki adım 6 ya da onaylı eski işleyişe dönüş için.
Tek işlem başarısız olursa koruma eksiksiz kalır ve sonraki adım durur.

```sql
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '5s';
DROP TRIGGER erp30_r1_hold_price_claim ON public.repricer_actions;
DROP TRIGGER erp30_r1_hold_price_job ON public.job_runs;
DROP FUNCTION public.erp30_r1_hold_price_claim();
DROP FUNCTION public.erp30_r1_hold_price_job();
COMMIT;
```

PostgreSQL DDL lock davranışı için [PostgreSQL 18 kilitleme belgesi](https://www.postgresql.org/docs/18/explicit-locking.html).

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

R1 entegrasyon adayı Gate ve File Market commit'lerinin ancestry'sini korur.
Orijinal File Market commit'i `7001f674eda4dc1172605fa4546b83062e349527`
değiştirilmez. Tek migrator, HB 044, own-price drift ve recovery ayrı
paketlerdir. Kapanış sırası [ERP 3.0 Release Train panosunda](../IMPLEMENTATION_STATUS.md)
takip edilir.

### R4A ilk geçiş ve kapasite mutabakatı

1. Ayrı exact yayın onayıyla [kalıcı yayın ön kontrollerini](../DEPLOYMENT.md)
   tamamla. Kaynak migration ağacı R2B ile aynı, canlı ledger 044/45 ve
   pending sıfır olmalı. HB CASH ve Floor Recovery kapalı, pilot kapsamı boş
   olmalı. Taze şifreli yedeği bu kontrollerden sonra al ve doğrula.
2. Kalıcı gate'i kapat. Sıfır durable ticket, aktif fiyat handler'ı ve audit
   borcuyla quiescence doğrula. Merchant için ERP'deki makbuzlu HB
   `AWAITING_RESULT` kayıtlarını benzersiz upload ID üzerinden karşılaştır.
   Legacy makbuzun `dispatchReceipt.uploadId` ve `batch_id` değerleri
   eşleşmeli. Bekleyen veya alınamayan status, kapasiteyi işgal eder.
   Eşleşmeyen makbuz ya da yeni belirsiz dış gönderim varsa inceleme bitene
   kadar gate kapalı kalır.
3. Provider status GET yalnız bilinen upload ID'sini doğrular. Sıfır ERP
   kaydı merchant kapasitesinin boş olduğunu kanıtlamaz. ERP dışı
   entegrasyonlardan, panelden ve varsa stok/envanter upload'larından gelen
   bekleyen işlemlerin kapsamını operatörle doğrula. Ortak kapasiteye etki
   eden kaynaklar için geçiş boyunca yeni upload oluşmayacağını ve bilinen
   açık işlemlerin durumunu doğrula. Kaynak veya aktif işlem kapsamı
   belirsizse kapasiteyi boş kabul etme ve gate'i açma. Tarihsel 73 UNKNOWN
   SKU kayıtları korunur.
4. Yalnız preview-v2 ref'i FF-only, exact ERP pin'i staged ve apply edilir.
   Pre-deploy 044/45 ve nullable JSONB şemasını aynı migrator kilidi altında
   doğrular, 044 DDL'yi atlar. Runtime verify-only, normal ON_FAILURE / 3 ve
   drain 60 saniye olmalı. Exact SHA, `/health`, `/ready`, `/version` ve
   ledger doğrulandıktan sonra eski worker'ların kaldırıldığını ve fiyat
   gönderen her ERP worker'ının R4A protokolünde olduğunu doğrula.
5. ERP'nin eski makbuzlu bekleyen upload'ları yeniden gönderilmeden kapasite
   hesabına girer. Yalnız aynı makbuzun doğrulanmış terminal provider
   status'u kapasiteyi serbest bırakır. Kendi listing fiyatı teyidi ayrıca
   sürer. Gate'i aç ve TY/HB doğal job, makbuzlar, verification ve
   auditPending durumuyla birlikte izle. Yeni belirsizlik, sahiplik sorunu
   veya başarısız deployment halinde gate kapalı kalır ve gerçek receipt
   durumu korunur.

HB'nin yayımladığı sınır aynı anda bekleyen beş listing güncellemesidir.
R4A aynı merchant'ın ERP fiyat işlemlerini bu sınır içinde rezervasyonla
yönetir. Provider'ın diğer kaynaklardan kullandığı kapasiteyi göremez. Bir
429, merchant cooldown'u ve varsa Retry-After süresini kaydeder. Kapı
dispatch izni vermeden önce son cooldown kontrolü yapılır. Önceden başlamış
işlemlerin makbuz mutabakatı sürer. Yeni bir provider çağrısı ile yerel
kayıt arasındaki kesinti riski devam eder.

Operatör `GET /api/jobs/runs` çıktısında
`run-auto-hepsiburada-repricer.metadata.uploadCapacity` ile dolu slot,
bekleyen makbuz, mutabakat bekleyen rezervasyon, açık UNKNOWN sayısı ve
cooldown'u görebilir. Manuel apply için aynı tanı bilgisi geçici 429
yanıtının `details` alanındadır. Makbuz ve hata kaydında endpoint, durum,
Retry-After ve hash ile maskelenmiş correlation bulunur. Ham provider
yanıtı saklanmaz. Beş belirsiz rezervasyon merchant'ı durdurursa operatör
kanıt toplar. Süre dolumu veya restart bu kayıtları açmaz ve tekrar
göndermez.

[Hepsiburada Listing API kapasite sözleşmesi](https://developers.hepsiburada.com/tr/companies/hepsiburada?category=listeleme&op=Listing+Envanter+G%C3%BCncelleme+Sorgulama&product=listeleme&version=v1&view=endpoint)

Kaynak: [Railway deployment teardown](https://docs.railway.com/deployments/deployment-teardown)

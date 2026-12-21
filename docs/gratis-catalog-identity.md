# Gratis katalog kimliği ve satın alma maliyeti

045, mevcut exact supplier kimliğini kullanır. Yeni tablo ve çoğaltılmış ürün
kimliği gerektirmez. Gratis kimliği ve Gratis kaynaklı canonical maliyet alanında
SQL NULL saklanabilir. Diğer tedarikçilere ve canonical kaynaklara kısıt
uygulanır. Fiyat geçmişi dayanak olmadan yazılmaz. Mevcut fiyatlı satırlara
veri dönüşümü yapılmaz.

Yayın sırası 044/45 sıfır pending, backup, gate drain, 045 pre-deploy ve verify-only
runtime kontrolüdür. 045, 044 öncesindeki deftere birlikte uygulanmaz.
Ayrı onayla `gratis_catalog_identity_writes=true` açılmadan eski worker'lar
bitirilir. Bu ayar gelene kadar yeni fiyatı olmayan kimlikler atlanır ve mevcut
veriler korunur. 045 sonrası eski R2B runtime verifier ledger ekini reddeder.
En az bir 045-uyumlu ileri toparlanma adayı veya test edilmiş eşdeğer geri
dönüş hazır olmalıdır. Fiyatsız veriler yazıldıktan sonra eski binary uyumlu
değildir. DOWN, NULL varsa transaction'da başarısız ve ledger korunur.

Hesap tercihi isteğe bağlı `gratis_membership_preference` anahtarında tier ve
useEligiblePrices olarak saklanır. Başlangıç tercihi kullanıcı beyanına göre
PLATINUM_PLUS ve uygun fiyatları kullan. Üyelik seviyesi, sağlayıcının teklif
kapsamının kanıtı sayılmaz. `gratis_gold_platinum_terms` doğrulanmış toplu
teklif girdisidir. Her kayıt SKU, kampanya kaynak/revizyonu, kabul edilen
üyelik seviyeleri, online kanal, fiyat ve gözlem zamanını taşır. Hesap
üyeliği SKU bazında tekrar sorulmaz. Public label kampanya kimliği değildir.
Yetkili yapılandırılmış teklif kaynağı aynı sözleşmeye beslenebilir.
Kesin bitiş tarihi sunulmazsa mevcut gözlem tazeliği uygulanır.
Bölgesel teslimat, stok, satın alınabilir adet ve sipariş limiti bilgileri
ticari risk olarak saklanabilir. Bunlar doğrulanmış güncel fiyatın maliyete
aktarılmasını engellemez. Fiyatı hiç gözlenmemiş kimlikler UNKNOWN kalır.
Merkezi tedarikçi kuralı (`docs/MASTER_RULES.md`) geçerlidir.

## Automatic online membership observations

The normal catalog sync evaluates each exact Gratis catalog identity using the
account membership preference. An explicit online Gold & Platinum or Gratis
Kart price with the corresponding Gratis Kart condition can supply the member
price without a per-SKU entry. The online/regular amount is kept separately.
A generic campaign label does not establish a membership price. A different
purchase condition requires offer evidence that describes that condition.
Existing reviewed terms still support individually verified offers.

Catalog eligibility is recomputed from the same price observation. An expired
observation, disabled account price preference or changed price invalidates the
cached member amount. The observation freshness window is independent of the
campaign end date. A membership label does not override source identity, price
validity or the nullable catalog cost checks.

Both automatic membership programs retain the 045 persisted membership type.
The source and program distinguish new online catalog observations. The
existing 045 forward recovery recognizes that type and blocks the saved
member price for affected recipes until its next valid standard-price sync.
Unpriced identities remain searchable at 045. No schema downgrade is needed.

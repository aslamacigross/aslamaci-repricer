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
üyelik seviyeleri, online kanal, tarih, fiyat, doğrulanmış satın alma miktarı
ve sipariş limitini taşır. Hesap üyeliği SKU bazında tekrar sorulmaz. Public
label kampanya kimliği değildir. Yetkili yapılandırılmış teklif kaynağı
bulunursa aynı sözleşmeye beslenebilir. Kampanya bitiş tarihi yoksa doğrulanmış gözlemin tazelik sınırı kullanılır.
Adedi, kanal kapsamı veya satın alınabilirliği bilinmeyen üyelik fiyatı
mevcut normal fiyatın yerine kullanılmaz. Ticari alım kısıtları da
kampanya bazında doğrulanır.

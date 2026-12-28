"""What a café pays for, in the words owners type (Indonesian, English, Malay).

Only a cost made of these words, of the café's own item names, or of the pay of its own staff is booked
without a question (app/ai/write_check.py). A word that is missing here costs one YA, nothing more; a word
that also names money coming in, a debt, a plan or a person does not belong here."""


def _set(text: str) -> frozenset:
    return frozenset(text.split())


# Bills and services: "bayar listrik", "beli token".
BILLS = _set("""listrik air pdam pln token wifi internet indihome telepon telpon telfon pulsa kuota sewa kontrakan ruko kios iuran sampah kebersihan
    keamanan satpam parkir parkiran bensin solar pertalite pertamax tol ongkir ongkos kirim ekspedisi kurir pajak pbb retribusi izin servis service
    reparasi perbaikan renovasi tukang ledeng pipa ac mesin genset teknisi montir laundry asuransi bpjs langganan tagihan biaya fotokopi hosting
    bill bil elektrik electricity electrician plumber cleaner cleaning water rent parking petrol fuel delivery repair tax phone""")

# Pay: the only place where the name of one of the staff may stand.
PAY = _set("gaji upah thr lembur salary wages")
WORKERS = _set("karyawan karyawati pegawai staf staff barista kasir koki waiter waitress")

# Goods no guest would ever pay the café for.
SUPPLIES = _set("""gas elpiji lpg galon plastik kresek kantong kantung sedotan tisu tissue tissues serbet lap pel kain sapu pengki ember sikat spons sabun
    cuci tangan lantai pembersih pewangi pengharum karbol detergen deterjen sunlight rinso bayclin desinfektan sanitizer masker celemek apron seragam topi
    gelas cup cups cangkir mug botol tutup sendok garpu pisau sumpit piring mangkok mangkuk nampan talenan panci wajan kuali teflon kompor regulator selang
    blender mixer oven kulkas freezer chiller showcase dispenser timbangan termos teko ketel saringan filter grinder kertas struk thermal buku bolpen pulpen
    pena spidol pensil penggaris lakban selotip isolasi lem gunting cutter stapler staples label stiker sticker tinta printer tas kardus karton styrofoam mika
    aluminium foil wrap lilin korek tusuk gigi lampu bohlam kabel colokan stopkontak steker baterai batere kipas remote kunci gembok paku sekrup baut obeng
    palu cat kuas semen kayu triplek kran keran gayung keset tempat tong meja kursi rak lemari etalase tenda terpal spanduk banner neon figura pot pupuk
    cermin kaca gorden karpet tikar speaker charger router obat nyamuk plester perban racun tikus materai meterai amplop map kwitansi batu
    soap napkin napkins paper straw straws bulb bulbs lamp lamps bottle bottles lids plates glasses spoons towels detergent bleach broom mop battery batteries
    ink plastic fridge chair chairs table""")

# Food and drink: only bought, for "bayar kopi" is what a guest does.
FOOD = _set("""kopi coffee arabica arabika robusta teh tea matcha coklat cokelat chocolate susu milk uht oat kental manis krimer creamer krim cream whipped
    gula sugar aren jawa garam salt lada merica ketumbar kunyit jahe lengkuas sereh serai pandan bawang bombay onion onions garlic cabe cabai rawit tomat
    timun mentimun wortel kentang kol kubis sawi bayam kangkung selada lettuce buncis toge tauge jagung labu terong sayur sayuran vegetables veggies fruit
    pisang banana bananas jeruk lemon nipis mangga alpukat stroberi strawberry semangka melon nanas apel anggur naga kelapa santan telur telor eggs egg ayam
    chicken daging meat sapi beef ikan fish udang bakso sosis nugget kornet beras rice ketan mie bihun kwetiau pasta spaghetti tepung flour terigu
    maizena tapioka ragi baking powder roti bread tawar kue croissant mentega butter margarin keju cheese mayones mayonaise saus saos sauce sambal kecap
    minyak oil cuka vinegar madu honey sirup sirop syrup selai kacang almond oreo biskuit meses boba jelly es ais ice cube cubes kerupuk krupuk keripik jajan jajanan
    camilan tahu tempe bumbu penyedap kaldu bahan baku makanan minuman beans""")

# May stand beside one of the words above, and name nothing on their own.
BESIDE = _set("""baru bekas kecil besar tebal tipis panjang merah putih hitam hijau biru kuning bening segar curah eceran cair isi ulang refill kering bubuk
    halus kasar pasir biji motor mobil toilet dapur kasir oz inch watt goreng new used small big fresh""")

PLACES = _set("dapur kafe cafe warung toko kantor gudang toilet kasir bar resto restoran kitchen shop office")
MARKETS = _set("pasar toko warung supermarket minimarket indomaret alfamart alfamidi")

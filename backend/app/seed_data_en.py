"""English demo cafe data for `python -m app.seed --lang en` (`Sunbrew Cafe`).

Pure data, no database: mirrors the exact quantities, prices, dates, and weights of
`seed_data.py` so every alert rule, profit trend, and showcase screen behaves identically
in English mode while keeping zero Indonesian labels, real phone numbers, or family names.
"""

DEMO_OWNER_PHONE_EN = "628120002222"
DEMO_BUSINESS_NAME_EN = "Sunbrew Cafe"
DEMO_OWNER_NAME_EN = "Maya"
DEMO_ADDRESS_EN = "18 Oak Street, Central District"
DEMO_CONTACT_PHONE_EN = ""
DEMO_INSTAGRAM_EN = "@sunbrew.cafe"
DEMO_RECEIPT_FOOTER_EN = "Free WiFi: Sunbrew-Guest"

STAFF_NAMES_EN = {
    "sari": "Hannah",
    "budi": "Daniel",
    "dewi": "Rachel",
    "rudi": "Kevin",
}
STAFF_WEIGHTS_EN = {"owner": 8, "Hannah": 42, "Daniel": 17, "Rachel": 33}

# (name, phone, address, notes)
SUPPLIERS_EN = [
    ("Roast Supply Co", "0812-5550-3001", "Central Market Block C-4", "Coffee beans, palm sugar, matcha. Cash on afternoon delivery."),
    ("Metro Wholesale", "0813-5550-3002", "12 Maple Avenue", "Cold cups, black tea, sugar. Minimum order Rp 300,000."),
    ("Fresh Market Produce", "0857-5550-3003", "Morning Market Stall 8", "Fresh eggs and produce, delivered at 6 AM."),
    ("Valley Dairy Co", "0821-5550-3004", "5 Industrial Way", "UHT milk by the case, delivered 2 days after ordering."),
    ("Morning Bakehouse", "0819-5550-3005", "7 Oak Street", "Fresh butter croissants every Monday morning."),
]

# (name, unit, stock, cost, sell, reorder_threshold, popularity weight)
ITEMS_EN = [
    ("Iced Brown Sugar Latte", "cup", 48, 8000, 22000, 20, 10),
    ("House Arabica", "cup", 35, 7000, 20000, 15, 7),
    ("Americano", "cup", 40, 6000, 18000, 15, 5),
    ("Matcha Latte", "cup", 25, 11000, 28000, 10, 4),
    ("Iced Milk Tea", "cup", 30, 4000, 15000, 10, 4),
    ("Chocolate Toast", "pcs", 18, 9000, 24000, 8, 3),
    ("Butter Croissant", "pcs", 12, 12000, 28000, 6, 6),
    ("House Fried Rice", "plate", 15, 15000, 35000, 6, 2),
    # Raw materials — restocked via receipts, queried by kg/liter on WhatsApp
    ("Arabica Beans", "kg", 8, 145000, 0, 3, 0),
    ("Palm Sugar", "kg", 5, 38000, 0, 2, 0),
    ("Fresh UHT Milk", "liter", 24, 17000, 0, 10, 0),
    # Extra items
    ("Cappuccino", "cup", 30, 8500, 24000, 12, 5),
    ("Crispy Cheese Banana", "pcs", 30, 7000, 20000, 8, 2),
    ("Matcha Powder", "kg", 0.8, 320000, 0, 1, 0),
    ("Black Tea Leaves", "kg", 3, 90000, 0, 1, 0),
    ("Free-Range Eggs", "kg", 4, 28000, 0, 2, 0),
    ("16oz Cold Cups", "pcs", 1200, 650, 0, 300, 0),
]

PREP_STATIONS_EN = {
    "Iced Brown Sugar Latte": "bar",
    "House Arabica": "bar",
    "Americano": "bar",
    "Matcha Latte": "bar",
    "Iced Milk Tea": "bar",
    "Butter Croissant": "bar",
    "Chocolate Toast": "kitchen",
    "House Fried Rice": "kitchen",
    "Cappuccino": "bar",
    "Crispy Cheese Banana": "kitchen",
}

MENU_CATEGORIES_EN = {
    "Iced Brown Sugar Latte": "Coffee",
    "House Arabica": "Coffee",
    "Americano": "Coffee",
    "Cappuccino": "Coffee",
    "Matcha Latte": "Non-Coffee",
    "Iced Milk Tea": "Non-Coffee",
    "House Fried Rice": "Mains",
    "Butter Croissant": "Pastries",
    "Crispy Cheese Banana": "Pastries",
    "Chocolate Toast": "Desserts",
}

VARIANTS_EN = [
    ("Iced Brown Sugar Latte", "Large", 27000, 10000),
    ("Matcha Latte", "Large", 33000, 13000),
    ("Americano", "Large", 22000, 7500),
    ("Cappuccino", "Large", 29000, 11000),
    ("Iced Milk Tea", "Large", 19000, 6000),
]

RECIPES_EN = [
    ("Iced Brown Sugar Latte", "Regular", [("Arabica Beans", 18, "g"), ("Fresh UHT Milk", 120, "ml"), ("Palm Sugar", 15, "g")]),
    ("Iced Brown Sugar Latte", "Large", [("Arabica Beans", 24, "g"), ("Fresh UHT Milk", 180, "ml"), ("Palm Sugar", 20, "g")]),
    ("Americano", "Regular", [("Arabica Beans", 18, "g")]),
    ("Americano", "Large", [("Arabica Beans", 24, "g")]),
    ("Cappuccino", "Regular", [("Arabica Beans", 18, "g"), ("Fresh UHT Milk", 150, "ml")]),
    ("Cappuccino", "Large", [("Arabica Beans", 24, "g"), ("Fresh UHT Milk", 200, "ml")]),
    ("Matcha Latte", "Regular", [("Matcha Powder", 8, "g"), ("Fresh UHT Milk", 150, "ml"), ("Palm Sugar", 10, "g")]),
    ("Matcha Latte", "Large", [("Matcha Powder", 11, "g"), ("Fresh UHT Milk", 200, "ml"), ("Palm Sugar", 14, "g")]),
    ("Iced Milk Tea", "Regular", [("Black Tea Leaves", 6, "g"), ("Fresh UHT Milk", 100, "ml"), ("Palm Sugar", 12, "g")]),
    ("Iced Milk Tea", "Large", [("Black Tea Leaves", 8, "g"), ("Fresh UHT Milk", 140, "ml"), ("Palm Sugar", 16, "g")]),
    ("House Fried Rice", "Regular", [("Free-Range Eggs", 60, "g")]),
]

MODIFIERS_EN = [
    ("Iced Brown Sugar Latte", "Sugar", "single", True,
     [("Regular", 0, True), ("Less sugar", 0, False), ("No sugar", 0, False)]),
    ("Iced Brown Sugar Latte", "Add-ons", "multi", False,
     [("Extra shot", 5000, False), ("Oat milk", 6000, False)]),
    ("Matcha Latte", "Add-ons", "multi", False,
     [("Extra matcha", 4000, False), ("Oat milk", 6000, False)]),
    ("Americano", "Temperature", "single", True,
     [("Hot", 0, True), ("Iced", 0, False)]),
    ("Cappuccino", "Add-ons", "multi", False,
     [("Extra shot", 5000, False), ("Oat milk", 6000, False)]),
    ("Iced Milk Tea", "Temperature", "single", True,
     [("Hot", 0, True), ("Iced", 0, False)]),
]

DEARER_THIS_WEEK_EN = {"Iced Brown Sugar Latte", "House Arabica", "Americano", "Cappuccino", "Matcha Latte"}

CUSTOMERS_EN = [
    ("Alex Tan", "0812-5550-0201", "Prefers brown sugar latte, less sugar", 0, 56, 6, None),
    ("Claire Lim", "0813-5550-0202", "Regular laptop guest, prefers window seat", 0, 56, 4, None),
    ("Benny Cho", "0857-5550-0203", "Orders matcha latte for takeaway", 0, 56, 3, None),
    ("Nadia Ong", "0811-5550-0204", "Birthday this week", 0, 56, 3, 3),
    ("Marcus Lee", "0812-5550-0205", "Courier regular, often orders 2 cups", 0, 40, 2, None),
    ("Sophie Chen", "0819-5550-0206", "Peanut allergy", 0, 56, 2, None),
    ("Owen Ng", "0821-5550-0207", "Former regular, has not visited recently", 26, 56, 2, None),
    ("Chloe Yap", "0813-5550-0208", "New customer this week", 0, 5, 2, None),
]

# Fixed dates matching the generated English receipt JPEGs.
NOTAS_EN = [
    ("en-nota-roast-supply-1", "Roast Supply Co", "2026-11-08", 9, [("Palm Sugar", 2, "kg", 38000), ("Arabica Beans", 3, "kg", 140000)], "thermal"),
    ("en-nota-metro-wholesale", "Metro Wholesale", "2026-11-12", 10, [("16oz Cold Cups", 500, "pcs", 650), ("Black Tea Leaves", 1, "kg", 90000)], "thermal"),
    ("en-nota-fresh-market", "Fresh Market Produce", "2026-11-17", 7, [("Free-Range Eggs", 4, "kg", 28000)], "hand"),
    ("en-nota-roast-supply-2", "Roast Supply Co", "2026-11-22", 11, [("Matcha Powder", 1, "kg", 320000)], "hand"),
]

STAGED_RECEIPT_EN = {
    "document_type": "receipt", "supplier": "Roast Supply Co", "date": "2026-11-20",
    "items": [
        {"name": "Palm Sugar", "quantity": 5, "unit": "kg", "unit_price": 38000, "line_total": 190000},
        {"name": "Fresh UHT Milk", "quantity": 12, "unit": "liter", "unit_price": 17000, "line_total": 204000},
        {"name": "Arabica Beans", "quantity": 2, "unit": "kg", "unit_price": 145000, "line_total": 290000},
    ],
    "total_amount": 684000, "confidence": "high", "ambiguities": [],
}

NOTA_ADDRESS_EN = {
    "Roast Supply Co": "Central Market Block C-4",
    "Metro Wholesale": "12 Maple Avenue",
    "Fresh Market Produce": "Morning Market Stall 8",
}

RECEIPTS_EN = [
    ("Roast Supply Co", 25, 10, "po-roast-1", [("Arabica Beans", 5, 140000), ("Palm Sugar", 2, 36000)]),
    ("Roast Supply Co", 11, 10, None, [("Arabica Beans", 5, 145000)]),
    ("Roast Supply Co", 1, 9, None, [("Arabica Beans", 3, 165000)]),
    ("Metro Wholesale", 20, 11, "po-metro-1", [("Palm Sugar", 3, 36000), ("Black Tea Leaves", 1, 90000)]),
    ("Metro Wholesale", 9, 11, None, [("Palm Sugar", 3, 40000)]),
    ("Metro Wholesale", 3, 11, "po-metro-2", [("16oz Cold Cups", 600, 650)]),
    ("Valley Dairy Co", 18, 14, None, [("Fresh UHT Milk", 36, 16000)]),
    ("Valley Dairy Co", 6, 14, None, [("Fresh UHT Milk", 36, 16500)]),
    ("Morning Bakehouse", 28, 7, None, [("Butter Croissant", 12, 12000)]),
    ("Morning Bakehouse", 21, 7, None, [("Butter Croissant", 12, 12000)]),
    ("Morning Bakehouse", 14, 7, None, [("Butter Croissant", 12, 12000)]),
    ("Morning Bakehouse", 7, 7, None, [("Butter Croissant", 12, 12000)]),
]

PURCHASE_ORDERS_EN = {
    "po-roast-1": ("Roast Supply Co", "received", 27, None, "Early-month coffee beans and sugar stock", [("Arabica Beans", 5, 140000), ("Palm Sugar", 2, 36000)]),
    "po-metro-1": ("Metro Wholesale", "received", 22, None, "Sugar and black tea leaves", [("Palm Sugar", 3, 36000), ("Black Tea Leaves", 1, 90000)]),
    "po-metro-2": ("Metro Wholesale", "partially_received", 5, 2, "New cup batch, split delivery: 600 arrived", [("16oz Cold Cups", 1000, 650)]),
    "po-dairy": ("Valley Dairy Co", "ordered", 1, 1, "3 cases UHT milk, arriving tomorrow", [("Fresh UHT Milk", 36, 17000)]),
    "po-market": ("Fresh Market Produce", "cancelled", 4, None, "Out of eggs at morning market, cancelled", [("Free-Range Eggs", 5, 28000)]),
    "po-roast-draft": ("Roast Supply Co", "draft", 1, 3, "Next week restock, awaiting updated quote from Roast Supply Co", [("Arabica Beans", 5, 165000), ("Palm Sugar", 5, 38000)]),
}

# Canonical category keys match posting_rules.py; UI localizes category labels.
EXPENSES_EN = [
    ("operasional", "Drinking water refills + ice cubes", 45000, 1),
    ("bahan baku", "Fresh UHT milk (2 cases)", 408000, 3),
    ("bahan baku", "Weekly coffee beans + sugar restock", 750000, 6),
    ("operasional", "Kitchen gas cylinders x4", 88000, 9),
    ("operasional", "Electricity & water bill", 850000, 10),
    ("lainnya", "Espresso machine servicing", 350000, 18),
    ("sewa", "Shop rent, week 1 installment", 600000, 7),
    ("sewa", "Shop rent, week 2 installment", 600000, 14),
    ("sewa", "Shop rent, week 3 installment", 600000, 21),
    ("sewa", "Shop rent, week 4 installment", 600000, 28),
    ("pemasaran", "Promo flyers print run", 150000, 15),
]

PRIOR_MONTH_EXPENSES_EN = [
    ("operasional", "Drinking water refills + ice cubes", 50000, 1),
    ("bahan baku", "Fresh UHT milk (2 cases)", 420000, 3),
    ("bahan baku", "Weekly coffee beans + sugar restock", 780000, 6),
    ("sewa", "Shop rent, week 1 installment", 600000, 7),
    ("bahan baku", "Market ingredients run", 500000, 8),
    ("operasional", "Kitchen gas cylinders x4", 90000, 9),
    ("operasional", "Last month electricity & water", 870000, 10),
    ("bahan baku", "Cold cups + black tea", 480000, 12),
    ("sewa", "Shop rent, week 2 installment", 600000, 14),
    ("pemasaran", "Printed new menu boards", 150000, 15),
    ("bahan baku", "Eggs + fresh produce", 200000, 17),
    ("lainnya", "Chair & table repair", 450000, 18),
    ("sewa", "Shop rent, week 3 installment", 600000, 21),
    ("bahan baku", "Weekly ingredients restock", 500000, 22),
    ("sewa", "Shop rent, week 4 installment", 600000, 28),
]

OLD_ALERTS_EN = [
    ("supplier_price", "medium", 9, "supplier_price",
     "Palm Sugar price from Metro Wholesale rose 11.1%: Rp 36,000 → Rp 40,000 per kg.", "sugar"),
    ("stockout_risk", "medium", 9, "days_remaining",
     "Butter Croissant: stock runs out in ~3.2 days, next delivery is usually 7 days away (8 pcs @ 2.5/day). Plan a reorder.", "croissant"),
    ("low_stock", "medium", 12, None,
     "Fresh UHT Milk has 4 liter left (minimum 10 liter). Plan a reorder.", "milk"),
]

VOUCHER_USES_EN = [
    (23, "WELCOME5K"),
    (17, "WELCOME5K"),
    (10, "WELCOME5K"),
    (14, ("batch", 0)),
    (6, ("batch", 1)),
    (2, ("batch", 2)),
]

VOID_NOTES_EN = [
    "customer cancelled, wrong order",
    "wrong item tapped",
    "customer left before paying",
    "accidental double tap",
    "order prepared incorrectly",
]

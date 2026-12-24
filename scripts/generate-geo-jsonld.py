import json
from pathlib import Path
import re

root = Path(__file__).resolve().parents[1]
html_path = root / "e-commerce-Sorveteria" / "index.html"
catalog_path = root / "e-commerce-Sorveteria" / "products.json"

html = html_path.read_text(encoding="utf-8")
products = json.loads(catalog_path.read_text(encoding="utf-8"))

store = {
    "@type": "Store",
    "@id": "./index.html#store",
    "name": "Doce Mel",
    "description": "Sorveteria Doce Mel.",
    "openingHoursSpecification": [
        {
            "@type": "OpeningHoursSpecification",
            "dayOfWeek": ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"],
            "opens": "13:00",
            "closes": "18:00",
        },
        {
            "@type": "OpeningHoursSpecification",
            "dayOfWeek": ["Saturday", "Sunday"],
            "opens": "12:00",
            "closes": "18:00",
        },
    ],
}

product_nodes = []
for product in products:
    product_nodes.append(
        {
            "@type": "Product",
            "@id": f"./index.html#product-{product['id']}",
            "name": product["nome"],
            "category": product["categoria"],
            "description": product.get("descricaoEnriquecida") or product["descricao"],
            "image": product["imagem"],
            "sku": str(product["id"]),
            "brand": {"@type": "Brand", "name": "Doce Mel"},
            "offers": {
                "@type": "Offer",
                "url": "./index.html",
                "price": f"{product['preco']:.2f}",
                "priceCurrency": "BRL",
                "availability": "https://schema.org/InStock"
                if product["disponivel"]
                else "https://schema.org/OutOfStock",
                "itemCondition": "https://schema.org/NewCondition",
            },
            "keywords": ", ".join(product.get("palavrasChave", [])),
        }
    )

data = {"@context": "https://schema.org", "@graph": [store, *product_nodes]}
block = (
    '  <script type="application/ld+json">\n'
    + "\n".join("    " + line for line in json.dumps(data, ensure_ascii=False, indent=2).splitlines())
    + "\n  </script>"
)
html, count = re.subn(
    r'  <script type="application/ld\+json">.*?</script>',
    block,
    html,
    count=1,
    flags=re.S,
)
if count != 1:
    raise SystemExit("JSON-LD block not found")

html_path.write_text(html, encoding="utf-8")
json_text = block.split(">\n", 1)[1].rsplit("\n  </script>", 1)[0]
json.loads(json_text)

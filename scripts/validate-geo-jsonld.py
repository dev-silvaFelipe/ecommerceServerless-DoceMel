import json
from pathlib import Path
import re

root = Path(__file__).resolve().parents[1]
catalog = json.loads((root / "e-commerce-Sorveteria" / "products.json").read_text(encoding="utf-8"))
html = (root / "e-commerce-Sorveteria" / "index.html").read_text(encoding="utf-8")
match = re.search(r'<script type="application/ld\+json">(.*?)</script>', html, re.S)
if not match:
    raise SystemExit("JSON-LD block not found")

json_ld = json.loads(match.group(1))
products = [node for node in json_ld["@graph"] if node.get("@type") == "Product"]
if len(products) != len(catalog):
    raise SystemExit(f"JSON-LD products={len(products)} catalog={len(catalog)}")

names = {node["name"] for node in products}
catalog_names = {product["nome"] for product in catalog}
if names != catalog_names:
    raise SystemExit("JSON-LD product names differ from catalog")

print(f"JSON-LD valid: {len(products)} products")

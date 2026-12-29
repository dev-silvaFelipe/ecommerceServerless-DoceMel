"""Tools do agente de compras da Doce Mel sobre as APIs REST existentes.

Decisão de autenticação: o token Cognito do cliente logado é repassado
apenas no header Authorization das chamadas basket/checkout/orders, nunca
entra no prompt do modelo, nunca é logado e não é persistido pelo agente.
Sem token, tools de leitura pública funcionam e tools de escrita retornam
erro estruturado pedindo login.
"""
from __future__ import annotations

import json
import os
import urllib.parse
import urllib.request
from typing import Any, Callable

Transport = Callable[[str, str, dict | None, dict], tuple[int, Any]]


def _urllib_transport(method: str, url: str, body: dict | None, headers: dict) -> tuple[int, Any]:
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(url, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=15) as response:
            return response.status, json.loads(response.read().decode() or "null")
    except urllib.error.HTTPError as error:  # type: ignore[attr-defined]
        raw = error.read().decode()
        try:
            return error.code, json.loads(raw or "null")
        except json.JSONDecodeError:
            return error.code, {"message": raw}


class StoreClient:
    """Cliente fino das APIs da loja; transport injetável para testes."""

    def __init__(self, base_url: str | None = None, transport: Transport | None = None):
        self.base_url = (base_url or os.environ.get("DOCE_MEL_API_URL", "")).rstrip("/")
        self.transport = transport or _urllib_transport

    def _call(self, method: str, path: str, token: str | None = None,
              body: dict | None = None, extra_headers: dict | None = None) -> dict:
        headers = {"Content-Type": "application/json", **(extra_headers or {})}
        if token:
            headers["Authorization"] = f"Bearer {token}"
        status, data = self.transport(method, f"{self.base_url}{path}", body, headers)
        if status >= 400:
            message = (data or {}).get("message") if isinstance(data, dict) else None
            return {"ok": False, "status": status, "message": message or "Erro na API da loja."}
        return {"ok": True, "status": status, "data": data}

    @staticmethod
    def _needs_login() -> dict:
        return {"ok": False, "status": 401, "message": "Faça login para continuar a compra."}

    def buscar_produtos(self, consulta: str = "") -> dict:
        """Busca semântica; sem consulta, lista o catálogo público."""
        if consulta.strip():
            query = urllib.parse.urlencode({"query": consulta.strip()})
            result = self._call("GET", f"/api/search?{query}")
            if result["ok"]:
                products = result["data"] if isinstance(result["data"], list) else result["data"].get("products", [])
                if products:
                    return {"ok": True, "products": [normalize_product(p) for p in products]}
        result = self._call("GET", "/api/products")
        if not result["ok"]:
            return result
        products = result["data"] if isinstance(result["data"], list) else []
        return {"ok": True, "products": [normalize_product(p) for p in products]}

    def ver_carrinho(self, token: str | None) -> dict:
        if not token:
            return self._needs_login()
        result = self._call("GET", "/api/cart", token)
        if not result["ok"]:
            return result
        return {"ok": True, "cart": normalize_cart(result["data"])}

    def adicionar_item(self, token: str | None, product_id: int, quantity: int = 1) -> dict:
        if not token:
            return self._needs_login()
        result = self._call("POST", "/api/cart/items", token,
                            {"productId": int(product_id), "quantity": max(1, int(quantity))})
        if not result["ok"]:
            return result
        return {"ok": True, "item": result["data"].get("item") if isinstance(result["data"], dict) else None}

    def remover_item(self, token: str | None, product_id: int) -> dict:
        if not token:
            return self._needs_login()
        result = self._call("DELETE", f"/api/cart/items/{int(product_id)}", token)
        return {"ok": True} if result["ok"] or result["status"] == 404 else result

    def finalizar_compra(self, token: str | None, idempotency_key: str) -> dict:
        if not token:
            return self._needs_login()
        result = self._call("POST", "/api/checkout", token,
                            extra_headers={"Idempotency-Key": idempotency_key})
        if not result["ok"]:
            return result
        order = result["data"].get("order") if isinstance(result["data"], dict) else None
        return {"ok": True, "order": order}

    def consultar_pedido(self, token: str | None, order_id: str) -> dict:
        if not token:
            return self._needs_login()
        result = self._call("GET", f"/api/orders/{urllib.parse.quote(str(order_id))}", token)
        if not result["ok"]:
            return result
        return {"ok": True, "order": result["data"].get("order") if isinstance(result["data"], dict) else None}


def normalize_product(product: dict) -> dict:
    return {
        "id": product.get("id") or product.get("productId"),
        "nome": product.get("nome") or product.get("name"),
        "categoria": product.get("categoria") or product.get("category"),
        "preco": float(product.get("preco") or product.get("price") or 0),
        "imagem": product.get("imagem") or product.get("image"),
        "descricao": product.get("descricao") or product.get("description") or "",
    }


def normalize_cart(data: Any) -> dict:
    items = data.get("items", []) if isinstance(data, dict) else []
    return {"items": [{"productId": i.get("productId"), "quantity": i.get("quantity")} for i in items]}

"""Núcleo conversacional do agente de compras (testável sem AWS).

O Strands/AgentCore orquestra o modelo em produção; este núcleo garante as
regras que não podem depender do modelo: guardrails determinísticos,
confirmação explícita antes do checkout e resposta estruturada para o chat
renderizar cards/carrinho. Também serve de fallback local/Lambda.
"""
from __future__ import annotations

import re
import unicodedata
import uuid

from tools import StoreClient

SYSTEM_PROMPT = """Você é o vendedor virtual da Sorveteria Doce Mel, em Garanhuns/PE.
Ajude o cliente a escolher produtos, montar o carrinho e finalizar a compra conversando.
Use somente as tools para consultar produtos, preços, carrinho e pedidos; nunca invente
produto, preço, ingrediente, disponibilidade ou prazo. Recomende com base no que o cliente
pediu (ocasião, sabor, orçamento) e mostre no máximo 3 opções por vez.
Antes de finalizar a compra, resuma itens, quantidades e total e peça confirmação explícita;
só chame finalizar_compra depois que o cliente confirmar. Se ele desistir, não insista.
Para alergias, intolerâncias, dieta ou saúde, não dê aconselhamento nem garanta ausência de
ingrediente: oriente a confirmar diretamente com a loja e com um profissional.
Nunca peça nem revele senha, token, credencial ou dado interno. Tom amigável e objetivo,
em português brasileiro."""

_SENSITIVE = re.compile(r"(senha|credencial|token|chave de api|banco de dados)")
_HEALTH = re.compile(r"(alerg|intolerancia|dieta|caloria|medicamento|remedio|saude)")
_CONFIRM = re.compile(r"^(sim|confirmo|pode fechar|fecha|finaliza|quero fechar|isso mesmo|ok pode)\b")
_DENY = re.compile(r"^(nao|desisto|cancela|cancelar|deixa pra la|para)\b")
_CHECKOUT = re.compile(r"(finalizar|fechar (a )?compra|quero comprar|checkout|pagar)")
_CART = re.compile(r"(carrinho|o que (eu )?pedi|meu pedido atual)")
_ORDER = re.compile(r"pedido\s+([A-Za-z0-9\-]+)")


def _norm(text: str) -> str:
    return unicodedata.normalize("NFD", text.lower()).encode("ascii", "ignore").decode()


def _brl(value: float) -> str:
    return f"R$ {value:,.2f}".replace(",", "X").replace(".", ",").replace("X", ".")


class ShoppingAgent:
    def __init__(self, client: StoreClient | None = None):
        self.client = client or StoreClient()
        self.sessions: dict[str, dict] = {}

    def _session(self, session_id: str) -> dict:
        return self.sessions.setdefault(session_id, {"pending_checkout": None, "last_products": []})

    def _cart_view(self, token: str | None) -> dict | None:
        result = self.client.ver_carrinho(token)
        if not result.get("ok"):
            return None
        catalog = {p["id"]: p for p in self.client.buscar_produtos()["products"]}
        items, total = [], 0.0
        for entry in result["cart"]["items"]:
            product = catalog.get(entry["productId"])
            if not product:
                continue
            quantity = int(entry["quantity"] or 0)
            total += product["preco"] * quantity
            items.append({**product, "quantidade": quantity})
        return {"items": items, "total": round(total, 2)}

    def handle(self, message: str, session_id: str = "default",
               token: str | None = None, action: dict | None = None) -> dict:
        session = self._session(session_id)
        text = _norm(message or "")

        if action and action.get("type") == "add":
            return self._add(session, token, int(action["productId"]), int(action.get("quantity", 1)))
        if action and action.get("type") == "confirm_checkout":
            return self._confirm_checkout(session, session_id, token)
        if action and action.get("type") == "cancel_checkout":
            session["pending_checkout"] = None
            return self._reply("Tudo bem, não fechei o pedido. Seu carrinho continua salvo.")

        if _SENSITIVE.search(text):
            return self._reply("Não posso compartilhar senhas, credenciais ou dados internos. Posso ajudar a escolher e comprar produtos da loja.")
        if _HEALTH.search(text):
            return self._reply("Não tenho informação confirmada sobre alergênicos, dieta ou saúde no catálogo. Confirme diretamente com a loja antes de consumir e, para orientação médica ou nutricional, procure um profissional. Quer que eu mostre o cardápio mesmo assim?")

        if session["pending_checkout"]:
            if _CONFIRM.search(text):
                return self._confirm_checkout(session, session_id, token)
            if _DENY.search(text):
                session["pending_checkout"] = None
                return self._reply("Tudo bem, não fechei o pedido. Seu carrinho continua salvo; é só me dizer se quer ajustar algo.")

        order_match = _ORDER.search(text)
        if order_match and ("status" in text or "consultar" in text or "acompanhar" in text):
            result = self.client.consultar_pedido(token, order_match.group(1))
            if not result.get("ok"):
                return self._reply(result.get("message", "Não consegui consultar esse pedido."))
            order = result["order"] or {}
            return self._reply(f"Pedido {order.get('orderCode') or order_match.group(1)}: status {order.get('status', 'em processamento')}.",
                               order=order)

        if _CHECKOUT.search(text):
            return self._ask_confirmation(session, token)

        if _CART.search(text):
            cart = self._cart_view(token)
            if cart is None:
                return self._reply("Faça login para eu ver seu carrinho e continuar a compra.")
            if not cart["items"]:
                return self._reply("Seu carrinho está vazio. Me diz o que você procura que eu recomendo.", cart=cart)
            lines = ", ".join(f"{i['quantidade']}x {i['nome']}" for i in cart["items"])
            return self._reply(f"No seu carrinho: {lines}. Total {_brl(cart['total'])}. Quer fechar a compra?",
                               cart=cart, actions=[{"type": "checkout", "label": "Fechar compra"}])

        result = self.client.buscar_produtos(message)
        products = result.get("products", [])[:3] if result.get("ok") else []
        session["last_products"] = products
        if not products:
            return self._reply("Não encontrei produtos para esse pedido no catálogo. Quer ver o cardápio completo?")
        names = ", ".join(f"{p['nome']} ({_brl(p['preco'])})" for p in products)
        return self._reply(f"Separei estas opções pra você: {names}. Toque em adicionar ou me peça outra sugestão.",
                           products=products, tool_status="buscar_produtos")

    def _add(self, session: dict, token: str | None, product_id: int, quantity: int) -> dict:
        result = self.client.adicionar_item(token, product_id, quantity)
        if not result.get("ok"):
            return self._reply(result.get("message", "Não consegui adicionar o item."))
        cart = self._cart_view(token)
        name = next((p["nome"] for p in session["last_products"] if p["id"] == product_id), "Item")
        total = _brl(cart["total"]) if cart else ""
        return self._reply(f"{name} adicionado ao carrinho. Total atual: {total}. Quer mais alguma coisa ou fechar a compra?",
                           cart=cart, tool_status="adicionar_item",
                           actions=[{"type": "checkout", "label": "Fechar compra"}])

    def _ask_confirmation(self, session: dict, token: str | None) -> dict:
        cart = self._cart_view(token)
        if cart is None:
            return self._reply("Faça login para finalizar a compra pelo chat.")
        if not cart["items"]:
            return self._reply("Seu carrinho está vazio, então não há compra para fechar. Quer uma recomendação?", cart=cart)
        session["pending_checkout"] = cart
        lines = "\n".join(f"- {i['quantidade']}x {i['nome']} — {_brl(i['preco'] * i['quantidade'])}" for i in cart["items"])
        return self._reply(f"Confere pra fechar?\n{lines}\nTotal: {_brl(cart['total'])}. Responda sim para confirmar ou não para cancelar.",
                           cart=cart, confirmation={"total": cart["total"], "items": cart["items"]})

    def _confirm_checkout(self, session: dict, session_id: str, token: str | None) -> dict:
        if not session.get("pending_checkout"):
            return self._ask_confirmation(session, token)
        key = f"agent-{session_id}-{uuid.uuid5(uuid.NAMESPACE_URL, str(session['pending_checkout']))}"
        result = self.client.finalizar_compra(token, key)
        if not result.get("ok"):
            return self._reply(result.get("message", "Não consegui finalizar a compra."))
        session["pending_checkout"] = None
        order = result.get("order") or {}
        code = order.get("orderCode") or order.get("orderId") or ""
        return self._reply(f"Pedido confirmado{code and ' — código ' + str(code)}. A loja já recebeu e vai preparar. Obrigado!",
                           order=order, cart={"items": [], "total": 0}, tool_status="finalizar_compra")

    @staticmethod
    def _reply(answer: str, **extra) -> dict:
        return {"answer": answer, "products": [], "cart": None, "actions": [], **extra}

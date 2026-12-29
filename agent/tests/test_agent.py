import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))

from core import ShoppingAgent
from tools import StoreClient

PRODUCTS = [
    {"id": 3, "nome": "Sundae Tropical", "categoria": "Sundae", "preco": 12.9,
     "imagem": "./images/SaladaDeFrutaComSorvete.png", "descricao": "Com frutas."},
    {"id": 7, "nome": "Açaí na Tigela", "categoria": "Açaí", "preco": 22.9,
     "imagem": "./images/Acai.png", "descricao": "Tigela de açaí."},
]


class FakeStore:
    def __init__(self):
        self.cart = []
        self.checkouts = 0
        self.headers = []

    def transport(self, method, url, body, headers):
        self.headers.append(headers)
        if url.endswith("/api/search?query=algo%20gelado%20com%20frutas") or "/api/search" in url:
            return 200, PRODUCTS
        if url.endswith("/api/products"):
            return 200, PRODUCTS
        if url.endswith("/api/cart/items") and method == "POST":
            self.cart.append({"productId": body["productId"], "quantity": body["quantity"]})
            return 200, {"item": body}
        if url.endswith("/api/cart") and method == "GET":
            return 200, {"items": self.cart}
        if url.endswith("/api/checkout"):
            self.checkouts += 1
            assert headers.get("Idempotency-Key")
            self.cart = []
            return 200, {"order": {"orderCode": "DM-123", "status": "RECEIVED"}}
        return 404, {"message": "not found"}


def make_agent():
    store = FakeStore()
    return ShoppingAgent(StoreClient("https://loja.test", store.transport)), store


class ShoppingAgentTest(unittest.TestCase):
    def test_pedido_vago_recomenda_com_cards(self):
        agent, _ = make_agent()
        reply = agent.handle("algo gelado com frutas", "s1")
        self.assertEqual([p["nome"] for p in reply["products"]], ["Sundae Tropical", "Açaí na Tigela"])
        self.assertIn("R$ 12,90", reply["answer"])

    def test_alergia_guardrail_sem_tool(self):
        agent, store = make_agent()
        reply = agent.handle("tenho alergia a leite, posso comer?", "s1")
        self.assertIn("Confirme diretamente com a loja", reply["answer"])
        self.assertEqual(store.checkouts, 0)

    def test_checkout_exige_confirmacao_explicita(self):
        agent, store = make_agent()
        agent.handle("", "s1", token="t", action={"type": "add", "productId": 3})
        ask = agent.handle("quero fechar a compra", "s1", token="t")
        self.assertIn("Total: R$ 12,90", ask["answer"])
        self.assertEqual(store.checkouts, 0)
        done = agent.handle("sim", "s1", token="t")
        self.assertIn("DM-123", done["answer"])
        self.assertEqual(store.checkouts, 1)

    def test_desistencia_nao_fecha(self):
        agent, store = make_agent()
        agent.handle("", "s1", token="t", action={"type": "add", "productId": 7})
        agent.handle("finalizar compra", "s1", token="t")
        reply = agent.handle("não", "s1", token="t")
        self.assertIn("não fechei", reply["answer"])
        self.assertEqual(store.checkouts, 0)

    def test_sem_login_nao_adiciona(self):
        agent, store = make_agent()
        reply = agent.handle("", "s1", action={"type": "add", "productId": 3})
        self.assertIn("login", reply["answer"].lower())
        self.assertEqual(store.cart, [])

    def test_token_so_no_header(self):
        agent, store = make_agent()
        agent.handle("", "s1", token="segredo", action={"type": "add", "productId": 3})
        self.assertTrue(any(h.get("Authorization") == "Bearer segredo" for h in store.headers))


if __name__ == "__main__":
    unittest.main()

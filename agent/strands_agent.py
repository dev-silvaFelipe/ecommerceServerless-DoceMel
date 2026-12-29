"""Agente Strands da Doce Mel (produção no Bedrock AgentCore Runtime).

As tools chamam as mesmas APIs REST da loja. O token Cognito do cliente é
guardado em variável de contexto por invocação e nunca entra no prompt.
Requer: pip install -r requirements.txt e credenciais AWS com Bedrock.
"""
from __future__ import annotations

import contextvars
import json

from core import SYSTEM_PROMPT, ShoppingAgent
from tools import StoreClient

_token: contextvars.ContextVar[str | None] = contextvars.ContextVar("cliente_token", default=None)
_client = StoreClient()
_fallback = ShoppingAgent(_client)


def build_agent():
    from strands import Agent, tool
    from strands.models import BedrockModel

    @tool
    def buscar_produtos(consulta: str) -> str:
        """Busca produtos do cardápio por desejo, ocasião ou categoria."""
        return json.dumps(_client.buscar_produtos(consulta), ensure_ascii=False)

    @tool
    def ver_carrinho() -> str:
        """Mostra os itens atuais do carrinho do cliente logado."""
        return json.dumps(_client.ver_carrinho(_token.get()), ensure_ascii=False)

    @tool
    def adicionar_item(product_id: int, quantity: int = 1) -> str:
        """Adiciona um produto ao carrinho do cliente logado."""
        return json.dumps(_client.adicionar_item(_token.get(), product_id, quantity), ensure_ascii=False)

    @tool
    def remover_item(product_id: int) -> str:
        """Remove um produto do carrinho do cliente logado."""
        return json.dumps(_client.remover_item(_token.get(), product_id), ensure_ascii=False)

    @tool
    def consultar_pedido(order_id: str) -> str:
        """Consulta o status de um pedido do cliente logado."""
        return json.dumps(_client.consultar_pedido(_token.get(), order_id), ensure_ascii=False)

    # finalizar_compra NÃO é tool livre do modelo: o checkout só acontece
    # pelo núcleo determinístico após confirmação explícita do cliente.
    model = BedrockModel(model_id="amazon.nova-lite-v1:0", temperature=0.2)
    return Agent(model=model, system_prompt=SYSTEM_PROMPT,
                 tools=[buscar_produtos, ver_carrinho, adicionar_item, remover_item, consultar_pedido])


def invoke(payload: dict) -> dict:
    """Entrypoint comum: AgentCore, servidor local e testes usam o mesmo formato."""
    message = str(payload.get("message") or payload.get("prompt") or "")
    session_id = str(payload.get("sessionId") or "default")
    token = payload.get("token")
    action = payload.get("action")
    _token.set(token)
    # Ações e confirmação de checkout passam sempre pelo núcleo seguro.
    if action or _fallback.sessions.get(session_id, {}).get("pending_checkout"):
        return _fallback.handle(message, session_id, token, action)
    try:
        agent = build_agent()
        result = agent(message)
        structured = _fallback.handle(message, session_id, token, action)
        structured["answer"] = str(result)
        return structured
    except Exception:
        # Sem Strands/Bedrock (local, CI), o núcleo determinístico responde.
        return _fallback.handle(message, session_id, token, action)

# Agente de compras Doce Mel (Desafio 3)

Agente conversacional com checkout, usando **Strands Agents** no
**Amazon Bedrock AgentCore Runtime**, sobre as APIs existentes da loja.

## Arquitetura

```text
Widget de chat (cards/confirmação)
  -> POST /api/agent (Lambda proxy, SigV4, sem credencial no navegador)
  -> AgentCore Runtime (Strands + Bedrock)
  -> tools REST: /api/search, /api/products, /api/cart*, /api/checkout, /api/orders/{id}
```

- `tools.py` — cliente fino das APIs; transport injetável para testes.
- `core.py` — regras que não dependem do modelo: guardrails de
  alergia/saúde/credenciais, confirmação explícita antes do checkout,
  idempotency key por sessão/carrinho e resposta estruturada
  (`answer`, `products`, `cart`, `confirmation`, `actions`) para o chat.
- `strands_agent.py` — agente Strands com tools `buscar_produtos`,
  `ver_carrinho`, `adicionar_item`, `remover_item`, `consultar_pedido`.
  `finalizar_compra` não é tool livre do modelo: só o núcleo executa,
  após o cliente confirmar itens e total.
- `app.py` — entrypoint AgentCore (`BedrockAgentCoreApp`) ou servidor
  local stdlib com o mesmo contrato.

Autenticação: o token Cognito do cliente logado vai apenas no header
`Authorization` das chamadas de carrinho/checkout/pedidos. Nunca entra no
prompt, nunca é logado, não é persistido. Sem login, o agente recomenda
produtos e pede login para comprar.

## Testar local (sem AWS)

```bash
cd agent
python3 -m unittest discover -s tests -v
DOCE_MEL_API_URL=https://d21cxgfoy5dj1f.cloudfront.net python3 app.py
curl -X POST http://localhost:8080/ -H 'Content-Type: application/json' \
  -d '{"message":"algo gelado com frutas","sessionId":"teste-local-12345678901234567890"}'
```

Sem Strands/Bedrock instalados, o núcleo determinístico responde com a
mesma interface (fallback local/Lambda). Com `pip install -r
requirements.txt` e credenciais AWS, o modelo Strands orquestra as tools.

## Deploy no AgentCore (depende da conta de Felipe)

Pré-requisitos: AgentCore CLI nova (`npm install -g @aws/agentcore`),
Node 20.12+, `uv`, Python 3.10+, credenciais AWS e modelo Bedrock
liberado na região escolhida (validar `sa-east-1`; exemplos oficiais usam
`us-west-2`).

```bash
export AWS_REGION=us-west-2   # ou sa-east-1 se o modelo estiver liberado
agentcore create --name DoceMelShoppingAgent --template agent-python-strands
# copiar agent/*.py para app/agent/ do projeto gerado, requirements.txt incluso
agentcore dev                 # teste local do runtime
agentcore deploy
agentcore status --json       # pegar o runtime ARN
```

Depois, deploy da infra da loja com o ARN:

```bash
AGENT_RUNTIME_ARN=<arn> npx cdk deploy   # em infra/, feito por Felipe
```

Sem `AGENT_RUNTIME_ARN`, `/api/agent` responde 501 e o chat usa o
assistente RAG atual — nada quebra.

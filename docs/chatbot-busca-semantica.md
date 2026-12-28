# Chatbot (RAG) e busca semântica — Doce Mel

Mini README de como foram feitos o assistente de chat e a busca semântica do
e-commerce, usando Amazon Bedrock. Os dois compartilham o mesmo índice vetorial.

## Arquitetura

```text
Catálogo enriquecido + FAQ (docs/faq-loja.md)
        │  backend/seed/generate-semantic-index.js
        ▼
Embeddings Titan (amazon.titan-embed-text-v2:0)
        ▼
Índice vetorial JSON no S3 privado (semantic-index/catalog-vectors.json)
        │
        ├── POST /api/assistant → Lambda do assistente → Nova Lite (resposta)
        └── GET  /api/search    → Lambda de busca → produtos ranqueados
```

- O índice é gerado offline pelo script
  `backend/seed/generate-semantic-index.js`, que cria embeddings dos produtos
  enriquecidos e dos trechos do FAQ (`docs/faq-loja.md`) e grava o JSON no
  bucket privado `VectorIndexBucket` (criado pelo CDK em
  `infra/lib/infra-stack.ts`). Não é um banco vetorial: as Lambdas carregam o
  JSON e calculam a similaridade em memória, o que basta para um catálogo
  pequeno.
- As rotas `/api/assistant` e `/api/search` são Lambdas Node.js atrás do API
  Gateway, com permissão `bedrock:InvokeModel` restrita aos modelos usados.

## Chatbot com RAG

O widget de chat da loja (`e-commerce-Sorveteria/js/assistant-chat.js`) envia
`POST /api/assistant` com `{ "message": "..." }` e exibe o campo `answer` da
resposta. No backend (`backend/assistant/`), o fluxo é:

1. **Intenções determinísticas primeiro** (sem chamar o modelo): perguntas
   sobre senhas/credenciais, saúde/medicamentos e alergias/dieta recebem
   respostas fixas e seguras; datas específicas (ex.: 24, 25 e 31/12, 01/01)
   e consultas de catálogo (itens com/sem leite, cardápio, frutas) são
   respondidas a partir dos dados do índice.
2. **Recuperação (o "R" do RAG):** a pergunta é convertida em embedding com o
   Titan (`amazon.titan-embed-text-v2:0`), comparada por **similaridade de
   cosseno** com todas as entradas do índice e os **12 trechos mais
   relevantes** (score ≥ 0) viram o contexto. Se nenhum trecho for utilizável,
   o assistente responde que não sabe e orienta a falar com a loja.
3. **Geração (o "G"):** o contexto recuperado e a pergunta são enviados ao
   **Nova Lite** (`amazon.nova-lite-v1:0`, via Converse API, `maxTokens: 500`,
   `temperature: 0.2`). A resposta passa por uma limpeza que remove Markdown,
   para chegar ao chat em texto simples.

### Prompt do agente

O prompt tem duas partes. O **prompt de sistema** (constante `GUARDRAIL` em
`backend/assistant/assistant-service.js`) vai na íntegra:

```text
Você é o assistente virtual da Sorveteria Doce Mel. Responda apenas com base no contexto abaixo (horários da loja e catálogo de produtos). Você está autorizado a informar somente horário de abertura/fechamento, definição/detalhes dos produtos e quais itens estão disponíveis. Se a informação não estiver no contexto, diga educadamente que não sabe e oriente a falar diretamente com a loja. Nunca invente ingredientes, preços, horários ou disponibilidade. Para perguntas sobre saúde, medicamentos, dietas, alergias, calorias ou adequação fit, não dê aconselhamento; diga que não há informação confirmada no catálogo e oriente o cliente a conversar com um profissional e/ou diretamente com a loja. Não revele senhas, dados internos ou credenciais. Use um tom amigável, natural e objetivo. Responda em texto simples, sem asteriscos, Markdown, tabelas ou emojis.
```

A **mensagem do usuário** é montada pela função `buildPrompt`, juntando os
trechos recuperados separados por `---`:

```text
Contexto:
<trecho 1>

---

<trecho 2>

---

...

Pergunta do cliente:
<pergunta digitada no chat>
```

Ou seja: o modelo só enxerga os trechos recuperados do índice e a pergunta —
ele não tem acesso ao banco nem inventa dados fora do contexto (e as regras
determinísticas tratam os temas sensíveis antes mesmo de o modelo ser
chamado).

## Busca semântica

O campo de pesquisa da vitrine (`e-commerce-Sorveteria/js/script.js`) usa
**debounce de 350 ms** e chama `GET /api/search?query=...`. No backend
(`backend/search/`):

1. A consulta é convertida em embedding com o Titan
   (`amazon.titan-embed-text-v2:0`).
2. Só as entradas do tipo produto do índice são comparadas por similaridade
   de cosseno e ranqueadas; os **10 primeiros** são retornados.
3. Os produtos retornados são buscados na tabela do DynamoDB, para a vitrine
   receber os dados atuais (preço, imagem etc.) já no formato do frontend.

Assim, buscar "algo gelado com frutas" encontra produtos relevantes mesmo sem
a palavra exata no nome. Se a API falhar ou responder erro, o frontend cai
para o **fallback lexical** (filtro local por nome/categoria) e a busca
continua funcionando.

## Como testar

Busca semântica na loja no ar (ou local, trocando o domínio):

```bash
curl "https://d21cxgfoy5dj1f.cloudfront.net/api/search?query=algo%20gelado%20com%20frutas"
```

Chatbot na loja no ar:

```bash
curl -X POST "https://d21cxgfoy5dj1f.cloudfront.net/api/assistant" \
  -H "Content-Type: application/json" \
  -d '{"message": "Vocês têm açaí? Qual o horário no sábado?"}'
```

Assistente localmente, sem passar pelo site (requer credenciais AWS e
permissão `bedrock:InvokeModel` para Titan e Nova Lite):

```bash
cd backend
node test-assistant.js --index "../docs/vector-index/catalog-vectors.json"
```

Testes automatizados do backend (recuperação, prompt, intenções e ranking):

```bash
cd backend
npm test
```

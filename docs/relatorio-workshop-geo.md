# Relatório do Workshop de GEO

## Objetivo

Avaliar se o catálogo da Sorveteria Doce Mel pode ser encontrado e interpretado por mecanismos de busca e agentes de IA.

## Preparação do catálogo

O catálogo contém 8 produtos com nome, categoria, preço, imagem, disponibilidade, descrição, descrição enriquecida, palavras-chave, ocasiões e ingredientes conhecidos. Os dados factuais são usados como fonte prioritária e o conteúdo gerado não substitui a revisão humana.

Os ingredientes conhecidos foram revisados e não há mais campo de status “por revisar” no catálogo.

## GEO e JSON-LD

A página inicial inclui JSON-LD gerado a partir do catálogo atual:

- entidade `Store`;
- entidade `Product` para cada item;
- nome, categoria, descrição, imagem, SKU e marca;
- preço, moeda, disponibilidade e condição da oferta;
- horário de funcionamento;
- palavras-chave enriquecidas.

O JSON-LD pode ser regenerado com:

```powershell
python scripts/generate-geo-jsonld.py
```

## Validação realizada

- Catálogo enriquecido: 8 produtos.
- JSON-LD regenerado a partir do catálogo.
- Índice vetorial gerado com Titan Embeddings e enviado ao bucket S3 privado.
- Cópia local do índice mantida em `docs/vector-index/catalog-vectors.json`.
- API `/api/search` testada diretamente no API Gateway e pela URL do CloudFront.
- Rotas RAG testadas diretamente no API Gateway com chamadas reais ao Bedrock.
- Busca semântica integrada ao campo de busca do frontend, com fallback lexical em falha de rede/API.
- Testes unitários do backend cobrem recuperação, payload inválido, fallback e respostas determinísticas de catálogo/datas.
- A CLI `backend/test-assistant.js` permite repetir testes reais com credenciais locais e um índice local ou S3.

## Limitações

- O JSON-LD e o catálogo devem ser regenerados/atualizados juntos.
- Ingredientes e informações nutricionais exigem confirmação da loja.
- A busca semântica depende do índice vetorial atualizado e das permissões Bedrock/S3.
- Validação visual do chat pode exigir atualização pública do frontend; a publicação depende das políticas de CloudFront da organização.

## Atualização — llms.txt, robots e sitemap (antes/depois)

Antes: catálogo enriquecido e JSON-LD Store/Product na página inicial, mas sem `llms.txt`, sem sitemap e com `robots.txt` genérico, sem menção explícita a crawlers de IA.

Depois (arquivos no frontend, aguardando deploy para ir ao ar):

- `e-commerce-Sorveteria/llms.txt`: resumo da loja para agentes de IA, com horários, link do catálogo em JSON e lista de produtos/preços gerada a partir de `products.json` (sem inventar ingredientes ou disponibilidade).
- `e-commerce-Sorveteria/robots.txt`: libera explicitamente GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, Claude-Web, PerplexityBot, Google-Extended e CCBot no catálogo público, mantendo painel e autenticação bloqueados; referencia o sitemap.
- `e-commerce-Sorveteria/sitemap.xml`: página principal, página "como fiz", `products.json` e `llms.txt`.

Como validar após o deploy: acessar `/llms.txt`, `/robots.txt` e `/sitemap.xml` na URL da loja; testar o JSON-LD no Rich Results Test do Google; perguntar a um agente de IA com navegação por sorveterias/produtos da Doce Mel e conferir se preços e horários citados batem com o catálogo.

Limitação honesta: GEO aumenta a chance de ser encontrado/citado por agentes, mas não garante citação; preços e disponibilidade continuam tendo o catálogo da loja como fonte autoritativa.

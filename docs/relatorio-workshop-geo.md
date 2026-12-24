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

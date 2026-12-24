# Relatorio do Workshop de GEO

## Objetivo

Avaliar se o catalogo da Sorveteria Doce Mel esta preparado para ser encontrado e interpretado por mecanismos de busca e agentes de IA.

## Catalogo revisado

O catalogo contem 8 produtos com:

- nome;
- categoria;
- preco;
- imagem;
- disponibilidade;
- descricao oficial;
- descricao enriquecida;
- palavras-chave;
- ocasioes;
- ingredientes conhecidos;
- status de revisao dos ingredientes.

Os dados factuais devem prevalecer sobre textos gerados. Ingredientes permanecem marcados como pendentes de revisao e nao devem ser apresentados como confirmados pela loja.

## Estruturacao para GEO

A pagina inicial inclui JSON-LD gerado a partir do catalogo atual, com:

- entidade `Store`;
- entidade `Product` para cada item;
- nome, categoria, descricao, imagem, SKU e marca;
- preco, moeda, disponibilidade e condicao da oferta;
- horario de funcionamento da loja;
- palavras-chave enriquecidas.

O JSON-LD pode ser regenerado com:

```powershell
python scripts/generate-geo-jsonld.py
```

## Observacoes

- A disponibilidade no JSON-LD deve continuar vindo do campo `disponivel`.
- Ingredientes conhecidos devem ser publicados apenas a partir dos dados revisados e a composicao atual deve ser confirmada com a loja.
- O JSON-LD nao substitui a revisao humana do catalogo.
- O conteudo deve ser atualizado junto ao catalogo para evitar divergencias entre HTML, API e dados estruturados.

## Validacao realizada

- Catalogo enriquecido: 8 produtos.
- Estrutura JSON-LD regenerada a partir do catalogo.
- Deploy da infraestrutura concluido.
- Indice vetorial criado e enviado ao S3 privado.
- Rotas `/api/search` e `/api/assistant` existentes no API Gateway.
- Busca e assistente testados diretamente no API Gateway apos o upload do indice.

## Pontos pendentes

- Revisao humana dos ingredientes pendentes.
- Integracao da busca semantica ao campo de busca do frontend.
- Validacao visual do chat apos o frontend receber uma versao publicada.
- Monitoramento continuo de divergencias entre catalogo, JSON-LD e respostas do agente.

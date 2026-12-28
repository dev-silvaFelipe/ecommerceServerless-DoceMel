# Doce Mel — E-Commerce Serverless na AWS

Loja virtual headless da sorveteria artesanal **Doce Mel**, evoluída para uma arquitetura **Serverless orientada a eventos na AWS**, utilizando infraestrutura como código com **AWS CDK (TypeScript)**, frontend estático em **HTML, CSS e JavaScript puro**, **autenticação personalizada com AWS Amplify Auth v6 + Amazon Cognito**, e **quadro de pedidos protegido pelo grupo `STORE_STAFF`**.

## Entrega do desafio

- **Loja publicada:** [https://d21cxgfoy5dj1f.cloudfront.net](https://d21cxgfoy5dj1f.cloudfront.net)

---

## 1. Descrição do Projeto

- **Catálogo público** armazenado no Amazon DynamoDB (`GET /api/products`).
- **Autenticação personalizada na própria loja** via modal integrado utilizando **AWS Amplify Auth v6** diretamente contra o **Amazon Cognito User Pool** (fluxo SRP, sem redirecionamento para Hosted UI).
- **Perfis de acesso:** clientes autenticados sem grupo administrativo e funcionários no grupo Cognito `STORE_STAFF`, com validação rigorosa no backend.
- **Carrinho persistente** por usuário autenticado no DynamoDB (`CartsTable`).
- **Checkout transacional e idempotente** com recálculo de preços no backend em centavos inteiros, código curto diário de 4 dígitos e captura autoritativa de dados do cliente.
- **Quadro Kanban da sorveteria** ([painel-loja.html](e-commerce-Sorveteria/painel-loja.html)) com etapas Recebido, Fazendo e Feito, movimentação por arraste ou botões, pedidos retirados/cancelados em arquivo e atualização automática a cada 15 segundos.
- **Processamento assíncrono orientado a eventos** usando Transactional Outbox + DynamoDB Streams + Amazon EventBridge + Amazon SQS + DLQs.

---

## 2. Tecnologias Utilizadas

- **Frontend:** HTML5, CSS3, JavaScript (ES6+ sem frameworks) + bundle estático do `aws-amplify` v6 gerado via `esbuild` (`e-commerce-Sorveteria/js/auth-bundle.js`).
- **Infraestrutura como Código:** AWS CDK v2 (TypeScript).
- **Computação:** AWS Lambda (Node.js 24, 256 MB, bundling via `esbuild` com AWS SDK v3).
- **API & Borda:** Amazon API Gateway (HTTP API v2), Amazon CloudFront (HTTPS + OAC), Amazon S3 (bucket privado).
- **Banco de Dados:** Amazon DynamoDB (On-Demand + GSIs `UserOrdersIndex` e `StoreOrdersIndex` + Streams + TTL).
- **Autenticação:** Amazon Cognito User Pool (fluxo `ALLOW_USER_SRP_AUTH` sem Client Secret, grupo `STORE_STAFF` e `HttpJwtAuthorizer`).
- **Eventos e Mensageria:** Amazon EventBridge (`CommerceEventBus`), Amazon SQS (`OrderProcessingQueue` e DLQs).
- **Monitoramento:** Amazon CloudWatch Logs e CloudWatch Alarms.
- **Testes:** `node:test` (backend) e Jest + `aws-cdk-lib/assertions` (infraestrutura).

---

## 3. Arquitetura

O diagrama de arquitetura está disponível em [PDF para entrega](docs/architecture/architecture.pdf), [imagem PNG](docs/architecture/architecture.png) e [fonte Mermaid editável](docs/architecture/architecture.mmd).

### Fluxo Síncrono
1. O cliente ou funcionário acessa `https://<cloudfront-domain>` e recebe os arquivos estáticos do **Amazon S3 privado** protegido por **Origin Access Control (OAC)**.
2. A autenticação acontece no modal da própria loja via **AWS Amplify Auth v6** diretamente contra o **Cognito User Pool** usando SRP.
3. Chamadas para `/api/*` passam pelo **CloudFront** com cache desabilitado (`CachingDisabled`) e encaminhamento do cabeçalho `Authorization: Bearer <ACCESS_TOKEN>` até o **API Gateway HTTP API**.
4. O `HttpJwtAuthorizer` valida assinatura JWT, emissor e Client ID; as Lambdas validam adicionalmente `token_use === "access"`, `iss`, `client_id`, `sub` e `cognito:groups` (rejeitando ID Tokens).

### Fluxo Assíncrono (Orientado a Eventos)
1. Ao finalizar a compra (`POST /api/checkout`), o pedido (`storeId: "DOCE_MEL"`, `status: "PENDING"`), a chave de idempotência, o evento `OrderCreated` (tabela `Outbox`) e a remoção dos itens do carrinho são gravados atomicamente com `TransactWriteItems`.
2. O **DynamoDB Stream** da tabela `Outbox` aciona a Lambda `PublishOrderEvent`, que publica `OrderCreated` no barramento `CommerceEventBus` do **EventBridge**.
3. A regra `OrderCreatedToProcessingQueue` encaminha o evento para `OrderProcessingQueue` no **SQS**.
4. A Lambda `ProcessOrder` consome a fila com `ReportBatchItemFailures`, transiciona o pedido de forma idempotente (`PENDING` → `PROCESSING` → `RECEIVED`) e registra `processedAt` e `statusHistory`.
5. Quando o funcionário atualiza o status no painel (`PATCH /api/admin/orders/{orderId}/status`), a Lambda `AdminUpdateOrderStatus` atualiza o pedido e grava um evento `OrderStatusUpdated` na tabela `Outbox` na mesma transação atômica, publicando no `CommerceEventBus` para auditoria no CloudWatch (`/aws/events/doce-mel-order-status`).

---

## 4. Login Personalizado e Amplify Auth v6

### Como funciona
- Ao clicar em **Entrar** no cabeçalho (ou ao tentar adicionar itens ao carrinho sem sessão), abre-se um modal centralizado sobre a página com fundo escurecido/desfocado e identidade visual Doce Mel.
- O modal permite alternar sem sair da página entre:
  - **Entrar** (`signIn()` via SRP)
  - **Criar conta** (`signUp()` — cadastro público cria sempre cliente comum, sem seleção de grupo)
  - **Confirmar cadastro** (`confirmSignUp()` e `resendSignUpCode()`)
  - **Esqueci minha senha** (`resetPassword()` e `confirmResetPassword()`)
- A sessão é gerenciada integralmente pelo Amplify (`fetchAuthSession()`, `getCurrentUser()`, `fetchUserAttributes()`, `signOut()`), sem armazenar senhas ou tokens manualmente em `localStorage`/`sessionStorage`.
- As requisições privadas enviam exclusivamente o **Access Token**: `Authorization: Bearer <ACCESS_TOKEN>`.

### Como configurar e empacotar o Amplify Auth
1. Após implantar a infraestrutura autorizada, sincronize os identificadores públicos do Cognito a partir dos Outputs do CloudFormation:
   ```powershell
   npm run sync:auth-config -- --stack InfraStack --region us-east-1
   ```
   O comando acima apenas mostra a configuração. Para gravar `e-commerce-Sorveteria/js/auth-config.js`, acrescente `--write`. Também aceita `--profile PERFIL`. *(Nunca utilizar Client Secret no navegador.)*
2. Para gerar/atualizar o bundle estático do Amplify Auth v6 (`e-commerce-Sorveteria/js/auth-bundle.js`) com `esbuild`:
   ```bash
   npm install
   npm run build:frontend
   ```
   A pasta `node_modules` permanece fora de `e-commerce-Sorveteria/` e também é ignorada pelo `BucketDeployment` no CDK.

---

## 5. Perfis de Usuário e Provisionamento Administrativo (`STORE_STAFF`)

- **Cliente:** qualquer usuário autenticado que não pertença ao grupo administrativo; o cadastro público não concede grupos Cognito.
- **`STORE_STAFF`:** grupo do Cognito User Pool criado via CDK (`StoreStaffGroup`). Qualquer usuário autenticado que pertença ao grupo pode acessar o painel e as rotas `/api/admin/*`; o backend valida o grupo em cada requisição.

### Como criar a conta inicial de funcionário (sem senhas hardcoded)
Utilize o script administrativo [backend/seed/provision-staff.js](backend/seed/provision-staff.js), que executa `AdminCreateUser` e `AdminAddUserToGroup` usando suas credenciais AWS locais (IAM com permissão `cognito-idp:AdminCreateUser` e `cognito-idp:AdminAddUserToGroup` no User Pool):

```powershell
# PowerShell (Windows)
$env:USER_POOL_ID = "<CognitoUserPoolId>"
$env:STAFF_EMAIL = "SUBSTITUA_PELO_EMAIL_DO_FUNCIONARIO"
$env:STAFF_NAME = "Equipe Doce Mel"
cd backend
node seed/provision-staff.js
```

```bash
# Bash (Linux/macOS)
USER_POOL_ID="<CognitoUserPoolId>" STAFF_EMAIL="SUBSTITUA_PELO_EMAIL_DO_FUNCIONARIO" STAFF_NAME="Equipe Doce Mel" node backend/seed/provision-staff.js
```

- O Cognito enviará uma senha temporária aleatória por e-mail; no primeiro login, o funcionário definirá sua própria senha.
- **Nunca** armazene senhas, chaves AWS ou tokens em arquivos do repositório ou no `README.md`.

### Como adicionar um usuário existente ao grupo `STORE_STAFF`
Via script (`provision-staff.js` trata `UsernameExistsException` e vincula o usuário ao grupo) ou diretamente pela AWS CLI:

```bash
aws cognito-idp admin-add-user-to-group \
  --user-pool-id "<CognitoUserPoolId>" \
  --username "USUARIO_DO_COGNITO" \
  --group-name "STORE_STAFF"
```

---

## 6. Painel Administrativo e Autorização

### Como acessar
- O item **Entrar** aparece no cabeçalho com estilo de badge. Após autenticar com qualquer conta membro de `STORE_STAFF`, a aplicação abre `painel-loja.html`; o cabeçalho não oferece um link administrativo.
- Ao acessar `painel-loja.html`:
  - Usuários não autenticados veem a tela solicitando login.
  - Usuários sem o grupo `STORE_STAFF` recebem aviso de permissão insuficiente e voltam para `index.html`.
  - O backend valida a associação ao grupo em todas as rotas `/api/admin/*`.

### Como funciona a autorização no Backend
1. O **API Gateway HTTP API** valida assinatura JWT, emissor e `client_id` via `DoceMelJwtAuthorizer` (sem exigir o antigo escopo OAuth2 `doce-mel-api/access`, garantindo compatibilidade nativa com SRP).
2. O utilitário `getAuthContext` / `requireStaffAuth` em [backend/shared/http.js](backend/shared/http.js) verifica:
   - `claims.token_use === "access"` (**rejeita ID Tokens** com `401`).
   - `claims.iss === COGNITO_ISSUER` e `claims.client_id === COGNITO_CLIENT_ID` (`401` se divergentes).
   - `claims.sub` válido (`401` se ausente).
   - Presença de `STORE_STAFF` em `claims["cognito:groups"]` nas rotas administrativas (**retorna `403`** para usuários sem o grupo).
3. O `storeId` (`"DOCE_MEL"`) é definido exclusivamente pelo backend; qualquer `storeId` enviado pelo navegador é ignorado.

---

## 7. Rotas da API

Todas as rotas são consumidas via CloudFront em `/api/*`.

| Método | Rota | Autenticação / Perfil | Lambda | Descrição |
| --- | --- | --- | --- | --- |
| `GET` | `/api/products` | Pública | `GetProductsFunction` | Lista todos os produtos do catálogo. |
| `GET` | `/api/me` | Access Token JWT | `GetMeFunction` | Retorna `id`, `groups` e `isStaff` do usuário autenticado. |
| `GET` | `/api/cart` | Access Token JWT | `GetCartFunction` | Lista itens do carrinho do usuário (`Query` + paginação). |
| `POST` | `/api/cart/items` | Access Token JWT | `AddCartItemFunction` | Valida produto em `Products` e soma quantidade (`1..99`). |
| `PATCH` | `/api/cart/items/{productId}` | Access Token JWT | `UpdateCartItemFunction` | Atualiza quantidade (`1..99`) de item no carrinho. |
| `DELETE` | `/api/cart/items/{productId}` | Access Token JWT | `RemoveCartItemFunction` | Remove item do carrinho do usuário. |
| `POST` | `/api/checkout` | Access Token JWT | `CheckoutFunction` | Cria pedido (`storeId: DOCE_MEL`), calcula em centavos, idempotência e Outbox. |
| `GET` | `/api/orders` | Access Token JWT | `GetOrdersFunction` | Lista pedidos do próprio cliente via GSI `UserOrdersIndex`. |
| `GET` | `/api/orders/{orderId}` | Access Token JWT | `GetOrderFunction` | Detalhes do pedido validando propriedade (`404` se de terceiros). |
| `GET` | `/api/admin/orders` | Access Token + `STORE_STAFF` | `AdminGetOrdersFunction` | Lista pedidos da loja via GSI `StoreOrdersIndex` (paginação e filtro `status`). |
| `GET` | `/api/admin/orders/{orderId}` | Access Token + `STORE_STAFF` | `AdminGetOrderFunction` | Consulta detalhes completos do pedido, cliente e histórico. |
| `PATCH` | `/api/admin/orders/{orderId}/status` | Access Token + `STORE_STAFF` | `AdminUpdateOrderStatusFunction` | Valida transição, atualiza status + histórico e grava evento Outbox. |

### Como consultar e atualizar pedidos no painel
- **Quadro Kanban:** consulta todas as páginas do endpoint `/api/admin/orders` e atualiza automaticamente a cada 15 segundos. `PENDING`, `PROCESSING` e `RECEIVED` aparecem em **Recebido**; `PREPARING` em **Fazendo**; `READY` em **Feito** (pronto para retirada). Pedidos `DELIVERED` e `CANCELLED` ficam em áreas de arquivo separadas.
- **Listagem paginada:** `GET /api/admin/orders?limit=50&includeSummary=false&nextToken=...` consulta o GSI `StoreOrdersIndex` (`storeId = "DOCE_MEL"`), evitando `Scan`.
- **Transições válidas de status** (`PATCH /api/admin/orders/{orderId}/status` com `{ "status": "..." }`):
  - `PENDING` → `PROCESSING` | `RECEIVED` | `CANCELLED`
  - `PROCESSING` → `RECEIVED` | `CANCELLED`
  - `RECEIVED` → `PREPARING` | `CANCELLED`
  - `PREPARING` → `READY` | `CANCELLED`
  - `READY` → `DELIVERED` | `CANCELLED`
  - `DELIVERED` e `CANCELLED` são estados finais (novas transições retornam `400`).
- **Atualização automática:** o painel consulta novos pedidos a cada **15 segundos** e também disponibiliza o botão **Atualizar**.

---

## 8. Estrutura das Tabelas DynamoDB

| Tabela | Partition Key | Sort Key | Índices / Recursos | Finalidade |
| --- | --- | --- | --- | --- |
| `ProductsTable` | `id` (Number) | — | — | Catálogo oficial de produtos e preços. |
| `CartsTable` | `userId` (String) | `productId` (Number) | — | Carrinho persistente isolado por `sub` do Cognito. |
| `OrdersTable` | `orderId` (String) | — | `UserOrdersIndex` (`userId` + `createdAt`) e `StoreOrdersIndex` (`storeId` + `createdAt`) | Pedidos com snapshot de itens, dados do cliente, `storeId`, status e `statusHistory`. |
| `OrderCodeCountersTable` | `date` (String) | — | — | Contador atômico para códigos curtos diários (`0001`..`9999`). |
| `IdempotencyTable` | `idempotencyId` (String) | — | TTL `expiresAt` | Evita pedidos duplicados por tentativa de checkout. |
| `OutboxTable` | `eventId` (String) | — | Stream `NEW_IMAGE` + TTL `expiresAt` | Garante publicação atômica de `OrderCreated` e `OrderStatusUpdated`. |

---

## 9. Instalação, Testes e Comandos CDK

Pré-requisitos: **Node.js 24+**, **AWS CLI** e **AWS CDK CLI**.

```bash
# 1. Instalar dependências do bundle frontend (Amplify Auth v6 + esbuild) e gerar auth-bundle.js
npm install
npm run build:frontend

# 2. Instalar dependências do backend e executar testes
cd backend
npm install
npm test

# 3. Instalar dependências do CDK, compilar, testar e sintetizar
cd ../infra
npm install
npm run build
npm test
npx cdk synth
npx cdk diff
```

### Seed de produtos
```powershell
$env:PRODUCTS_TABLE = "<ProductsTableName>"
cd backend
node seed/import-products.js
```

### Deploy (apenas quando autorizado)
```bash
cd infra
npx cdk deploy
```

> **Observação sobre pedidos legados:** pedidos criados antes da inclusão de `storeId` não aparecerão no índice `StoreOrdersIndex` até possuírem `storeId: "DOCE_MEL"`. Os novos pedidos criados via checkout ou atualizados por `ProcessOrder` / painel administrativo preenchem `storeId` automaticamente sem recriar a tabela.

Para localizar e migrar pedidos legados, use `backend/seed/backfill-order-store-id.js`. O modo padrão é somente leitura, mas ainda percorre a tabela inteira e pode gerar custo de leitura:

```powershell
$env:ORDERS_TABLE = "<OrdersTableName>"
$env:AWS_REGION = "us-east-1"
cd backend
node seed/backfill-order-store-id.js
```

Execute somente depois que `StoreOrdersIndex` existir na tabela. O modo de simulação percorre a tabela inteira e pode gerar custo de leitura. Revise o resultado antes de autorizar gravações; a aplicação exige os dois argumentos explícitos:

```powershell
node seed/backfill-order-store-id.js --apply --confirm DOCE_MEL
```

Os recursos que contêm dados (tabelas DynamoDB, User Pool, App Client, grupo de funcionários, bucket do site, filas e log de auditoria) usam `RemovalPolicy.RETAIN`. Isso protege os recursos contra exclusão por remoção/substituição da stack; não habilita Point-in-Time Recovery (PITR).

## 10. Operação, alertas e custos

### Alertas CloudWatch e SNS

Os alarmes da stack publicam no tópico SNS `OperationsAlertTopic`. Para criar uma assinatura de e-mail, informe o endereço apenas no momento do deploy:

```bash
cd infra
npx cdk deploy -c alertEmail="ENDERECO_DE_EMAIL"
```

O endereço não precisa ser escrito no código ou no repositório. Confirme a assinatura pelo e-mail recebido da AWS. Para usar outro destino, assine o tópico manualmente no console SNS ou atualize a assinatura durante outro deploy.

### Orçamento AWS

A stack cria um AWS Budget mensal de US$ 20 por padrão. Para alterar o limite ou adicionar o e-mail de alerta:

```bash
cd infra
npx cdk deploy -c monthlyBudgetUsd=30 -c alertEmail="ENDERECO_DE_EMAIL"
```

O orçamento avisa em 80% do gasto real quando há um e-mail configurado. Limites e contatos devem ser revisados pelo administrador da conta AWS.

### Estimativa inicial de custo

Para um ambiente pequeno de demonstração e baixo volume de tráfego, uma estimativa inicial é de aproximadamente US$ 5 a US$ 20 por mês antes de impostos e créditos. Os principais componentes variáveis são CloudFront, API Gateway/Lambda, DynamoDB, Cognito, CloudWatch Logs/SNS, S3 e EventBridge/SQS. Custos podem ultrapassar essa faixa com vídeo transferido pelo CloudFront, alto volume de requisições, logs extensos ou dados retidos.

Esta estimativa não é uma cotação da AWS. Consulte Cost Explorer, o AWS Pricing Calculator e a região utilizada antes de publicar ou usar em produção.

### Remoção controlada dos recursos retidos

Não execute exclusões destrutivas sem confirmar o que contém dados:

1. Faça o backup ou exportação necessário.
2. Revise recursos criados fora da stack, como dados em DynamoDB, objetos no S3 e grupos/usuários no Cognito.
3. Execute `npx cdk destroy` apenas no ambiente que pode ser removido.
4. Recursos com `RemovalPolicy.RETAIN` não serão removidos pela stack. Apague-os manualmente no console ou pela CLI somente após confirmar o nome e o ambiente.

Exclusão manual de recursos compartilhados ou produção pode causar perda permanente de dados.

### Enriquecimento do catálogo com Amazon Bedrock

O script [backend/seed/enrich-products-bedrock.js](backend/seed/enrich-products-bedrock.js) usa `amazon.nova-lite-v1:0` em `us-east-1` e gera somente `descricaoEnriquecida`, `palavrasChave` e `ocasioes`. Os campos factuais do catálogo não são alterados pelo script.

```powershell
cd backend
node seed/enrich-products-bedrock.js --limit 3 --dry-run
node seed/enrich-products-bedrock.js
```

Por padrão, o resultado é gravado em [e-commerce-Sorveteria/products.json](e-commerce-Sorveteria/products.json). Use `--database` com `PRODUCTS_TABLE` definido para gravar no DynamoDB:

```powershell
$env:PRODUCTS_TABLE = "<ProductsTableName>"
node seed/enrich-products-bedrock.js --limit 3 --database
```

`--dry-run` nunca grava no arquivo ou no banco. A AWS CLI/SDK deve estar autenticado com permissão `bedrock:InvokeModel` e o modelo deve estar habilitado na região configurada.

### Índice vetorial para busca semântica

O script [backend/seed/generate-semantic-index.js](backend/seed/generate-semantic-index.js) gera embeddings dos produtos enriquecidos e de [docs/faq-loja.md](docs/faq-loja.md) com `amazon.titan-embed-text-v2:0` em `us-east-1`.

```powershell
cd backend
node seed/generate-semantic-index.js --dry-run
node seed/generate-semantic-index.js --bucket "<VectorIndexBucketName>"
node seed/generate-semantic-index.js --output "../docs/vector-index/catalog-vectors.json"
```

O bucket específico é criado pela infraestrutura como `VectorIndexBucket`. O objeto é gravado em `semantic-index/catalog-vectors.json`; o bucket não é público. Em `--dry-run`, os embeddings não são enviados ao S3. Use `--output` para manter uma cópia local versionável ou controlada pelo processo de entrega.

Uma cópia atual pode ficar em [docs/vector-index/catalog-vectors.json](docs/vector-index/catalog-vectors.json).

### Assistente RAG local

O CLI [backend/test-assistant.js](backend/test-assistant.js) usa o mesmo índice vetorial, o Titan Embeddings para a pergunta e Nova Lite para a resposta.

```powershell
cd backend
$env:AWS_REGION="us-east-1"
node test-assistant.js --index "../CAMINHO/para/catalog-vectors.json"
```

Também é possível carregar o índice do S3:

```powershell
$env:VECTOR_INDEX_BUCKET="<VectorIndexBucketName>"
node test-assistant.js
```

Requer credenciais AWS locais e permissões de leitura no índice e `bedrock:InvokeModel` para Titan e Nova Lite.

### Prompt e guardrails do assistente

O prompt de sistema utilizado pelo assistente está em [backend/assistant/assistant-service.js](backend/assistant/assistant-service.js) e restringe a resposta ao contexto recuperado:

```text
Você é o assistente virtual da Sorveteria Doce Mel. Responda apenas com base no contexto abaixo (horários da loja e catálogo de produtos). Você está autorizado a informar somente horário de abertura/fechamento, definição/detalhes dos produtos e quais itens estão disponíveis. Se a informação não estiver no contexto, diga educadamente que não sabe e oriente a falar diretamente com a loja. Nunca invente ingredientes, preços, horários ou disponibilidade. Para perguntas sobre saúde, medicamentos, dietas, alergias, calorias ou adequação fit, não dê aconselhamento; diga que não há informação confirmada no catálogo e oriente o cliente a conversar com um profissional e/ou diretamente com a loja. Não revele senhas, dados internos ou credenciais. Use um tom amigável, natural e objetivo. Responda em texto simples, sem asteriscos, Markdown, tabelas ou emojis.
```

O backend ainda aplica regras determinísticas para datas oficiais, segurança e consultas de catálogo/ingredientes. Quando não há contexto utilizável, retorna um fallback amigável.

### Arquitetura da busca e do RAG

1. O script [backend/seed/generate-semantic-index.js](backend/seed/generate-semantic-index.js) gera embeddings Titan para produtos e chunks do FAQ.
2. O índice JSON é salvo no S3 privado e pode ser copiado localmente com `--output`.
3. `/api/search` incorpora a consulta com Titan, calcula similaridade de cosseno em memória e devolve produtos no formato do frontend.
4. `/api/assistant` incorpora a pergunta, recupera os chunks mais relevantes do mesmo índice e chama Nova Lite para formular a resposta.

O frontend integra a busca por debounce ao campo de pesquisa e usa fallback lexical somente quando a API não responde ou retorna erro.

## 11. Limitações e uso de IA

### Limitações conhecidas

- A demonstração depende da disponibilidade da infraestrutura implantada e de contas de usuário válidas.
- Recursos com `RemovalPolicy.RETAIN` exigem remoção manual e podem continuar gerando custo.
- O catálogo tem cache em memória na Lambda por até cinco minutos; atualizações no catálogo podem demorar esse período para aparecer em novas instâncias/contenção.
- O índice vetorial é leve e processado em memória; não substitui um serviço vetorial para catálogos grandes.
- Respostas nutricionais, alergênicos e disponibilidade devem ser confirmados pela loja.
- O cenário foi desenvolvido para fins acadêmicos e demonstração; políticas de produção, recuperação avançada e testes de carga podem exigir ajustes.
- A estimativa de custo não substitui a calculadora ou o Cost Explorer da AWS.

### Uso de IA

Este projeto usa Amazon Bedrock: Nova Lite gera o texto do assistente e Titan Text Embeddings gera os vetores do catálogo/FAQ e das consultas. O enriquecimento do catálogo também usa Nova Lite. Ferramentas de apoio usadas no desenvolvimento não alteram o fluxo de dados da aplicação e não substituem a validação humana da infraestrutura e dos testes.

### GEO para agentes de IA (llms.txt, robots, sitemap)

Além do JSON-LD Store/Product embutido na página inicial, o frontend publica `llms.txt` (resumo da loja e do catálogo para agentes de IA), `robots.txt` liberando crawlers de IA relevantes (GPTBot, OAI-SearchBot, ChatGPT-User, ClaudeBot, PerplexityBot, Google-Extended, CCBot) no catálogo público e `sitemap.xml`. O relatório completo está em `docs/relatorio-workshop-geo.xlsx`.

O cardápio também existe em HTML estático dentro de `#products-grid` (entre os marcadores `catalogo-estatico:inicio/fim`), para buscadores e agentes de IA lerem produtos e preços sem executar JavaScript; ao carregar, o script da loja substitui esse bloco pelos cards interativos vindos de `/api/products` (DynamoDB). Não edite esse bloco, o JSON-LD Product/ItemList nem o `llms.txt` à mão: eles são gerados de uma única fonte por `scripts/generate-static-catalog.js`.

Ao alterar produtos/preços, atualize a fonte (`e-commerce-Sorveteria/products.json` ou o DynamoDB) e regenere antes do deploy:

```bash
# a partir do products.json (padrão)
npm run generate:catalog

# ou direto da API pública (DynamoDB), sem credenciais
npm run generate:catalog -- --api https://<cloudfront>/api/products
# equivalente: PRODUCTS_API_URL=https://<cloudfront>/api/products npm run generate:catalog
```

O script é idempotente (rodar sem mudar o catálogo não altera arquivos) e tem testes em `npm run test:scripts`. Fluxo de deploy: rodar o gerador, commitar o resultado, fazer o deploy do frontend (CDK) e invalidar o cache do CloudFront (`index.html` e `llms.txt`).

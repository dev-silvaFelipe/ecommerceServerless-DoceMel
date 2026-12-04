const { randomUUID } = require('node:crypto');
const {
  CognitoIdentityProviderClient,
  AdminGetUserCommand,
} = require('@aws-sdk/client-cognito-identity-provider');
const {
  BatchGetCommand,
  GetCommand,
  QueryCommand,
  TransactWriteCommand,
} = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const { jsonResponse, getAuthContext, parseJsonBody } = require('../../shared/http');
const { allocateDailyOrderCode, ensureOrderCode } = require('../shared/order-code');
const {
  STORE_ID,
  ORDER_STATUS,
  ORDER_EVENT_SOURCE,
  ORDER_EVENT_DETAIL_TYPE,
  toCents,
  formatOrder,
} = require('../shared/order-utils');

let cachedCognitoClient = null;

function getCognitoClient() {
  if (!cachedCognitoClient) {
    cachedCognitoClient = new CognitoIdentityProviderClient({});
  }
  return cachedCognitoClient;
}

/**
 * Busca nome e e-mail oficiais do cliente autenticado no Cognito User Pool.
 * Nunca confia em dados de identificação enviados no corpo da requisição.
 */
async function fetchCognitoCustomerProfile({ cognitoClient, userPoolId, userId, claims }) {
  const fallbackName = typeof claims?.name === 'string' && claims.name.trim() ? claims.name.trim() : null;
  const fallbackEmail = typeof claims?.email === 'string' && claims.email.trim() ? claims.email.trim() : null;

  if (!userPoolId) {
    return { name: fallbackName, email: fallbackEmail };
  }

  try {
    const client = cognitoClient || getCognitoClient();
    const result = await client.send(
      new AdminGetUserCommand({
        UserPoolId: userPoolId,
        Username: userId,
      })
    );

    const attrs = Object.fromEntries(
      (result?.UserAttributes ?? []).map((attr) => [attr.Name, attr.Value])
    );

    return {
      name: (typeof attrs.name === 'string' && attrs.name.trim()) ? attrs.name.trim() : fallbackName,
      email: (typeof attrs.email === 'string' && attrs.email.trim()) ? attrs.email.trim() : fallbackEmail,
    };
  } catch (error) {
    console.warn('Não foi possível consultar atributos do cliente no Cognito:', {
      userId,
      errorName: error?.name,
    });
    return { name: fallbackName, email: fallbackEmail };
  }
}

const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;
const MAX_TRANSACTION_ITEMS = 100;

/**
 * Lê um cabeçalho HTTP de forma case-insensitive (o API Gateway HTTP API pode normalizar para minúsculas).
 *
 * @param {Record<string, string> | undefined} headers Cabeçalhos da requisição.
 * @param {string} targetName Nome do cabeçalho procurado.
 * @returns {string | null} Valor do cabeçalho ou null.
 */
function getHeaderIgnoreCase(headers, targetName) {
  if (!headers || typeof headers !== 'object') return null;
  const lowerTarget = targetName.toLowerCase();

  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerTarget && typeof value === 'string') {
      const trimmed = value.trim();
      return trimmed.length > 0 ? trimmed : null;
    }
  }
  return null;
}

/**
 * Extrai e valida a chave de idempotência da tentativa de checkout.
 * Aceita cabeçalho `Idempotency-Key` ou campo `idempotencyKey` no corpo JSON.
 *
 * @param {object} event Evento HTTP API.
 * @returns {{ ok: true, key: string | null } | { ok: false, message: string }} Resultado da extração.
 */
function extractIdempotencyKey(event) {
  const headerKey = getHeaderIgnoreCase(event?.headers, 'Idempotency-Key');
  let bodyKey = null;

  if (event?.body) {
    const parsedBody = parseJsonBody(event);
    if (!parsedBody.ok) {
      return { ok: false, message: parsedBody.message };
    }
    if (parsedBody.data.idempotencyKey !== undefined) {
      if (typeof parsedBody.data.idempotencyKey !== 'string') {
        return { ok: false, message: 'idempotencyKey deve ser uma string válida.' };
      }
      bodyKey = parsedBody.data.idempotencyKey.trim();
    }
  }

  const resolved = headerKey || bodyKey;
  if (!resolved) {
    return { ok: true, key: null };
  }

  if (resolved.length > 128 || !/^[a-zA-Z0-9._:-]+$/.test(resolved)) {
    return {
      ok: false,
      message: 'Idempotency-Key possui formato inválido.',
    };
  }

  return { ok: true, key: resolved };
}

/**
 * Consulta todos os itens atuais do carrinho do usuário autenticado via Query.
 */
async function fetchUserCartItems(docClient, cartsTable, userId) {
  const items = [];
  let lastEvaluatedKey;

  do {
    const response = await docClient.send(
      new QueryCommand({
        TableName: cartsTable,
        KeyConditionExpression: 'userId = :userId',
        ExpressionAttributeValues: { ':userId': userId },
        ExclusiveStartKey: lastEvaluatedKey,
      })
    );

    items.push(...(response.Items ?? []));
    lastEvaluatedKey = response.LastEvaluatedKey;
  } while (lastEvaluatedKey);

  return items;
}

/**
 * Busca os dados oficiais de todos os produtos informados no DynamoDB em lotes (BatchGet).
 */
async function fetchOfficialProducts(docClient, productsTable, productIds) {
  const productsMap = new Map();
  const uniqueIds = [...new Set(productIds)];

  // O DynamoDB BatchGetItem aceita no máximo 100 chaves por chamada
  for (let i = 0; i < uniqueIds.length; i += 100) {
    let pendingKeys = uniqueIds.slice(i, i + 100).map((id) => ({ id }));

    while (pendingKeys.length > 0) {
      const response = await docClient.send(
        new BatchGetCommand({
          RequestItems: {
            [productsTable]: {
              Keys: pendingKeys,
            },
          },
        })
      );

      for (const product of response.Responses?.[productsTable] ?? []) {
        productsMap.set(Number(product.id), product);
      }

      pendingKeys = response.UnprocessedKeys?.[productsTable]?.Keys ?? [];
    }
  }

  return productsMap;
}

/**
 * Recupera um pedido previamente criado pela mesma chave de idempotência.
 */
async function findExistingOrderByIdempotency(
  docClient,
  idempotencyTable,
  ordersTable,
  idempotencyRecordKey
) {
  if (!idempotencyTable || !idempotencyRecordKey) {
    return null;
  }

  const idemResp = await docClient.send(
    new GetCommand({
      TableName: idempotencyTable,
      Key: { idempotencyId: idempotencyRecordKey },
    })
  );

  if (!idemResp.Item?.orderId) {
    return null;
  }

  const orderResp = await docClient.send(
    new GetCommand({
      TableName: ordersTable,
      Key: { orderId: idemResp.Item.orderId },
    })
  );

  return orderResp.Item || null;
}

/**
 * Cria o handler da Lambda Checkout (POST /api/checkout).
 *
 * @param {{
 *   docClient?: import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient,
 *   generateId?: () => string,
 *   nowProvider?: () => Date
 * }} [deps] Dependências injetadas para testes.
 */
function createHandler(deps = {}) {
  const generateId = deps.generateId || randomUUID;
  const nowProvider = deps.nowProvider || (() => new Date());

  return async (event) => {
    const auth = getAuthContext(event);
    const userId = auth?.userId;
    if (!userId) {
      return jsonResponse(401, { message: 'Usuário não autenticado.' });
    }

    const storeId = process.env.STORE_ID || STORE_ID;
    const userPoolId = process.env.USER_POOL_ID || '';

    const cartsTable = process.env.CARTS_TABLE;
    const productsTable = process.env.PRODUCTS_TABLE;
    const ordersTable = process.env.ORDERS_TABLE;
    const orderCodeCountersTable = process.env.ORDER_CODE_COUNTERS_TABLE;
    const idempotencyTable = process.env.IDEMPOTENCY_TABLE;
    const outboxTable = process.env.OUTBOX_TABLE;

    if (
      !cartsTable ||
      !productsTable ||
      !ordersTable ||
      !orderCodeCountersTable ||
      !idempotencyTable
    ) {
      console.error('Variáveis de ambiente obrigatórias de Ordering não configuradas.');
      return jsonResponse(500, { message: 'Erro interno de configuração.' });
    }

    const idemKeyResult = extractIdempotencyKey(event);
    if (!idemKeyResult.ok) {
      return jsonResponse(400, { message: idemKeyResult.message });
    }

    const clientIdempotencyKey = idemKeyResult.key;
    const idempotencyRecordKey = clientIdempotencyKey
      ? `${userId}#${clientIdempotencyKey}`
      : null;

    const docClient = deps.docClient || getDocumentClient();

    try {
      // 1. Verifica antes de processar se esta tentativa já gerou um pedido anteriormente
      if (idempotencyRecordKey) {
        const existingOrder = await findExistingOrderByIdempotency(
          docClient,
          idempotencyTable,
          ordersTable,
          idempotencyRecordKey
        );

        if (existingOrder) {
          const orderWithCode = await ensureOrderCode(
            docClient,
            ordersTable,
            orderCodeCountersTable,
            existingOrder
          );

          console.log(
            JSON.stringify({
              action: 'checkout_idempotent_replay',
              userId,
              orderId: orderWithCode.orderId,
            })
          );

          return jsonResponse(200, {
            message: 'Pedido já registrado anteriormente para esta tentativa.',
            idempotentReplay: true,
            order: formatOrder(orderWithCode),
          });
        }
      }

      // 2. Carrega o carrinho do usuário autenticado
      const cartItems = await fetchUserCartItems(docClient, cartsTable, userId);

      if (cartItems.length === 0) {
        return jsonResponse(400, {
          message: 'Seu carrinho está vazio. Adicione produtos antes de finalizar.',
        });
      }

      // Garante respeito ao limite de itens de uma TransactWriteItems do DynamoDB
      const reservedOps = outboxTable ? 3 : 2;
      if (cartItems.length + reservedOps > MAX_TRANSACTION_ITEMS) {
        return jsonResponse(400, {
          message: 'Quantidade de itens distintos no carrinho excede o limite suportado por pedido.',
        });
      }

      // 3. Consulta catálogo oficial e recalcula preços e totais no backend em centavos
      const productIds = cartItems.map((item) => Number(item.productId));
      const officialProducts = await fetchOfficialProducts(
        docClient,
        productsTable,
        productIds
      );

      const orderItems = [];
      let totalCents = 0;

      for (const cartItem of cartItems) {
        const productId = Number(cartItem.productId);
        const quantity = Number(cartItem.quantity);
        const product = officialProducts.get(productId);

        if (!product) {
          return jsonResponse(404, {
            message: `Produto ${productId} não está mais disponível no catálogo.`,
          });
        }

        if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
          return jsonResponse(400, {
            message: `Quantidade inválida para o produto ${product.nome}.`,
          });
        }

        const unitPriceCents = toCents(Number(product.preco));
        const lineTotalCents = unitPriceCents * quantity;
        totalCents += lineTotalCents;

        // Fotografia imutável dos dados e preços do momento da compra
        orderItems.push({
          productId,
          nome: product.nome,
          imagem: product.imagem,
          unitPriceCents,
          quantity,
          lineTotalCents,
        });
      }

      // 4. Monta pedido, registro de idempotência, evento outbox e limpeza do carrinho
      const nowDate = nowProvider();
      const nowIso = nowDate.toISOString();
      const orderId = generateId();
      const orderCode = await allocateDailyOrderCode(
        docClient,
        orderCodeCountersTable,
        nowDate
      );
      const effectiveIdempotencyKey = idempotencyRecordKey || `${userId}#auto-${orderId}`;
      const expiresAtEpoch = Math.floor(nowDate.getTime() / 1000) + IDEMPOTENCY_TTL_SECONDS;

      const customerProfile = await fetchCognitoCustomerProfile({
        cognitoClient: deps.cognitoClient,
        userPoolId,
        userId,
        claims: auth.claims,
      });

      const orderRecord = {
        orderId,
        orderCode,
        storeId,
        userId,
        customerName: customerProfile.name,
        customerEmail: customerProfile.email,
        status: ORDER_STATUS.PENDING,
        items: orderItems,
        totalCents,
        createdAt: nowIso,
        updatedAt: nowIso,
        statusHistory: [
          {
            previousStatus: null,
            newStatus: ORDER_STATUS.PENDING,
            updatedAt: nowIso,
            updatedBy: {
              userId,
              role: 'CLIENT',
            },
          },
        ],
      };

      const transactItems = [
        {
          Put: {
            TableName: ordersTable,
            Item: orderRecord,
            ConditionExpression: 'attribute_not_exists(orderId)',
          },
        },
        {
          Put: {
            TableName: idempotencyTable,
            Item: {
              idempotencyId: effectiveIdempotencyKey,
              userId,
              orderId,
              createdAt: nowIso,
              expiresAt: expiresAtEpoch,
            },
            ConditionExpression: 'attribute_not_exists(idempotencyId)',
          },
        },
      ];

      // Padrão Transactional Outbox: grava o evento na mesma transação atômica do pedido
      if (outboxTable) {
        transactItems.push({
          Put: {
            TableName: outboxTable,
            Item: {
              eventId: orderId,
              aggregateType: 'Order',
              aggregateId: orderId,
              source: ORDER_EVENT_SOURCE,
              detailType: ORDER_EVENT_DETAIL_TYPE,
              detail: {
                orderId,
                orderCode,
                storeId,
                userId,
                createdAt: nowIso,
                totalCents,
              },
              status: 'PENDING',
              createdAt: nowIso,
              expiresAt: expiresAtEpoch,
            },
            ConditionExpression: 'attribute_not_exists(eventId)',
          },
        });
      }

      // Limpa os itens do carrinho verificando que a quantidade não mudou concorrentemente
      for (const cartItem of cartItems) {
        transactItems.push({
          Delete: {
            TableName: cartsTable,
            Key: {
              userId,
              productId: Number(cartItem.productId),
            },
            ConditionExpression:
              'attribute_exists(userId) AND attribute_exists(productId) AND quantity = :expectedQty',
            ExpressionAttributeValues: {
              ':expectedQty': Number(cartItem.quantity),
            },
          },
        });
      }

      await docClient.send(
        new TransactWriteCommand({
          TransactItems: transactItems,
        })
      );

      console.log(
        JSON.stringify({
          action: 'checkout_order_created',
          userId,
          orderId,
          totalCents,
          itemCount: orderItems.length,
          outboxEnabled: Boolean(outboxTable),
        })
      );

      return jsonResponse(201, {
        message: 'Pedido recebido com sucesso.',
        order: formatOrder(orderRecord),
      });
    } catch (error) {
      // Trata corrida simultânea com a mesma chave de idempotência
      if (error?.name === 'TransactionCanceledException' && idempotencyRecordKey) {
        try {
          const existingOrder = await findExistingOrderByIdempotency(
            docClient,
            idempotencyTable,
            ordersTable,
            idempotencyRecordKey
          );

          if (existingOrder) {
            const orderWithCode = await ensureOrderCode(
              docClient,
              ordersTable,
              orderCodeCountersTable,
              existingOrder
            );
            return jsonResponse(200, {
              message: 'Pedido já registrado anteriormente para esta tentativa.',
              idempotentReplay: true,
              order: formatOrder(orderWithCode),
            });
          }
        } catch (lookupError) {
          if (lookupError?.code === 'ORDER_CODE_LIMIT_REACHED') {
            return jsonResponse(503, {
              message: 'O limite diário de pedidos com código curto foi atingido.',
            });
          }
          console.error('Erro ao consultar idempotência após cancelamento:', {
            userId,
            errorName: lookupError?.name,
          });
        }

        return jsonResponse(409, {
          message: 'O carrinho foi alterado durante o checkout. Tente novamente.',
        });
      }

      if (error?.code === 'ORDER_CODE_LIMIT_REACHED') {
        return jsonResponse(503, {
          message: 'O limite diário de pedidos com código curto foi atingido.',
        });
      }

      console.error('Erro ao finalizar pedido:', {
        action: 'checkout_failed',
        userId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível concluir o pedido. Tente novamente.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();


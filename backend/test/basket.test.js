const test = require('node:test');
const assert = require('node:assert/strict');
const {
  GetCommand,
  QueryCommand,
  UpdateCommand,
  DeleteCommand,
} = require('@aws-sdk/lib-dynamodb');

const { createHandler: createGetCartHandler } = require('../basket/get-cart/index');
const { createHandler: createAddItemHandler } = require('../basket/add-item/index');
const { createHandler: createUpdateItemHandler } = require('../basket/update-item/index');
const { createHandler: createRemoveItemHandler } = require('../basket/remove-item/index');

/**
 * Cria um evento HTTP API v2 simulado com JWT do Cognito.
 */
function makeJwtEvent({
  sub = 'user-123',
  tokenUse = 'access',
  body,
  pathParameters,
  queryStringParameters,
} = {}) {
  return {
    requestContext: sub
      ? {
          authorizer: {
            jwt: {
              claims: {
                sub,
                token_use: tokenUse,
              },
            },
          },
        }
      : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
    pathParameters,
    queryStringParameters,
  };
}

/**
 * Simula um repositório em memória compatível com os comandos do DynamoDBDocumentClient
 * usados pelo microsserviço Basket.
 */
function createFakeBasketDocClient({ products = [], initialCart = [] } = {}) {
  const productsMap = new Map(products.map((p) => [p.id, p]));
  const cartsMap = new Map(
    initialCart.map((item) => [`${item.userId}#${item.productId}`, { ...item }])
  );
  const recordedCommands = [];

  return {
    recordedCommands,
    cartsMap,
    async send(command) {
      recordedCommands.push(command);

      if (command instanceof GetCommand) {
        const id = command.input.Key.id;
        return { Item: productsMap.get(id) };
      }

      if (command instanceof QueryCommand) {
        const userId = command.input.ExpressionAttributeValues[':userId'];
        const userItems = [...cartsMap.values()]
          .filter((item) => item.userId === userId)
          .sort((a, b) => a.productId - b.productId);

        let startIndex = 0;
        if (command.input.ExclusiveStartKey) {
          const idx = userItems.findIndex(
            (i) => i.productId === command.input.ExclusiveStartKey.productId
          );
          startIndex = idx >= 0 ? idx + 1 : userItems.length;
        }

        const limit = command.input.Limit || userItems.length || 100;
        const page = userItems.slice(startIndex, startIndex + limit);
        const hasMore = startIndex + limit < userItems.length;
        const lastItem = page[page.length - 1];

        return {
          Items: page,
          LastEvaluatedKey:
            hasMore && lastItem
              ? { userId: lastItem.userId, productId: lastItem.productId }
              : undefined,
        };
      }

      if (command instanceof UpdateCommand) {
        const { userId, productId } = command.input.Key;
        const key = `${userId}#${productId}`;
        const existing = cartsMap.get(key);
        const values = command.input.ExpressionAttributeValues;

        if (command.input.ConditionExpression.includes('attribute_exists(userId)')) {
          if (!existing) {
            const err = new Error('ConditionalCheckFailedException');
            err.name = 'ConditionalCheckFailedException';
            throw err;
          }

          const updated = {
            ...existing,
            quantity: values[':qty'],
            updatedAt: values[':now'],
          };
          cartsMap.set(key, updated);
          return { Attributes: updated };
        }

        const maxExisting = values[':maxExistingQty'];
        if (existing && existing.quantity > maxExisting) {
          const err = new Error('ConditionalCheckFailedException');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }

        const updated = {
          userId,
          productId,
          quantity: (existing ? existing.quantity : 0) + values[':qty'],
          addedAt: existing ? existing.addedAt : values[':now'],
          updatedAt: values[':now'],
        };
        cartsMap.set(key, updated);
        return { Attributes: updated };
      }

      if (command instanceof DeleteCommand) {
        const { userId, productId } = command.input.Key;
        const key = `${userId}#${productId}`;
        if (!cartsMap.has(key)) {
          const err = new Error('ConditionalCheckFailedException');
          err.name = 'ConditionalCheckFailedException';
          throw err;
        }
        cartsMap.delete(key);
        return {};
      }

      throw new Error(`Comando não simulado: ${command.constructor.name}`);
    },
  };
}

test.beforeEach(() => {
  process.env.CARTS_TABLE = 'CartsTableTest';
  process.env.PRODUCTS_TABLE = 'ProductsTableTest';
});

test('GetCart retorna 401 quando usuário não está autenticado', async () => {
  const docClient = createFakeBasketDocClient();
  const handler = createGetCartHandler({ docClient });

  const response = await handler(makeJwtEvent({ sub: null }));
  assert.equal(response.statusCode, 401);
});

test('GetCart retorna carrinho vazio para usuário autenticado', async () => {
  const docClient = createFakeBasketDocClient();
  const handler = createGetCartHandler({ docClient });

  const response = await handler(makeJwtEvent({ sub: 'user-a' }));
  assert.equal(response.statusCode, 200);
  const body = JSON.parse(response.body);
  assert.deepEqual(body, { items: [], totalItems: 0 });
});

test('GetCart isola itens por usuário e suporta paginação segura', async () => {
  const docClient = createFakeBasketDocClient({
    initialCart: [
      { userId: 'user-a', productId: 1, quantity: 2, addedAt: '2026-01-01T00:00:00Z' },
      { userId: 'user-a', productId: 2, quantity: 3, addedAt: '2026-01-01T00:01:00Z' },
      { userId: 'user-b', productId: 5, quantity: 9, addedAt: '2026-01-01T00:02:00Z' },
    ],
  });
  const handler = createGetCartHandler({ docClient });

  const page1 = await handler(
    makeJwtEvent({ sub: 'user-a', queryStringParameters: { limit: '1' } })
  );
  assert.equal(page1.statusCode, 200);
  const body1 = JSON.parse(page1.body);
  assert.equal(body1.items.length, 1);
  assert.equal(body1.items[0].productId, 1);
  assert.ok(body1.nextToken);

  // Tentar usar o nextToken de user-a como user-b deve ser bloqueado (400)
  const crossUser = await handler(
    makeJwtEvent({
      sub: 'user-b',
      queryStringParameters: { limit: '1', nextToken: body1.nextToken },
    })
  );
  assert.equal(crossUser.statusCode, 400);

  const page2 = await handler(
    makeJwtEvent({
      sub: 'user-a',
      queryStringParameters: { limit: '1', nextToken: body1.nextToken },
    })
  );
  assert.equal(page2.statusCode, 200);
  const body2 = JSON.parse(page2.body);
  assert.equal(body2.items.length, 1);
  assert.equal(body2.items[0].productId, 2);
  assert.equal(body2.nextToken, undefined);
});

test('AddItem adiciona produto válido (201) e ignora userId/preço enviados pelo frontend', async () => {
  const docClient = createFakeBasketDocClient({
    products: [{ id: 1, nome: 'Sorvete', preco: 8.5 }],
  });
  const handler = createAddItemHandler({ docClient });

  const response = await handler(
    makeJwtEvent({
      sub: 'user-real',
      body: {
        productId: 1,
        quantity: 2,
        userId: 'user-attacker',
        preco: 0.01,
      },
    })
  );

  assert.equal(response.statusCode, 201);
  const body = JSON.parse(response.body);
  assert.equal(body.item.productId, 1);
  assert.equal(body.item.quantity, 2);
  assert.ok(docClient.cartsMap.has('user-real#1'));
  assert.equal(docClient.cartsMap.has('user-attacker#1'), false);
});

test('AddItem retorna 404 para produto inexistente', async () => {
  const docClient = createFakeBasketDocClient({ products: [] });
  const handler = createAddItemHandler({ docClient });

  const response = await handler(
    makeJwtEvent({ sub: 'user-a', body: { productId: 999, quantity: 1 } })
  );
  assert.equal(response.statusCode, 404);
});

test('AddItem retorna 400 para quantidades inválidas', async () => {
  const docClient = createFakeBasketDocClient({
    products: [{ id: 1, nome: 'Sorvete', preco: 8.5 }],
  });
  const handler = createAddItemHandler({ docClient });

  for (const invalidQty of [0, -1, 1.5, '2', 100, null]) {
    const response = await handler(
      makeJwtEvent({ sub: 'user-a', body: { productId: 1, quantity: invalidQty } })
    );
    assert.equal(response.statusCode, 400);
  }
});

test('AddItem retorna 409 quando soma ultrapassa 99 unidades', async () => {
  const docClient = createFakeBasketDocClient({
    products: [{ id: 1, nome: 'Sorvete', preco: 8.5 }],
    initialCart: [{ userId: 'user-a', productId: 1, quantity: 95, addedAt: '2026-01-01' }],
  });
  const handler = createAddItemHandler({ docClient });

  const response = await handler(
    makeJwtEvent({ sub: 'user-a', body: { productId: 1, quantity: 10 } })
  );
  assert.equal(response.statusCode, 409);
  assert.equal(docClient.cartsMap.get('user-a#1').quantity, 95);
});

test('UpdateItem atualiza quantidade de item existente e isola por usuário', async () => {
  const docClient = createFakeBasketDocClient({
    initialCart: [
      { userId: 'user-a', productId: 1, quantity: 2, addedAt: '2026-01-01' },
      { userId: 'user-b', productId: 2, quantity: 4, addedAt: '2026-01-01' },
    ],
  });
  const handler = createUpdateItemHandler({ docClient });

  const okResp = await handler(
    makeJwtEvent({
      sub: 'user-a',
      pathParameters: { productId: '1' },
      body: { quantity: 5 },
    })
  );
  assert.equal(okResp.statusCode, 200);
  assert.equal(JSON.parse(okResp.body).item.quantity, 5);

  // Usuário A não consegue atualizar item do Usuário B
  const notFoundResp = await handler(
    makeJwtEvent({
      sub: 'user-a',
      pathParameters: { productId: '2' },
      body: { quantity: 3 },
    })
  );
  assert.equal(notFoundResp.statusCode, 404);
  assert.equal(docClient.cartsMap.get('user-b#2').quantity, 4);

  // Quantidade acima do limite retorna 400
  const invalidResp = await handler(
    makeJwtEvent({
      sub: 'user-a',
      pathParameters: { productId: '1' },
      body: { quantity: 120 },
    })
  );
  assert.equal(invalidResp.statusCode, 400);
});

test('RemoveItem remove item do próprio usuário e retorna 404 para item inexistente ou de outro usuário', async () => {
  const docClient = createFakeBasketDocClient({
    initialCart: [
      { userId: 'user-a', productId: 1, quantity: 2 },
      { userId: 'user-b', productId: 3, quantity: 1 },
    ],
  });
  const handler = createRemoveItemHandler({ docClient });

  const okResp = await handler(
    makeJwtEvent({ sub: 'user-a', pathParameters: { productId: '1' } })
  );
  assert.equal(okResp.statusCode, 200);
  assert.equal(docClient.cartsMap.has('user-a#1'), false);

  const crossUserResp = await handler(
    makeJwtEvent({ sub: 'user-a', pathParameters: { productId: '3' } })
  );
  assert.equal(crossUserResp.statusCode, 404);
  assert.equal(docClient.cartsMap.has('user-b#3'), true);
});


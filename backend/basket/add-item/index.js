const { GetCommand, UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const {
  jsonResponse,
  getAuthenticatedUserId,
  parseJsonBody,
  parsePositiveInteger,
} = require('../../shared/http');
const { MAX_ITEM_QUANTITY, validateQuantity, formatCartItem } = require('../shared/validation');

/**
 * Cria o handler da Lambda AddItem permitindo injeção do cliente DynamoDB em testes.
 *
 * @param {{ docClient?: import('@aws-sdk/lib-dynamodb').DynamoDBDocumentClient }} [deps] Dependências injetadas.
 * @returns {(event: object) => Promise<object>} Handler compatível com API Gateway HTTP API.
 */
function createHandler(deps = {}) {
  return async (event) => {
    const userId = getAuthenticatedUserId(event);
    if (!userId) {
      return jsonResponse(401, { message: 'Usuário não autenticado.' });
    }

    const productsTable = process.env.PRODUCTS_TABLE;
    const cartsTable = process.env.CARTS_TABLE;

    if (!productsTable || !cartsTable) {
      console.error('Variáveis de ambiente PRODUCTS_TABLE ou CARTS_TABLE não configuradas.');
      return jsonResponse(500, { message: 'Erro interno de configuração.' });
    }

    const bodyResult = parseJsonBody(event);
    if (!bodyResult.ok) {
      return jsonResponse(400, { message: bodyResult.message });
    }

    const productId = parsePositiveInteger(bodyResult.data.productId);
    if (!productId) {
      return jsonResponse(400, {
        message: 'productId deve ser um número inteiro positivo.',
      });
    }

    const quantityResult = validateQuantity(bodyResult.data.quantity);
    if (!quantityResult.ok) {
      return jsonResponse(400, { message: quantityResult.message });
    }

    const quantity = quantityResult.quantity;

    try {
      const docClient = deps.docClient || getDocumentClient();

      // Garante que o produto existe no catálogo oficial antes de adicionar ao carrinho
      const productResponse = await docClient.send(
        new GetCommand({
          TableName: productsTable,
          Key: { id: productId },
        })
      );

      if (!productResponse.Item) {
        return jsonResponse(404, {
          message: 'Produto não encontrado no catálogo.',
        });
      }

      const now = new Date().toISOString();
      const maxExistingQuantity = MAX_ITEM_QUANTITY - quantity;

      // Incremento atômico com trava condicional para não ultrapassar o limite de 99 unidades
      const updateResponse = await docClient.send(
        new UpdateCommand({
          TableName: cartsTable,
          Key: { userId, productId },
          UpdateExpression:
            'SET quantity = if_not_exists(quantity, :zero) + :qty, addedAt = if_not_exists(addedAt, :now), updatedAt = :now',
          ConditionExpression:
            'attribute_not_exists(quantity) OR quantity <= :maxExistingQty',
          ExpressionAttributeValues: {
            ':zero': 0,
            ':qty': quantity,
            ':now': now,
            ':maxExistingQty': maxExistingQuantity,
          },
          ReturnValues: 'ALL_NEW',
        })
      );

      const savedItem = formatCartItem(updateResponse.Attributes);
      const isNewItem = savedItem.addedAt === now;
      const statusCode = isNewItem ? 201 : 200;

      console.log(
        JSON.stringify({
          action: 'add_cart_item',
          userId,
          productId,
          addedQuantity: quantity,
          resultingQuantity: savedItem.quantity,
          statusCode,
        })
      );

      return jsonResponse(statusCode, {
        message: isNewItem
          ? 'Produto adicionado ao carrinho.'
          : 'Quantidade do produto atualizada no carrinho.',
        item: savedItem,
      });
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') {
        return jsonResponse(409, {
          message: `Não é possível exceder o limite de ${MAX_ITEM_QUANTITY} unidades para este produto.`,
        });
      }

      console.error('Erro ao adicionar item ao carrinho:', {
        action: 'add_cart_item',
        userId,
        productId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível adicionar o produto ao carrinho.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();


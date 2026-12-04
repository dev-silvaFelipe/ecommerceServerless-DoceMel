const { UpdateCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const {
  jsonResponse,
  getAuthenticatedUserId,
  parseJsonBody,
  parsePositiveInteger,
} = require('../../shared/http');
const { validateQuantity, formatCartItem } = require('../shared/validation');

/**
 * Cria o handler da Lambda UpdateItem permitindo injeção do cliente DynamoDB em testes.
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

    const cartsTable = process.env.CARTS_TABLE;
    if (!cartsTable) {
      console.error('Variável de ambiente CARTS_TABLE não configurada.');
      return jsonResponse(500, { message: 'Erro interno de configuração.' });
    }

    const productId = parsePositiveInteger(event?.pathParameters?.productId);
    if (!productId) {
      return jsonResponse(400, {
        message: 'productId na rota deve ser um número inteiro positivo.',
      });
    }

    const bodyResult = parseJsonBody(event);
    if (!bodyResult.ok) {
      return jsonResponse(400, { message: bodyResult.message });
    }

    const quantityResult = validateQuantity(bodyResult.data.quantity);
    if (!quantityResult.ok) {
      return jsonResponse(400, { message: quantityResult.message });
    }

    const quantity = quantityResult.quantity;
    const now = new Date().toISOString();

    try {
      const docClient = deps.docClient || getDocumentClient();

      // Atualiza apenas se o item já pertencer ao carrinho do usuário autenticado
      const updateResponse = await docClient.send(
        new UpdateCommand({
          TableName: cartsTable,
          Key: { userId, productId },
          UpdateExpression: 'SET quantity = :qty, updatedAt = :now',
          ConditionExpression: 'attribute_exists(userId) AND attribute_exists(productId)',
          ExpressionAttributeValues: {
            ':qty': quantity,
            ':now': now,
          },
          ReturnValues: 'ALL_NEW',
        })
      );

      const updatedItem = formatCartItem(updateResponse.Attributes);

      console.log(
        JSON.stringify({
          action: 'update_cart_item',
          userId,
          productId,
          quantity: updatedItem.quantity,
        })
      );

      return jsonResponse(200, {
        message: 'Quantidade atualizada com sucesso.',
        item: updatedItem,
      });
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') {
        return jsonResponse(404, {
          message: 'Produto não encontrado no carrinho.',
        });
      }

      console.error('Erro ao atualizar item do carrinho:', {
        action: 'update_cart_item',
        userId,
        productId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível atualizar o item do carrinho.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();


const { DeleteCommand } = require('@aws-sdk/lib-dynamodb');
const { getDocumentClient } = require('../../shared/dynamodb');
const { jsonResponse, getAuthenticatedUserId, parsePositiveInteger } = require('../../shared/http');

/**
 * Cria o handler da Lambda RemoveItem permitindo injeção do cliente DynamoDB em testes.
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

    try {
      const docClient = deps.docClient || getDocumentClient();

      await docClient.send(
        new DeleteCommand({
          TableName: cartsTable,
          Key: { userId, productId },
          ConditionExpression: 'attribute_exists(userId) AND attribute_exists(productId)',
        })
      );

      console.log(
        JSON.stringify({
          action: 'remove_cart_item',
          userId,
          productId,
        })
      );

      return jsonResponse(200, {
        message: 'Produto removido do carrinho.',
        productId,
      });
    } catch (error) {
      if (error?.name === 'ConditionalCheckFailedException') {
        return jsonResponse(404, {
          message: 'Produto não encontrado no carrinho.',
        });
      }

      console.error('Erro ao remover item do carrinho:', {
        action: 'remove_cart_item',
        userId,
        productId,
        errorName: error?.name,
        errorMessage: error?.message,
      });

      return jsonResponse(500, {
        message: 'Não foi possível remover o produto do carrinho.',
      });
    }
  };
}

exports.createHandler = createHandler;
exports.handler = createHandler();


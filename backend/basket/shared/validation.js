/**
 * Regras de validação e formatação compartilhadas pelo microsserviço Basket.
 */

const MIN_ITEM_QUANTITY = 1;
const MAX_ITEM_QUANTITY = 99;

/**
 * Valida se a quantidade informada é um inteiro dentro do intervalo permitido (1 a 99).
 *
 * @param {unknown} value Quantidade recebida na requisição.
 * @returns {{ ok: true, quantity: number } | { ok: false, message: string }} Resultado da validação.
 */
function validateQuantity(value) {
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    return {
      ok: false,
      message: 'A quantidade deve ser um número inteiro.',
    };
  }

  if (value < MIN_ITEM_QUANTITY || value > MAX_ITEM_QUANTITY) {
    return {
      ok: false,
      message: `A quantidade deve estar entre ${MIN_ITEM_QUANTITY} e ${MAX_ITEM_QUANTITY} unidades.`,
    };
  }

  return {
    ok: true,
    quantity: value,
  };
}

/**
 * Formata um registro da tabela Carts para o contrato público da API.
 * Omite metadados internos redundantes e garante tipos consistentes.
 *
 * @param {Record<string, unknown>} item Registro armazenado no DynamoDB.
 * @returns {{ productId: number, quantity: number, addedAt?: string, updatedAt?: string }} Item formatado.
 */
function formatCartItem(item) {
  return {
    productId: Number(item.productId),
    quantity: Number(item.quantity),
    addedAt: item.addedAt,
    updatedAt: item.updatedAt,
  };
}

module.exports = {
  MIN_ITEM_QUANTITY,
  MAX_ITEM_QUANTITY,
  validateQuantity,
  formatCartItem,
};


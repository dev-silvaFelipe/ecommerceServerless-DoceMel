/**
 * Utilitários e constantes de domínio compartilhados pelo microsserviço Ordering.
 */

const STORE_ID = 'DOCE_MEL';

const ORDER_STATUS = Object.freeze({
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  RECEIVED: 'RECEIVED',
  PREPARING: 'PREPARING',
  READY: 'READY',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
});

const ADMIN_ALLOWED_TARGET_STATUSES = Object.freeze([
  ORDER_STATUS.RECEIVED,
  ORDER_STATUS.PREPARING,
  ORDER_STATUS.READY,
  ORDER_STATUS.DELIVERED,
  ORDER_STATUS.CANCELLED,
]);

/**
 * Mapa de transições válidas entre estados do pedido.
 * Impede saltos indevidos ou regressões após conclusão/cancelamento.
 */
const ALLOWED_STATUS_TRANSITIONS = Object.freeze({
  [ORDER_STATUS.PENDING]: [
    ORDER_STATUS.PROCESSING,
    ORDER_STATUS.RECEIVED,
    ORDER_STATUS.CANCELLED,
  ],
  [ORDER_STATUS.PROCESSING]: [
    ORDER_STATUS.RECEIVED,
    ORDER_STATUS.CANCELLED,
  ],
  [ORDER_STATUS.RECEIVED]: [
    ORDER_STATUS.PREPARING,
    ORDER_STATUS.CANCELLED,
  ],
  [ORDER_STATUS.PREPARING]: [
    ORDER_STATUS.READY,
    ORDER_STATUS.CANCELLED,
  ],
  [ORDER_STATUS.READY]: [
    ORDER_STATUS.DELIVERED,
    ORDER_STATUS.CANCELLED,
  ],
  [ORDER_STATUS.DELIVERED]: [],
  [ORDER_STATUS.CANCELLED]: [],
});

const ORDER_EVENT_SOURCE = 'doce-mel.orders';
const ORDER_EVENT_DETAIL_TYPE = 'OrderCreated';
const ORDER_STATUS_UPDATED_DETAIL_TYPE = 'OrderStatusUpdated';

/**
 * Verifica se a transição de estado é permitida pela máquina de estados da loja.
 *
 * @param {string} currentStatus Estado atual do pedido.
 * @param {string} nextStatus Estado de destino solicitado.
 * @returns {boolean} True quando a transição é válida.
 */
function canTransitionOrderStatus(currentStatus, nextStatus) {
  if (!currentStatus || !nextStatus || currentStatus === nextStatus) {
    return false;
  }

  const allowedTargets = ALLOWED_STATUS_TRANSITIONS[currentStatus];
  return Array.isArray(allowedTargets) && allowedTargets.includes(nextStatus);
}

/**
 * Converte um preço numérico (em reais) para centavos inteiros com arredondamento seguro.
 * Evita imprecisões de ponto flutuante nos cálculos financeiros.
 *
 * @param {number} priceInReais Preço em reais (ex.: 8.50).
 * @returns {number} Valor inteiro em centavos (ex.: 850).
 */
function toCents(priceInReais) {
  if (typeof priceInReais !== 'number' || !Number.isFinite(priceInReais) || priceInReais < 0) {
    throw new Error('Preço do produto inválido para conversão em centavos.');
  }
  return Math.round(priceInReais * 100);
}

/**
 * Formata um registro de pedido do DynamoDB para retorno na API HTTP.
 *
 * @param {Record<string, any>} order Registro armazenado na tabela Orders.
 * @param {{ includeCustomerDetails?: boolean }} [options] Opções de formatação.
 * @returns {object} Pedido formatado.
 */
function formatOrder(order, options = {}) {
  const includeInternalDetails = Boolean(options.includeCustomerDetails);
  const formatted = {
    orderId: order.orderId,
    orderCode: order.orderCode || null,
    storeId: order.storeId || STORE_ID,
    status: order.status,
    totalCents: Number(order.totalCents),
    createdAt: order.createdAt,
    updatedAt: order.updatedAt,
    processedAt: order.processedAt || null,
    items: Array.isArray(order.items)
      ? order.items.map((item) => ({
          productId: Number(item.productId),
          nome: item.nome,
          imagem: item.imagem || null,
          unitPriceCents: Number(item.unitPriceCents),
          quantity: Number(item.quantity),
          lineTotalCents: Number(item.lineTotalCents),
        }))
      : [],
    statusHistory: Array.isArray(order.statusHistory)
      ? order.statusHistory.map((entry) => {
          if (includeInternalDetails || !entry?.updatedBy) {
            return entry;
          }

          return {
            ...entry,
            updatedBy: entry.updatedBy.role
              ? { role: entry.updatedBy.role }
              : null,
          };
        })
      : [],
  };

  if (includeInternalDetails) {
    formatted.customer = {
      userId: order.userId,
      name: order.customerName || null,
      email: order.customerEmail || null,
    };
    formatted.updatedBy = order.updatedBy || null;
  }

  return formatted;
}

module.exports = {
  STORE_ID,
  ORDER_STATUS,
  ADMIN_ALLOWED_TARGET_STATUSES,
  ALLOWED_STATUS_TRANSITIONS,
  ORDER_EVENT_SOURCE,
  ORDER_EVENT_DETAIL_TYPE,
  ORDER_STATUS_UPDATED_DETAIL_TYPE,
  canTransitionOrderStatus,
  toCents,
  formatOrder,
};

/**
 * Utilitários HTTP e validação de segurança JWT compartilhados entre as funções Lambda da API Doce Mel.
 */

const STAFF_GROUP_NAME = 'STORE_STAFF';

const DEFAULT_PRIVATE_HEADERS = Object.freeze({
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
});

/**
 * Monta uma resposta JSON padronizada para o API Gateway HTTP API (v2).
 *
 * @param {number} statusCode Código de status HTTP.
 * @param {unknown} payload Corpo serializável em JSON.
 * @param {Record<string, string>} [headers] Cabeçalhos adicionais opcionais.
 * @returns {{ statusCode: number, headers: Record<string, string>, body: string }} Resposta HTTP.
 */
function jsonResponse(statusCode, payload, headers = {}) {
  return {
    statusCode,
    headers: {
      ...DEFAULT_PRIVATE_HEADERS,
      ...headers,
    },
    body: JSON.stringify(payload),
  };
}

/**
 * Converte a claim `cognito:groups` vinda do API Gateway HTTP API em lista normalizada de grupos.
 * O API Gateway HTTP API pode encaminhar a claim como array ou como string serializada (ex.: "[STORE_STAFF]").
 *
 * @param {unknown} rawGroups Valor bruto da claim `cognito:groups`.
 * @returns {string[]} Lista de nomes de grupos.
 */
function parseCognitoGroups(rawGroups) {
  if (!rawGroups) {
    return [];
  }

  if (Array.isArray(rawGroups)) {
    return rawGroups
      .filter((group) => typeof group === 'string')
      .map((group) => group.trim())
      .filter(Boolean);
  }

  if (typeof rawGroups === 'string') {
    const trimmed = rawGroups.trim();
    if (!trimmed) return [];

    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parseCognitoGroups(parsed);
        }
      } catch {
        // Fallback para formato "[GROUP_A, GROUP_B]" emitido pelo API Gateway v2
        const inner = trimmed.slice(1, -1).trim();
        if (!inner) return [];
        return inner
          .split(/[,\s]+/)
          .map((item) => item.replace(/^["']|["']$/g, '').trim())
          .filter(Boolean);
      }
    }

    return trimmed
      .split(/[,\s]+/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  return [];
}

/**
 * Extrai e valida estritamente o contexto autenticado a partir dos claims JWT do Cognito.
 * Rejeita explicitamente ID Tokens (`token_use !== 'access'`), emissores inválidos e Client IDs divergentes.
 *
 * @param {object} event Evento recebido do API Gateway HTTP API.
 * @returns {{ userId: string, groups: string[], isStaff: boolean, claims: Record<string, unknown> } | null}
 */
function getAuthContext(event) {
  const claims = event?.requestContext?.authorizer?.jwt?.claims;

  if (!claims || typeof claims !== 'object') {
    return null;
  }

  // Aceita exclusivamente Access Tokens do Cognito (rejeita ID Tokens)
  if (claims.token_use !== 'access') {
    return null;
  }

  const expectedIssuer = process.env.COGNITO_ISSUER;
  if (expectedIssuer && claims.iss !== expectedIssuer) {
    return null;
  }

  const expectedClientId = process.env.COGNITO_CLIENT_ID;
  if (expectedClientId) {
    const tokenClientId = typeof claims.client_id === 'string' ? claims.client_id : null;
    if (tokenClientId !== expectedClientId) {
      return null;
    }
  }

  const sub = claims.sub;
  if (typeof sub !== 'string') {
    return null;
  }

  const userId = sub.trim();
  if (!userId) {
    return null;
  }

  const groups = parseCognitoGroups(claims['cognito:groups']);
  const isStaff = groups.includes(STAFF_GROUP_NAME);

  return {
    userId,
    groups,
    isStaff,
    claims,
  };
}

/**
 * Extrai o identificador único do usuário (sub) exclusivamente de um Access Token válido do Cognito.
 * Nunca confia em identificadores enviados no corpo, query string ou parâmetros de rota.
 *
 * @param {object} event Evento recebido do API Gateway HTTP API.
 * @returns {string | null} O `sub` do usuário autenticado ou `null` quando ausente/inválido.
 */
function getAuthenticatedUserId(event) {
  return getAuthContext(event)?.userId ?? null;
}

/**
 * Valida que a requisição pertence a um usuário autenticado membro do grupo STORE_STAFF.
 * Retorna 401 se não autenticado/token inválido e 403 se autenticado sem permissão administrativa.
 *
 * @param {object} event Evento recebido do API Gateway HTTP API.
 * @returns {{ ok: true, auth: { userId: string, groups: string[], isStaff: boolean, claims: Record<string, unknown> } } | { ok: false, response: { statusCode: number, headers: Record<string, string>, body: string } }}
 */
function requireStaffAuth(event) {
  const auth = getAuthContext(event);

  if (!auth) {
    return {
      ok: false,
      response: jsonResponse(401, {
        message: 'Usuário não autenticado ou token de acesso inválido.',
      }),
    };
  }

  if (!auth.isStaff) {
    return {
      ok: false,
      response: jsonResponse(403, {
        message: 'Acesso negado. Permissão exclusiva para funcionários da loja.',
      }),
    };
  }

  return { ok: true, auth };
}

/**
 * Faz o parse seguro do corpo JSON da requisição.
 * Suporta corpo codificado em Base64 quando enviado pelo API Gateway.
 *
 * @param {object} event Evento recebido do API Gateway.
 * @returns {{ ok: true, data: Record<string, unknown> } | { ok: false, message: string }} Resultado da leitura.
 */
function parseJsonBody(event) {
  if (!event || event.body === undefined || event.body === null || event.body === '') {
    return {
      ok: false,
      message: 'Corpo da requisição é obrigatório.',
    };
  }

  try {
    const rawBody = event.isBase64Encoded
      ? Buffer.from(event.body, 'base64').toString('utf8')
      : event.body;

    const parsed = typeof rawBody === 'string' ? JSON.parse(rawBody) : rawBody;

    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        message: 'O corpo da requisição deve ser um objeto JSON válido.',
      };
    }

    return {
      ok: true,
      data: parsed,
    };
  } catch {
    return {
      ok: false,
      message: 'JSON inválido no corpo da requisição.',
    };
  }
}

/**
 * Converte e valida um identificador inteiro positivo (ex.: productId).
 *
 * @param {unknown} value Valor recebido na requisição.
 * @returns {number | null} Número inteiro positivo ou `null` se inválido.
 */
function parsePositiveInteger(value) {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }

  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number(value.trim());
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }

  return null;
}

module.exports = {
  STAFF_GROUP_NAME,
  jsonResponse,
  parseCognitoGroups,
  getAuthContext,
  getAuthenticatedUserId,
  requireStaffAuth,
  parseJsonBody,
  parsePositiveInteger,
};
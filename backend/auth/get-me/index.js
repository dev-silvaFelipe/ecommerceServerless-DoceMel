const { getAuthContext, jsonResponse } = require('../../shared/http');

/**
 * Handler da Lambda GetMe (GET /api/me).
 * Valida estritamente que o token enviado é um Access Token válido do Cognito
 * e retorna a identidade e grupos do usuário autenticado.
 */
exports.handler = async (event) => {
  try {
    const auth = getAuthContext(event);

    if (!auth) {
      return jsonResponse(401, {
        message: 'Usuário não autenticado ou token de acesso inválido.',
      });
    }

    const { userId, groups, isStaff, claims } = auth;

    const user = {
      id: userId,
      sub: userId,
      email: typeof claims.email === 'string' ? claims.email : null,
      name: typeof claims.name === 'string' ? claims.name : null,
      emailVerified:
        claims.email_verified === true || claims.email_verified === 'true',
      groups,
      isStaff,
    };

    return jsonResponse(200, user);
  } catch (error) {
    console.error('Erro ao consultar usuário:', error);

    return jsonResponse(500, {
      message: 'Não foi possível consultar o usuário.',
    });
  }
};

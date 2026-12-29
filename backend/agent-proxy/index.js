/**
 * Proxy autenticado /api/agent -> Bedrock AgentCore Runtime.
 * O navegador nunca recebe credencial AWS; o token Cognito do cliente é
 * repassado no payload para as tools chamarem basket/checkout como ele.
 * Sem AGENT_RUNTIME_ARN configurado, responde 501 e o chat cai para o
 * assistente RAG atual (/api/assistant).
 */
const { BedrockAgentCoreClient, InvokeAgentRuntimeCommand } = require('@aws-sdk/client-bedrock-agentcore');

const client = new BedrockAgentCoreClient({});

function reply(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

exports.handler = async (event) => {
  const runtimeArn = process.env.AGENT_RUNTIME_ARN;
  if (!runtimeArn) return reply(501, { message: 'Agente de compras ainda não configurado.' });

  let payload;
  try {
    payload = JSON.parse(event.body || '{}');
  } catch {
    return reply(400, { message: 'JSON inválido.' });
  }
  if (typeof payload.message !== 'string' && !payload.action) {
    return reply(400, { message: 'message deve ser texto.' });
  }
  const auth = event.headers?.authorization || event.headers?.Authorization || '';
  const token = auth.replace(/^Bearer\s+/i, '') || null;
  const sessionId = String(payload.sessionId || '').padEnd(33, '0').slice(0, 100);

  const response = await client.send(new InvokeAgentRuntimeCommand({
    agentRuntimeArn: runtimeArn,
    runtimeSessionId: sessionId,
    qualifier: 'DEFAULT',
    contentType: 'application/json',
    accept: 'application/json',
    payload: Buffer.from(JSON.stringify({
      message: payload.message || '',
      sessionId,
      action: payload.action || null,
      token,
    })),
  }));

  const text = await response.response.transformToString();
  try {
    return reply(200, JSON.parse(text));
  } catch {
    return reply(200, { answer: text });
  }
};

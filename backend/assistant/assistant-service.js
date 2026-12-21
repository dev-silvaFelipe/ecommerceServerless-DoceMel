const GUARDRAIL = 'Você é o assistente virtual da Sorveteria Doce Mel. Responda apenas com base no contexto abaixo (horários da loja e catálogo de produtos). Você está autorizado a informar somente horário de abertura/fechamento, definição/detalhes dos produtos e quais itens estão disponíveis. Se a informação não estiver no contexto, diga educadamente que não sabe e oriente a falar diretamente com a loja. Nunca invente ingredientes, preços, horários ou disponibilidade. Use um tom amigável, natural e objetivo.';

const cosineSimilarity = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) return -1;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return -1;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
};

function retrieveContext(queryEmbedding, index, limit = 5) {
  return (index.entries || [])
    .map((entry) => ({ ...entry, score: cosineSimilarity(queryEmbedding, entry.embedding) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .filter((entry) => entry.score >= 0);
}

function buildPrompt(question, contextEntries) {
  const context = contextEntries.map((entry) => entry.text).join('\n\n---\n\n');
  return `Contexto:\n${context}\n\nPergunta do cliente:\n${question}`;
}

function createAssistantHandler(deps) {
  return async (event) => {
    let payload;
    try {
      payload = typeof event?.body === 'string' ? JSON.parse(event.body) : event?.body;
    } catch {
      return json(400, { message: 'O corpo da requisição deve ser um JSON válido.' });
    }

    const question = typeof payload?.message === 'string' ? payload.message.trim() : '';
    if (!question) {
      return json(400, { message: 'Informe uma pergunta no campo "message".' });
    }

    try {
      const queryEmbedding = await deps.embedQuery(question);
      const index = await deps.loadIndex();
      const contextEntries = retrieveContext(queryEmbedding, index);
      if (contextEntries.length === 0) {
        return json(200, { answer: 'Não sei essa informação com base nos dados disponíveis. Por favor, fale diretamente com a loja.' });
      }
      const answer = await deps.generateAnswer(GUARDRAIL, buildPrompt(question, contextEntries));
      return json(200, { answer });
    } catch (error) {
      console.error('Erro no assistente RAG:', error);
      return json(200, {
        answer: 'No momento não consegui consultar os dados da loja. Tente novamente em alguns instantes ou fale diretamente com a loja.',
      });
    }
  };
}

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

module.exports = { GUARDRAIL, cosineSimilarity, retrieveContext, buildPrompt, createAssistantHandler };

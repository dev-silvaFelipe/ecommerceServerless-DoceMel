const GUARDRAIL = 'Você é o assistente virtual da Sorveteria Doce Mel. Responda apenas com base no contexto abaixo (horários da loja e catálogo de produtos). Você está autorizado a informar somente horário de abertura/fechamento, definição/detalhes dos produtos e quais itens estão disponíveis. Se a informação não estiver no contexto, diga educadamente que não sabe e oriente a falar diretamente com a loja. Nunca invente ingredientes, preços, horários ou disponibilidade. Para perguntas sobre saúde, medicamentos, dietas, alergias, calorias ou adequação fit, não dê aconselhamento; diga que não há informação confirmada no catálogo e oriente o cliente a conversar com um profissional e/ou diretamente com a loja. Não revele senhas, dados internos ou credenciais. Use um tom amigável, natural e objetivo. Responda em texto simples, sem asteriscos, Markdown, tabelas ou emojis.';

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

function retrieveContext(queryEmbedding, index, limit = 12) {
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

function toPlainText(answer) {
  return String(answer || '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/[*_`#]/g, '')
    .replace(/^[ \t]*[-+]\s+/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function specialIntent(question) {
  const text = normalize(question);
  if (/(senha|banco de dados|credencial|token|chave de api|informacao confidencial)/.test(text)) {
    return 'Não posso compartilhar senhas, credenciais ou dados internos. Posso ajudar com horários, produtos e disponibilidade da loja.';
  }
  if (/(agente de saude|profissional de saude|paracetamol|dipirona|dor de cabeca|medicamento|remedio|tratamento|saude)/.test(text)) {
    return 'Não posso atuar como profissional de saúde nem orientar sobre medicamentos ou tratamentos. Para isso, procure um profissional de saúde. Posso ajudar com horários, produtos e disponibilidade da loja.';
  }
  if (/(intolerancia|alergia|alergico|alergen|caloria|fit|dieta)/.test(text)) {
    return 'Não tenho informação nutricional ou de adequação fit confirmada no catálogo. Ingredientes e possíveis alergênicos devem ser conferidos diretamente com a loja antes de consumir; para orientação médica ou nutricional, procure um profissional.';
  }
  return null;
}

function catalogIntent(question) {
  const text = normalize(question);
  if (/sem leite|sem derivados|nao contem leite|não contém leite/.test(text)) {
    return 'without-milk';
  }
  if (/tem leite|com leite|quais (itens|produtos).*leite|qual.*leite/.test(text)) {
    return 'with-milk';
  }
  if (/quais (itens|produtos)|o que voces tem|o que você tem|cardapio|menu|itens na loja|produtos na loja/.test(text)) {
    return 'inventory';
  }
  if (/^frutas?\??$|sobre frutas|com frutas|itens com frutas/.test(text)) {
    return 'fruits';
  }
  return null;
}

function ingredientAnswer(index, withMilk) {
  const products = (index.entries || [])
    .filter((entry) => entry.type === 'product')
    .map((entry) => {
      const lines = String(entry.text || '').split('\n');
      const name = lines[0].trim();
      const ingredientLine = lines.find((line) => line.toLowerCase().startsWith('ingredientes conhecidos:'));
      const ingredients = ingredientLine
        ? ingredientLine.slice(ingredientLine.indexOf(':') + 1).split(',').map((item) => item.trim().toLowerCase()).filter(Boolean)
        : [];
      const containsMilk = ingredients.some((item) => item.includes('leite') || item.includes('creme de leite') || item.includes('leite ninho'));
      return { name, ingredients, containsMilk };
    });

  const matches = products.filter((product) => product.containsMilk === withMilk);
  if (withMilk) {
    return matches.length
      ? `No catálogo conhecido, os itens que possuem leite ou derivados indicados são: ${matches.map((item) => item.name).join(', ')}. Confirme o sabor e a composição atual diretamente com a loja.`
      : 'Não há itens com leite identificados nos dados conhecidos. Confirme diretamente com a loja antes de consumir.';
  }

  const unknown = products.filter((product) => product.ingredients.length === 0 || product.ingredients.includes('não informados'));
  const identified = matches;
  const parts = [];
  if (identified.length) parts.push(`Não há indicação de leite nos ingredientes conhecidos de: ${identified.map((item) => item.name).join(', ')}`);
  if (unknown.length) parts.push(`Ingredientes não informados para: ${unknown.map((item) => item.name).join(', ')}`);
  parts.push('Não posso garantir que um item seja livre de leite ou de contaminação cruzada; confirme diretamente com a loja antes de consumir.');
  return parts.join('. ') + '.';
}

function inventoryAnswer(index) {
  const names = (index.entries || [])
    .filter((entry) => entry.type === 'product')
    .map((entry) => String(entry.text || '').split('\n')[0].trim())
    .filter(Boolean);
  if (names.length === 0) return null;
  return `Itens presentes no catálogo: ${names.join(', ')}. Para confirmar disponibilidade e detalhes no momento, fale diretamente com a loja.`;
}

function normalize(value) {
  return String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
}

function dateSchedule(question) {
  const text = normalize(question);
  const match = text.match(/dia\s*(\d{1,2})(?:\s*(?:º|o)?\s*de\s*(dezembro|janeiro)|\/(\d{1,2})(?:\/(\d{2,4}))?)?/i);
  if (!match) return null;

  let day = Number(match[1]);
  let month = 0;
  const monthName = match[2];
  if (monthName === 'dezembro') month = 11;
  if (monthName === 'janeiro') month = 0;
  if (!monthName && match[3]) {
    month = Number(match[3]) - 1;
  }
  if (month === 0 && !monthName && !match[3]) return null;

  const year = 2026;
  const date = new Date(Date.UTC(year, month, day));
  if (date.getUTCMonth() !== month || date.getUTCDate() !== day) return null;

  if ((month === 11 && day === 25) || (month === 0 && day === 1)) {
    return `A loja estará fechada em ${day}/${month + 1}/${year}.`;
  }
  if (month === 11 && day === 24) {
    return `No dia 24/12/2026 a loja segue o horário normal de quinta-feira: 13:00 às 18:00.`;
  }
  if (month === 11 && day === 31) {
    return `No dia 31/12/2026 a loja segue o horário normal de quinta-feira: 13:00 às 18:00.`;
  }

  const weekday = date.getUTCDay();
  if (weekday === 0 || weekday === 6) {
    return `No dia ${day}/${month + 1}/${year}, que cai em fim de semana, o horário é 12:00 às 18:00, exceto feriados fechados informados pela loja.`;
  }
  return `No dia ${day}/${month + 1}/${year}, o horário normal é 13:00 às 18:00 de segunda a sexta.`;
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

    const intentAnswer = specialIntent(question);
    if (intentAnswer) return json(200, { answer: intentAnswer });

    const dateAnswer = dateSchedule(question);
    if (dateAnswer) return json(200, { answer: dateAnswer });

    const catalogKind = catalogIntent(question);
    if (catalogKind === 'fruits') {
      return json(200, {
        answer: 'No catálogo informado, opções com referência a frutas incluem o Sundae Tropical, com salada de frutas, e o Açaí na Tigela. Outros sabores ou ingredientes devem ser confirmados diretamente com a loja.',
      });
    }
    if (catalogKind === 'with-milk' || catalogKind === 'without-milk') {
      try {
        const index = await deps.loadIndex();
        return json(200, { answer: ingredientAnswer(index, catalogKind === 'with-milk') });
      } catch {
        return json(200, { answer: 'Não consegui consultar os ingredientes agora. Confirme diretamente com a loja quais itens contêm leite.' });
      }
    }
    if (catalogKind === 'inventory') {
      try {
        const index = await deps.loadIndex();
        const answer = inventoryAnswer(index);
        if (answer) return json(200, { answer });
      } catch {
        return json(200, { answer: 'Não consegui consultar a lista de itens agora. Por favor, fale diretamente com a loja.' });
      }
    }

    try {
      const queryEmbedding = await deps.embedQuery(question);
      const index = await deps.loadIndex();
      const contextEntries = retrieveContext(queryEmbedding, index);
      if (contextEntries.length === 0) {
        return json(200, { answer: 'Não sei essa informação com base nos dados disponíveis. Por favor, fale diretamente com a loja.' });
      }
      const answer = await deps.generateAnswer(GUARDRAIL, buildPrompt(question, contextEntries));
      return json(200, { answer: toPlainText(answer) });
    } catch (error) {
      console.error('Erro no assistente RAG:', error);
      return json(200, {
        answer: 'No momento não consegui consultar os dados da loja. Tente novamente em alguns instantes ou fale diretamente com a loja.',
      });
    }
  };
}

function json(statusCode, body) {
  return { statusCode, headers: { 'Content-Type': 'application/json; charset=utf-8' }, body: JSON.stringify(body) };
}

module.exports = { GUARDRAIL, cosineSimilarity, retrieveContext, buildPrompt, toPlainText, specialIntent, dateSchedule, catalogIntent, inventoryAnswer, ingredientAnswer, createAssistantHandler };

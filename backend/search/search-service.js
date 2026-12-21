const cosineSimilarity = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return -1;
  }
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

const isBlank = (value) => typeof value !== 'string' || value.trim().length === 0;

function createSearchHandler(deps) {
  return async (event) => {
    const query = event?.queryStringParameters?.query;
    if (isBlank(query)) {
      return {
        statusCode: 400,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: 'Informe uma consulta.' }),
      };
    }

    try {
      const queryEmbedding = await deps.embedQuery(query.trim());
      const index = await deps.loadIndex();
      const ranked = index.entries
        .filter((entry) => entry.type === 'product')
        .map((entry) => ({
          productId: entry.productId,
          score: cosineSimilarity(queryEmbedding, entry.embedding),
        }))
        .sort((a, b) => b.score - a.score)
        .slice(0, deps.limit || 10);

      const products = await deps.loadProducts();
      const productsById = new Map(products.map((product) => [Number(product.id), product]));
      const results = ranked
        .map((item) => ({ product: productsById.get(Number(item.productId)), score: item.score }))
        .filter((item) => item.product)
        .map((item) => item.product);

      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(results),
      };
    } catch (error) {
      console.error('Erro na busca semântica:', error);
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([]),
      };
    }
  };
}

module.exports = { cosineSimilarity, createSearchHandler };

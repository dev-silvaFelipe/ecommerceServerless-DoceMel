'use strict';

/**
 * Gera, a partir de uma única fonte (products.json ou GET /api/products),
 * as três superfícies estáticas do catálogo lidas sem JavaScript:
 *   1. bloco HTML dentro de #products-grid no index.html (entre marcadores);
 *   2. JSON-LD Product/ItemList embutido na página (preserva o nó Store);
 *   3. llms.txt com produtos e preços.
 * Também sincroniza a meta description com produtos/preços.
 *
 * Uso:
 *   node scripts/generate-static-catalog.js            # fonte: products.json
 *   node scripts/generate-static-catalog.js --api https://.../api/products
 *   PRODUCTS_API_URL=https://.../api/products npm run generate:catalog
 *
 * Rode antes do deploy do frontend (CDK) e invalide o cache do CloudFront
 * depois. O script é idempotente: rodar de novo sem mudar o catálogo não
 * altera os arquivos.
 */

const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const FRONTEND = path.join(ROOT, 'e-commerce-Sorveteria');
const INDEX_HTML = path.join(FRONTEND, 'index.html');
const LLMS_TXT = path.join(FRONTEND, 'llms.txt');
const PRODUCTS_JSON = path.join(FRONTEND, 'products.json');
const STORE_URL = 'https://d21cxgfoy5dj1f.cloudfront.net/';

const START_MARKER = '<!-- catalogo-estatico:inicio (gerado por scripts/generate-static-catalog.js; nao editar a mao) -->';
const END_MARKER = '<!-- catalogo-estatico:fim -->';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatBRL(price) {
  const value = Number(price);
  if (!Number.isFinite(value)) throw new TypeError(`Preço inválido: ${price}`);
  return `R$ ${value.toFixed(2).replace('.', ',')}`;
}

function priceFixed(price) {
  const value = Number(price);
  if (!Number.isFinite(value)) throw new TypeError(`Preço inválido: ${price}`);
  return value.toFixed(2);
}

function normalizeProduct(raw, index) {
  const nome = raw.nome ?? raw.name;
  const preco = raw.preco ?? raw.price;
  if (!nome || preco === undefined || preco === null) {
    throw new TypeError(`Produto ${index} sem nome/preço na fonte do catálogo.`);
  }
  return {
    id: raw.id ?? index + 1,
    nome: String(nome),
    categoria: String(raw.categoria ?? raw.category ?? ''),
    preco: Number(preco),
    imagem: raw.imagem ?? raw.image ?? '',
    disponivel: raw.disponivel !== false && raw.available !== false,
    descricao: String(raw.descricao ?? raw.description ?? ''),
    descricaoEnriquecida: String(raw.descricaoEnriquecida ?? raw.descricao ?? raw.description ?? ''),
    palavrasChave: Array.isArray(raw.palavrasChave) ? raw.palavrasChave.map(String) : [],
  };
}

function normalizeCatalog(data) {
  const list = Array.isArray(data) ? data : data.products ?? data.produtos ?? data.items;
  if (!Array.isArray(list) || list.length === 0) {
    throw new TypeError('Fonte do catálogo vazia ou em formato inesperado.');
  }
  return list.map(normalizeProduct);
}

function buildStaticBlock(products) {
  const articles = products.map((p) => [
    '        <article class="produto-estatico" itemscope itemtype="https://schema.org/Product">',
    `          <h3 itemprop="name">${escapeHtml(p.nome)}</h3>`,
    `          <p itemprop="description">${escapeHtml(p.descricao)}</p>`,
    `          <p>Categoria: <span itemprop="category">${escapeHtml(p.categoria)}</span></p>`,
    `          <p itemprop="offers" itemscope itemtype="https://schema.org/Offer"><meta itemprop="priceCurrency" content="BRL" /><span itemprop="price" content="${priceFixed(p.preco)}">${formatBRL(p.preco)}</span></p>`,
    '        </article>',
  ].join('\n')).join('\n');

  return [
    `        ${START_MARKER}`,
    '        <div class="catalogo-estatico" aria-label="Cardápio da Doce Mel com preços">',
    articles,
    '        </div>',
    `        ${END_MARKER}`,
  ].join('\n');
}

function replaceStaticBlock(html, products) {
  const block = buildStaticBlock(products);
  const markerPattern = new RegExp(
    `[ \\t]*${START_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${END_MARKER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
  );
  if (markerPattern.test(html)) return html.replace(markerPattern, block);

  // Primeira execução: substitui o bloco estático manual dentro de #products-grid.
  const manualPattern = /(<div id="products-grid">\n)[\s\S]*?(\n {6}<\/div>)/;
  if (!manualPattern.test(html)) {
    throw new Error('Não encontrei #products-grid nem os marcadores do catálogo estático no index.html.');
  }
  return html.replace(manualPattern, `$1${block}$2`);
}

function buildProductNodes(products) {
  return products.map((p) => {
    const node = {
      '@type': 'Product',
      '@id': `./index.html#product-${p.id}`,
      name: p.nome,
      category: p.categoria,
      description: p.descricaoEnriquecida || p.descricao,
    };
    if (p.imagem) node.image = p.imagem;
    node.sku = String(p.id);
    node.brand = { '@type': 'Brand', name: 'Doce Mel' };
    node.offers = {
      '@type': 'Offer',
      url: './index.html',
      price: priceFixed(p.preco),
      priceCurrency: 'BRL',
      availability: p.disponivel ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock',
      itemCondition: 'https://schema.org/NewCondition',
    };
    if (p.palavrasChave.length) node.keywords = p.palavrasChave.join(', ');
    return node;
  });
}

function replaceJsonLd(html, products) {
  const pattern = /(<script type="application\/ld\+json">\n)([\s\S]*?)(\n {2}<\/script>)/;
  const match = html.match(pattern);
  if (!match) throw new Error('JSON-LD não encontrado no index.html.');

  const current = JSON.parse(match[2]);
  const graph = Array.isArray(current['@graph']) ? current['@graph'] : [current];
  const preserved = graph.filter((node) => node['@type'] !== 'Product' && node['@type'] !== 'ItemList');

  const itemList = {
    '@type': 'ItemList',
    '@id': './index.html#cardapio',
    name: 'Cardápio da Doce Mel',
    numberOfItems: products.length,
    itemListElement: products.map((p, i) => ({
      '@type': 'ListItem',
      position: i + 1,
      item: { '@id': `./index.html#product-${p.id}` },
    })),
  };

  const next = { '@context': 'https://schema.org', '@graph': [...preserved, ...buildProductNodes(products), itemList] };
  // Escapa "<" para um nome/descrição nunca fechar a tag <script> do JSON-LD.
  const safeJson = JSON.stringify(next, null, 2).replace(/</g, '\\u003c');
  const indented = safeJson.split('\n').map((line) => `    ${line}`).join('\n');
  return html.replace(pattern, `$1${indented}$3`);
}

function replaceMetaDescription(html, products) {
  const sample = products.slice(0, 6).map((p) => `${p.nome} ${formatBRL(p.preco)}`).join(', ');
  const content = `Cardápio da Doce Mel Sorveteria (Garanhuns/PE) com preços: ${sample} e mais.`;
  const pattern = /(<meta name="description"\n\s+content=")[^"]*(" \/>)/;
  if (!pattern.test(html)) return html;
  return html.replace(pattern, `$1${escapeHtml(content)}$2`);
}

function buildLlmsTxt(products) {
  const lines = products.map((p) =>
    `- ${p.nome} (${p.categoria}) — ${formatBRL(p.preco)}. ${p.descricao}`);
  return `# Doce Mel Sorveteria

> Sorveteria artesanal Doce Mel, em Garanhuns/PE. Catálogo público de sorvetes, gelatos, sundaes, milkshakes, açaí e sobremesas, com preços em reais (BRL). Horários: segunda a sexta, 13h às 18h; sábado e domingo, 12h às 18h. Ingredientes, alergênicos e disponibilidade devem ser confirmados diretamente com a loja.

## Catálogo

- [Loja e catálogo](${STORE_URL}): página principal com cardápio, busca semântica e assistente virtual.
- [Catálogo em JSON](${STORE_URL}products.json): produtos com nome, categoria, preço, descrição, palavras-chave e ocasiões de consumo.

## Produtos

${lines.join('\n')}

## Para agentes

- Dados estruturados Schema.org (Store e Product) estão embutidos na página principal em JSON-LD.
- A busca da loja é semântica (embeddings Amazon Titan via Amazon Bedrock) e o assistente virtual responde com RAG sobre catálogo e FAQ, sem inventar preços, ingredientes ou disponibilidade.
- Preços e disponibilidade podem mudar; a fonte autoritativa é o catálogo da loja.
`;
}

function generate({ html, products }) {
  let next = replaceStaticBlock(html, products);
  next = replaceJsonLd(next, products);
  next = replaceMetaDescription(next, products);
  return { html: next, llmsTxt: buildLlmsTxt(products) };
}

async function loadCatalog(apiUrl) {
  if (apiUrl) {
    const response = await fetch(apiUrl);
    if (!response.ok) throw new Error(`GET ${apiUrl} retornou ${response.status}.`);
    return normalizeCatalog(await response.json());
  }
  return normalizeCatalog(JSON.parse(fs.readFileSync(PRODUCTS_JSON, 'utf8')));
}

function parseArgs(args) {
  let apiUrl = process.env.PRODUCTS_API_URL || '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--api') apiUrl = args[++i] || '';
    else if (args[i].startsWith('--api=')) apiUrl = args[i].slice('--api='.length);
  }
  return { apiUrl };
}

async function main() {
  const { apiUrl } = parseArgs(process.argv.slice(2));
  const products = await loadCatalog(apiUrl);
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const result = generate({ html, products });

  const changed = [];
  if (result.html !== html) { fs.writeFileSync(INDEX_HTML, result.html); changed.push('index.html'); }
  const currentLlms = fs.existsSync(LLMS_TXT) ? fs.readFileSync(LLMS_TXT, 'utf8') : '';
  if (result.llmsTxt !== currentLlms) { fs.writeFileSync(LLMS_TXT, result.llmsTxt); changed.push('llms.txt'); }

  console.log(changed.length
    ? `Catálogo estático regenerado (${products.length} produtos): ${changed.join(', ')} atualizado(s).`
    : `Catálogo estático já estava sincronizado (${products.length} produtos); nada alterado.`);
}

if (require.main === module) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}

module.exports = {
  escapeHtml, formatBRL, normalizeCatalog, buildStaticBlock,
  replaceStaticBlock, replaceJsonLd, buildLlmsTxt, generate, START_MARKER, END_MARKER,
};

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  escapeHtml, formatBRL, normalizeCatalog, generate, START_MARKER, END_MARKER,
} = require('./generate-static-catalog');

const SAMPLE_HTML = `<!DOCTYPE html>
<html><head>
  <meta name="description"
    content="antiga" />
  <script type="application/ld+json">
    {
      "@context": "https://schema.org",
      "@graph": [
        { "@type": "Store", "@id": "./index.html#store", "name": "Doce Mel" }
      ]
    }
  </script>
</head><body>
      <div id="products-grid">
        <div class="catalogo-estatico" aria-label="Cardápio da Doce Mel com preços">
        <article>manual</article>
        </div>
      </div>
</body></html>`;

const PRODUCTS = normalizeCatalog([
  { id: 1, nome: 'Sorvete <script>alert(1)</script>', categoria: 'Sorvete & Cia', preco: 8.5, descricao: 'Cremoso "especial".', disponivel: true },
  { id: 2, nome: 'Pote 2L', categoria: 'Pote', preco: 32, descricao: 'Pote artesanal.', disponivel: false },
]);

test('formatBRL formata preço em reais com vírgula', () => {
  assert.equal(formatBRL(8.5), 'R$ 8,50');
  assert.equal(formatBRL(32), 'R$ 32,00');
  assert.equal(formatBRL(1234.9), 'R$ 1234,90');
});

test('escapeHtml neutraliza HTML vindo do catálogo', () => {
  assert.equal(escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  const { html } = generate({ html: SAMPLE_HTML, products: PRODUCTS });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('Sorvete &lt;script&gt;'));
});

test('generate é idempotente', () => {
  const first = generate({ html: SAMPLE_HTML, products: PRODUCTS });
  const second = generate({ html: first.html, products: PRODUCTS });
  assert.equal(second.html, first.html);
  assert.equal(second.llmsTxt, first.llmsTxt);
  assert.ok(first.html.includes(START_MARKER) && first.html.includes(END_MARKER));
});

test('JSON-LD preserva Store e gera Product/ItemList com preços', () => {
  const { html, llmsTxt } = generate({ html: SAMPLE_HTML, products: PRODUCTS });
  const json = JSON.parse(html.match(/<script type="application\/ld\+json">\n([\s\S]*?)\n {2}<\/script>/)[1]);
  const types = json['@graph'].map((n) => n['@type']);
  assert.deepEqual(types, ['Store', 'Product', 'Product', 'ItemList']);
  const itemList = json['@graph'].at(-1);
  assert.equal(itemList.numberOfItems, 2);
  assert.equal(json['@graph'][1].offers.price, '8.50');
  assert.equal(json['@graph'][2].offers.availability, 'https://schema.org/OutOfStock');
  assert.ok(llmsTxt.includes('R$ 8,50') && llmsTxt.includes('R$ 32,00'));
});

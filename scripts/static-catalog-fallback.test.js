'use strict';

/**
 * Comportamento do catálogo estático na vitrine (e-commerce-Sorveteria/js/script.js):
 * ele só sai da tela quando /api/products responde com produtos. Em erro,
 * resposta vazia ou enquanto a API não responde, os preços estáticos ficam.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const SCRIPT_PATH = path.join(__dirname, '..', 'e-commerce-Sorveteria', 'js', 'script.js');
const scriptSource = fs.readFileSync(SCRIPT_PATH, 'utf8');

class FakeElement {
  constructor(tagName = 'div') {
    this.tagName = tagName;
    this.children = [];
    this.className = '';
    this.id = '';
    this.style = { setProperty() {} };
    this._innerHTML = '';
    this.isFragment = false;
  }

  set innerHTML(value) {
    this._innerHTML = value;
    if (value === '') this.children = [];
  }

  get innerHTML() {
    return this._innerHTML;
  }

  appendChild(child) {
    if (child.isFragment) {
      this.children.push(...child.children);
      child.children = [];
    } else {
      this.children.push(child);
    }
    return child;
  }

  contains(node) {
    return this.children.includes(node);
  }

  setAttribute() {}

  addEventListener() {}

  querySelector(selector) {
    if (selector === '.catalogo-estatico') {
      return this.children.find((child) => child.className === 'catalogo-estatico') || null;
    }
    // Botão "Pedir" do card dinâmico.
    return new FakeElement('button');
  }
}

function loadStore({ withStaticCatalog = true, fetchImpl }) {
  const grid = new FakeElement('div');
  let staticCatalog = null;
  if (withStaticCatalog) {
    staticCatalog = new FakeElement('div');
    staticCatalog.className = 'catalogo-estatico';
    grid.appendChild(staticCatalog);
  }

  let domContentLoadedHandler = null;
  const document = {
    getElementById(id) {
      return id === 'products-grid' ? grid : null;
    },
    createElement(tagName) {
      return new FakeElement(tagName);
    },
    createDocumentFragment() {
      const fragment = new FakeElement('#fragment');
      fragment.isFragment = true;
      return fragment;
    },
    addEventListener(event, handler) {
      if (event === 'DOMContentLoaded') domContentLoadedHandler = handler;
    },
  };

  const sandbox = {
    window: {},
    document,
    localStorage: { removeItem() {} },
    fetch: fetchImpl,
    console: { log() {}, warn() {}, error() {} },
    setTimeout,
    clearTimeout,
    AbortController,
  };
  vm.createContext(sandbox);
  vm.runInContext(scriptSource, sandbox);

  return { grid, staticCatalog, initApp: domContentLoadedHandler };
}

const product = {
  id: 1,
  nome: 'Sorvete',
  descricao: 'Sorvete cremoso.',
  categoria: 'Sorvete',
  preco: 8.5,
  imagem: 'images/sorvete.png',
};

function okResponse(body) {
  return { ok: true, status: 200, json: async () => body };
}

test('sucesso da API substitui o estático pelos cards, sem duplicar', async () => {
  const { grid, staticCatalog, initApp } = loadStore({
    fetchImpl: async () => okResponse([product]),
  });

  await initApp();

  assert.equal(grid.contains(staticCatalog), false);
  assert.equal(grid.children.length, 1);
  assert.equal(grid.children[0].className, 'card');
});

test('enquanto a API não responde, o estático com preços continua na tela', async () => {
  let resolveFetch;
  let receivedSignal = null;
  const { grid, staticCatalog, initApp } = loadStore({
    fetchImpl: (url, options) => {
      receivedSignal = options && options.signal;
      return new Promise((resolve) => {
        resolveFetch = () => resolve(okResponse([product]));
      });
    },
  });

  const pending = initApp();
  await new Promise((resolve) => setImmediate(resolve));

  // Intervalo em que extratores com JS capturavam a grade vazia (skeletons).
  assert.equal(grid.contains(staticCatalog), true);
  assert.equal(grid.children.length, 1);
  assert.ok(receivedSignal, 'fetch deve receber signal de timeout');

  resolveFetch();
  await pending;
  assert.equal(grid.contains(staticCatalog), false);
  assert.equal(grid.children.length, 1);
});

test('erro da API mantém o catálogo estático como fallback', async () => {
  const { grid, staticCatalog, initApp } = loadStore({
    fetchImpl: async () => {
      throw new Error('rede indisponível');
    },
  });

  await initApp();

  assert.equal(grid.contains(staticCatalog), true);
  assert.equal(grid.children.length, 1);
});

test('resposta vazia da API não apaga o catálogo estático', async () => {
  const { grid, staticCatalog, initApp } = loadStore({
    fetchImpl: async () => okResponse([]),
  });

  await initApp();

  assert.equal(grid.contains(staticCatalog), true);
  assert.equal(grid.children.length, 1);
});

test('sem catálogo estático, erro da API mostra o estado vazio de antes', async () => {
  const { grid, initApp } = loadStore({
    withStaticCatalog: false,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  });

  await initApp();

  assert.match(grid.innerHTML, /Ops! Algo deu errado/);
});

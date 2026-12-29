const productsGrid     = document.getElementById('products-grid');
// Catálogo estático do HTML (leitura sem JS / agentes de IA). Ele só sai da
// tela quando os produtos dinâmicos carregam com sucesso; em erro, timeout
// ou resposta vazia, permanece visível como fallback com os preços.
const staticCatalog    = productsGrid ? productsGrid.querySelector('.catalogo-estatico') : null;
const searchInput      = document.getElementById('search-input');
const cartBtn          = document.getElementById('cart-btn');
const cartBadge        = document.getElementById('cart-badge');
const cartOverlay      = document.getElementById('cart-overlay');
const cartDrawer       = document.getElementById('cart-drawer');
const cartClose        = document.getElementById('cart-close');
const cartItems        = document.getElementById('cart-items');
const cartTotal        = document.getElementById('cart-total');
const cartFooter       = document.getElementById('cart-footer');
const cartCheckout     = document.getElementById('cart-checkout');
const toastEl          = document.getElementById('toast');
const toastMsg         = document.getElementById('toast-message');
const navOrders        = document.getElementById('nav-orders');
const ordersSection    = document.getElementById('orders-section');
const ordersList       = document.getElementById('orders-list');
const ordersRefreshBtn = document.getElementById('orders-refresh-btn');

const MAX_CART_ITEM_QUANTITY = 99;

const ORDER_STATUS_META = Object.freeze({
  PENDING: { label: 'Pendente', cssClass: 'order-status--pending' },
  PROCESSING: { label: 'Em processamento', cssClass: 'order-status--processing' },
  RECEIVED: { label: 'Recebido', cssClass: 'order-status--received' },
  PREPARING: { label: 'Em preparo', cssClass: 'order-status--preparing' },
  READY: { label: 'Pronto', cssClass: 'order-status--ready' },
  DELIVERED: { label: 'Entregue', cssClass: 'order-status--delivered' },
  CANCELLED: { label: 'Cancelado', cssClass: 'order-status--cancelled' },
});

let allProducts = [];
let dynamicCatalogLoaded = false;
let cart = [];
let orders = [];
let lastConfirmedOrder = null;
let isAuthenticated = false;
let isCheckingOut = false;
let currentCheckoutIdempotencyKey = null;
const pendingProductOperations = new Set();
const expandedOrderIds = new Set();

/**
 * Escapa caracteres especiais HTML para renderização segura de textos vindos da API.
 *
 * @param {unknown} value Texto a ser exibido.
 * @returns {string} Texto escapado.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Formata um valor inteiro em centavos para moeda BRL (ex.: 1700 -> "R$ 17,00").
 *
 * @param {number} cents Valor em centavos.
 * @returns {string} Valor formatado.
 */
function formatCents(cents) {
  const safeCents = Number.isFinite(Number(cents)) ? Number(cents) : 0;
  return `R$ ${(safeCents / 100).toFixed(2).replace('.', ',')}`;
}

/**
 * Formata uma data ISO para exibição amigável em português.
 *
 * @param {string | null | undefined} isoString Data em formato ISO-8601.
 * @returns {string} Data formatada.
 */
function formatDateTime(isoString) {
  if (!isoString) return '—';
  const date = new Date(isoString);
  if (Number.isNaN(date.getTime())) return '—';
  return date.toLocaleString('pt-BR', {
    dateStyle: 'short',
    timeStyle: 'short',
  });
}

/**
 * Retorna rótulo e classe visual correspondente ao estado real do pedido no backend.
 *
 * @param {string} status Status do pedido.
 * @returns {{ label: string, cssClass: string }} Metadados visuais.
 */
function getOrderStatusMeta(status) {
  return ORDER_STATUS_META[status] || {
    label: escapeHtml(status || 'Desconhecido'),
    cssClass: 'order-status--pending',
  };
}

/**
 * Gera uma chave de idempotência única para a tentativa atual de checkout.
 */
function getOrCreateCheckoutIdempotencyKey() {
  if (!currentCheckoutIdempotencyKey) {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      currentCheckoutIdempotencyKey = window.crypto.randomUUID();
    } else {
      currentCheckoutIdempotencyKey = `chk-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    }
  }
  return currentCheckoutIdempotencyKey;
}

/**
 * Reinicia a chave de idempotência sempre que o conteúdo do carrinho mudar.
 */
function resetCheckoutIdempotencyKey() {
  currentCheckoutIdempotencyKey = null;
}

/**
 * Obtém o Access Token válido através do módulo de autenticação Cognito.
 *
 * @returns {Promise<string | null>} Access Token ou null quando não autenticado.
 */
async function getValidAccessToken() {
  if (!window.DoceMelAuth || typeof window.DoceMelAuth.getAccessToken !== 'function') {
    return null;
  }

  try {
    return await window.DoceMelAuth.getAccessToken();
  } catch (error) {
    console.error('Erro ao obter token de autenticação:', error);
    return null;
  }
}

/**
 * Executa uma chamada autenticada para rotas relativas `/api/*` via CloudFront.
 *
 * @param {string} path Caminho relativo da API (ex.: `/api/cart`).
 * @param {RequestInit} [options] Opções do fetch.
 * @returns {Promise<{ ok: boolean, status: number, data: any }>} Resultado padronizado.
 */
async function authenticatedFetch(path, options = {}) {
  const token = await getValidAccessToken();

  if (!token) {
    isAuthenticated = false;
    return {
      ok: false,
      status: 401,
      data: { message: 'Faça login para continuar.' },
    };
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };

  const response = await fetch(path, {
    ...options,
    headers,
  });

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (response.status === 401) {
    isAuthenticated = false;
  } else if (response.ok) {
    isAuthenticated = true;
  }

  return {
    ok: response.ok,
    status: response.status,
    data,
  };
}

/**
 * Carrega o catálogo público de produtos a partir do backend via CloudFront.
 */
async function loadProducts() {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);

  try {
    const response = await fetch('/api/products', { signal: controller.signal });

    if (!response.ok) {
      throw new Error(`Erro HTTP: ${response.status}`);
    }

    const products = await response.json();

    if (!Array.isArray(products)) {
      throw new Error('Formato de resposta inválido.');
    }

    return products;
  } catch (error) {
    console.error('Erro ao carregar produtos:', error);
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Combina os itens retornados pelo Basket Microservice com os dados visuais do catálogo.
 *
 * @param {Array<{ productId: number, quantity: number }>} apiItems Itens persistidos no DynamoDB.
 * @returns {Array<object>} Itens enriquecidos para exibição na UI.
 */
function mergeCartWithProducts(apiItems) {
  const productsById = new Map(allProducts.map((p) => [Number(p.id), p]));

  return apiItems
    .map((entry) => {
      const productId = Number(entry.productId);
      const product = productsById.get(productId);

      if (!product) {
        return null;
      }

      return {
        id: product.id,
        productId,
        nome: product.nome,
        preco: Number(product.preco),
        imagem: product.imagem,
        quantidade: Number(entry.quantity),
      };
    })
    .filter(Boolean);
}

/**
 * Recupera o carrinho persistido no DynamoDB para o usuário autenticado.
 * Não utiliza localStorage como fonte oficial.
 */
async function loadCartFromApi() {
  try {
    localStorage.removeItem('docemel_cart');
  } catch {
    // Ignora falhas de acesso ao storage do navegador
  }

  const token = await getValidAccessToken();
  if (!token) {
    isAuthenticated = false;
    cart = [];
    orders = [];
    updateCartUI();
    updateOrdersSectionVisibility();
    return;
  }

  isAuthenticated = true;
  updateOrdersSectionVisibility();

  try {
    const result = await authenticatedFetch('/api/cart', { method: 'GET' });

    if (!result.ok) {
      if (result.status === 401) {
        cart = [];
        updateCartUI();
        updateOrdersSectionVisibility();
        return;
      }

      throw new Error(result.data?.message || 'Erro ao carregar carrinho.');
    }

    const items = Array.isArray(result.data?.items) ? result.data.items : [];
    cart = mergeCartWithProducts(items);
    updateCartUI();
  } catch (error) {
    console.error('Falha ao carregar carrinho do servidor:', error);
    showToast('Não foi possível sincronizar seu carrinho.');
  }
}

/**
 * Controla a visibilidade da seção Meus Pedidos conforme estado de autenticação.
 */
function updateOrdersSectionVisibility() {
  if (navOrders) {
    navOrders.hidden = !isAuthenticated;
  }
  if (ordersSection) {
    ordersSection.hidden = !isAuthenticated;
  }
}

/**
 * Busca a lista de pedidos do usuário autenticado via GET /api/orders.
 */
async function loadOrders() {
  if (!ordersSection || !ordersList) return;

  const token = await getValidAccessToken();
  if (!token) {
    isAuthenticated = false;
    updateOrdersSectionVisibility();
    return;
  }

  if (ordersRefreshBtn) {
    ordersRefreshBtn.disabled = true;
  }

  try {
    const result = await authenticatedFetch('/api/orders', { method: 'GET' });
    if (!result.ok) {
      if (result.status === 401) {
        updateOrdersSectionVisibility();
      } else {
        showToast(result.data?.message || 'Não foi possível carregar seus pedidos.');
      }
      return;
    }

    orders = Array.isArray(result.data?.orders) ? result.data.orders : [];
    renderOrdersList();
  } catch (error) {
    console.error('Erro ao listar pedidos:', error);
    showToast('Erro de comunicação ao carregar pedidos.');
  } finally {
    if (ordersRefreshBtn) {
      ordersRefreshBtn.disabled = false;
    }
  }
}

/**
 * Alterna a expansão inline (setinha para baixo) dos detalhes de um pedido.
 *
 * @param {string} orderId Identificador do pedido.
 */
async function toggleOrderCardDetails(orderId) {
  if (!orderId) return;

  if (expandedOrderIds.has(orderId)) {
    expandedOrderIds.delete(orderId);
    renderOrdersList();
    return;
  }

  expandedOrderIds.add(orderId);
  renderOrdersList();
  await loadOrderDetail(orderId);
}

/**
 * Consulta os detalhes atualizados de um pedido específico via GET /api/orders/{orderId}.
 *
 * @param {string} orderId Identificador do pedido.
 */
async function loadOrderDetail(orderId) {
  if (!orderId) return;

  try {
    const result = await authenticatedFetch(
      `/api/orders/${encodeURIComponent(orderId)}`,
      { method: 'GET' }
    );

    if (!result.ok || !result.data?.order) {
      showToast(result.data?.message || 'Não foi possível consultar este pedido.');
      return;
    }

    const updatedOrder = result.data.order;

    // Atualiza o status do pedido correspondente na listagem
    const idx = orders.findIndex((o) => o.orderId === updatedOrder.orderId);
    if (idx >= 0) {
      orders[idx] = updatedOrder;
    } else {
      orders.unshift(updatedOrder);
    }

    renderOrdersList();
  } catch (error) {
    console.error('Erro ao consultar detalhes do pedido:', error);
    showToast('Erro de comunicação ao consultar detalhes do pedido.');
  }
}

/**
 * Renderiza a lista de pedidos do cliente com detalhes expansíveis via setinha para baixo.
 */
function renderOrdersList() {
  if (!ordersList) return;

  if (orders.length === 0) {
    ordersList.innerHTML = `
      <div class="pedidos__vazio">
        Você ainda não realizou nenhum pedido. Escolha seus sorvetes favoritos acima!
      </div>
    `;
    return;
  }

  ordersList.innerHTML = '';
  const fragment = document.createDocumentFragment();

  orders.forEach((order) => {
    const statusMeta = getOrderStatusMeta(order.status);
    const isExpanded = expandedOrderIds.has(order.orderId);
    const itemCount = Array.isArray(order.items)
      ? order.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0)
      : 0;

    const itemsHtml = (order.items || [])
      .map(
        (item) => `
        <div class="order-detail__item">
          <span>${Number(item.quantity)}x ${escapeHtml(item.nome)} (${escapeHtml(formatCents(item.unitPriceCents))})</span>
          <strong>${escapeHtml(formatCents(item.lineTotalCents))}</strong>
        </div>
      `
      )
      .join('');

    const historyHtml =
      Array.isArray(order.statusHistory) && order.statusHistory.length > 0
        ? order.statusHistory
            .map((entry) => {
              const previousStatus = entry.previousStatus
                ? getOrderStatusMeta(entry.previousStatus).label
                : 'Pedido criado';
              const nextStatus = getOrderStatusMeta(entry.newStatus).label;
              return `
                <li class="order-history__entry">
                  <strong>${escapeHtml(previousStatus)} → ${escapeHtml(nextStatus)}</strong>
                  <time datetime="${escapeHtml(entry.updatedAt || '')}">${escapeHtml(formatDateTime(entry.updatedAt))}</time>
                </li>
              `;
            })
            .join('')
        : '<li class="order-history__empty">Nenhuma atualização registrada.</li>';

    const card = document.createElement('article');
    card.className = `order-card${isExpanded ? ' order-card--expanded' : ''}`;
    card.innerHTML = `
      <div class="order-card__top">
        <span class="order-card__id">#${escapeHtml(order.orderCode || '----')}</span>
        <span class="order-status ${statusMeta.cssClass}">${escapeHtml(statusMeta.label)}</span>
      </div>
      <p class="order-card__date">Criado em ${escapeHtml(formatDateTime(order.createdAt))} · ${itemCount} ${itemCount === 1 ? 'item' : 'itens'}</p>
      <div class="order-card__bottom">
        <span class="order-card__total">${escapeHtml(formatCents(order.totalCents))}</span>
        <div class="order-card__actions">
          <button
            type="button"
            class="order-card__toggle"
            data-order-id="${escapeHtml(order.orderId)}"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
          >
            <span>${isExpanded ? 'Ocultar detalhes' : 'Ver detalhes'}</span>
            <i class="fa-solid fa-chevron-down order-card__chevron" aria-hidden="true"></i>
          </button>
        </div>
      </div>
      ${
        isExpanded
          ? `
        <div class="order-card__details">
          <div class="order-card__details-header">
            <span class="order-card__details-title">Itens e andamento</span>
            <button type="button" class="order-card__close-btn" data-close-order="${escapeHtml(order.orderId)}">
              <i class="fa-solid fa-xmark" aria-hidden="true"></i> Fechar detalhes
            </button>
          </div>
          <div class="order-detail__meta">
            <div><strong>Processado em:</strong> ${escapeHtml(formatDateTime(order.processedAt))}</div>
            <div><strong>Última atualização:</strong> ${escapeHtml(formatDateTime(order.updatedAt))}</div>
          </div>
          <div class="order-detail__items">${itemsHtml}</div>
          <div class="order-detail__total">
            <span>Total confirmado</span>
            <span>${escapeHtml(formatCents(order.totalCents))}</span>
          </div>
          <h4 class="order-history__title">Histórico do pedido</h4>
          <ol class="order-history">${historyHtml}</ol>
          <button type="button" class="pedidos__refresh-btn order-card__refresh" data-refresh-order="${escapeHtml(order.orderId)}">
            <i class="fa-solid fa-rotate" aria-hidden="true"></i> Consultar status novamente
          </button>
        </div>
      `
          : ''
      }
    `;

    card.querySelector('.order-card__toggle').addEventListener('click', () => {
      toggleOrderCardDetails(order.orderId);
    });

    const inlineCloseBtn = card.querySelector('.order-card__close-btn');
    if (inlineCloseBtn) {
      inlineCloseBtn.addEventListener('click', () => {
        expandedOrderIds.delete(order.orderId);
        renderOrdersList();
      });
    }

    const refreshBtn = card.querySelector('[data-refresh-order]');
    if (refreshBtn) {
      refreshBtn.addEventListener('click', async () => {
        refreshBtn.disabled = true;
        await loadOrderDetail(order.orderId);
        refreshBtn.disabled = false;
      });
    }

    fragment.appendChild(card);
  });

  ordersList.appendChild(fragment);
}

/**
 * Inicializa a vitrine, sincroniza o carrinho autenticado e carrega os pedidos do cliente.
 */
async function initApp() {
  if (!productsGrid) return;

  // Com catálogo estático no HTML, nada de skeleton: ele apagaria os preços
  // antes de a API responder (extratores que executam JS capturariam a grade
  // vazia). O estático fica visível até a troca pelos cards dinâmicos.
  if (!staticCatalog) {
    showSkeletons(6);
  }

  try {
    allProducts = await loadProducts();

    if (allProducts.length === 0 && staticCatalog) {
      // Resposta vazia não apaga o cardápio estático com preços.
      console.warn('API retornou catálogo vazio; mantendo o catálogo estático.');
    } else {
      dynamicCatalogLoaded = true;
      renderProducts(allProducts);
    }
  } catch (error) {
    console.error('Falha ao carregar produtos:', error);

    if (staticCatalog) {
      // Fallback: o catálogo estático (com preços) continua na tela.
      if (!productsGrid.contains(staticCatalog)) {
        productsGrid.appendChild(staticCatalog);
      }
    } else {
      showEmptyState(
        '<i class="fa-solid fa-face-frown" aria-hidden="true"></i>',
        'Ops! Algo deu errado',
        'Não foi possível carregar os produtos. Tente recarregar a página.'
      );
    }
  }

  await loadCartFromApi();
  if (isAuthenticated) {
    await loadOrders();
  }
}

function renderProducts(products) {
  if (!productsGrid) return;
  productsGrid.innerHTML = '';

  if (products.length === 0) {
    showEmptyState(
      '<i class="fa-solid fa-magnifying-glass" aria-hidden="true"></i>',
      'Nenhum produto encontrado',
      'Tente buscar por outro nome ou categoria.'
    );
    return;
  }

  const fragment = document.createDocumentFragment();

  products.forEach((product, index) => {
    const card = createProductCard(product, index);
    fragment.appendChild(card);
  });

  productsGrid.appendChild(fragment);
}

function createProductCard(product, index) {
  const card = document.createElement('article');
  card.className = 'card';
  card.id = `product-${product.id}`;
  card.style.setProperty('--delay', `${index * 0.08}s`);

  const precoFormatado = Number(product.preco).toFixed(2).replace('.', ',');

  card.innerHTML = `
    <div class="card__imagem-wrapper">
      <img
        class="card__imagem"
        src="${escapeHtml(product.imagem)}"
        alt="Foto de ${escapeHtml(product.nome)}"
        loading="lazy"
      />
      <span class="card__categoria">${escapeHtml(product.categoria)}</span>
    </div>
    <div class="card__conteudo">
      <h3 class="card__nome">${escapeHtml(product.nome)}</h3>
      <p class="card__descricao">${escapeHtml(product.descricao)}</p>
      <div class="card__rodape">
        <span class="card__preco">
          <span class="card__preco-cifrao">R$</span>${precoFormatado}
        </span>
        <button
          class="card__botao"
          data-product-id="${product.id}"
          aria-label="Adicionar ${escapeHtml(product.nome)} ao carrinho"
        >
          <i class="fa-solid fa-cart-shopping" aria-hidden="true"></i> Pedir
        </button>
      </div>
    </div>
  `;

  const botao = card.querySelector('.card__botao');
  botao.addEventListener('click', async () => {
    if (botao.disabled) return;

    botao.disabled = true;
    const added = await addToCart(product);
    botao.disabled = false;

    if (!added) return;

    botao.textContent = '✓ Adicionado!';
    botao.classList.add('card__botao--added');

    setTimeout(() => {
      botao.innerHTML = '<i class="fa-solid fa-cart-shopping" aria-hidden="true"></i> Pedir';
      botao.classList.remove('card__botao--added');
    }, 1200);
  });

  return card;
}

function showSkeletons(count) {
  productsGrid.innerHTML = '';
  for (let i = 0; i < count; i++) {
    const skeleton = document.createElement('div');
    skeleton.className = 'skeleton skeleton-card';
    skeleton.setAttribute('aria-hidden', 'true');
    productsGrid.appendChild(skeleton);
  }
}

function showEmptyState(icon, title, message) {
  productsGrid.innerHTML = `
    <div class="vazio">
      <div class="vazio__icone">${icon}</div>
      <h3 class="vazio__titulo">${title}</h3>
      <p class="vazio__texto">${message}</p>
    </div>
  `;
}

function filterProducts(query) {
  // Sem catálogo dinâmico, a busca não apaga o fallback estático.
  if (!dynamicCatalogLoaded) return;

  const normalizedQuery = normalizeText(query);

  const filtered = allProducts.filter((product) => {
    const nome = normalizeText(product.nome);
    const categoria = normalizeText(product.categoria);
    return nome.includes(normalizedQuery) || categoria.includes(normalizedQuery);
  });

  renderProducts(filtered);
}

let semanticSearchTimer;
let semanticSearchRequest = 0;

async function filterProductsSemantically(query) {
  if (!dynamicCatalogLoaded) return;

  const normalizedQuery = normalizeText(query);
  if (!normalizedQuery) {
    renderProducts(allProducts);
    return;
  }

  const requestId = ++semanticSearchRequest;
  try {
    const response = await fetch(`/api/search?query=${encodeURIComponent(query.trim())}`);
    if (!response.ok) throw new Error(`Erro HTTP: ${response.status}`);
    const products = await response.json();
    if (requestId !== semanticSearchRequest) return;
    if (!Array.isArray(products)) throw new Error('Resposta de busca inválida.');
    renderProducts(products);
  } catch (error) {
    console.warn('Busca semântica indisponível; usando busca local.', error);
    if (requestId === semanticSearchRequest) filterProducts(query);
  }
}

function normalizeText(text) {
  return text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

/**
 * Solicita autenticação ao usuário não logado abrindo o modal personalizado.
 */
function promptLoginForCart(actionLabel) {
  showToast(`Faça login para ${actionLabel}.`);
  updateCartUI();
  updateOrdersSectionVisibility();
  if (window.DoceMelAuth && typeof window.DoceMelAuth.openModal === 'function') {
    window.DoceMelAuth.openModal('login');
  }
}

/**
 * Adiciona 1 unidade do produto ao carrinho no backend e só atualiza a UI após confirmação.
 *
 * @param {object} product Produto selecionado na vitrine.
 * @returns {Promise<boolean>} True se o backend confirmou a adição.
 */
async function addToCart(product) {
  const productId = Number(product.id);
  if (pendingProductOperations.has(productId) || isCheckingOut) {
    return false;
  }

  const token = await getValidAccessToken();
  if (!token) {
    isAuthenticated = false;
    promptLoginForCart('adicionar itens ao carrinho');
    return false;
  }

  pendingProductOperations.add(productId);
  lastConfirmedOrder = null;

  try {
    const result = await authenticatedFetch('/api/cart/items', {
      method: 'POST',
      body: JSON.stringify({
        productId,
        quantity: 1,
      }),
    });

    if (!result.ok) {
      if (result.status === 401) {
        promptLoginForCart('continuar usando o carrinho');
      } else {
        showToast(result.data?.message || 'Não foi possível adicionar o produto.');
      }
      return false;
    }

    resetCheckoutIdempotencyKey();

    const savedQuantity = Number(result.data?.item?.quantity);
    const existingItem = cart.find((item) => item.id === productId);

    if (existingItem) {
      existingItem.quantidade = Number.isInteger(savedQuantity)
        ? savedQuantity
        : existingItem.quantidade + 1;
    } else {
      cart.push({
        id: product.id,
        productId,
        nome: product.nome,
        preco: Number(product.preco),
        imagem: product.imagem,
        quantidade: Number.isInteger(savedQuantity) ? savedQuantity : 1,
      });
    }

    updateCartUI();

    if (cartBtn) {
      cartBtn.classList.remove('cart-btn--bounce');
      void cartBtn.offsetWidth;
      cartBtn.classList.add('cart-btn--bounce');
    }

    showToast(`${product.nome} adicionado ao carrinho!`);
    return true;
  } catch (error) {
    console.error('Erro ao adicionar item no backend:', error);
    showToast('Erro de comunicação ao adicionar item ao carrinho.');
    return false;
  } finally {
    pendingProductOperations.delete(productId);
  }
}

/**
 * Remove um item do carrinho no backend e atualiza a UI somente após confirmação.
 *
 * @param {number} productId Identificador do produto.
 * @returns {Promise<boolean>} True se removido com sucesso.
 */
async function removeFromCart(productId) {
  const normalizedId = Number(productId);
  if (pendingProductOperations.has(normalizedId) || isCheckingOut) {
    return false;
  }

  pendingProductOperations.add(normalizedId);

  try {
    const result = await authenticatedFetch(`/api/cart/items/${normalizedId}`, {
      method: 'DELETE',
    });

    if (!result.ok && result.status !== 404) {
      if (result.status === 401) {
        promptLoginForCart('remover itens do carrinho');
      } else {
        showToast(result.data?.message || 'Não foi possível remover o item.');
      }
      updateCartUI();
      return false;
    }

    resetCheckoutIdempotencyKey();
    cart = cart.filter((item) => item.id !== normalizedId);
    updateCartUI();
    return true;
  } catch (error) {
    console.error('Erro ao remover item no backend:', error);
    showToast('Erro de comunicação ao remover item do carrinho.');
    updateCartUI();
    return false;
  } finally {
    pendingProductOperations.delete(normalizedId);
  }
}

function setCartItemControlsDisabled(productId, disabled) {
  const cartItem = document.getElementById(`cart-item-${Number(productId)}`);
  if (!cartItem) return;

  cartItem.querySelectorAll('button').forEach((button) => {
    button.disabled = disabled;
  });
}

/**
 * Altera a quantidade de um item no backend e atualiza a UI somente após confirmação.
 *
 * @param {number} productId Identificador do produto.
 * @param {number} delta Variação desejada (+1 ou -1).
 */
async function changeQuantity(productId, delta) {
  const normalizedId = Number(productId);
  const item = cart.find((i) => i.id === normalizedId);
  if (!item || pendingProductOperations.has(normalizedId) || isCheckingOut) return;

  const nextQuantity = item.quantidade + delta;

  if (nextQuantity <= 0) {
    await removeFromCart(normalizedId);
    return;
  }

  if (nextQuantity > MAX_CART_ITEM_QUANTITY) {
    showToast(`Limite máximo de ${MAX_CART_ITEM_QUANTITY} unidades por produto.`);
    return;
  }

  pendingProductOperations.add(normalizedId);
  setCartItemControlsDisabled(normalizedId, true);
  let updateConfirmed = false;

  try {
    const result = await authenticatedFetch(`/api/cart/items/${normalizedId}`, {
      method: 'PATCH',
      body: JSON.stringify({ quantity: nextQuantity }),
    });

    if (!result.ok) {
      if (result.status === 401) {
        promptLoginForCart('alterar quantidades no carrinho');
      } else {
        showToast(result.data?.message || 'Não foi possível atualizar a quantidade.');
      }
      return;
    }

    resetCheckoutIdempotencyKey();
    const updatedQuantity = Number(result.data?.item?.quantity);
    item.quantidade = Number.isInteger(updatedQuantity) ? updatedQuantity : nextQuantity;
    updateConfirmed = true;
  } catch (error) {
    console.error('Erro ao atualizar quantidade no backend:', error);
    showToast('Erro de comunicação ao atualizar a quantidade.');
  } finally {
    pendingProductOperations.delete(normalizedId);
    if (updateConfirmed) {
      updateCartUI({ animatedProductId: normalizedId });
    } else {
      setCartItemControlsDisabled(normalizedId, false);
    }
  }
}

/**
 * Envia o pedido para POST /api/checkout usando Idempotency-Key e exibe a confirmação real do backend.
 */
async function checkout() {
  if (isCheckingOut) return;

  const token = await getValidAccessToken();
  if (!token) {
    isAuthenticated = false;
    promptLoginForCart('finalizar o pedido');
    return;
  }

  if (cart.length === 0) {
    showToast('Seu carrinho está vazio.');
    return;
  }

  isCheckingOut = true;
  if (cartCheckout) {
    cartCheckout.disabled = true;
    cartCheckout.textContent = 'Processando pedido...';
  }

  const idempotencyKey = getOrCreateCheckoutIdempotencyKey();

  try {
    const result = await authenticatedFetch('/api/checkout', {
      method: 'POST',
      headers: {
        'Idempotency-Key': idempotencyKey,
      },
    });

    if (!result.ok || !result.data?.order) {
      if (result.status === 401) {
        promptLoginForCart('finalizar o pedido');
      } else {
        showToast(result.data?.message || 'Não foi possível finalizar o pedido.');
      }
      return;
    }

    const confirmedOrder = result.data.order;
    lastConfirmedOrder = confirmedOrder;

    // Limpa o carrinho visual somente após confirmação oficial do backend
    cart = [];
    resetCheckoutIdempotencyKey();
    updateCartUI();

    showToast(`Pedido ${confirmedOrder.orderCode} recebido!`);
    await loadOrders();
  } catch (error) {
    console.error('Erro de comunicação no checkout:', error);
    showToast('Erro de comunicação ao finalizar o pedido. Tente novamente.');
  } finally {
    isCheckingOut = false;
    if (cartCheckout) {
      cartCheckout.disabled = false;
      cartCheckout.textContent = 'Finalizar Pedido';
    }
  }
}

function getCartTotal() {
  return cart.reduce((total, item) => total + item.preco * item.quantidade, 0);
}

function getCartItemCount() {
  return cart.reduce((count, item) => count + item.quantidade, 0);
}

function updateCartUI({ animatedProductId = null } = {}) {
  if (!cartBadge || !cartItems || !cartFooter || !cartTotal) return;

  const itemCount = getCartItemCount();
  const total = getCartTotal();

  cartBadge.textContent = itemCount;
  if (itemCount > 0) {
    cartBadge.classList.add('cart-btn__badge--visible');
  } else {
    cartBadge.classList.remove('cart-btn__badge--visible');
  }

  if (!isAuthenticated) {
    cartItems.innerHTML = `
      <div class="cart-drawer__vazio">
        <div class="cart-drawer__vazio-icone"><i class="fa-solid fa-user-lock" aria-hidden="true"></i></div>
        <p class="cart-drawer__vazio-texto">Entre na sua conta para salvar itens no carrinho e acompanhar seus pedidos.</p>
        <button type="button" class="cart-drawer__checkout" id="cart-login-cta" style="margin-top: 16px;">
          Entrar para pedir
        </button>
      </div>
    `;
    const loginBtn = document.getElementById('cart-login-cta');
    if (loginBtn && window.DoceMelAuth) {
      loginBtn.addEventListener('click', () => {
        closeCart();
        window.DoceMelAuth.signIn();
      });
    }
    cartFooter.style.display = 'none';
  } else if (cart.length === 0 && lastConfirmedOrder) {
    const statusMeta = getOrderStatusMeta(lastConfirmedOrder.status);
    cartItems.innerHTML = `
      <div class="cart-confirmation">
        <div class="cart-confirmation__icon"><i class="fa-solid fa-circle-check" aria-hidden="true"></i></div>
        <h3 class="cart-confirmation__title">Pedido recebido com sucesso!</h3>
        <div class="cart-confirmation__meta">
          <p><strong>Total oficial:</strong> ${escapeHtml(formatCents(lastConfirmedOrder.totalCents))}</p>
          <p style="margin-top: 6px;">
            <span class="order-status ${statusMeta.cssClass}">${escapeHtml(statusMeta.label)}</span>
          </p>
          <span class="cart-confirmation__code">${escapeHtml(lastConfirmedOrder.orderCode || '----')}</span>
        </div>
        <button type="button" class="cart-drawer__checkout" id="view-confirmed-order-btn">
          Acompanhar pedido
        </button>
      </div>
    `;
    const viewOrderBtn = document.getElementById('view-confirmed-order-btn');
    if (viewOrderBtn) {
      viewOrderBtn.addEventListener('click', async () => {
        const orderId = lastConfirmedOrder.orderId;
        closeCart();
        if (ordersSection) {
          ordersSection.hidden = false;
          ordersSection.scrollIntoView({ behavior: 'smooth' });
        }
        await loadOrderDetail(orderId);
      });
    }
    cartFooter.style.display = 'none';
  } else if (cart.length === 0) {
    cartItems.innerHTML = `
      <div class="cart-drawer__vazio">
        <div class="cart-drawer__vazio-icone"><i class="fa-solid fa-cart-shopping" aria-hidden="true"></i></div>
        <p class="cart-drawer__vazio-texto">Seu carrinho está vazio.<br>Adicione delícias do nosso cardápio!</p>
      </div>
    `;
    cartFooter.style.display = 'none';
  } else {
    cartFooter.style.display = 'block';
    renderCartItems(animatedProductId);
  }

  cartTotal.textContent = `R$ ${total.toFixed(2).replace('.', ',')}`;
}

function renderCartItems(animatedProductId = null) {
  if (!cartItems) return;

  cartItems.innerHTML = '';
  const fragment = document.createDocumentFragment();

  cart.forEach((item) => {
    const precoFormatado = (item.preco * item.quantidade).toFixed(2).replace('.', ',');
    const isBusy = pendingProductOperations.has(Number(item.id));

    const div = document.createElement('div');
    const shouldAnimateUpdate = Number(item.id) === Number(animatedProductId);
    div.className = `cart-item${shouldAnimateUpdate ? ' cart-item--updated' : ''}`;
    div.id = `cart-item-${item.id}`;

    div.innerHTML = `
      <img class="cart-item__imagem" src="${escapeHtml(item.imagem)}" alt="${escapeHtml(item.nome)}" />
      <div class="cart-item__info">
        <p class="cart-item__nome">${escapeHtml(item.nome)}</p>
        <p class="cart-item__preco">R$ ${precoFormatado}</p>
      </div>
      <div class="cart-item__controles">
        <button class="cart-item__qty-btn" data-action="decrease" data-id="${item.id}" aria-label="Diminuir quantidade" ${isBusy ? 'disabled' : ''}><i class="fa-solid fa-minus" aria-hidden="true"></i></button>
        <span class="cart-item__qty">${item.quantidade}</span>
        <button class="cart-item__qty-btn" data-action="increase" data-id="${item.id}" aria-label="Aumentar quantidade" ${isBusy ? 'disabled' : ''}><i class="fa-solid fa-plus" aria-hidden="true"></i></button>
      </div>
      <button class="cart-item__remover" data-action="remove" data-id="${item.id}" aria-label="Remover ${escapeHtml(item.nome)}" ${isBusy ? 'disabled' : ''}>
        <i class="fa-solid fa-trash" aria-hidden="true"></i>
      </button>
    `;

    div.querySelector('[data-action="decrease"]').addEventListener('click', () => {
      changeQuantity(item.id, -1);
    });

    div.querySelector('[data-action="increase"]').addEventListener('click', () => {
      changeQuantity(item.id, +1);
    });

    div.querySelector('[data-action="remove"]').addEventListener('click', async () => {
      if (pendingProductOperations.has(Number(item.id))) return;
      await removeFromCart(item.id);
    });

    fragment.appendChild(div);
  });

  cartItems.appendChild(fragment);
}

function openCart() {
  if (!cartDrawer || !cartOverlay) return;
  cartDrawer.classList.add('cart-drawer--open');
  cartOverlay.classList.add('cart-overlay--open');
  document.body.classList.add('cart-open');
}

function closeCart() {
  if (!cartDrawer || !cartOverlay) return;
  cartDrawer.classList.remove('cart-drawer--open');
  cartOverlay.classList.remove('cart-overlay--open');
  document.body.classList.remove('cart-open');
}

let toastTimer = null;

function showToast(message) {
  if (!toastEl || !toastMsg) return;
  if (toastTimer) clearTimeout(toastTimer);

  toastMsg.textContent = message;
  toastEl.classList.add('toast--show');

  toastTimer = setTimeout(() => {
    toastEl.classList.remove('toast--show');
  }, 2500);
}

if (searchInput) {
  searchInput.addEventListener('input', (event) => {
    clearTimeout(semanticSearchTimer);
    semanticSearchTimer = setTimeout(() => {
      filterProductsSemantically(event.target.value);
    }, 350);
  });
}

if (cartBtn) {
  cartBtn.addEventListener('click', () => {
    lastConfirmedOrder = null;
    updateCartUI();
    openCart();
  });
}

if (cartClose) {
  cartClose.addEventListener('click', closeCart);
}

if (cartOverlay) {
  cartOverlay.addEventListener('click', closeCart);
}

if (ordersRefreshBtn) {
  ordersRefreshBtn.addEventListener('click', () => {
    loadOrders();
  });
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    closeCart();
  }
});

if (cartCheckout) {
  cartCheckout.addEventListener('click', () => {
    checkout();
  });
}

/**
 * Sincroniza estado da loja quando o usuário entra ou sai pelo modal de autenticação.
 */
async function syncSessionState(sessionInfo) {
  const authenticated = Boolean(sessionInfo?.isAuthenticated);
  isAuthenticated = authenticated;

  if (!authenticated) {
    cart = [];
    orders = [];
    lastConfirmedOrder = null;
    expandedOrderIds.clear();
    resetCheckoutIdempotencyKey();
    updateCartUI();
    updateOrdersSectionVisibility();
    if (ordersList) {
      ordersList.innerHTML = '';
    }
    return;
  }

  updateOrdersSectionVisibility();
  await loadCartFromApi();
  await loadOrders();
}

if (window.DoceMelAuth && typeof window.DoceMelAuth.onAuthStateChange === 'function') {
  window.DoceMelAuth.onAuthStateChange((sessionInfo) => {
    if (allProducts.length > 0 || !productsGrid) {
      syncSessionState(sessionInfo);
    }
  });
}

window.addEventListener('docemel:cart-changed', () => { loadCartFromApi(); loadOrders(); });
document.addEventListener('DOMContentLoaded', initApp);

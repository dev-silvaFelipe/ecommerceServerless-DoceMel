(() => {
  const AUTO_REFRESH_MS = 15000;
  const PAGE_SIZE = 50;

  const STATUS_META = Object.freeze({
    PENDING: { label: 'Pendente', cssClass: 'order-status--pending' },
    PROCESSING: { label: 'Em processamento', cssClass: 'order-status--processing' },
    RECEIVED: { label: 'Recebido', cssClass: 'order-status--received' },
    PREPARING: { label: 'Fazendo', cssClass: 'order-status--preparing' },
    READY: { label: 'Feito · aguardando retirada', cssClass: 'order-status--ready' },
    DELIVERED: { label: 'Retirado', cssClass: 'order-status--delivered' },
    CANCELLED: { label: 'Cancelado', cssClass: 'order-status--cancelled' },
  });

  const COLUMN_IDS = Object.freeze({
    RECEIVED: 'kanban-received',
    PREPARING: 'kanban-preparing',
    READY: 'kanban-ready',
    DELIVERED: 'kanban-delivered',
    CANCELLED: 'kanban-cancelled',
  });

  const NEXT_ACTIONS_BY_STATUS = Object.freeze({
    PENDING: { status: 'RECEIVED', label: 'Confirmar recebimento' },
    PROCESSING: { status: 'RECEIVED', label: 'Confirmar recebimento' },
    RECEIVED: { status: 'PREPARING', label: 'Iniciar preparo' },
    PREPARING: { status: 'READY', label: 'Marcar como feito' },
    READY: { status: 'DELIVERED', label: 'Confirmar retirada' },
  });

  const DRAG_TARGET_BY_STATUS = Object.freeze({
    RECEIVED: 'PREPARING',
    PREPARING: 'READY',
  });

  const gateEl = document.getElementById('admin-gate');
  const gateTitle = document.getElementById('admin-gate-title');
  const gateMessage = document.getElementById('admin-gate-message');
  const gateActions = document.getElementById('admin-gate-actions');
  const gateLoginBtn = document.getElementById('admin-gate-login-btn');
  const shellEl = document.getElementById('admin-shell');
  const sidebarEl = document.getElementById('admin-sidebar');
  const sidebarBackdrop = document.getElementById('admin-sidebar-backdrop');
  const menuBtn = document.getElementById('admin-menu-btn');
  const logoutBtn = document.getElementById('admin-logout-btn');
  const refreshBtn = document.getElementById('admin-refresh-btn');
  const lastSyncEl = document.getElementById('admin-last-sync');
  const staffNameEl = document.getElementById('admin-staff-name');
  const staffEmailEl = document.getElementById('admin-staff-email');
  const toastEl = document.getElementById('toast');
  const toastMsg = document.getElementById('toast-message');

  let orders = [];
  let ordersById = new Map();
  let isLoadingOrders = false;
  let isUpdatingStatus = false;
  let draggedOrderId = null;
  let autoRefreshTimer = null;
  let redirectTimer = null;
  let toastTimer = null;

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function formatCents(cents) {
    const safe = Number.isFinite(Number(cents)) ? Number(cents) : 0;
    return `R$ ${(safe / 100).toFixed(2).replace('.', ',')}`;
  }

  function formatDateTime(isoString) {
    if (!isoString) return '—';
    const date = new Date(isoString);
    if (Number.isNaN(date.getTime())) return '—';
    return date.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
  }

  function getStatusMeta(status) {
    return STATUS_META[status] || {
      label: String(status || 'Desconhecido'),
      cssClass: 'order-status--pending',
    };
  }

  function showToast(message) {
    if (!toastEl || !toastMsg) return;
    if (toastTimer) clearTimeout(toastTimer);
    toastMsg.textContent = message;
    toastEl.classList.add('toast--show');
    toastTimer = setTimeout(() => toastEl.classList.remove('toast--show'), 3000);
  }

  function stopAutoRefresh() {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
    }
  }

  function startAutoRefresh() {
    stopAutoRefresh();
    autoRefreshTimer = setInterval(() => {
      if (!document.hidden && !isUpdatingStatus && !draggedOrderId && !shellEl.hidden) {
        loadOrders({ silent: true });
      }
    }, AUTO_REFRESH_MS);
  }

  function showGate({ title, message, showLogin = false, redirectToStore = false }) {
    stopAutoRefresh();
    if (shellEl) shellEl.hidden = true;
    if (gateEl) gateEl.hidden = false;
    if (gateTitle) gateTitle.textContent = title;
    if (gateMessage) gateMessage.textContent = message;
    if (gateActions) gateActions.hidden = false;
    if (gateLoginBtn) gateLoginBtn.hidden = !showLogin;

    if (redirectTimer) {
      clearTimeout(redirectTimer);
      redirectTimer = null;
    }

    if (redirectToStore) {
      redirectTimer = setTimeout(() => window.location.replace('index.html'), 3200);
    }
  }

  function showBoard(sessionInfo) {
    if (redirectTimer) {
      clearTimeout(redirectTimer);
      redirectTimer = null;
    }
    gateEl.hidden = true;
    shellEl.hidden = false;
    staffNameEl.textContent = sessionInfo.name || 'Funcionário';
    staffEmailEl.textContent = sessionInfo.email || '—';
  }

  async function adminFetch(path, options = {}) {
    const token = await window.DoceMelAuth?.getAccessToken();
    if (!token) {
      return {
        ok: false,
        status: 401,
        data: { message: 'Sessão expirada. Faça login novamente.' },
      };
    }

    const response = await fetch(path, {
      ...options,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(options.headers || {}),
      },
    });

    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }

    return { ok: response.ok, status: response.status, data };
  }

  function renderOrderCard(order) {
    const statusMeta = getStatusMeta(order.status);
    const itemCount = Array.isArray(order.items)
      ? order.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0)
      : 0;
    const itemsHtml = (order.items || [])
      .map((item) => `
        <li class="admin-kanban__item">
          <span>${Number(item.quantity)}× ${escapeHtml(item.nome)}</span>
          <strong>${escapeHtml(formatCents(item.lineTotalCents))}</strong>
        </li>
      `)
      .join('');
    const action = NEXT_ACTIONS_BY_STATUS[order.status];
    const canDrag = Boolean(DRAG_TARGET_BY_STATUS[order.status]);

    return `
      <article
        class="admin-kanban__card"
        data-order-card="${escapeHtml(order.orderId)}"
        draggable="${canDrag ? 'true' : 'false'}"
        aria-label="Pedido ${escapeHtml(order.orderCode || 'sem código')}"
      >
        <header class="admin-kanban__card-header">
          <strong>Pedido #${escapeHtml(order.orderCode || '----')}</strong>
          <time datetime="${escapeHtml(order.createdAt || '')}">${escapeHtml(formatDateTime(order.createdAt))}</time>
        </header>
        <div class="admin-kanban__card-meta">
          <span class="order-status ${statusMeta.cssClass}">${escapeHtml(statusMeta.label)}</span>
          <span>${itemCount} ${itemCount === 1 ? 'item' : 'itens'}</span>
        </div>
        <ul class="admin-kanban__items">
          ${itemsHtml || '<li class="admin-kanban__item admin-kanban__item--empty">Itens não informados</li>'}
        </ul>
        <div class="admin-kanban__total">
          <span>Total</span>
          <strong>${escapeHtml(formatCents(order.totalCents))}</strong>
        </div>
        ${action ? `
          <button
            type="button"
            class="admin-kanban__action"
            data-action-order="${escapeHtml(order.orderId)}"
            data-target-status="${action.status}"
            ${isUpdatingStatus ? 'disabled' : ''}
          >
            ${escapeHtml(action.label)}
          </button>
        ` : ''}
      </article>
    `;
  }

  function renderColumn(status, countId) {
    const cardsEl = document.getElementById(COLUMN_IDS[status]);
    const countEl = document.getElementById(countId);
    const columnOrders = orders.filter((order) => {
      if (status === 'RECEIVED') {
        return ['PENDING', 'PROCESSING', 'RECEIVED'].includes(order.status);
      }
      return order.status === status;
    });

    countEl.textContent = String(columnOrders.length);
    cardsEl.innerHTML = columnOrders.length
      ? columnOrders.map(renderOrderCard).join('')
      : '<p class="admin-kanban__empty">Nenhum pedido nesta etapa.</p>';
  }

  function renderBoard() {
    renderColumn('RECEIVED', 'kanban-received-count');
    renderColumn('PREPARING', 'kanban-preparing-count');
    renderColumn('READY', 'kanban-ready-count');
    renderColumn('DELIVERED', 'kanban-delivered-count');
    renderColumn('CANCELLED', 'kanban-cancelled-count');
  }

  function handleAuthErrorResponse(status) {
    if (status === 401) {
      showGate({
        title: 'Sessão necessária',
        message: 'Entre com uma conta membro do grupo STORE_STAFF para operar os pedidos.',
        showLogin: true,
      });
    } else if (status === 403) {
      showGate({
        title: 'Acesso restrito',
        message: 'Esta conta não está autorizada para operar os pedidos. Redirecionando para a loja...',
        redirectToStore: true,
      });
    }
  }

  async function fetchAllOrders() {
    const allOrders = [];
    const seenTokens = new Set();
    let nextToken = null;

    do {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        includeSummary: 'false',
      });
      if (nextToken) params.set('nextToken', nextToken);

      const result = await adminFetch(`/api/admin/orders?${params.toString()}`);
      if (!result.ok) {
        return { ok: false, status: result.status, message: result.data?.message };
      }
      if (!Array.isArray(result.data?.orders)) {
        throw new Error('A resposta da API não contém uma lista válida de pedidos.');
      }

      allOrders.push(...result.data.orders);
      const receivedNextToken = result.data.nextToken;
      nextToken = typeof receivedNextToken === 'string' && receivedNextToken
        ? receivedNextToken
        : null;

      if (nextToken && seenTokens.has(nextToken)) {
        throw new Error('A paginação da API repetiu um cursor e foi interrompida.');
      }
      if (nextToken) seenTokens.add(nextToken);
    } while (nextToken);

    return { ok: true, orders: allOrders };
  }

  async function loadOrders({ silent = false } = {}) {
    if (isLoadingOrders) return false;
    isLoadingOrders = true;
    if (refreshBtn) refreshBtn.disabled = true;

    try {
      const result = await fetchAllOrders();
      if (!result.ok) {
        if (result.status === 401 || result.status === 403) {
          handleAuthErrorResponse(result.status);
        } else {
          const message = result.message || 'Não foi possível carregar os pedidos.';
          lastSyncEl.textContent = `Falha na atualização: ${message}`;
          if (!silent) showToast(message);
        }
        return false;
      }

      orders = result.orders;
      ordersById = new Map(orders.map((order) => [order.orderId, order]));
      renderBoard();
      lastSyncEl.textContent = `Última atualização às ${new Date().toLocaleTimeString('pt-BR')}`;
      return true;
    } catch (error) {
      console.error('Erro ao carregar pedidos do quadro:', error);
      const message = error?.message || 'Erro de comunicação ao carregar pedidos.';
      lastSyncEl.textContent = `Falha na atualização: ${message}`;
      if (!silent) showToast(message);
      return false;
    } finally {
      isLoadingOrders = false;
      if (refreshBtn) refreshBtn.disabled = false;
    }
  }

  async function updateOrderStatus(orderId, targetStatus) {
    if (isUpdatingStatus || !orderId || !targetStatus) return;

    isUpdatingStatus = true;
    renderBoard();

    try {
      const result = await adminFetch(
        `/api/admin/orders/${encodeURIComponent(orderId)}/status`,
        {
          method: 'PATCH',
          body: JSON.stringify({ status: targetStatus }),
        }
      );

      if (!result.ok) {
        if (result.status === 401 || result.status === 403) {
          handleAuthErrorResponse(result.status);
        } else {
          showToast(result.data?.message || 'Não foi possível atualizar o pedido.');
        }
        return;
      }

      if (!result.data?.order) {
        throw new Error('A API não retornou o pedido atualizado.');
      }

      ordersById.set(orderId, result.data.order);
      orders = orders.map((order) => order.orderId === orderId ? result.data.order : order);
      renderBoard();

      const refreshed = await loadOrders({ silent: true });
      showToast(
        refreshed
          ? `Pedido atualizado: ${getStatusMeta(targetStatus).label}.`
          : 'Pedido atualizado; não foi possível sincronizar o quadro.'
      );
    } catch (error) {
      console.error('Erro ao atualizar status do pedido:', error);
      showToast(error?.message || 'Erro de comunicação ao atualizar o pedido.');
    } finally {
      isUpdatingStatus = false;
      renderBoard();
    }
  }

  function bindBoardEvents() {
    document.querySelectorAll('[data-kanban-column]').forEach((column) => {
      column.addEventListener('dragover', (event) => {
        if (!draggedOrderId) return;
        const order = ordersById.get(draggedOrderId);
        const target = column.dataset.kanbanColumn;
        if (DRAG_TARGET_BY_STATUS[order?.status] === target) {
          event.preventDefault();
          column.classList.add('admin-kanban__column--dragover');
        }
      });

      column.addEventListener('dragleave', (event) => {
        if (!column.contains(event.relatedTarget)) {
          column.classList.remove('admin-kanban__column--dragover');
        }
      });

      column.addEventListener('drop', (event) => {
        event.preventDefault();
        column.classList.remove('admin-kanban__column--dragover');
        const order = ordersById.get(draggedOrderId);
        const target = column.dataset.kanbanColumn;
        if (order && DRAG_TARGET_BY_STATUS[order.status] === target) {
          updateOrderStatus(order.orderId, target);
        }
        draggedOrderId = null;
      });
    });

    document.querySelectorAll('.admin-kanban__cards').forEach((cardsEl) => {
      cardsEl.addEventListener('click', (event) => {
        const button = event.target.closest('[data-action-order]');
        if (button) {
          updateOrderStatus(button.dataset.actionOrder, button.dataset.targetStatus);
        }
      });

      cardsEl.addEventListener('dragstart', (event) => {
        const card = event.target.closest('[data-order-card]');
        if (!card || card.draggable !== true) return;
        draggedOrderId = card.dataset.orderCard;
        event.dataTransfer?.setData('text/plain', draggedOrderId);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move';
      });

      cardsEl.addEventListener('dragend', () => {
        draggedOrderId = null;
        document.querySelectorAll('.admin-kanban__column--dragover').forEach((column) => {
          column.classList.remove('admin-kanban__column--dragover');
        });
      });
    });
  }

  function bindEvents() {
    gateLoginBtn?.addEventListener('click', () => {
      window.DoceMelAuth?.openModal('login');
    });

    logoutBtn?.addEventListener('click', async () => {
      stopAutoRefresh();
      await window.DoceMelAuth?.signOut();
      window.location.replace('index.html');
    });

    refreshBtn?.addEventListener('click', () => loadOrders());

    const closeSidebar = () => {
      sidebarEl?.classList.remove('admin-sidebar--open');
      sidebarBackdrop?.classList.remove('admin-sidebar-backdrop--open');
      menuBtn?.setAttribute('aria-expanded', 'false');
    };

    menuBtn?.addEventListener('click', () => {
      const open = sidebarEl?.classList.toggle('admin-sidebar--open');
      sidebarBackdrop?.classList.toggle('admin-sidebar-backdrop--open', open);
      menuBtn.setAttribute('aria-expanded', String(Boolean(open)));
    });

    sidebarBackdrop?.addEventListener('click', closeSidebar);
    document.querySelectorAll('.admin-nav-item[href^="#"]').forEach((link) => {
      link.addEventListener('click', closeSidebar);
    });
    bindBoardEvents();
  }

  async function evaluateAccessAndLoad(sessionInfo) {
    if (!sessionInfo?.isAuthenticated) {
      showGate({
        title: 'Acesso ao quadro de pedidos',
        message: 'Entre com uma conta membro do grupo STORE_STAFF para operar os pedidos.',
        showLogin: true,
      });
      return;
    }

    if (!sessionInfo.isStaff) {
      showGate({
        title: 'Permissão insuficiente',
        message: 'Este quadro é exclusivo para membros do grupo STORE_STAFF.',
        redirectToStore: true,
      });
      return;
    }

    showBoard(sessionInfo);
    await loadOrders();
    startAutoRefresh();
  }

  async function initKanban() {
    bindEvents();

    if (!window.DoceMelAuth) {
      showGate({
        title: 'Erro de inicialização',
        message: 'Módulo de autenticação não carregado.',
      });
      return;
    }

    window.DoceMelAuth.onAuthStateChange((sessionInfo) => {
      evaluateAccessAndLoad(sessionInfo);
    });

    await evaluateAccessAndLoad(await window.DoceMelAuth.getSessionInfo());
  }

  document.addEventListener('DOMContentLoaded', initKanban);
})();

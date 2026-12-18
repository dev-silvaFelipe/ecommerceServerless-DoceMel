(() => {
  const AUTO_REFRESH_MS = 15000;
  const PAGE_SIZE = 20;

  const STATUS_META = Object.freeze({
    PENDING: { label: 'Pendente', cssClass: 'order-status--pending' },
    PROCESSING: { label: 'Em processamento', cssClass: 'order-status--processing' },
    RECEIVED: { label: 'Recebido', cssClass: 'order-status--received' },
    PREPARING: { label: 'Em preparo', cssClass: 'order-status--preparing' },
    READY: { label: 'Pronto', cssClass: 'order-status--ready' },
    DELIVERED: { label: 'Entregue', cssClass: 'order-status--delivered' },
    CANCELLED: { label: 'Cancelado', cssClass: 'order-status--cancelled' },
  });

  // Transições permitidas exibidas na UI (sempre validadas novamente pelo backend)
  const NEXT_ACTIONS_BY_STATUS = Object.freeze({
    PENDING: [
      { status: 'RECEIVED', label: 'Marcar como Recebido', variant: 'primary' },
      { status: 'CANCELLED', label: 'Cancelar Pedido', variant: 'cancel' },
    ],
    PROCESSING: [
      { status: 'RECEIVED', label: 'Marcar como Recebido', variant: 'primary' },
      { status: 'CANCELLED', label: 'Cancelar Pedido', variant: 'cancel' },
    ],
    RECEIVED: [
      { status: 'PREPARING', label: 'Iniciar Preparo', variant: 'primary' },
      { status: 'CANCELLED', label: 'Cancelar Pedido', variant: 'cancel' },
    ],
    PREPARING: [
      { status: 'READY', label: 'Marcar como Pronto', variant: 'primary' },
      { status: 'CANCELLED', label: 'Cancelar Pedido', variant: 'cancel' },
    ],
    READY: [
      { status: 'DELIVERED', label: 'Marcar como Entregue', variant: 'primary' },
      { status: 'CANCELLED', label: 'Cancelar Pedido', variant: 'cancel' },
    ],
    DELIVERED: [],
    CANCELLED: [],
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

  const kpiNewEl = document.getElementById('kpi-new-orders');
  const kpiPreparingEl = document.getElementById('kpi-preparing-orders');
  const kpiReadyEl = document.getElementById('kpi-ready-orders');
  const kpiCompletedEl = document.getElementById('kpi-completed-orders');
  const summaryTotalOrdersEl = document.getElementById('summary-total-orders');
  const summaryTodayOrdersEl = document.getElementById('summary-today-orders');
  const summaryTodayTotalEl = document.getElementById('summary-today-total');
  const summaryTodayDeliveredEl = document.getElementById('summary-today-delivered');
  const recentOrdersEl = document.getElementById('admin-recent-orders');

  const filtersEl = document.getElementById('admin-status-filters');
  const ordersListEl = document.getElementById('admin-orders-list');
  const prevPageBtn = document.getElementById('admin-prev-page');
  const nextPageBtn = document.getElementById('admin-next-page');
  const pageInfoEl = document.getElementById('admin-page-info');
  const toastEl = document.getElementById('toast');
  const toastMsg = document.getElementById('toast-message');

  let currentStatusFilter = '';
  let currentPageIndex = 0;
  let pageTokens = [null]; // Histórico de cursores para paginação Anterior/Próxima
  let nextPageToken = null;
  let currentOrders = [];
  let summaryData = null;
  const expandedOrderIds = new Set();
  const loadingOrderDetails = new Set();
  const detailedOrdersById = new Map();
  let isUpdatingStatus = false;
  let isLoadingOrders = false;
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
    return date.toLocaleString('pt-BR', {
      dateStyle: 'short',
      timeStyle: 'short',
    });
  }

  function getStatusMeta(status) {
    return (
      STATUS_META[status] || {
        label: String(status || 'Desconhecido'),
        cssClass: 'order-status--pending',
      }
    );
  }

  function showToast(message) {
    if (!toastEl || !toastMsg) return;
    if (toastTimer) clearTimeout(toastTimer);
    toastMsg.textContent = message;
    toastEl.classList.add('toast--show');
    toastTimer = setTimeout(() => {
      toastEl.classList.remove('toast--show');
    }, 3000);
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
      if (!document.hidden && !isUpdatingStatus && !shellEl.hidden) {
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
      redirectTimer = setTimeout(() => {
        window.location.replace('index.html');
      }, 3200);
    }
  }

  function showDashboardShell(sessionInfo) {
    if (redirectTimer) {
      clearTimeout(redirectTimer);
      redirectTimer = null;
    }
    if (gateEl) gateEl.hidden = true;
    if (shellEl) shellEl.hidden = false;

    if (staffNameEl) {
      staffNameEl.textContent = sessionInfo?.name || 'Funcionário';
    }
    if (staffEmailEl) {
      staffEmailEl.textContent = sessionInfo?.email || 'STORE_STAFF';
    }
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

    return {
      ok: response.ok,
      status: response.status,
      data,
    };
  }

  function renderDashboardSummary() {
    if (!summaryData) return;

    kpiNewEl.textContent = String(summaryData.newOrders ?? 0);
    kpiPreparingEl.textContent = String(summaryData.preparingOrders ?? 0);
    kpiReadyEl.textContent = String(summaryData.readyOrders ?? 0);
    kpiCompletedEl.textContent = String(summaryData.completedOrders ?? 0);

    summaryTotalOrdersEl.textContent = String(summaryData.totalOrders ?? 0);
    summaryTodayOrdersEl.textContent = String(summaryData.todayOrders ?? 0);
    summaryTodayTotalEl.textContent = formatCents(summaryData.todayTotalCents ?? 0);
    summaryTodayDeliveredEl.textContent = formatCents(summaryData.todayDeliveredCents ?? 0);
  }

  function renderRecentOrders() {
    if (!recentOrdersEl) return;

    const recent = currentOrders.slice(0, 5);
    if (recent.length === 0) {
      recentOrdersEl.innerHTML = '<p class="admin-empty-hint">Nenhum pedido encontrado.</p>';
      return;
    }

    recentOrdersEl.innerHTML = recent
      .map((order) => {
        const meta = getStatusMeta(order.status);
        const customerLabel = order.customer?.name || order.customer?.email || 'Cliente';
        return `
          <div class="admin-recent-item">
            <div>
              <strong>#${escapeHtml(order.orderCode || '----')}</strong>
              <span style="color: var(--dm-brown-500); margin-left: 6px;">${escapeHtml(customerLabel)}</span>
            </div>
            <div style="display: flex; align-items: center; gap: 8px;">
              <strong>${escapeHtml(formatCents(order.totalCents))}</strong>
              <span class="order-status ${meta.cssClass}">${escapeHtml(meta.label)}</span>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderOrdersList() {
    if (!ordersListEl) return;

    if (currentOrders.length === 0) {
      ordersListEl.innerHTML = `
        <div class="pedidos__vazio">
          Nenhum pedido encontrado para o filtro selecionado.
        </div>
      `;
      updatePaginationControls();
      return;
    }

    ordersListEl.innerHTML = '';
    const fragment = document.createDocumentFragment();

    currentOrders.forEach((orderItem) => {
      const cachedDetails = detailedOrdersById.get(orderItem.orderId);
      const order = cachedDetails
        ? {
            ...cachedDetails,
            ...orderItem,
            customer: cachedDetails.customer,
            updatedBy: cachedDetails.updatedBy,
          }
        : orderItem;
      const isExpanded = expandedOrderIds.has(order.orderId);
      const statusMeta = getStatusMeta(order.status);
      const itemCount = Array.isArray(order.items)
        ? order.items.reduce((sum, item) => sum + Number(item.quantity || 0), 0)
        : 0;
      const isLoadingDetails = loadingOrderDetails.has(order.orderId);
      const customerName =
        order.customer?.name ||
        order.customer?.email ||
        (isLoadingDetails ? 'Carregando detalhes...' : 'Não informado');
      const customerEmail =
        order.customer?.email || (isLoadingDetails ? 'Carregando...' : 'Não informado');
      const actions = NEXT_ACTIONS_BY_STATUS[order.status] || [];

      const itemsHtml = (order.items || [])
        .map(
          (item) => `
          <div class="admin-detail-item">
            <span>${Number(item.quantity)}x ${escapeHtml(item.nome)} (${escapeHtml(formatCents(item.unitPriceCents))} un.)</span>
            <strong>${escapeHtml(formatCents(item.lineTotalCents))}</strong>
          </div>
        `
        )
        .join('');

      const historyHtml =
        Array.isArray(order.statusHistory) && order.statusHistory.length > 0
          ? order.statusHistory
              .map((entry) => {
                const prevLabel = entry.previousStatus
                  ? getStatusMeta(entry.previousStatus).label
                  : 'Criado';
                const nextLabel = getStatusMeta(entry.newStatus).label;
                const actor =
                  entry.updatedBy?.email ||
                  entry.updatedBy?.role ||
                  entry.updatedBy?.userId ||
                  'Sistema';
                return `
                  <div class="admin-history-entry">
                    <strong>${escapeHtml(prevLabel)} → ${escapeHtml(nextLabel)}</strong>
                    · ${escapeHtml(formatDateTime(entry.updatedAt))} · por ${escapeHtml(actor)}
                  </div>
                `;
              })
              .join('')
          : '<p class="admin-empty-hint">Sem alterações registradas.</p>';

      const actionButtonsHtml =
        actions.length > 0
          ? actions
              .map(
                (action) => `
                <button
                  type="button"
                  class="admin-action-btn${action.variant === 'cancel' ? ' admin-action-btn--cancel' : ''}"
                  data-action-order="${escapeHtml(order.orderId)}"
                  data-target-status="${escapeHtml(action.status)}"
                  ${isUpdatingStatus ? 'disabled' : ''}
                >
                  ${escapeHtml(action.label)}
                </button>
              `
              )
              .join('')
          : '<span class="admin-empty-hint">Pedido finalizado — nenhuma nova transição disponível.</span>';

      const row = document.createElement('article');
      row.className = `admin-order-row${isExpanded ? ' admin-order-row--expanded' : ''}`;
      row.innerHTML = `
        <div class="admin-order-row__summary">
          <span class="admin-order-code">#${escapeHtml(order.orderCode || '----')}</span>
          <span class="admin-order-date">${escapeHtml(formatDateTime(order.createdAt))}</span>
          <span class="admin-order-qty">${itemCount} ${itemCount === 1 ? 'item' : 'itens'}</span>
          <span class="admin-order-total">${escapeHtml(formatCents(order.totalCents))}</span>
          <span class="order-status ${statusMeta.cssClass}">${escapeHtml(statusMeta.label)}</span>
          <button
            type="button"
            class="admin-order-toggle-btn"
            data-toggle-order="${escapeHtml(order.orderId)}"
            aria-expanded="${isExpanded ? 'true' : 'false'}"
          >
            <span>${isExpanded ? 'Ocultar' : 'Detalhes'}</span>
            <i class="fa-solid fa-chevron-down" aria-hidden="true"></i>
          </button>
        </div>
        ${
          isExpanded
            ? `
          <div class="admin-order-details">
            <div class="admin-order-details__header">
              <h3 class="admin-order-details__title">
                Detalhes do Pedido #${escapeHtml(order.orderCode || '----')}
              </h3>
              <button
                type="button"
                class="admin-order-close-btn"
                data-close-order="${escapeHtml(order.orderId)}"
              >
                <i class="fa-solid fa-xmark" aria-hidden="true"></i> Fechar detalhes
              </button>
            </div>

            <div class="admin-order-details__grid">
              <div class="admin-detail-box">
                <h4>Itens do Pedido</h4>
                <div class="admin-detail-items">${itemsHtml}</div>
                <div class="admin-detail-total">
                  <span>Total confirmado</span>
                  <span>${escapeHtml(formatCents(order.totalCents))}</span>
                </div>
              </div>

              <div class="admin-detail-box">
                <h4>Cliente & Registro</h4>
                <div class="admin-meta-list">
                  <div><strong>Cliente:</strong> ${escapeHtml(customerName)}</div>
                  <div><strong>E-mail:</strong> ${escapeHtml(customerEmail)}</div>
                  <div><strong>ID Cliente (sub):</strong> <code>${escapeHtml(order.customer?.userId || '—')}</code></div>
                  <div><strong>ID Pedido:</strong> <code>${escapeHtml(order.orderId)}</code></div>
                  <div><strong>Criado em:</strong> ${escapeHtml(formatDateTime(order.createdAt))}</div>
                  <div><strong>Atualizado em:</strong> ${escapeHtml(formatDateTime(order.updatedAt))}</div>
                </div>
                <h4 style="margin-top: 12px;">Histórico de Status</h4>
                <div class="admin-history-list">${historyHtml}</div>
              </div>
            </div>

            <div class="admin-status-actions">
              <strong>Atualizar andamento:</strong>
              <div class="admin-status-actions__buttons">
                ${actionButtonsHtml}
              </div>
            </div>
          </div>
        `
            : ''
        }
      `;

      row.querySelector('[data-toggle-order]').addEventListener('click', () => {
        toggleOrderDetails(order.orderId);
      });

      const closeBtn = row.querySelector('[data-close-order]');
      if (closeBtn) {
        closeBtn.addEventListener('click', () => {
          expandedOrderIds.delete(order.orderId);
          renderOrdersList();
        });
      }

      row.querySelectorAll('[data-action-order]').forEach((actionBtn) => {
        actionBtn.addEventListener('click', () => {
          const targetStatus = actionBtn.dataset.targetStatus;
          updateOrderStatus(order.orderId, targetStatus);
        });
      });

      fragment.appendChild(row);
    });

    ordersListEl.appendChild(fragment);
    updatePaginationControls();
  }

  function updatePaginationControls() {
    if (prevPageBtn) {
      prevPageBtn.disabled = currentPageIndex === 0 || isLoadingOrders;
    }
    if (nextPageBtn) {
      nextPageBtn.disabled = !nextPageToken || isLoadingOrders;
    }
    if (pageInfoEl) {
      pageInfoEl.textContent = `Página ${currentPageIndex + 1}`;
    }
  }

  async function toggleOrderDetails(orderId) {
    if (!orderId) return;

    if (expandedOrderIds.has(orderId)) {
      expandedOrderIds.delete(orderId);
      renderOrdersList();
      return;
    }

    expandedOrderIds.add(orderId);
    loadingOrderDetails.add(orderId);
    renderOrdersList();

    try {
      const result = await adminFetch(`/api/admin/orders/${encodeURIComponent(orderId)}`, {
        method: 'GET',
      });

      if (result.ok && result.data?.order) {
        detailedOrdersById.set(orderId, result.data.order);
      } else if (result.status === 401 || result.status === 403) {
        handleAuthErrorResponse(result.status);
      } else {
        expandedOrderIds.delete(orderId);
        showToast(result.data?.message || 'Não foi possível carregar os detalhes do pedido.');
      }
    } catch (error) {
      expandedOrderIds.delete(orderId);
      console.error('Erro ao carregar detalhes do pedido:', error);
      showToast('Erro de comunicação ao carregar os detalhes do pedido.');
    } finally {
      loadingOrderDetails.delete(orderId);
      renderOrdersList();
    }
  }

  async function updateOrderStatus(orderId, targetStatus) {
    if (isUpdatingStatus || !orderId || !targetStatus) return;

    isUpdatingStatus = true;
    renderOrdersList();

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
          return;
        }
        showToast(result.data?.message || 'Não foi possível atualizar o pedido.');
        return;
      }

      if (result.data?.order) {
        detailedOrdersById.set(orderId, result.data.order);
      }

      showToast(`Pedido atualizado para ${getStatusMeta(targetStatus).label}!`);
      await loadOrders({ silent: true });
    } catch (error) {
      console.error('Erro ao atualizar status:', error);
      showToast('Erro de comunicação ao atualizar o pedido.');
    } finally {
      isUpdatingStatus = false;
      renderOrdersList();
    }
  }

  function handleAuthErrorResponse(status) {
    if (status === 401) {
      showGate({
        title: 'Sessão necessária',
        message: 'Entre com sua conta de funcionário da Doce Mel para continuar operando o painel.',
        showLogin: true,
      });
    } else if (status === 403) {
      showGate({
        title: 'Acesso restrito a funcionários',
        message: 'Sua conta não possui permissão STORE_STAFF. Redirecionando para a vitrine da loja...',
        showLogin: false,
        redirectToStore: true,
      });
    }
  }

  async function loadOrders({ silent = false } = {}) {
    if (isLoadingOrders) return;
    isLoadingOrders = true;

    if (!silent && refreshBtn) {
      refreshBtn.disabled = true;
    }

    try {
      const params = new URLSearchParams();
      params.set('limit', String(PAGE_SIZE));
      if (currentStatusFilter) {
        params.set('status', currentStatusFilter);
      }
      const cursor = pageTokens[currentPageIndex];
      if (cursor) {
        params.set('nextToken', cursor);
      }

      const result = await adminFetch(`/api/admin/orders?${params.toString()}`, {
        method: 'GET',
      });

      if (!result.ok) {
        if (result.status === 401 || result.status === 403) {
          handleAuthErrorResponse(result.status);
          return;
        }
        if (!silent) {
          showToast(result.data?.message || 'Erro ao carregar pedidos.');
        }
        return;
      }

      currentOrders = Array.isArray(result.data?.orders) ? result.data.orders : [];
      nextPageToken = result.data?.nextToken || null;

      currentOrders.forEach((order) => {
        const cachedDetails = detailedOrdersById.get(order.orderId);
        detailedOrdersById.set(
          order.orderId,
          cachedDetails
            ? {
                ...cachedDetails,
                ...order,
                customer: cachedDetails.customer,
                updatedBy: cachedDetails.updatedBy,
              }
            : order
        );
      });

      if (result.data?.summary) {
        summaryData = result.data.summary;
        renderDashboardSummary();
      }

      renderRecentOrders();
      renderOrdersList();

      if (lastSyncEl) {
        lastSyncEl.textContent = `Última atualização às ${new Date().toLocaleTimeString('pt-BR')}`;
      }
    } catch (error) {
      console.error('Erro ao carregar fila de pedidos:', error);
      if (!silent) {
        showToast('Erro de comunicação ao buscar pedidos.');
      }
    } finally {
      isLoadingOrders = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
      }
      updatePaginationControls();
    }
  }

  async function evaluateAccessAndLoad(sessionInfo) {
    if (!sessionInfo?.isAuthenticated) {
      showGate({
        title: 'Acesso administrativo Doce Mel',
        message: 'Faça login com uma conta membro do grupo STORE_STAFF para acessar o painel.',
        showLogin: true,
      });
      return;
    }

    if (!sessionInfo.isStaff) {
      showGate({
        title: 'Permissão insuficiente',
        message: 'Esta área é exclusiva para funcionários da sorveteria. Você será redirecionado para a loja.',
        showLogin: false,
        redirectToStore: true,
      });
      return;
    }

    showDashboardShell(sessionInfo);
    await loadOrders();
    startAutoRefresh();
  }

  function bindEvents() {
    if (gateLoginBtn) {
      gateLoginBtn.addEventListener('click', () => {
        window.DoceMelAuth?.openModal('login');
      });
    }

    if (logoutBtn) {
      logoutBtn.addEventListener('click', async () => {
        stopAutoRefresh();
        await window.DoceMelAuth?.signOut();
      });
    }

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        loadOrders();
      });
    }

    if (filtersEl) {
      filtersEl.querySelectorAll('.admin-filter-chip').forEach((chip) => {
        chip.addEventListener('click', () => {
          filtersEl.querySelectorAll('.admin-filter-chip').forEach((c) => {
            c.classList.remove('admin-filter-chip--active');
          });
          chip.classList.add('admin-filter-chip--active');

          currentStatusFilter = chip.dataset.status || '';
          currentPageIndex = 0;
          pageTokens = [null];
          nextPageToken = null;
          loadOrders();
        });
      });
    }

    if (prevPageBtn) {
      prevPageBtn.addEventListener('click', () => {
        if (currentPageIndex > 0) {
          currentPageIndex -= 1;
          loadOrders();
        }
      });
    }

    if (nextPageBtn) {
      nextPageBtn.addEventListener('click', () => {
        if (nextPageToken) {
          currentPageIndex += 1;
          pageTokens[currentPageIndex] = nextPageToken;
          loadOrders();
        }
      });
    }

    const closeSidebar = () => {
      sidebarEl?.classList.remove('admin-sidebar--open');
      sidebarBackdrop?.classList.remove('admin-sidebar-backdrop--open');
      menuBtn?.setAttribute('aria-expanded', 'false');
    };

    if (menuBtn) {
      menuBtn.addEventListener('click', () => {
        const open = sidebarEl?.classList.toggle('admin-sidebar--open');
        sidebarBackdrop?.classList.toggle('admin-sidebar-backdrop--open', open);
        menuBtn.setAttribute('aria-expanded', String(Boolean(open)));
      });
    }

    if (sidebarBackdrop) {
      sidebarBackdrop.addEventListener('click', closeSidebar);
    }

    document.querySelectorAll('.admin-nav-item[data-section]').forEach((link) => {
      link.addEventListener('click', () => {
        document.querySelectorAll('.admin-nav-item').forEach((item) => {
          item.classList.remove('admin-nav-item--active');
        });
        link.classList.add('admin-nav-item--active');
        closeSidebar();
      });
    });
  }

  async function initAdminPanel() {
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

    const initialSession = await window.DoceMelAuth.getSessionInfo();
    await evaluateAccessAndLoad(initialSession);
  }

  document.addEventListener('DOMContentLoaded', initAdminPanel);
})();

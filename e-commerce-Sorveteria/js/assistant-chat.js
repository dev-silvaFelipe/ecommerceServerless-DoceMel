(function () {
  const fab = document.getElementById('assistant-fab');
  const chat = document.getElementById('assistant-chat');
  const close = document.getElementById('assistant-close');
  const form = document.getElementById('assistant-form');
  const input = document.getElementById('assistant-input');
  const messages = document.getElementById('assistant-messages');
  if (!fab || !chat || !form) return;

  const sessionId = (crypto.randomUUID ? crypto.randomUUID() : `sess-${Date.now()}-${Math.random()}`);
  const brl = (v) => Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

  function setOpen(open) {
    chat.hidden = !open;
    fab.setAttribute('aria-expanded', String(open));
    if (open) input.focus();
  }
  fab.addEventListener('click', () => setOpen(chat.hidden));
  close?.addEventListener('click', () => setOpen(false));

  function scroll() { messages.scrollTop = messages.scrollHeight; }
  function addMessage(text, user) {
    const p = document.createElement('p');
    p.className = `assistant-chat__message${user ? ' assistant-chat__message--user' : ''}`;
    p.textContent = text;
    messages.appendChild(p); scroll();
    return p;
  }
  function addStatus(text) {
    const p = document.createElement('p');
    p.className = 'assistant-chat__status';
    p.textContent = text;
    messages.appendChild(p); scroll();
    return p;
  }

  function renderProducts(products) {
    if (!products?.length) return;
    const wrap = document.createElement('div');
    wrap.className = 'assistant-chat__cards';
    products.forEach((product) => {
      const card = document.createElement('article');
      card.className = 'assistant-card';
      const img = document.createElement('img');
      img.src = product.imagem || '';
      img.alt = product.nome || 'Produto';
      img.loading = 'lazy';
      const body = document.createElement('div');
      const name = document.createElement('strong'); name.textContent = product.nome;
      const price = document.createElement('span'); price.textContent = brl(product.preco);
      const button = document.createElement('button');
      button.type = 'button'; button.textContent = 'Adicionar';
      button.addEventListener('click', () => send('', { type: 'add', productId: product.id, quantity: 1 }));
      body.append(name, price, button);
      card.append(img, body);
      wrap.appendChild(card);
    });
    messages.appendChild(wrap); scroll();
  }

  function renderConfirmation(confirmation) {
    if (!confirmation) return;
    const wrap = document.createElement('div');
    wrap.className = 'assistant-chat__confirm';
    const confirm = document.createElement('button');
    confirm.type = 'button'; confirm.textContent = `Confirmar compra · ${brl(confirmation.total)}`;
    confirm.addEventListener('click', () => send('', { type: 'confirm_checkout' }));
    const cancel = document.createElement('button');
    cancel.type = 'button'; cancel.className = 'assistant-chat__confirm-cancel'; cancel.textContent = 'Cancelar';
    cancel.addEventListener('click', () => send('', { type: 'cancel_checkout' }));
    wrap.append(confirm, cancel);
    messages.appendChild(wrap); scroll();
  }

  function renderActions(actions) {
    (actions || []).forEach((action) => {
      if (action.type !== 'checkout') return;
      const button = document.createElement('button');
      button.type = 'button'; button.className = 'assistant-chat__action';
      button.textContent = action.label || 'Fechar compra';
      button.addEventListener('click', () => send('quero fechar a compra'));
      messages.appendChild(button); scroll();
    });
  }

  async function token() {
    try { return await window.DoceMelAuth?.getAccessToken?.(); } catch { return null; }
  }

  async function send(message, action) {
    if (message) addMessage(message, true);
    input.disabled = true;
    const status = addStatus(action?.type === 'add' ? 'Adicionando ao carrinho…' : 'Consultando o cardápio…');
    try {
      const accessToken = await token();
      let response = await fetch('/api/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}) },
        body: JSON.stringify({ message, sessionId, action }),
      });
      let data = await response.json().catch(() => null);
      if (response.status === 404 || response.status === 501) {
        response = await fetch('/api/assistant', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: message || 'quero ver o cardápio' }),
        });
        data = await response.json().catch(() => null);
        if (data?.answer) data = { answer: data.answer };
      }
      status.remove();
      if (!response.ok || !data) {
        addMessage(data?.message || 'Não foi possível processar agora. Tente novamente.', false);
        return;
      }
      addMessage(data.answer || 'Não consegui obter uma resposta agora.', false);
      renderProducts(data.products);
      renderConfirmation(data.confirmation);
      renderActions(data.actions);
      if (data.cart) window.dispatchEvent(new CustomEvent('docemel:cart-changed'));
    } catch {
      status.remove();
      addMessage('Não consegui falar com o assistente agora. Tente novamente em instantes.', false);
    } finally {
      input.disabled = false; input.focus();
    }
  }

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message) return;
    input.value = '';
    send(message);
  });
})();

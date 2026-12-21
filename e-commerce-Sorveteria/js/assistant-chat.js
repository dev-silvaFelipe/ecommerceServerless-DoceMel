(function () {
  const fab = document.getElementById('assistant-fab');
  const chat = document.getElementById('assistant-chat');
  const close = document.getElementById('assistant-close');
  const form = document.getElementById('assistant-form');
  const input = document.getElementById('assistant-input');
  const messages = document.getElementById('assistant-messages');

  if (!fab || !chat || !form) return;

  function setOpen(open) {
    chat.hidden = !open;
    fab.setAttribute('aria-expanded', String(open));
    if (open) input.focus();
  }

  fab.addEventListener('click', () => setOpen(chat.hidden));
  close?.addEventListener('click', () => setOpen(false));

  function addMessage(text, user) {
    const paragraph = document.createElement('p');
    paragraph.className = `assistant-chat__message${user ? ' assistant-chat__message--user' : ''}`;
    paragraph.textContent = text;
    messages.appendChild(paragraph);
    messages.scrollTop = messages.scrollHeight;
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const message = input.value.trim();
    if (!message) return;

    addMessage(message, true);
    input.value = '';
    input.disabled = true;
    addMessage('Consultando...', false);
    const loadingMessage = messages.lastElementChild;

    try {
      const response = await fetch('/api/assistant', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ message }),
      });
      const data = await response.json();
      loadingMessage.remove();
      if (!response.ok) {
        addMessage(data?.message || 'Não foi possível processar sua pergunta.', false);
        return;
      }
      addMessage(data?.answer || 'Não consegui obter uma resposta agora.', false);
    } catch {
      loadingMessage.remove();
      addMessage('Não consegui consultar o assistente agora. Tente novamente em instantes.', false);
    } finally {
      input.disabled = false;
      input.focus();
    }
  });
})();

(() => {
  const config = window.DOCE_MEL_AUTH_CONFIG;
  const bundle = window.DoceMelAmplifyBundle;

  if (!config || !config.userPoolId || !config.userPoolClientId) {
    console.error('Configuração do Cognito (userPoolId / userPoolClientId) não encontrada.');
    return;
  }

  if (!bundle || !bundle.Amplify) {
    console.error('Bundle AWS Amplify Auth v6 não encontrado.');
    return;
  }

  const {
    Amplify,
    signUp,
    confirmSignUp,
    resendSignUpCode,
    signIn,
    signOut,
    fetchAuthSession,
    getCurrentUser,
    fetchUserAttributes,
    resetPassword,
    confirmResetPassword,
  } = bundle;

  Amplify.configure({
    Auth: {
      Cognito: {
        userPoolId: config.userPoolId,
        userPoolClientId: config.userPoolClientId,
      },
    },
  });

  // Remove chaves legadas do antigo fluxo PKCE manual, se existirem
  ['doce_mel_pkce_verifier', 'doce_mel_oauth_state', 'doce_mel_access_token', 'doce_mel_id_token', 'doce_mel_refresh_token', 'doce_mel_expires_at']
    .forEach((legacyKey) => {
      try {
        sessionStorage.removeItem(legacyKey);
      } catch {
        // Ignora indisponibilidade de storage
      }
    });

  const STAFF_GROUP = 'STORE_STAFF';
  const authListeners = new Set();

  let currentView = 'login'; // 'login' | 'signup' | 'confirm' | 'forgot' | 'forgot-confirm'
  let pendingEmail = '';
  let isSubmitting = false;
  let modalEl = null;

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function isValidEmail(email) {
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email || '').trim());
  }

  function validatePasswordStrength(password) {
    const pwd = String(password || '');
    if (pwd.length < 8) {
      return 'A senha deve ter pelo menos 8 caracteres.';
    }
    if (!/[a-z]/.test(pwd)) {
      return 'A senha deve conter pelo menos uma letra minúscula.';
    }
    if (!/[A-Z]/.test(pwd)) {
      return 'A senha deve conter pelo menos uma letra maiúscula.';
    }
    if (!/\d/.test(pwd)) {
      return 'A senha deve conter pelo menos um número.';
    }
    return null;
  }

  function normalizeGroups(rawGroups) {
    if (Array.isArray(rawGroups)) {
      return rawGroups.map((g) => String(g).trim()).filter(Boolean);
    }
    if (typeof rawGroups === 'string' && rawGroups.trim()) {
      return rawGroups.split(/[,\s]+/).map((g) => g.trim()).filter(Boolean);
    }
    return [];
  }

  function mapAuthError(error, context) {
    const name = error?.name || '';
    const message = String(error?.message || '');

    if (name === 'UserNotConfirmedException') {
      return {
        code: 'UNCONFIRMED',
        message: 'Seu e-mail ainda não foi confirmado. Digite o código enviado para você.',
      };
    }

    // Não vazar se o e-mail existe no login ou recuperação
    if (
      context === 'login' &&
      (name === 'NotAuthorizedException' || name === 'UserNotFoundException')
    ) {
      return {
        code: 'INVALID_CREDENTIALS',
        message: 'E-mail ou senha inválidos. Verifique seus dados e tente novamente.',
      };
    }

    if (name === 'UsernameExistsException') {
      return {
        code: 'USERNAME_EXISTS',
        message: 'Não foi possível concluir o cadastro com este e-mail. Tente entrar ou recuperar sua senha.',
      };
    }

    if (name === 'InvalidPasswordException') {
      return {
        code: 'INVALID_PASSWORD',
        message: 'A senha não atende aos requisitos mínimos: 8 caracteres, letra maiúscula, minúscula e número.',
      };
    }

    if (name === 'CodeMismatchException') {
      return {
        code: 'CODE_MISMATCH',
        message: 'O código informado está incorreto. Confira o e-mail recebido e tente novamente.',
      };
    }

    if (name === 'ExpiredCodeException') {
      return {
        code: 'EXPIRED_CODE',
        message: 'Este código expirou. Solicite um novo código para continuar.',
      };
    }

    if (
      context === 'resend' &&
      name === 'NotAuthorizedException' &&
      /already confirmed|current status is confirmed|user cannot be confirmed/i.test(message)
    ) {
      return {
        code: 'ALREADY_CONFIRMED',
        message: 'Este e-mail já está confirmado. Volte para entrar ou use “Recuperar senha” se necessário.',
      };
    }

    if (name === 'CodeDeliveryFailureException') {
      return {
        code: 'CODE_DELIVERY_FAILED',
        message: 'O Cognito não conseguiu entregar o código. Confira o endereço e a caixa de spam, depois tente novamente.',
      };
    }

    if (name === 'LimitExceededException' || name === 'TooManyRequestsException') {
      return {
        code: 'RATE_LIMIT',
        message: 'Muitas tentativas em sequência. Aguarde alguns instantes e tente novamente.',
      };
    }

    if (name === 'NetworkError' || /network/i.test(message)) {
      return {
        code: 'NETWORK',
        message: 'Falha de conexão ao comunicar com o serviço de autenticação. Tente novamente.',
      };
    }

    if (name === 'InvalidParameterException' && /email/i.test(message)) {
      return {
        code: 'INVALID_EMAIL',
        message: 'Informe um endereço de e-mail válido.',
      };
    }

    return {
      code: 'GENERIC',
      message: 'Não foi possível concluir a operação. Verifique os dados e tente novamente.',
    };
  }

  async function getAccessToken({ forceRefresh = false } = {}) {
    try {
      const session = await fetchAuthSession({ forceRefresh });
      const accessToken = session?.tokens?.accessToken;
      return accessToken ? accessToken.toString() : null;
    } catch {
      return null;
    }
  }

  async function getSessionInfo() {
    try {
      const session = await fetchAuthSession();
      const accessToken = session?.tokens?.accessToken;
      const idToken = session?.tokens?.idToken;

      if (!accessToken) {
        return {
          isAuthenticated: false,
          userId: null,
          email: null,
          name: null,
          groups: [],
          isStaff: false,
        };
      }

      const accessPayload = accessToken.payload || {};
      const idPayload = idToken?.payload || {};

      let currentUser = null;
      let attributes = {};
      try {
        currentUser = await getCurrentUser();
      } catch {
        currentUser = null;
      }

      try {
        attributes = await fetchUserAttributes();
      } catch {
        attributes = {};
      }

      const groups = normalizeGroups(
        accessPayload['cognito:groups'] ?? idPayload['cognito:groups']
      );

      const email =
        attributes.email ||
        (typeof idPayload.email === 'string' ? idPayload.email : null) ||
        currentUser?.signInDetails?.loginId ||
        null;

      const name =
        attributes.name ||
        (typeof idPayload.name === 'string' ? idPayload.name : null) ||
        (email ? email.split('@')[0] : 'Cliente');

      return {
        isAuthenticated: true,
        userId: String(accessPayload.sub || currentUser?.userId || ''),
        email,
        name,
        groups,
        isStaff: groups.includes(STAFF_GROUP),
      };
    } catch {
      return {
        isAuthenticated: false,
        userId: null,
        email: null,
        name: null,
        groups: [],
        isStaff: false,
      };
    }
  }

  async function notifyAuthListeners() {
    const info = await getSessionInfo();
    updateHeaderUI(info);

    authListeners.forEach((listener) => {
      try {
        listener(info);
      } catch (err) {
        console.error('Erro em listener de autenticação:', err);
      }
    });

    window.dispatchEvent(
      new CustomEvent('docemel:auth-changed', {
        detail: info,
      })
    );

    return info;
  }

  function onAuthStateChange(listener) {
    if (typeof listener === 'function') {
      authListeners.add(listener);
    }
    return () => authListeners.delete(listener);
  }

  function ensureHeaderNavElements() {
    const mainNav = document.getElementById('main-nav');
    const authLink = document.getElementById('auth-link');
    if (!mainNav || !authLink) return {};

    let ordersNav = document.getElementById('nav-orders');
    if (!ordersNav) {
      ordersNav = document.createElement('a');
      ordersNav.href = 'index.html#orders-section';
      ordersNav.className = 'header__nav-link';
      ordersNav.id = 'nav-orders';
      ordersNav.textContent = 'Meus Pedidos';
      ordersNav.hidden = true;
      mainNav.insertBefore(ordersNav, authLink);
    }

    let userBadge = document.getElementById('nav-user-badge');
    if (!userBadge) {
      userBadge = document.createElement('span');
      userBadge.className = 'header__user-badge';
      userBadge.id = 'nav-user-badge';
      userBadge.hidden = true;
      mainNav.insertBefore(userBadge, authLink);
    }

    return { mainNav, authLink, ordersNav, userBadge };
  }

  function updateHeaderUI(sessionInfo) {
    const { authLink, ordersNav, userBadge } = ensureHeaderNavElements();
    if (!authLink) return;

    if (sessionInfo?.isAuthenticated) {
      const displayName = sessionInfo.name || sessionInfo.email || 'Minha conta';
      authLink.classList.remove('header__user-badge');
      authLink.textContent = 'Sair';
      authLink.dataset.authState = 'authenticated';
      authLink.setAttribute('aria-label', 'Sair da conta');

      if (ordersNav) {
        ordersNav.hidden = false;
      }

      if (userBadge) {
        userBadge.hidden = false;
        userBadge.innerHTML = sessionInfo.isStaff
          ? `<span class="header__role-pill">Funcionário</span> ${escapeHtml(displayName)}`
          : `<i class="fa-regular fa-circle-user" aria-hidden="true"></i> ${escapeHtml(displayName)}`;
      }
    } else {
      authLink.classList.add('header__user-badge');
      authLink.textContent = 'Entrar';
      authLink.dataset.authState = 'anonymous';
      authLink.setAttribute('aria-label', 'Entrar na sua conta');

      if (ordersNav) {
        ordersNav.hidden = true;
      }
      if (userBadge) {
        userBadge.hidden = true;
        userBadge.textContent = '';
      }
    }
  }

  async function performSignOut() {
    try {
      await signOut();
    } catch (error) {
      console.error('Erro ao encerrar sessão Cognito:', error);
    } finally {
      await notifyAuthListeners();
    }
  }

  function ensureModal() {
    if (modalEl) return modalEl;

    const overlay = document.createElement('div');
    overlay.className = 'dm-auth-overlay';
    overlay.id = 'dm-auth-overlay';
    overlay.hidden = true;
    overlay.innerHTML = `
      <div
        class="dm-auth-modal"
        id="dm-auth-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="dm-auth-title"
      >
        <button
          type="button"
          class="dm-auth-modal__close"
          id="dm-auth-close"
          aria-label="Fechar janela de autenticação"
        >
          <i class="fa-solid fa-xmark" aria-hidden="true"></i>
        </button>

        <div class="dm-auth-modal__header">
          <div class="dm-auth-modal__brand">
            <img src="images/Logo.png" alt="Doce Mel" class="dm-auth-modal__logo" />
            <span class="dm-auth-modal__brand-name">Doce Mel</span>
          </div>
          <h2 class="dm-auth-modal__title" id="dm-auth-title">Bem-vindo à Doce Mel</h2>
          <p class="dm-auth-modal__subtitle" id="dm-auth-subtitle">
            Entre na sua conta ou cadastre-se para pedir seus sorvetes artesanais.
          </p>
        </div>

        <div class="dm-auth-tabs" id="dm-auth-tabs" role="tablist" aria-label="Opções de acesso">
          <button
            type="button"
            class="dm-auth-tab dm-auth-tab--active"
            id="dm-tab-login"
            role="tab"
            aria-selected="true"
            data-view="login"
          >
            Entrar
          </button>
          <button
            type="button"
            class="dm-auth-tab"
            id="dm-tab-signup"
            role="tab"
            aria-selected="false"
            data-view="signup"
          >
            Criar conta
          </button>
        </div>

        <div class="dm-auth-feedback" id="dm-auth-feedback" role="alert" aria-live="polite" hidden></div>

        <div class="dm-auth-modal__body" id="dm-auth-body"></div>
      </div>
    `;

    document.body.appendChild(overlay);
    modalEl = overlay;

    overlay.addEventListener('click', (event) => {
      if (event.target === overlay && !isSubmitting) {
        closeModal();
      }
    });

    overlay.querySelector('#dm-auth-close').addEventListener('click', () => {
      if (!isSubmitting) {
        closeModal();
      }
    });

    overlay.querySelectorAll('.dm-auth-tab').forEach((tab) => {
      tab.addEventListener('click', () => {
        if (isSubmitting) return;
        const targetView = tab.dataset.view;
        setModalView(targetView);
      });
    });

    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && modalEl && !modalEl.hidden && !isSubmitting) {
        closeModal();
      }
    });

    return modalEl;
  }

  function showFeedback(message, type = 'error') {
    if (!modalEl) return;
    const box = modalEl.querySelector('#dm-auth-feedback');
    if (!box) return;

    if (!message) {
      box.hidden = true;
      box.textContent = '';
      box.className = 'dm-auth-feedback';
      return;
    }

    box.hidden = false;
    box.className = `dm-auth-feedback dm-auth-feedback--${type}`;
    box.textContent = message;
  }

  function setSubmitting(loading, buttonEl, loadingText, defaultText) {
    isSubmitting = loading;
    if (!modalEl) return;

    modalEl.querySelectorAll('input, button').forEach((el) => {
      if (el.id === 'dm-auth-close') {
        el.disabled = loading;
      } else if (el.tagName === 'BUTTON') {
        el.disabled = loading;
      }
    });

    if (buttonEl) {
      buttonEl.innerHTML = loading
        ? `<i class="fa-solid fa-spinner fa-spin" aria-hidden="true"></i> ${escapeHtml(loadingText)}`
        : escapeHtml(defaultText);
    }
  }

  function bindPasswordToggles(container) {
    container.querySelectorAll('.dm-auth-toggle-pwd').forEach((btn) => {
      btn.addEventListener('click', () => {
        const inputId = btn.dataset.target;
        const input = container.querySelector(`#${inputId}`);
        if (!input) return;

        const isHidden = input.type === 'password';
        input.type = isHidden ? 'text' : 'password';
        btn.setAttribute('aria-label', isHidden ? 'Ocultar senha' : 'Mostrar senha');
        btn.innerHTML = isHidden
          ? '<i class="fa-regular fa-eye-slash" aria-hidden="true"></i>'
          : '<i class="fa-regular fa-eye" aria-hidden="true"></i>';
      });
    });
  }

  function setModalView(view, { keepFeedback = false } = {}) {
    currentView = view;
    if (!modalEl) return;

    if (!keepFeedback) {
      showFeedback('');
    }

    const tabsEl = modalEl.querySelector('#dm-auth-tabs');
    const titleEl = modalEl.querySelector('#dm-auth-title');
    const subtitleEl = modalEl.querySelector('#dm-auth-subtitle');
    const bodyEl = modalEl.querySelector('#dm-auth-body');
    const loginTab = modalEl.querySelector('#dm-tab-login');
    const signupTab = modalEl.querySelector('#dm-tab-signup');

    const showTabs = view === 'login' || view === 'signup';
    tabsEl.hidden = !showTabs;

    loginTab.classList.toggle('dm-auth-tab--active', view === 'login');
    loginTab.setAttribute('aria-selected', String(view === 'login'));
    signupTab.classList.toggle('dm-auth-tab--active', view === 'signup');
    signupTab.setAttribute('aria-selected', String(view === 'signup'));

    if (view === 'login') {
      titleEl.textContent = 'Bem-vindo de volta';
      subtitleEl.textContent = 'Entre na sua conta Doce Mel para acompanhar pedidos e salvar seu carrinho.';
      bodyEl.innerHTML = `
        <form class="dm-auth-form" id="dm-login-form" novalidate>
          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-login-email">E-mail</label>
            <input
              type="email"
              id="auth-login-email"
              class="dm-auth-input"
              placeholder="Digite seu e-mail"
              autocomplete="email"
              value="${escapeHtml(pendingEmail)}"
              required
            />
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-login-password">Senha</label>
            <div class="dm-auth-input-wrap">
              <input
                type="password"
                id="auth-login-password"
                class="dm-auth-input dm-auth-input--pwd"
                placeholder="Digite sua senha"
                autocomplete="current-password"
                required
              />
              <button
                type="button"
                class="dm-auth-toggle-pwd"
                data-target="auth-login-password"
                aria-label="Mostrar senha"
              >
                <i class="fa-regular fa-eye" aria-hidden="true"></i>
              </button>
            </div>
          </div>

          <div class="dm-auth-actions-row">
            <button type="button" class="dm-auth-link-btn" id="auth-forgot-link">
              Esqueci minha senha
            </button>
          </div>

          <button type="submit" class="dm-auth-submit" id="auth-login-submit">
            Entrar na minha conta
          </button>
        </form>
      `;

      bindPasswordToggles(bodyEl);

      bodyEl.querySelector('#auth-forgot-link').addEventListener('click', () => {
        if (isSubmitting) return;
        const typedEmail = bodyEl.querySelector('#auth-login-email')?.value?.trim();
        if (typedEmail) pendingEmail = typedEmail;
        setModalView('forgot');
      });

      bodyEl.querySelector('#dm-login-form').addEventListener('submit', handleLoginSubmit);
    } else if (view === 'signup') {
      titleEl.textContent = 'Crie sua conta';
      subtitleEl.textContent = 'Cadastre-se gratuitamente para pedir com praticidade.';
      bodyEl.innerHTML = `
        <form class="dm-auth-form" id="dm-signup-form" novalidate>
          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-signup-name">Nome</label>
            <input
              type="text"
              id="auth-signup-name"
              class="dm-auth-input"
              placeholder="Seu nome completo"
              autocomplete="name"
              required
            />
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-signup-email">E-mail</label>
            <input
              type="email"
              id="auth-signup-email"
              class="dm-auth-input"
              placeholder="Digite seu e-mail"
              autocomplete="email"
              required
            />
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-signup-password">Senha</label>
            <div class="dm-auth-input-wrap">
              <input
                type="password"
                id="auth-signup-password"
                class="dm-auth-input dm-auth-input--pwd"
                placeholder="Mínimo 8 caracteres (A-Z, a-z, 0-9)"
                autocomplete="new-password"
                required
              />
              <button
                type="button"
                class="dm-auth-toggle-pwd"
                data-target="auth-signup-password"
                aria-label="Mostrar senha"
              >
                <i class="fa-regular fa-eye" aria-hidden="true"></i>
              </button>
            </div>
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-signup-confirm">Confirmação de senha</label>
            <div class="dm-auth-input-wrap">
              <input
                type="password"
                id="auth-signup-confirm"
                class="dm-auth-input dm-auth-input--pwd"
                placeholder="Repita sua senha"
                autocomplete="new-password"
                required
              />
              <button
                type="button"
                class="dm-auth-toggle-pwd"
                data-target="auth-signup-confirm"
                aria-label="Mostrar senha"
              >
                <i class="fa-regular fa-eye" aria-hidden="true"></i>
              </button>
            </div>
          </div>

          <button type="submit" class="dm-auth-submit" id="auth-signup-submit">
            Criar conta
          </button>
        </form>
      `;

      bindPasswordToggles(bodyEl);
      bodyEl.querySelector('#dm-signup-form').addEventListener('submit', handleSignupSubmit);
    } else if (view === 'confirm') {
      titleEl.textContent = 'Confirme seu e-mail';
      subtitleEl.textContent = pendingEmail
        ? `Enviamos um código de verificação para ${pendingEmail}.`
        : 'Informe o e-mail e o código de verificação recebido.';
      bodyEl.innerHTML = `
        <form class="dm-auth-form" id="dm-confirm-form" novalidate>
          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-confirm-email">E-mail</label>
            <input
              type="email"
              id="auth-confirm-email"
              class="dm-auth-input"
              placeholder="Digite seu e-mail"
              autocomplete="email"
              value="${escapeHtml(pendingEmail)}"
              required
            />
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-confirm-code">Código de verificação</label>
            <input
              type="text"
              id="auth-confirm-code"
              class="dm-auth-input dm-auth-input--code"
              placeholder="000000"
              inputmode="numeric"
              autocomplete="one-time-code"
              required
            />
          </div>

          <button type="submit" class="dm-auth-submit" id="auth-confirm-submit">
            Confirmar cadastro
          </button>

          <div class="dm-auth-secondary-actions">
            <button type="button" class="dm-auth-link-btn" id="auth-resend-code">
              Reenviar código
            </button>
            <button type="button" class="dm-auth-link-btn" id="auth-back-login">
              Voltar ao login
            </button>
          </div>
        </form>
      `;

      bodyEl.querySelector('#dm-confirm-form').addEventListener('submit', handleConfirmSubmit);
      bodyEl.querySelector('#auth-resend-code').addEventListener('click', handleResendCode);
      bodyEl.querySelector('#auth-back-login').addEventListener('click', () => {
        if (!isSubmitting) setModalView('login');
      });
    } else if (view === 'forgot') {
      titleEl.textContent = 'Recuperar senha';
      subtitleEl.textContent = 'Informe seu e-mail para receber o código de redefinição.';
      bodyEl.innerHTML = `
        <form class="dm-auth-form" id="dm-forgot-form" novalidate>
          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-reset-email">E-mail cadastrado</label>
            <input
              type="email"
              id="auth-reset-email"
              class="dm-auth-input"
              placeholder="Digite seu e-mail"
              autocomplete="email"
              value="${escapeHtml(pendingEmail)}"
              required
            />
          </div>

          <button type="submit" class="dm-auth-submit" id="auth-forgot-submit">
            Solicitar código de recuperação
          </button>

          <div class="dm-auth-secondary-actions">
            <button type="button" class="dm-auth-link-btn" id="auth-have-reset-code">
              Já tenho o código
            </button>
            <button type="button" class="dm-auth-link-btn" id="auth-forgot-back">
              Voltar ao login
            </button>
          </div>
        </form>
      `;

      bodyEl.querySelector('#dm-forgot-form').addEventListener('submit', handleForgotRequestSubmit);
      bodyEl.querySelector('#auth-have-reset-code').addEventListener('click', () => {
        if (isSubmitting) return;
        const typedEmail = bodyEl.querySelector('#auth-reset-email')?.value?.trim();
        if (typedEmail) pendingEmail = typedEmail;
        setModalView('forgot-confirm');
      });
      bodyEl.querySelector('#auth-forgot-back').addEventListener('click', () => {
        if (!isSubmitting) setModalView('login');
      });
    } else if (view === 'forgot-confirm') {
      titleEl.textContent = 'Definir nova senha';
      subtitleEl.textContent = 'Digite o código enviado por e-mail e escolha uma nova senha.';
      bodyEl.innerHTML = `
        <form class="dm-auth-form" id="dm-forgot-confirm-form" novalidate>
          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-reset-confirm-email">E-mail</label>
            <input
              type="email"
              id="auth-reset-confirm-email"
              class="dm-auth-input"
              placeholder="Digite seu e-mail"
              autocomplete="email"
              value="${escapeHtml(pendingEmail)}"
              required
            />
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-reset-code">Código de recuperação</label>
            <input
              type="text"
              id="auth-reset-code"
              class="dm-auth-input dm-auth-input--code"
              placeholder="000000"
              inputmode="numeric"
              autocomplete="one-time-code"
              required
            />
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-reset-new-password">Nova senha</label>
            <div class="dm-auth-input-wrap">
              <input
                type="password"
                id="auth-reset-new-password"
                class="dm-auth-input dm-auth-input--pwd"
                placeholder="Mínimo 8 caracteres (A-Z, a-z, 0-9)"
                autocomplete="new-password"
                required
              />
              <button
                type="button"
                class="dm-auth-toggle-pwd"
                data-target="auth-reset-new-password"
                aria-label="Mostrar senha"
              >
                <i class="fa-regular fa-eye" aria-hidden="true"></i>
              </button>
            </div>
          </div>

          <div class="dm-auth-field">
            <label class="dm-auth-label" for="auth-reset-new-confirm">Confirmar nova senha</label>
            <div class="dm-auth-input-wrap">
              <input
                type="password"
                id="auth-reset-new-confirm"
                class="dm-auth-input dm-auth-input--pwd"
                placeholder="Repita a nova senha"
                autocomplete="new-password"
                required
              />
              <button
                type="button"
                class="dm-auth-toggle-pwd"
                data-target="auth-reset-new-confirm"
                aria-label="Mostrar senha"
              >
                <i class="fa-regular fa-eye" aria-hidden="true"></i>
              </button>
            </div>
          </div>

          <button type="submit" class="dm-auth-submit" id="auth-reset-confirm-submit">
            Confirmar redefinição
          </button>

          <div class="dm-auth-secondary-actions">
            <button type="button" class="dm-auth-link-btn" id="auth-reset-resend">
              Solicitar outro código
            </button>
            <button type="button" class="dm-auth-link-btn" id="auth-reset-back-login">
              Voltar ao login
            </button>
          </div>
        </form>
      `;

      bindPasswordToggles(bodyEl);
      bodyEl.querySelector('#dm-forgot-confirm-form').addEventListener('submit', handleForgotConfirmSubmit);
      bodyEl.querySelector('#auth-reset-resend').addEventListener('click', () => {
        if (!isSubmitting) setModalView('forgot');
      });
      bodyEl.querySelector('#auth-reset-back-login').addEventListener('click', () => {
        if (!isSubmitting) setModalView('login');
      });
    }
  }

  async function handleLoginSubmit(event) {
    event.preventDefault();
    if (isSubmitting) return;

    const email = document.getElementById('auth-login-email')?.value?.trim().toLowerCase() || '';
    const password = document.getElementById('auth-login-password')?.value || '';
    const submitBtn = document.getElementById('auth-login-submit');

    if (!isValidEmail(email)) {
      showFeedback('Informe um e-mail válido.');
      return;
    }

    if (!password) {
      showFeedback('Informe sua senha.');
      return;
    }

    pendingEmail = email;
    showFeedback('');
    setSubmitting(true, submitBtn, 'Entrando...', 'Entrar na minha conta');

    try {
      // Garante que uma sessão antiga residual não bloqueie um novo login
      const existingToken = await getAccessToken();
      if (existingToken) {
        await signOut().catch(() => {});
      }

      const result = await signIn({
        username: email,
        password,
      });

      if (result?.isSignedIn) {
        setSubmitting(false, submitBtn, 'Entrando...', 'Entrar na minha conta');
        closeModal();
        const sessionInfo = await notifyAuthListeners();
        const currentPage = window.location.pathname.split('/').pop();
        if (sessionInfo.isStaff && currentPage !== 'painel-loja.html') {
          window.location.assign('painel-loja.html');
        }
        return;
      }

      const step = result?.nextStep?.signInStep;
      if (step === 'CONFIRM_SIGN_UP') {
        setSubmitting(false, submitBtn, 'Entrando...', 'Entrar na minha conta');
        setModalView('confirm', { keepFeedback: true });
        showFeedback('Sua conta ainda não foi confirmada. Insira o código enviado ao seu e-mail.', 'info');
        return;
      }

      if (step === 'RESET_PASSWORD') {
        setSubmitting(false, submitBtn, 'Entrando...', 'Entrar na minha conta');
        setModalView('forgot', { keepFeedback: true });
        showFeedback('É necessário redefinir sua senha antes de entrar.', 'info');
        return;
      }

      showFeedback('Etapa adicional de autenticação necessária.');
    } catch (error) {
      const mapped = mapAuthError(error, 'login');
      if (mapped.code === 'UNCONFIRMED') {
        setSubmitting(false, submitBtn, 'Entrando...', 'Entrar na minha conta');
        setModalView('confirm', { keepFeedback: true });
        showFeedback(mapped.message, 'info');
        return;
      }
      showFeedback(mapped.message);
    } finally {
      if (isSubmitting) {
        setSubmitting(false, submitBtn, 'Entrando...', 'Entrar na minha conta');
      }
    }
  }

  async function handleSignupSubmit(event) {
    event.preventDefault();
    if (isSubmitting) return;

    const name = document.getElementById('auth-signup-name')?.value?.trim() || '';
    const email = document.getElementById('auth-signup-email')?.value?.trim().toLowerCase() || '';
    const password = document.getElementById('auth-signup-password')?.value || '';
    const confirm = document.getElementById('auth-signup-confirm')?.value || '';
    const submitBtn = document.getElementById('auth-signup-submit');

    if (name.length < 2) {
      showFeedback('Informe seu nome completo (mínimo 2 caracteres).');
      return;
    }

    if (!isValidEmail(email)) {
      showFeedback('Informe um endereço de e-mail válido.');
      return;
    }

    const passwordError = validatePasswordStrength(password);
    if (passwordError) {
      showFeedback(passwordError);
      return;
    }

    if (password !== confirm) {
      showFeedback('A confirmação de senha não confere.');
      return;
    }

    pendingEmail = email;
    showFeedback('');
    setSubmitting(true, submitBtn, 'Criando conta...', 'Criar conta');

    try {
      // Cadastro público cria sempre um cliente comum; nenhum grupo é enviado pelo navegador
      const result = await signUp({
        username: email,
        password,
        options: {
          userAttributes: {
            email,
            name,
          },
        },
      });

      setSubmitting(false, submitBtn, 'Criando conta...', 'Criar conta');

      if (result?.isSignUpComplete) {
        setModalView('login', { keepFeedback: true });
        showFeedback('Conta criada com sucesso! Agora faça seu login.', 'success');
        return;
      }

      setModalView('confirm', { keepFeedback: true });
      showFeedback('Conta criada! Digite o código de confirmação enviado para o seu e-mail.', 'success');
    } catch (error) {
      const mapped = mapAuthError(error, 'signup');
      showFeedback(mapped.message);
    } finally {
      if (isSubmitting) {
        setSubmitting(false, submitBtn, 'Criando conta...', 'Criar conta');
      }
    }
  }

  async function handleConfirmSubmit(event) {
    event.preventDefault();
    if (isSubmitting) return;

    const email = document.getElementById('auth-confirm-email')?.value?.trim().toLowerCase() || '';
    const code = document.getElementById('auth-confirm-code')?.value?.trim() || '';
    const submitBtn = document.getElementById('auth-confirm-submit');

    if (!isValidEmail(email)) {
      showFeedback('Informe o e-mail utilizado no cadastro.');
      return;
    }

    if (!code || code.length < 4) {
      showFeedback('Informe o código de confirmação recebido por e-mail.');
      return;
    }

    pendingEmail = email;
    showFeedback('');
    setSubmitting(true, submitBtn, 'Confirmando...', 'Confirmar cadastro');

    try {
      await confirmSignUp({
        username: email,
        confirmationCode: code,
      });

      setSubmitting(false, submitBtn, 'Confirmando...', 'Confirmar cadastro');
      setModalView('login', { keepFeedback: true });
      showFeedback('E-mail confirmado com sucesso! Já pode entrar na sua conta.', 'success');
    } catch (error) {
      const mapped = mapAuthError(error, 'confirm');
      showFeedback(mapped.message);
    } finally {
      if (isSubmitting) {
        setSubmitting(false, submitBtn, 'Confirmando...', 'Confirmar cadastro');
      }
    }
  }

  async function handleResendCode() {
    if (isSubmitting) return;

    const email = document.getElementById('auth-confirm-email')?.value?.trim().toLowerCase() || pendingEmail;
    if (!isValidEmail(email)) {
      showFeedback('Informe seu e-mail para reenviar o código.');
      return;
    }

    const resendBtn = document.getElementById('auth-resend-code');
    pendingEmail = email;
    showFeedback('');
    setSubmitting(true, resendBtn, 'Reenviando...', 'Reenviar código');

    try {
      await resendSignUpCode({ username: email });
      showFeedback('Se o cadastro estiver pendente de confirmação, um novo código foi enviado.', 'success');
    } catch (error) {
      const mapped = mapAuthError(error, 'resend');
      console.error('Falha ao reenviar código de confirmação:', {
        errorName: error?.name || 'UnknownError',
      });
      showFeedback(mapped.message);
    } finally {
      setSubmitting(false, resendBtn, 'Reenviando...', 'Reenviar código');
    }
  }

  async function handleForgotRequestSubmit(event) {
    event.preventDefault();
    if (isSubmitting) return;

    const email = document.getElementById('auth-reset-email')?.value?.trim().toLowerCase() || '';
    const submitBtn = document.getElementById('auth-forgot-submit');

    if (!isValidEmail(email)) {
      showFeedback('Informe um e-mail válido.');
      return;
    }

    pendingEmail = email;
    showFeedback('');
    setSubmitting(true, submitBtn, 'Enviando código...', 'Solicitar código de recuperação');

    try {
      await resetPassword({ username: email });
      setSubmitting(false, submitBtn, 'Enviando código...', 'Solicitar código de recuperação');
      setModalView('forgot-confirm', { keepFeedback: true });
      showFeedback(
        'Se houver uma conta válida para este e-mail, enviamos um código de recuperação.',
        'info'
      );
    } catch (error) {
      const mapped = mapAuthError(error, 'forgot');
      if (mapped.code === 'RATE_LIMIT' || mapped.code === 'NETWORK') {
        showFeedback(mapped.message);
      } else {
        setSubmitting(false, submitBtn, 'Enviando código...', 'Solicitar código de recuperação');
        setModalView('forgot-confirm', { keepFeedback: true });
        showFeedback(
          'Se houver uma conta válida para este e-mail, enviamos um código de recuperação.',
          'info'
        );
      }
    } finally {
      if (isSubmitting) {
        setSubmitting(false, submitBtn, 'Enviando código...', 'Solicitar código de recuperação');
      }
    }
  }

  async function handleForgotConfirmSubmit(event) {
    event.preventDefault();
    if (isSubmitting) return;

    const email = document.getElementById('auth-reset-confirm-email')?.value?.trim().toLowerCase() || '';
    const code = document.getElementById('auth-reset-code')?.value?.trim() || '';
    const newPassword = document.getElementById('auth-reset-new-password')?.value || '';
    const confirmNew = document.getElementById('auth-reset-new-confirm')?.value || '';
    const submitBtn = document.getElementById('auth-reset-confirm-submit');

    if (!isValidEmail(email)) {
      showFeedback('Informe um e-mail válido.');
      return;
    }

    if (!code || code.length < 4) {
      showFeedback('Informe o código de recuperação recebido por e-mail.');
      return;
    }

    const passwordError = validatePasswordStrength(newPassword);
    if (passwordError) {
      showFeedback(passwordError);
      return;
    }

    if (newPassword !== confirmNew) {
      showFeedback('A confirmação da nova senha não confere.');
      return;
    }

    pendingEmail = email;
    showFeedback('');
    setSubmitting(true, submitBtn, 'Redefinindo...', 'Confirmar redefinição');

    try {
      await confirmResetPassword({
        username: email,
        confirmationCode: code,
        newPassword,
      });

      setSubmitting(false, submitBtn, 'Redefinindo...', 'Confirmar redefinição');
      setModalView('login', { keepFeedback: true });
      showFeedback('Senha redefinida com sucesso! Entre com sua nova senha.', 'success');
    } catch (error) {
      const mapped = mapAuthError(error, 'forgot-confirm');
      showFeedback(mapped.message);
    } finally {
      if (isSubmitting) {
        setSubmitting(false, submitBtn, 'Redefinindo...', 'Confirmar redefinição');
      }
    }
  }

  function openModal(initialView = 'login') {
    const overlay = ensureModal();
    setModalView(initialView);
    overlay.hidden = false;
    requestAnimationFrame(() => {
      overlay.classList.add('dm-auth-overlay--open');
      document.body.classList.add('dm-auth-open');
      const firstInput = overlay.querySelector('.dm-auth-input');
      if (firstInput) firstInput.focus();
    });
  }

  function closeModal() {
    if (!modalEl) return;
    modalEl.classList.remove('dm-auth-overlay--open');
    document.body.classList.remove('dm-auth-open');
    setTimeout(() => {
      if (modalEl && !modalEl.classList.contains('dm-auth-overlay--open')) {
        modalEl.hidden = true;
      }
    }, 220);
  }

  async function initAuthHeader() {
    const { authLink } = ensureHeaderNavElements();
    if (authLink && !authLink.dataset.boundAuth) {
      authLink.dataset.boundAuth = 'true';
      authLink.addEventListener('click', async (event) => {
        event.preventDefault();
        if (authLink.dataset.authState === 'authenticated') {
          await performSignOut();
        } else {
          openModal('login');
        }
      });
    }

    const sessionInfo = await notifyAuthListeners();
    const currentPage = window.location.pathname.split('/').pop();
    if (
      sessionInfo.isStaff &&
      (currentPage === '' || currentPage === 'index.html')
    ) {
      window.location.replace('painel-loja.html');
    }
  }

  // Disponibiliza interface pública compatível com toda a loja e painel
  window.DoceMelAuth = {
    openModal,
    closeModal,
    signIn: () => openModal('login'),
    signOut: performSignOut,
    getAccessToken,
    getSessionInfo,
    onAuthStateChange,
    async getCurrentUser() {
      const token = await getAccessToken();
      if (!token) {
        throw new Error('Usuário não autenticado.');
      }

      const response = await fetch('/api/me', {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message || 'Não foi possível consultar o perfil.');
      }
      return data;
    },
  };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initAuthHeader);
  } else {
    initAuthHeader();
  }
})();

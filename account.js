const accountFeedback = document.querySelector("[data-account-feedback]");
const accountPanels = [...document.querySelectorAll("[data-account-panel]")];
accountPanels.forEach((panel) => { if (panel.hidden) panel.style?.setProperty?.('display', 'none', 'important'); });
let accountCsrfToken = "";
let currentCustomer = null;
let accountSessionVersion = 0;
const resetLink = new URLSearchParams(window.location.search);
let passwordResetToken = resetLink.get('token');
const isAccountSetup = resetLink.get('setup') === '1';
if (passwordResetToken) {
  document.documentElement?.setAttribute('data-private-account-flow', '');
  resetLink.delete('token');
  resetLink.delete('setup');
  history.replaceState(null, '', window.location.pathname + (resetLink.size ? '?' + resetLink : '') + (window.location.hash || '#password-reset'));
}

function clearAccountPasswords() {
  for (const panel of accountPanels) {
    panel.querySelectorAll?.('input[autocomplete="current-password"], input[autocomplete="new-password"]').forEach(input => {
      input.value = '';
      input.type = 'password';
    });
    panel.querySelectorAll?.('[data-toggle-password]').forEach(button => {
      button.textContent = 'Hiện';
      button.setAttribute('aria-pressed', 'false');
      button.setAttribute('aria-label', 'Hiện mật khẩu');
    });
  }
}

function clearCustomerWorkspace() {
  document.querySelector('.account-overview-card')?._gaeruAddressCleanup?.();
  const addressList = document.querySelector('.account-overview-card [data-address-list]');
  if (addressList) addressList.textContent = '';
  document.querySelector('[data-address-book]')?.remove();
  document.querySelector('[data-security-panel]')?.remove();
  for (const selector of ['[data-loyalty-ledger]', '[data-loyalty-points]', '[data-loyalty-benefits]', '[data-email-verification-feedback]']) {
    const node = document.querySelector(selector);
    if (node) {
      node.textContent = '';
      node.classList?.remove('is-error', 'is-success');
    }
  }
  for (const selector of ['[data-account-loyalty-card]', '[data-account-loyalty-details]']) {
    const node = document.querySelector(selector);
    if (node) node.hidden = true;
  }
}

function setAccountFeedback(message, isError = false, options = {}) {
  if (accountFeedback) {
    accountFeedback.textContent = message;
    accountFeedback.hidden = !message;
    accountFeedback.classList.toggle("is-error", isError);
    accountFeedback.classList.toggle("is-success", Boolean(message) && !isError);
  }
  const isProgressText = !isError && /^Đang\s/i.test(String(message || '').trim());
  if (message && !options?.silentPopup && !isProgressText && typeof window !== 'undefined' && typeof window.showCenterPopup === 'function') {
    window.showCenterPopup({
      type: isError ? 'error' : 'success',
      title: isError ? 'Thông báo' : 'Thành công',
      message: message
    });
  }
}

let currentActiveTab = 'orders';

function resolveInitialAccountTab() {
  const hash = (typeof window !== 'undefined' && window.location?.hash ? window.location.hash : '').replace('#', '').toLowerCase();
  if (hash === 'offers' || hash === 'account-offers' || hash === 'vouchers') return 'offers';
  if (hash === 'profile' || hash === 'account-overview' || hash === 'account-addresses') return 'profile';
  if (hash === 'security' || hash === 'account-security') return 'profile';
  if (hash === 'warranties' || hash === 'account-warranties') return 'warranties';
  if (hash === 'orders' || hash === 'customer-orders') return 'orders';
  return 'orders';
}

let accountSettingsAutoScrolled = false;

function switchAccountTab(tabName, updateHash = true) {
  if(tabName==='security')tabName='profile';
  const validTabs = ['orders', 'offers', 'profile', 'warranties', 'security'];
  if (!validTabs.includes(tabName)) tabName = 'orders';
  currentActiveTab = tabName;

  const links = document.querySelectorAll?.('[data-account-tab]') || [];
  links.forEach(link => {
    const isActive = link.dataset?.accountTab === tabName;
    link.classList?.toggle('is-active', isActive);
    if (isActive) link.setAttribute?.('aria-current', 'location');
    else link.removeAttribute?.('aria-current');
  });

  const panels = document.querySelectorAll?.('[data-account-tab-panel]') || [];
  panels.forEach(panel => {
    const isActive = panel.dataset?.accountTabPanel === tabName;
    panel.classList?.toggle('is-active', isActive);
  });

  if(tabName==='profile'&&(updateHash||['#profile','#security','#account-security'].includes(window.location.hash))){
    const accountSettings=window.GAERUAccountSettings;
    if(accountSettings){
      // Chỉ cuộn tới khu cài đặt một lần khi vào trang bằng deep link (#security); bấm tab hoặc render lại thì giữ nguyên vị trí cuộn.
      accountSettings.open({scroll:!updateHash&&!accountSettingsAutoScrolled});
      accountSettingsAutoScrolled=true;
    }
  }
  if (tabName === 'profile' && ['#security','#account-security'].includes(window.location.hash)) {
    const secPanel = document.querySelector?.('[data-security-panel]')?.closest('details');
    if (secPanel) {
      secPanel.open = true;
      secPanel.dispatchEvent?.(new Event('toggle'));
    }
  }

  if (updateHash && typeof window !== 'undefined' && window.location?.hash !== '#' + tabName) {
    history.replaceState(null, '', window.location.pathname + '#' + tabName);
  }
}

function setAccountPresentation(customer) {
  document.querySelector('.account-layout')?.classList.toggle('is-authenticated', Boolean(customer));
  const cardEl = document.querySelector('[data-account-card]');
  if (cardEl?.style) {
    if (customer) {
      cardEl.style.setProperty('background', 'transparent', 'important');
      cardEl.style.setProperty('border', 'none', 'important');
      cardEl.style.setProperty('border-radius', '0', 'important');
      cardEl.style.setProperty('box-shadow', 'none', 'important');
      cardEl.style.setProperty('padding', '0', 'important');
    } else {
      cardEl.style.removeProperty('background');
      cardEl.style.removeProperty('border');
      cardEl.style.removeProperty('border-radius');
      cardEl.style.removeProperty('box-shadow');
      cardEl.style.removeProperty('padding');
    }
  }
  const navigation = document.querySelector('[data-account-navigation]');
  if (navigation) navigation.hidden = !customer;
  const heading = document.querySelector('[data-account-heading]');
  if (heading) heading.hidden = Boolean(customer);
  const intro = document.querySelector('[data-account-intro]');
  if (intro) intro.textContent = customer
    ? 'Thông tin, đơn hàng và bảo hành. Tất cả ở một nơi.'
    : 'Sử dụng email hoặc số điện thoại và mật khẩu để tiếp tục mua sắm và quản lý thông tin tài khoản.';
  const badge = document.querySelector('[data-customer-verification-status]');
  if (badge) {
    badge.textContent = customer?.emailVerified ? 'Đã xác minh email' : 'Chưa xác minh email';
    badge.classList.toggle('is-verified', Boolean(customer?.emailVerified));
  }
  const userBadge = document.querySelector?.('[data-account-user-badge]');
  if (userBadge) {
    userBadge.hidden = !customer;
    if (customer) {
      const nameEl = userBadge.querySelector?.('[data-account-user-name]');
      const emailEl = userBadge.querySelector?.('[data-account-user-email]');
      const avatarEl = userBadge.querySelector?.('[data-account-user-avatar]');
      if (nameEl) nameEl.textContent = customer.fullName || 'Khách hàng';
      if (emailEl) emailEl.textContent = customer.email || customer.phone || '';
      if (avatarEl) avatarEl.textContent = (customer.fullName || 'G').trim().charAt(0).toUpperCase();
    }
  }
  const headerBanner = document.querySelector?.('[data-account-header-banner]');
  if (headerBanner) {
    headerBanner.hidden = !customer;
    if (customer) {
      const nameEl = headerBanner.querySelector?.('[data-account-banner-name]');
      const emailEl = headerBanner.querySelector?.('[data-account-banner-email]');
      const phoneEl = headerBanner.querySelector?.('[data-account-banner-phone]');
      const avatarEl = headerBanner.querySelector?.('[data-account-banner-avatar]');
      const badgeEl = headerBanner.querySelector?.('[data-account-banner-badge]');
      if (nameEl) nameEl.textContent = customer.fullName || 'Khách hàng';
      if (emailEl) emailEl.textContent = customer.email || '';
      if (phoneEl) phoneEl.textContent = customer.phone ? (' · ' + customer.phone) : '';
      if (avatarEl) avatarEl.textContent = (customer.fullName || 'G').trim().charAt(0).toUpperCase();
      if (badgeEl) {
        badgeEl.textContent = customer.emailVerified ? 'Đã xác minh email' : 'Chưa xác minh email';
        badgeEl.classList.toggle('is-verified', Boolean(customer.emailVerified));
      }
    }
  }
  if (customer) {
    switchAccountTab(resolveInitialAccountTab(), false);
  }
}

function finishAccountLoading() {
  const loading=document.querySelector("[data-account-loading]");
  if(loading) loading.hidden=true;
  document.querySelector("[data-account-card]")?.setAttribute("aria-busy","false");
}

function activateAccountPanel(panelName) {
  clearAccountPasswords();
  finishAccountLoading();
  setAccountPresentation(null);
  const profile = document.querySelector("[data-account-profile]");
  if (profile) {
    profile.hidden = true;
    profile.style?.setProperty?.('display', 'none', 'important');
  }
  accountPanels.forEach((panel) => {
    const isTarget = panel.dataset.accountPanel === panelName;
    panel.hidden = !isTarget;
    if (isTarget) panel.style?.removeProperty?.('display');
    else panel.style?.setProperty?.('display', 'none', 'important');
  });
  setAccountFeedback("");
}

async function accountRequest(url, body) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 30000);
  try {
  const freshCsrf = await fetch('/api/csrf', {credentials:'same-origin',cache:'no-store',signal:controller.signal});
  if (!freshCsrf.ok) throw new Error('Không thể khởi tạo phiên. Hãy thử lại.');
  accountCsrfToken = (await freshCsrf.json()).csrfToken;
  const response = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    signal: controller.signal,
    headers: {
      "Content-Type": "application/json",
      "X-CSRF-Token": accountCsrfToken
    },
    body: JSON.stringify(body)
  });
  const result = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(result?.error || "Không thể hoàn tất yêu cầu. Vui lòng thử lại.");
    error.status = response.status;
    error.data = result;
    throw error;
  }
  return result;
  } catch (error) {
    if (error.name === 'AbortError') throw new Error('Máy chủ phản hồi quá lâu. Chưa xác nhận được kết quả; hãy kiểm tra hộp thư trước khi thử lại.');
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function showCustomerProfile(customer, publish = true) {
  finishAccountLoading();
  clearAccountPasswords();
  clearCustomerWorkspace();
  currentCustomer = customer;
  setAccountPresentation(customer);
  accountPanels.forEach((panel) => {
    panel.hidden = true;
    panel.style?.setProperty?.('display', 'none', 'important');
  });
  const profile = document.querySelector("[data-account-profile]");
  profile.hidden = false;
  profile.style?.removeProperty?.('display');
  profile.querySelector("[data-customer-name]").textContent = customer.fullName;
  profile.querySelector("[data-customer-email]").textContent = customer.email;
  profile.querySelector("[data-customer-phone]").textContent = customer.phone;
  profile.querySelector("[data-email-verification-notice]").hidden = customer.emailVerified;
  const warningBanner = profile.querySelector("[data-phone-warning-notice]") || (() => {
    const el = document.createElement("div");
    el.setAttribute("data-phone-warning-notice", "");
    el.className = "account-phone-warning-banner";
    profile.prepend(el);
    return el;
  })();
  if (customer.phoneWarning || customer.regEmailWarning) {
    warningBanner.hidden = false;
    const hours = Math.max(1, Number(customer.regEmailWarningRemainingHours || customer.phoneWarningRemainingHours) || 12);
    let message = "";
    if (customer.regEmailWarning && customer.phoneWarning) {
      message = `Không thể gửi email thông báo đăng ký và số điện thoại chưa đúng định dạng chuẩn. Vui lòng cập nhật lại thông tin trong vòng <strong>${hours} giờ tới</strong> trước khi tài khoản bị khóa tự động.`;
    } else if (customer.regEmailWarning) {
      message = `Không thể gửi email thông báo đăng ký đến địa chỉ này. Vui lòng cập nhật hoặc kiểm tra lại email trong vòng <strong>${hours} giờ tới</strong> trước khi tài khoản bị khóa tự động.`;
    } else {
      message = `Số điện thoại của bạn không đúng định dạng chuẩn. Vui lòng cập nhật lại thông tin trong vòng <strong>${hours} giờ tới</strong> trước khi tài khoản bị khóa tự động.`;
    }
    warningBanner.innerHTML = `<div class="warning-banner-content"><span class="warning-icon">⚠️</span><div><strong>Cảnh báo thông tin tài khoản:</strong> ${message}</div></div>`;
  } else {
    warningBanner.hidden = true;
  }
  setAccountFeedback("");
  renderVerificationButton();
  if (publish) window.GAERUCustomerSession?.set(customer);
}

document.addEventListener('gaeru:customer-updated',()=>{accountSessionVersion++;const customer=window.GAERUCustomerSession?.customer;if(customer){if(currentCustomer?.id===customer.id){currentCustomer=customer;setAccountPresentation(customer);const profile=document.querySelector('[data-account-profile]');profile.querySelector('[data-customer-name]').textContent=customer.fullName;profile.querySelector('[data-customer-email]').textContent=customer.email;profile.querySelector('[data-customer-phone]').textContent=customer.phone;profile.querySelector('[data-email-verification-notice]').hidden=customer.emailVerified;renderVerificationButton();}else showCustomerProfile(customer,false);}else if(currentCustomer){currentCustomer=null;clearCustomerWorkspace();activateAccountPanel('login');}});

const initialAccountQuery = new URLSearchParams(window.location.search);
const initialOauthError = initialAccountQuery.get('oauthError');
const linkRequired = initialAccountQuery.get('linkRequired');
const initialMfaRequired = initialAccountQuery.get('mfaRequired');

// REM-082: Strictly map ?oauthError= to fixed Vietnamese messages (block arbitrary URL content spoofing)
const OAUTH_ERROR_MESSAGES = Object.freeze({
  google_auth_failed: 'Không thể xác thực Google. Vui lòng quay lại trang tài khoản và thử lại.',
  cancelled: 'Bạn đã hủy đăng nhập bằng Google.',
  access_denied: 'Bạn đã hủy cấp quyền đăng nhập Google.',
  state_mismatch: 'Phiên xác thực Google không khớp hoặc đã hết hạn. Vui lòng thử lại.',
  invalid_state: 'Phiên xác thực Google không hợp lệ. Vui lòng thử lại.',
  session_expired: 'Phiên đăng nhập đã hết hạn. Vui lòng thử lại.',
  account_locked: 'Tài khoản hiện không thể đăng nhập. Vui lòng liên hệ hỗ trợ GAERU.',
  not_configured: 'Đăng nhập bằng Google hiện tạm ngưng. Vui lòng đăng nhập bằng email và mật khẩu.',
  'Không thể xác thực Google. Vui lòng quay lại trang tài khoản và thử lại.': 'Không thể xác thực Google. Vui lòng quay lại trang tài khoản và thử lại.'
});
const DEFAULT_OAUTH_ERROR_MESSAGE = 'Không thể đăng nhập bằng Google lúc này. Vui lòng thử lại.';
function resolveSafeOAuthErrorMessage(rawCode) {
  const key = String(rawCode || '').trim();
  if (!key) return DEFAULT_OAUTH_ERROR_MESSAGE;
  return Object.prototype.hasOwnProperty.call(OAUTH_ERROR_MESSAGES, key)
    ? OAUTH_ERROR_MESSAGES[key]
    : DEFAULT_OAUTH_ERROR_MESSAGE;
}

async function showInitialOAuthFeedback() {
  if (!initialOauthError && !linkRequired && !initialMfaRequired) return;
  if (initialMfaRequired && window.GAERUSecurity?.loginChallenge) {
    const query = new URLSearchParams(window.location.search);
    query.delete('mfaRequired');
    history.replaceState(null, '', window.location.pathname + (query.size ? '?' + query : '') + (window.location.hash || '#login'));
    try {
      const pendingRes = await fetch('/api/account-security/login/pending', { credentials: 'same-origin', cache: 'no-store' });
      const pendingData = pendingRes.ok ? await pendingRes.json() : null;
      if (pendingData?.mfaRequired) {
        if (pendingData.csrfToken) accountCsrfToken = pendingData.csrfToken;
        const complete = await window.GAERUSecurity.loginChallenge(pendingData);
        if (complete?.csrfToken) accountCsrfToken = complete.csrfToken;
        if (complete?.customer) {
          showCustomerProfile(complete.customer);
          history.replaceState(null, '', window.location.pathname + '#customer-account');
          await confirmContactChangeFromUrl();
        }
      }
    } catch (error) {
      setAccountFeedback(error?.message || 'Phiên xác thực đã hết hạn. Vui lòng đăng nhập lại.', true);
    }
    return;
  }
  if (linkRequired) {
    // REM-082: Never reflect attacker-controlled ?email= query param into DOM; read verified pending email strictly from server session
    let email = '';
    try {
      const res = await fetch('/api/customer-auth/oauth/pending-link', { cache: 'no-store', credentials: 'same-origin' });
      if (res.ok) {
        const data = await res.json();
        if (data?.pending && typeof data?.email === 'string' && data.email.trim()) {
          email = data.email.trim();
        }
      }
    } catch (_) {}
    activateAccountPanel('login');
    const identifier = document.querySelector('[data-account-form="login"] [name="identifier"]');
    if (identifier && email) identifier.value = email;
    const passwordInput = document.querySelector('[data-account-form="login"] [name="password"]');
    if (passwordInput) setTimeout(() => passwordInput.focus(), 150);
    const emailMsg = email ? ' (' + email + ')' : '';
    setAccountFeedback('Tài khoản GAERU với email này' + emailMsg + ' đã tồn tại. Vui lòng đăng nhập bằng mật khẩu của tài khoản để liên kết Google an toàn.', true);
  } else setAccountFeedback(resolveSafeOAuthErrorMessage(initialOauthError), true);
  const query = new URLSearchParams(window.location.search);
  for (const key of ['oauthError', 'linkRequired', 'email']) query.delete(key);
  history.replaceState(null, '', window.location.pathname + (query.size ? '?' + query : '') + (window.location.hash || '#login'));
}

async function confirmContactChangeFromUrl() {
  const token=new URLSearchParams(window.location.search).get('contactVerify');
  if(!token)return;
  if(!currentCustomer){activateAccountPanel('login');setAccountFeedback('Đăng nhập đúng tài khoản để xác nhận thay đổi email hoặc số điện thoại.');return;}
  const version = accountSessionVersion;
  try {
    const result=await accountRequest('/api/customer-auth/contact-change/complete',{token});
    if(version!==accountSessionVersion)return;
    if(result.customer)showCustomerProfile(result.customer);
    history.replaceState(null,'',window.location.pathname+'#customer-account');
    setAccountFeedback(result.message);
  }catch(error){if(version===accountSessionVersion)setAccountFeedback(error.message,true);}
}

async function initializeCustomerAccount() {
  let authenticated = false;
  const sessionVersion = accountSessionVersion;
  const controller=new AbortController();
  const timeout=setTimeout(()=>controller.abort(),15000);
  try {
    const sessionResponse = await fetch("/api/customer-auth/me", { credentials: "same-origin", cache: "no-store", signal:controller.signal });
    if (!sessionResponse.ok) throw new Error("Không thể tải thông tin tài khoản.");
    const session = await sessionResponse.json();
    if (sessionVersion === accountSessionVersion) {
      authenticated = session.authenticated;
      if (authenticated) showCustomerProfile(session.customer);
      else activateAccountPanel("login");
    } else authenticated = Boolean(currentCustomer);
  } catch (error) {
    if(currentCustomer) {
      showCustomerProfile(currentCustomer,false);
      setAccountFeedback('Chưa thể làm mới phiên tài khoản. Vui lòng thử lại.',true);
    } else {
      const message=document.querySelector('[data-account-loading-message]');
      if(message) message.textContent='Chưa thể tải tài khoản. Vui lòng kiểm tra kết nối và thử lại.';
      const retry=document.querySelector('[data-account-retry]');
      if(retry) retry.hidden=false;
      document.querySelector('[data-account-card]')?.setAttribute('aria-busy','false');
    }
    return;
  } finally {
    clearTimeout(timeout);
  }

  const resetToken = passwordResetToken;
  const verificationToken = new URLSearchParams(window.location.search).get("verify");
  if (new URLSearchParams(window.location.search).get('contactVerify')) {
    await confirmContactChangeFromUrl();
  } else if (verificationToken) {
    try {
      const result = await accountRequest("/api/customer-auth/email-verification/complete", { token: verificationToken });
      history.replaceState(null, "", `${window.location.pathname}#customer-account`);
      if (result.verified && currentCustomer) {
        currentCustomer.emailVerified = true;
        showCustomerProfile(currentCustomer);
      }
      setAccountFeedback(result.message);
    } catch (error) {
      history.replaceState(null, "", `${window.location.pathname}#customer-account`);
      setAccountFeedback(error.message, true);
    }
  } else if (resetToken) {
    activateAccountPanel("password-reset");
    document.querySelector("[data-reset-request-panel]").hidden = true;
    document.querySelector("[data-reset-complete-panel]").hidden = false;
  } else if (!authenticated && window.location.hash === "#password-reset") {
    activateAccountPanel("password-reset");
  } else if (!authenticated && window.location.hash === "#register") {
    activateAccountPanel("register");
  } else if (!authenticated && window.location.hash === "#login") {
    activateAccountPanel("login");
  }
  showInitialOAuthFeedback();
}

document.querySelector("[data-account-show-reset]")?.addEventListener("click", () => {
  activateAccountPanel("password-reset");
});
document.querySelector("[data-account-show-register]")?.addEventListener("click", (event) => {
  event.preventDefault();
  history.replaceState(null, "", `${window.location.pathname}#register`);
  activateAccountPanel("register");
});
document.querySelectorAll("[data-account-show-login]").forEach((el) => el.addEventListener("click", (event) => {
  event.preventDefault();
  history.replaceState(null, "", `${window.location.pathname}#login`);
  activateAccountPanel("login");
}));

document.querySelector('[data-account-form="login"]')?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn?.disabled) return;
  if (submitBtn) submitBtn.disabled = true;
  const values = Object.fromEntries(new FormData(form));
  try {
    let result = await accountRequest("/api/customer-auth/login", values);
    if(result.mfaRequired)result=await window.GAERUSecurity.loginChallenge(result);
    accountCsrfToken = result.csrfToken;
    showCustomerProfile(result.customer);
    if (['#login', '#register'].includes(window.location.hash) && !new URLSearchParams(window.location.search).has('contactVerify')) {
      history.replaceState(null, '', window.location.pathname + '#customer-account');
    }
    await confirmContactChangeFromUrl();
  } catch (error) {
    setAccountFeedback(error.message, true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

document.querySelector('[data-account-form="register"]')?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn?.disabled) return;
  const values = Object.fromEntries(new FormData(form));
  if (values.password !== values.passwordConfirm) {
    setAccountFeedback("Mật khẩu nhập lại chưa khớp.", true);
    return;
  }
  if (submitBtn) submitBtn.disabled = true;
  try {
    const result = await accountRequest("/api/customer-auth/register", {
      fullName: values.fullName,
      email: values.email,
      phone: values.phone,
      password: values.password
    });
    accountCsrfToken = result.csrfToken;
    form.reset();
    showCustomerProfile(result.customer);
    if (['#login', '#register'].includes(window.location.hash)) {
      history.replaceState(null, '', window.location.pathname + '#customer-account');
    }
  } catch (error) {
    setAccountFeedback(error.message, true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

document.querySelector('[data-account-form="password-reset-request"]')?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn?.disabled) return;
  if (submitBtn) submitBtn.disabled = true;
  const values = Object.fromEntries(new FormData(form));
  try {
    const result = await accountRequest("/api/customer-auth/password-reset/request", values);
    setAccountFeedback(result.message);
  } catch (error) {
    setAccountFeedback(error.message, true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

document.querySelector('[data-account-form="password-reset-complete"]')?.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const submitBtn = form.querySelector('button[type="submit"]');
  if (submitBtn?.disabled) return;
  const values = Object.fromEntries(new FormData(form));
  if (values.password !== values.passwordConfirm) {
    setAccountFeedback("Mật khẩu nhập lại chưa khớp.", true);
    return;
  }
  if (submitBtn) submitBtn.disabled = true;
  const token = passwordResetToken;
  try {
    const result = await accountRequest(isAccountSetup?"/api/customer-auth/account-setup":"/api/customer-auth/password-reset/complete", {
      token,
      password: values.password
    });
    passwordResetToken = null;
    form.reset();
    history.replaceState(null, "", `${window.location.pathname}#password-reset`);
    document.querySelector("[data-reset-request-panel]").hidden = false;
    document.querySelector("[data-reset-complete-panel]").hidden = true;
    activateAccountPanel("login");
    setAccountFeedback(result.message);
  } catch (error) {
    setAccountFeedback(error.message, true);
  } finally {
    if (submitBtn) submitBtn.disabled = false;
  }
});

let customerLogoutPending = false;
async function handleCustomerLogout() {
  if (customerLogoutPending) return;
  customerLogoutPending = true;
  const buttons = document.querySelectorAll('[data-account-logout]');
  buttons.forEach(button => button.disabled = true);
  try {
    try { window.GAERUDeviceCart?.claim(window.GAERUCustomerSession?.customer?.id); } catch {}
    const result = await accountRequest("/api/customer-auth/logout", {});
    if (result?.csrfToken) accountCsrfToken = result.csrfToken;
    activateAccountPanel("login");
    currentCustomer = null;
    clearCustomerWorkspace();
    window.GAERUCustomerSession?.set(null);
    setAccountFeedback("Bạn đã đăng xuất.");
  } catch (error) {
    setAccountFeedback(error.message, true);
  } finally {
    customerLogoutPending = false;
    buttons.forEach(button => button.disabled = false);
  }
}

document.addEventListener("click", (e) => {
  const tabLink = e.target?.closest?.('[data-account-tab]');
  if (tabLink) {
    e.preventDefault();
    // Thanh tab nằm ngay trên các panel nên không cuộn trang; trước đây cuộn tới .account-workspace (đầu trang) làm trang giật ngược lên trên.
    switchAccountTab(tabLink.dataset?.accountTab, true);
    return;
  }
  const logoutBtn = e.target?.closest?.('[data-account-logout]');
  if (logoutBtn) {
    e.preventDefault();
    handleCustomerLogout();
    return;
  }
});

if (typeof window !== 'undefined') {
  window.addEventListener?.('hashchange', () => {
    if (document.querySelector?.('.account-layout')?.classList?.contains('is-authenticated')) {
      switchAccountTab(resolveInitialAccountTab(), false);
    }
  });

  window.addEventListener?.('gaeru:workspace-ready', () => {
    if (currentCustomer) switchAccountTab(currentActiveTab, false);
  });

  window.addEventListener?.('gaeru:security-ready', () => {
    if (currentCustomer) switchAccountTab(currentActiveTab, false);
  });
}

const sendingVerification = new Set();
const verificationOwner = () => currentCustomer ? JSON.stringify([currentCustomer.id, currentCustomer.email]) : null;
let verificationCooldownTimer;
const verificationCooldowns = new Map();

function renderVerificationButton() {
  const button = document.querySelector('[data-email-verification-request]');
  const feedback = document.querySelector('[data-email-verification-feedback]');
  if (!button) return;
  const owner = verificationOwner();
  const sending = sendingVerification.has(owner);
  if (sending) button.setAttribute('aria-busy', 'true');
  else button.removeAttribute('aria-busy');
  const deadline = verificationCooldowns.get(owner) || 0;
  const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000));
  button.disabled = sending || remaining > 0;
  if (sending) {
    button.textContent = 'Đang gửi…';
    return remaining;
  }
  button.textContent = remaining > 0 ? 'Đã gửi xác minh' : deadline ? 'Gửi lại xác minh' : 'Gửi email xác minh';
  if (feedback && !deadline) {
    feedback.textContent = '';
    feedback.classList.remove('is-error', 'is-success');
  }
  if (feedback && deadline) {
    feedback.textContent = remaining > 0
      ? 'Nếu chưa nhận được mail, bạn có thể bấm gửi lại sau ' + remaining + ' giây.'
      : 'Nếu chưa nhận được mail, hãy kiểm tra thư rác hoặc bấm Gửi lại xác minh.';
    feedback.classList.remove('is-error', 'is-success');
  }
  return remaining;
}

document.querySelector("[data-email-verification-request]")?.addEventListener("click", async (event) => {
  const button = event.currentTarget;
  const owner = verificationOwner();
  if (!owner || sendingVerification.has(owner) || (verificationCooldowns.get(owner) || 0) > Date.now()) return;
  const feedback = document.querySelector('[data-email-verification-feedback]');
  const notify = (message, isError = false) => {
    if (verificationOwner() !== owner) return;
    setAccountFeedback(message, isError);
    if (feedback) {
      feedback.textContent = message;
      feedback.classList.toggle('is-error', isError);
      feedback.classList.toggle('is-success', !isError);
    }
  };
  sendingVerification.add(owner);
  button.disabled = true;
  button.textContent = 'Đang gửi…';
  button.setAttribute('aria-busy', 'true');
  notify('Đang gửi email xác minh, vui lòng chờ…');
  try {
    const result = await accountRequest("/api/customer-auth/email-verification/request", {});
    if (result.verified) {
      if (verificationOwner() === owner && currentCustomer) {
        currentCustomer.emailVerified = true;
        showCustomerProfile(currentCustomer);
      }
    } else {
      verificationCooldowns.set(owner, Date.now() + 90000);
      clearInterval(verificationCooldownTimer);
      verificationCooldownTimer = setInterval(() => {
        renderVerificationButton();
        if (![...verificationCooldowns.values()].some(deadline => deadline > Date.now())) clearInterval(verificationCooldownTimer);
      }, 1000);
    }
    sendingVerification.delete(owner);
    notify(result.message);
    renderVerificationButton();
  } catch (error) {
    sendingVerification.delete(owner);
    renderVerificationButton();
    notify(error.message || 'Chưa gửi được email. Vui lòng thử lại.', true);
  }
});

document.querySelector('[data-account-retry]')?.addEventListener('click', () => {
  const retry=document.querySelector('[data-account-retry]');
  if(retry) retry.hidden=true;
  const message=document.querySelector('[data-account-loading-message]');
  if(message) message.textContent='Đang tải tài khoản…';
  document.querySelector('[data-account-card]')?.setAttribute('aria-busy','true');
  initializeCustomerAccount();
});

document.addEventListener?.('click', (event) => {
  const toggleBtn = event?.target?.closest?.('[data-toggle-password]');
  if (!toggleBtn) return;
  const wrap = toggleBtn.closest?.('.password-input-wrap');
  const input = wrap?.querySelector?.('input');
  if (!input) return;
  const show = input.type === 'password';
  input.type = show ? 'text' : 'password';
  toggleBtn.textContent = show ? 'Ẩn' : 'Hiện';
  toggleBtn.setAttribute('aria-pressed', show ? 'true' : 'false');
  toggleBtn.setAttribute('aria-label', show ? 'Ẩn mật khẩu' : 'Hiện mật khẩu');
});

initializeCustomerAccount();


let oauthConfig = null;
async function loadOAuthConfig() {
  if (oauthConfig) return oauthConfig;
  try {
    const res = await fetch('/api/customer-auth/oauth/config', { cache: 'no-store', credentials: 'same-origin' });
    if (res.ok) oauthConfig = await res.json();
  } catch (e) {
    console.warn('Cannot load oauth config', e);
  }
  return oauthConfig || { google: { configured: false, clientId: '' } };
}

let googleGsiInitialized = false;
let googleSdkPromise;
function loadGoogleSdk() {
  if (window.google?.accounts?.id) return Promise.resolve();
  if (googleSdkPromise) return googleSdkPromise;
  googleSdkPromise = new Promise((resolve, reject) => {
    const script = document.querySelector('script[src="https://accounts.google.com/gsi/client"]') || document.createElement('script');
    const done = (error) => {
      clearTimeout(timer);
      script.removeEventListener('load', loaded); script.removeEventListener('error', failed);
      if (error) { script.remove(); reject(error); } else resolve();
    };
    const loaded = () => done(window.google?.accounts?.id ? null : new Error('Google chưa sẵn sàng. Vui lòng thử lại.'));
    const failed = () => done(new Error('Chưa tải được đăng nhập Google. Kiểm tra kết nối rồi thử lại.'));
    const timer = setTimeout(failed, 10000);
    script.addEventListener('load', loaded, {once:true}); script.addEventListener('error', failed, {once:true});
    if (!script.src) { script.src='https://accounts.google.com/gsi/client'; script.async=true; document.head.append(script); }
  }).catch(error => { googleSdkPromise=null; throw error; });
  return googleSdkPromise;
}
async function initGoogleOAuth(interactive = false) {
  try {
    const cfg = await loadOAuthConfig();
    if (!cfg?.google?.clientId) {
      if (interactive) setAccountFeedback('Đăng nhập Google chưa sẵn sàng. Bạn có thể đăng nhập bằng email hoặc số điện thoại.', true);
      return;
    }
    await loadGoogleSdk();
    if (!googleGsiInitialized) {
      window.google.accounts.id.initialize({
        client_id: cfg.google.clientId, ux_mode:'popup', auto_select:false,
        callback: async response => {
          try {
            if (!response?.credential) throw new Error('Không nhận được thông tin xác thực từ Google.');
            setAccountFeedback('Đang xác thực tài khoản Google…');
            let result=await accountRequest('/api/customer-auth/oauth/google',{credential:response.credential});
            if(result.mfaRequired)result=await window.GAERUSecurity.loginChallenge(result);
            accountCsrfToken=result.csrfToken;
            showCustomerProfile(result.customer);
            const pendingContact = new URLSearchParams(window.location.search).has('contactVerify');
            if (pendingContact) await confirmContactChangeFromUrl();
            else {
              history.replaceState(null,'',window.location.pathname+'#customer-account');
              setAccountFeedback('Đăng nhập Google thành công.');
            }
          } catch(error) {
            if (error.status === 409 && (error.data?.linkRequired || error.data?.email)) {
              const email = error.data?.email || '';
              activateAccountPanel('login');
              const contactQuery = new URLSearchParams(window.location.search);
              const pendingContact = contactQuery.get('contactVerify');
              const search = pendingContact ? '?' + new URLSearchParams({contactVerify: pendingContact}) : '';
              history.replaceState(null, '', window.location.pathname + search + '#login');
              const identifier = document.querySelector('[data-account-form="login"] [name="identifier"]');
              if (identifier && email) identifier.value = email;
              const passwordInput = document.querySelector('[data-account-form="login"] [name="password"]');
              if (passwordInput) setTimeout(() => passwordInput.focus(), 150);
              const emailMsg = email ? ' (' + email + ')' : '';
              setAccountFeedback('Tài khoản GAERU với email này' + emailMsg + ' đã tồn tại. Vui lòng đăng nhập bằng mật khẩu của tài khoản để liên kết Google an toàn.', true);
              return;
            }
            setAccountFeedback(error.message||'Không thể đăng nhập Google lúc này.',true);
          }
        }
      });
      googleGsiInitialized=true;
    }
    document.querySelectorAll('[data-oauth-action="google"]').forEach(button=>{
      let host=button.parentElement.querySelector('[data-google-signin]');
      if (host) return;
      host=document.createElement('div');
      host.dataset.googleSignin='';
      host.className='google-signin-button';
      button.after(host);
      try {
        window.google.accounts.id.renderButton(host,{type:'standard',theme:'outline',size:'large',shape:'pill',text:'signin_with',locale:'vi',width:Math.max(200,Math.min(360,button.parentElement.clientWidth||300))});
      } catch (error) {
        host.remove();
        throw error;
      }
      const rendered = () => Boolean(host.childElementCount || host.querySelector('iframe,[role="button"],button'));
      if (rendered()) { button.hidden = true; return; }
      button.hidden = false;
      if (typeof MutationObserver === 'undefined') { host.remove(); return; }
      const observer = new MutationObserver(() => {
        if (!rendered()) return;
        observer.disconnect();
        clearTimeout(timer);
        button.hidden = true;
      });
      const timer = setTimeout(() => { observer.disconnect(); host.remove(); }, 8000);
      observer.observe(host, {childList: true, subtree: true});
    });
    if (interactive) setAccountFeedback('Chọn nút Đăng nhập bằng Google để tiếp tục.');
  } catch(error) { if(interactive) setAccountFeedback(error.message||'Chưa tải được đăng nhập Google. Vui lòng thử lại.',true); }
}

function bindOAuthButtons() {
  document.querySelectorAll('[data-oauth-action="google"]').forEach(btn => {
    btn.addEventListener('click', async (e) => {
      e.preventDefault();
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        await initGoogleOAuth(true);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

bindOAuthButtons();

setTimeout(() => {
  initGoogleOAuth(false).catch(() => {});
}, 300);

window.addEventListener?.('pageshow',event=>{if(event.persisted)window.location.reload();});

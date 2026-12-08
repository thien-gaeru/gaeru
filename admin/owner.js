(() => {
  const admin = window.GAERUAdmin;
  const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const root = document.querySelector('#overview-owner-section') || document.querySelector('#owner-view');

  function statusCard(title, value, note, tone = value === 'Đã cấu hình' ? 'good' : 'neutral') {
    return '<article class="owner-status-tile ' + tone + '"><span>' + escape(title) + '</span><strong><i aria-hidden="true"></i>' + escape(value) + '</strong><small>' + escape(note) + '</small></article>';
  }
  function formatBackendTls(security) {
    const detail = [security?.databaseTlsProtocol, security?.databaseTlsCipher].filter(Boolean).join(' · ');
    if (security?.databaseBackendTls === true) return detail ? 'Máy chủ báo dùng TLS (' + detail + ')' : 'Máy chủ báo dùng TLS';
    if (security?.databaseBackendTls === false) return 'Máy chủ báo chưa dùng TLS';
    return 'Chưa xác minh';
  }

  function addListener(el, event, handler) {
    if (el && typeof el.addEventListener === 'function') el.addEventListener(event, handler);
  }

  const clickHandler = async e => {
    const container = e.target.closest ? e.target.closest('#overview-owner-section, #owner-view') : null;
    if (typeof document.addEventListener === 'function' && !container) return;
    if (e.target.closest?.('[data-owner-security]')) {
      await admin.activateView('security');
      return;
    }
    const probeBtn = e.target.closest?.('[data-owner-tls-probe]');
    if (probeBtn) {
      if (probeBtn.disabled) return;
      if (admin.setButtonBusy) admin.setButtonBusy(probeBtn, true, 'Đang kiểm tra…'); else probeBtn.disabled = true;
      const statusEls = document.querySelectorAll?.('#overview-owner-section [data-owner-tls-result], #owner-view [data-owner-tls-result]') || (root?.querySelector ? [root.querySelector('[data-owner-tls-result]')].filter(Boolean) : []);
      statusEls.forEach(el => el.textContent = 'Đang kiểm tra TLS phía máy chủ dữ liệu...');
      try {
        const probe = await admin.request('/api/gaeru_ceo/owner/database-tls/probe', { method: 'POST', body: '{}' });
        await load();
        const nextStatusEls = document.querySelectorAll?.('#overview-owner-section [data-owner-tls-result], #owner-view [data-owner-tls-result]') || (root?.querySelector ? [root.querySelector('[data-owner-tls-result]')].filter(Boolean) : []);
        nextStatusEls.forEach(el => el.textContent = probe.message || 'Đã kiểm tra TLS máy chủ dữ liệu.');
      } catch (error) {
        statusEls.forEach(el => el.textContent = error.message);
        admin.showGlobal?.(error.message, true);
      } finally {
        if (probeBtn.isConnected) {
          if (admin.setButtonBusy) admin.setButtonBusy(probeBtn, false); else probeBtn.disabled = false;
        }
      }
      return;
    }
    const button = e.target.closest?.('[data-owner-refresh]');
    if (!button || button.disabled) return;
    if (admin.setButtonBusy) admin.setButtonBusy(button, true, 'Đang làm mới…'); else button.disabled = true;
    try {
      await load();
    } catch (error) {
      admin.showGlobal(error.message, true);
    } finally {
      if (button.isConnected) {
        if (admin.setButtonBusy) admin.setButtonBusy(button, false); else button.disabled = false;
      }
    }
  };

  document.addEventListener?.('click', async e => {
    const button=e.target.closest?.('[data-owner-session-email]');
    if(!button||button.disabled)return;
    const form=button.form,status=form.querySelector('[role=status]');
    if(!form.elements.password.value){form.elements.password.reportValidity();return;}
    button.disabled=true;
    try{
      const result=await window.GAERUSecurity.api('/authorize',{password:form.elements.password.value});
      if(form.isConnected){form.dataset.challenge=result.challengeId;status.textContent=result.message;}
    }catch(error){status.textContent=error.message;}
    finally{button.disabled=false;}
  });

  const submitHandler = async e => {
    if (e.target.id !== 'owner-revoke-form' && !e.target.hasAttribute?.('data-owner-revoke-form')) return;
    e.preventDefault();
    if (!e.target.elements?.confirmed?.checked) return;
    const form=e.target;
    const button = form.querySelector?.('button[type=submit]');
    if (button?.disabled) return;
    if (button && admin.setButtonBusy) admin.setButtonBusy(button, true, 'Đang thu hồi…'); else if (button) button.disabled = true;
    try {
      const result = await admin.request('/api/gaeru_ceo/owner/revoke-staff-sessions', { method: 'POST', body: JSON.stringify({ confirmation: 'REVOKE_STAFF_SESSIONS', password:form.elements.password.value, factorCode:form.elements.factorCode.value, factorChallengeId:form.dataset.challenge }) });
      const statusEls = document.querySelectorAll?.('[data-owner-revoke-form] [role=status], #owner-revoke-form [role=status]') || (root?.querySelector ? [root.querySelector('[role=status]')].filter(Boolean) : []);
      statusEls.forEach(el => el.textContent = 'Đã thu hồi phiên của ' + result.count + ' tài khoản nhân viên.');
      e.target.reset?.();
    } catch (error) {
      const statusEls = document.querySelectorAll?.('[data-owner-revoke-form] [role=status], #owner-revoke-form [role=status]') || (root?.querySelector ? [root.querySelector('[role=status]')].filter(Boolean) : []);
      statusEls.forEach(el => el.textContent = error.message);
    } finally {
      form.elements.password.value='';
      form.elements.factorCode.value='';
      delete form.dataset.challenge;
      if (button && button.isConnected) {
        if (admin.setButtonBusy) admin.setButtonBusy(button, false); else button.disabled = false;
      }
    }
  };

  if (typeof document.addEventListener === 'function') {
    document.addEventListener('click', clickHandler);
    document.addEventListener('submit', submitHandler);
  } else if (root) {
    addListener(root, 'click', clickHandler);
    addListener(root, 'submit', submitHandler);
  }

  async function load() {
    if (admin.user?.role !== 'owner' || admin.user?.source !== 'bootstrap') return;
    const primary = (typeof document.querySelector === 'function' ? document.querySelector('#overview-owner-section') : null) || root;
    const targets = primary ? [primary] : [];
    if (!targets.length) return;
    const data = await admin.request('/api/gaeru_ceo/owner');
    const markup = '<div class="enterprise-stats"><article class="stat-card"><span>Tài khoản chủ</span><strong>' + escape(data.owner.fullName || data.owner.username) + '</strong>' + (data.owner.company || data.owner.fullName ? '<small>' + escape(data.owner.company || data.owner.username) + '</small>' : '') + '</article><article class="stat-card"><span>Nhân viên hoạt động</span><strong>' + data.counts.staffActive + ' / ' + data.counts.staffTotal + '</strong></article><article class="stat-card"><span>Đơn đang xử lý</span><strong>' + data.counts.openOrders + '</strong></article><article class="stat-card"><span>CARE+ đang tiếp nhận</span><strong>' + data.counts.openCare + '</strong></article></div><section class="editor-card" data-owner-profile></section><section class="editor-card owner-system"><div class="owner-status-heading"><div><p class="eyebrow">Tổng quan vận hành</p><h3>Trạng thái hệ thống</h3><p class="help-text">Cập nhật ' + escape(new Date(data.checkedAt || Date.now()).toLocaleString('vi-VN')) + '</p></div><div class="inline-actions"><button type="button" data-owner-tls-probe>Kiểm tra TLS máy chủ dữ liệu</button><button type="button" data-owner-refresh>Làm mới</button></div></div><p class="help-text" data-owner-tls-result role="status"></p><div class="owner-status-grid">' + statusCard('Ứng dụng', 'Đã phản hồi', 'Yêu cầu quản trị vừa hoàn tất', 'good') + statusCard('Nhận đơn trực tuyến', data.services.ordersEnabled ? 'Đang bật' : 'Đang tạm dừng', 'Áp dụng cho đơn đặt mới', data.services.ordersEnabled ? 'good' : 'neutral') + statusCard('TLS cơ sở dữ liệu', data.security?.databaseTls === true && data.security?.databaseCertificateVerified ? 'Đã xác minh' : data.security?.databaseTls === false ? 'Chưa dùng TLS' : 'Chưa xác minh', data.security?.databaseTlsProtocol ? 'Ứng dụng → điểm kết nối dữ liệu (' + data.security.databaseTlsProtocol + ')' : 'Ứng dụng → điểm kết nối dữ liệu', data.security?.databaseTls === true && data.security?.databaseCertificateVerified ? 'good' : 'neutral') + statusCard('TLS phía máy chủ dữ liệu', data.security?.databaseBackendTls === true ? 'Đã xác minh' : data.security?.databaseBackendTls === false ? 'Chưa dùng TLS' : 'Chưa xác minh', data.security?.databaseBackendTls === true ? (data.security?.databaseTlsCipher ? (data.security?.databaseTlsProtocol || 'TLS') + ' · ' + data.security?.databaseTlsCipher : 'Kiểm tra chứng chỉ và phiên SSL máy chủ') : data.security?.databaseTls === true ? 'Ứng dụng dùng ' + (data.security?.databaseTlsProtocol || 'TLS') + ' đến điểm kết nối' : 'Kiểm tra chứng chỉ và phiên SSL máy chủ', data.security?.databaseBackendTls === true ? 'good' : 'neutral') + statusCard('TLS Web (HTTPS)', data.security?.webTlsEnforced === true ? 'Yêu cầu dùng HTTPS' : 'Chưa xác minh', 'Giao thức của yêu cầu hiện tại', 'neutral') + statusCard('Xác thực chủ doanh nghiệp', data.security?.ownerMfa === 'app' ? 'Ứng dụng xác thực' : data.security?.ownerMfa === 'email' ? 'Qua email' : 'Chưa bật', 'Bảo vệ tài khoản quản trị', data.security?.ownerMfa && data.security.ownerMfa !== 'off' ? 'good' : 'neutral') + '</div><h4>Dịch vụ và kết nối</h4><div class="owner-status-grid">' + statusCard('Chuyển khoản ngân hàng', data.services.bankTransferConfigured ? 'Đã cấu hình' : 'Chưa cấu hình', 'Quản lý tại mục Vận chuyển và thanh toán')  + statusCard('MoMo', data.services.momoConfigured ? 'Đã cấu hình' : 'Chưa cấu hình', 'Quản lý tại mục Vận chuyển và thanh toán') + statusCard('Email', data.services.emailConfigured ? 'Đã cấu hình' : 'Chưa cấu hình', 'Chưa kiểm tra gửi thư') + statusCard('Cloudflare Turnstile', data.security?.turnstileConfigured ? 'Đã cấu hình' : 'Chưa cấu hình', 'Chưa kiểm tra với nhà cung cấp') + statusCard('Cơ sở dữ liệu', data.database?.healthy ? 'Đã phản hồi' : 'Chưa xác minh', data.database?.latencyMs != null ? 'Truy vấn kiểm tra: ' + data.database.latencyMs + ' ms' : 'Chưa có phép đo') + statusCard('Trí tuệ nhân tạo GAERU AI', 'Nội bộ 24/7', 'Trạng thái nhà cung cấp chưa được kiểm tra', 'neutral') + ['misa', 'shopee', 'tiktok'].map((id, i) => statusCard(['MISA eShop', 'Shopee', 'TikTok Shop'][i], data.integrations?.[id]?.saved ? 'Đã lưu cấu hình' : 'Chưa cấu hình', 'Chưa cấp quyền và xác minh đồng bộ')).join('') + statusCard('Bản sao lưu & hạ tầng', 'Chưa xác minh', 'Sao lưu, ổ đĩa và tài nguyên máy chủ') + '</div><details class="owner-diagnostics"><summary>Chi tiết hệ thống và bảo mật</summary><dl><div><dt>Phiên bản ứng dụng</dt><dd>Node.js ' + escape(data.runtime.node) + ' · ' + escape(data.runtime.mode) + '</dd></div><div><dt>Thời gian tiến trình hoạt động</dt><dd>' + Math.floor((data.runtime.uptimeSeconds || 0) / 60) + ' phút</dd></div><div><dt>Bộ nhớ tiến trình ứng dụng</dt><dd>' + (data.runtime.memoryRssBytes ? Math.round(data.runtime.memoryRssBytes / 1048576) + ' MB' : 'Chưa xác minh') + '</dd></div><div><dt>Khóa mã hóa riêng</dt><dd>' + (data.security?.dedicatedEncryptionKey ? 'Đã cấu hình' : 'Đang dùng khóa phiên dự phòng') + '</dd></div><div><dt>Thời hạn phiên quản trị</dt><dd>' + (data.security?.idleMinutes || 30) + ' phút không hoạt động · tối đa ' + (data.security?.absoluteHours || 8) + ' giờ</dd></div><div><dt>TLS phía máy chủ dữ liệu</dt><dd>' + escape(formatBackendTls(data.security)) + '</dd></div><div><dt>Giao thức TLS dữ liệu</dt><dd>' + (data.security?.databaseTlsProtocol === 'TLSv1.3' ? 'TLSv1.3 (mới nhất · RFC 8446)' : data.security?.databaseTlsProtocol ? escape(data.security.databaseTlsProtocol) + '' : 'Chưa xác minh') + '</dd></div><div><dt>TLS Web (HTTPS / HSTS)</dt><dd>' + (data.security?.webTlsEnforced === true ? 'Yêu cầu hiện tại dùng HTTPS' : 'Chưa xác minh') + '</dd></div></dl><p class="help-text">TLS phía máy chủ dữ liệu kiểm tra đồng thời kết nối TLS đã xác thực chứng chỉ, cấu hình SSL của PostgreSQL và trạng thái phiên pg_stat_ssl. Mật khẩu được băm, bí mật xác thực được mã hóa AES-GCM.</p><p class="help-text">Trạng thái phản hồi tại thời điểm tải trang; cấu hình dịch vụ không xác nhận kết nối thực tế.</p></details></section><section class="editor-card owner-operations" data-owner-operations></section><section class="editor-card"><details class="owner-session-control"><summary>Kiểm soát phiên nhân viên</summary><p>Thu hồi toàn bộ phiên nhân viên tại yêu cầu tiếp theo; nhân viên có thể đăng nhập lại.</p><form data-owner-revoke-form><label><input type="checkbox" required name="confirmed"> Tôi xác nhận đăng xuất toàn bộ nhân viên</label><label>Mật khẩu hiện tại<input name="password" type="password" required autocomplete="current-password"></label><label>Mã xác thực / mã dự phòng<input name="factorCode" autocomplete="one-time-code" maxlength="32"></label><button type="button" data-owner-session-email>Gửi mã qua email</button><button type="submit" class="primary-button">Đăng xuất nhân viên</button><p role="status"></p></form></details></section>';
    targets.forEach((el, idx) => {
      el.innerHTML = idx === 0 ? markup.replace('<form data-owner-revoke-form>', '<form id="owner-revoke-form" data-owner-revoke-form>') : markup;
    });
    for (const el of targets) {
      await window.GAERUConfiguration?.mountProfile(el.querySelector?.('[data-owner-profile]'));
      await window.GAERUConfiguration?.mountOperations(el.querySelector?.('[data-owner-operations]'));
    }
  }

  window.GAERUOwner = { load };
})();

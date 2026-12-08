'use strict';

/**
 * GAERU AI Admin Frontend Controller
 */
(function () {
  let currentThreadId = null;
  let threads = [];
  let isSending = false;
  let sessionRevision = 0;
  let selectionRevision = 0;
  let principal = null;

  function resetSession() {
    sessionRevision++;
    selectionRevision++;
    currentThreadId=null;
    threads=[];
    isSending=false;
    principal=null;
    for(const id of ['copilot-thread-list','copilot-messages']){
      document.getElementById(id)?.replaceChildren();
    }
    const input=document.getElementById('copilot-input');
    if(input)input.value='';
    for(const id of ['btn-send-copilot','btn-clear-copilot-chat','btn-new-copilot-thread']){
      const button=document.getElementById(id);
      if(button){button.disabled=false;delete button.dataset.confirming;}
    }
  }

  document.addEventListener('gaeru:admin-logout',resetSession);

  async function api(path, options = {}) {
    if (window.GAERUAdmin?.request) {
      return window.GAERUAdmin.request('/api/gaeru_ceo/internal-ai' + path, options);
    }
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    const res = await fetch('/api/gaeru_ceo/internal-ai' + path, {
      credentials: 'same-origin',
      cache: 'no-store',
      ...options,
      headers
    });
    if (!res.ok) {
      let errText = 'Lỗi hệ thống';
      try {
        const d = await res.json();
        errText = d.error || d.message || errText;
      } catch (_) {}
      throw new Error(errText);
    }
    return res.json();
  }

  // Khởi tạo Copilot View khi Admin sẵn sàng
  document.addEventListener('gaeru:admin-ready', async (e) => {
    initCopilotView(e.detail);
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => initCopilotView(window.GAERUAdmin?.user || null));
  } else {
    initCopilotView(window.GAERUAdmin?.user || null);
  }

  function initCopilotView(session) {
    const identity=session ? [session.source,session.id,session.username].join(':') : null;
    if(identity!==principal){resetSession();principal=identity;}
    const viewPanel = document.getElementById('internal-ai-view');
    if (!viewPanel) return;

    if (!viewPanel.dataset.initialized) {
      viewPanel.dataset.initialized = 'true';

      // Gắn sự kiện các nút
      document.getElementById('btn-new-copilot-thread')?.addEventListener('click', () => createNewThread());
      document.getElementById('btn-clear-copilot-chat')?.addEventListener('click', () => deleteCurrentThread());
      document.getElementById('copilot-chat-form')?.addEventListener('submit', (e) => {
        e.preventDefault();
        handleSendMessage();
      });

      // Auto resize textarea
      const input = document.getElementById('copilot-input');
      if (input) {
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            handleSendMessage();
          }
        });
        input.addEventListener('input', () => {
          input.style.height = 'auto';
          input.style.height = Math.min(120, input.scrollHeight) + 'px';
        });
      }

      // Quản lý GAERU AI Modal Popup
      const modal = document.getElementById('gaeru-ai-modal');
      const closeBtn = document.getElementById('btn-close-ai-modal');
      if (closeBtn) {
        closeBtn.addEventListener('click', closeGaeruAiModal);
      }
      if (modal) {
        modal.addEventListener('click', (e) => {
          if (e.target === modal) closeGaeruAiModal();
        });
      }

      // Floating Button - Mở Modal GAERU AI
      const floatingBtn = document.getElementById('floating-copilot-btn');
      if (floatingBtn) {
        floatingBtn.addEventListener('click', (e) => {
          e.preventDefault();
          openGaeruAiModal();
        });
      }

      // Phím tắt Ctrl + Space (chỉ mở khi Admin đã đăng nhập và hoàn tất MFA)
      window.addEventListener('keydown', (e) => {
        const adminApp = document.getElementById('admin-app');
        const floatingBtn = document.getElementById('floating-copilot-btn');
        const unlocked = Boolean(adminApp && !adminApp.hidden && floatingBtn && !floatingBtn.hidden);
        if (!unlocked) return;
        if (e.ctrlKey && e.code === 'Space') {
          e.preventDefault();
          const modalEl = document.getElementById('gaeru-ai-modal');
          if (modalEl && !modalEl.hidden) {
            closeGaeruAiModal();
          } else {
            openGaeruAiModal();
          }
        } else if (e.key === 'Escape') {
          const modalEl = document.getElementById('gaeru-ai-modal');
          if (modalEl && !modalEl.hidden) {
            closeGaeruAiModal();
          }
        }
      });

      // Gắn sự kiện khi click vào nav item Copilot
      const navBtn = document.querySelector('[data-view="internal-ai"]');
      if (navBtn) {
        navBtn.addEventListener('click', () => {
          closeGaeruAiModal();
          loadQuickPrompts();
          if (!currentThreadId) loadThreads();
        });
      }

      // Đóng modal nếu người dùng điều hướng sang view khác từ menu
      document.querySelectorAll('#admin-navigation .nav-item').forEach(btn => {
        if (btn !== navBtn) {
          btn.addEventListener('click', () => {
            const modalEl = document.getElementById('gaeru-ai-modal');
            if (modalEl && !modalEl.hidden) closeGaeruAiModal();
          });
        }
      });
    }

    if (session && !session.mfaEnrollmentRequired) {
      const floatingBtn = document.getElementById('floating-copilot-btn');
      if (floatingBtn) floatingBtn.hidden = false;
      // Cập nhật role badge
      const roleBadge = document.getElementById('copilot-user-role');
      const modalRoleBadge = document.getElementById('modal-copilot-user-role');
      if (roleBadge) {
        const isOwner = Boolean(session?.isOwner || (session?.role === 'owner' && session?.source === 'bootstrap'));
        const roleLabels = {
          owner: 'Chủ doanh nghiệp',
          admin: 'Quản trị viên',
          sales: 'Kinh doanh',
          warehouse: 'Kho vận',
          accountant: 'Kế toán',
          viewer: 'Chỉ xem'
        };
        const mappedRole = isOwner ? 'Chủ doanh nghiệp' : (roleLabels[session?.role] || 'Nhân sự');
        const roleText = `Vai trò: ${mappedRole}`;
        roleBadge.textContent = roleText;
        if (modalRoleBadge) modalRoleBadge.textContent = roleText;
      }
      if (!viewPanel.hidden) {
        loadQuickPrompts();
        loadThreads();
      }
    }
  }

  // Quản lý Modal Popup GAERU AI
  let vvListener = null;
  function syncModalVisualViewport() {
    const modal = document.getElementById('gaeru-ai-modal');
    if (!modal || modal.hidden) return;
    const vv = window.visualViewport;
    if (vv && window.innerWidth <= 768) {
      modal.style.top = vv.offsetTop + 'px';
      modal.style.height = vv.height + 'px';
      modal.style.bottom = 'auto';
    } else {
      modal.style.top = '';
      modal.style.height = '';
      modal.style.bottom = '';
    }
  }

  function openGaeruAiModal() {
    const modal = document.getElementById('gaeru-ai-modal');
    const modalBody = document.getElementById('gaeru-ai-modal-body');
    const container = document.querySelector('.copilot-container');
    if (!modal || !modalBody || !container) return;

    if (!modalBody.contains(container)) {
      modalBody.appendChild(container);
    }
    container.classList.add('in-modal');
    modal.hidden = false;
    document.body.classList.add('gaeru-ai-modal-open');
    syncModalVisualViewport();
    if (window.visualViewport && !vvListener) {
      vvListener = () => syncModalVisualViewport();
      window.visualViewport.addEventListener('resize', vvListener);
      window.visualViewport.addEventListener('scroll', vvListener);
    }

    // Đồng bộ role badge trên modal header
    const modalRoleBadge = document.getElementById('modal-copilot-user-role');
    const roleBadge = document.getElementById('copilot-user-role');
    if (modalRoleBadge && roleBadge) {
      modalRoleBadge.textContent = roleBadge.textContent;
    }

    loadQuickPrompts();
    if (!currentThreadId) loadThreads();

    const input = document.getElementById('copilot-input');
    if (input && window.innerWidth > 768) {
      setTimeout(() => input.focus(), 100);
    }
    scrollMessagesBottom();
  }

  function closeGaeruAiModal() {
    const modal = document.getElementById('gaeru-ai-modal');
    const view = document.getElementById('internal-ai-view');
    const container = document.querySelector('.copilot-container');
    if (!modal) return;

    modal.hidden = true;
    modal.style.top = '';
    modal.style.height = '';
    modal.style.bottom = '';
    document.body.classList.remove('gaeru-ai-modal-open');
    if (window.visualViewport && vvListener) {
      window.visualViewport.removeEventListener('resize', vvListener);
      window.visualViewport.removeEventListener('scroll', vvListener);
      vvListener = null;
    }
    if (view && container && !view.contains(container)) {
      view.appendChild(container);
    }
    if (container) {
      container.classList.remove('in-modal');
    }
  }

  // 1. Nạp danh sách quick prompts
  async function loadQuickPrompts() {
    try {
      const { prompts } = await api('/quick-prompts');
      const container = document.getElementById('copilot-quick-prompts');
      if (!container || !prompts) return;
      container.innerHTML = prompts.map(p => `
        <button type="button" class="copilot-prompt-chip" data-prompt="${escapeAttr(p.prompt)}" data-no-action-feedback>
          ${escapeHtml(p.label)}
        </button>
      `).join('');

      container.querySelectorAll('.copilot-prompt-chip').forEach(chip => {
        chip.addEventListener('click', async () => {
          const input = document.getElementById('copilot-input');
          if (input) {
            input.value = chip.dataset.prompt;
            input.focus();
            await handleSendMessage();
          }
        });
      });
    } catch (_) {}
  }

  // 2. Nạp danh sách threads
  async function loadThreads() {
    const listEl = document.getElementById('copilot-thread-list');
    const revision=sessionRevision;
    if(!principal)return;
    try {
      const data = await api('/threads');
      if(revision!==sessionRevision)return;
      threads = data.threads || [];
      renderThreadList();
      if (threads.length > 0 && !currentThreadId) {
        selectThread(threads[0].id);
      } else if (threads.length === 0) {
        createNewThread();
      }
    } catch (e) {
      if (revision===sessionRevision && listEl) listEl.innerHTML = `<p class="help-text" style="padding:12px;color:#dc2626;">${escapeHtml(e.message)}</p>`;
    }
  }

  function renderThreadList() {
    const listEl = document.getElementById('copilot-thread-list');
    if (!listEl) return;
    if (!threads.length) {
      listEl.innerHTML = '<p class="help-text" style="padding:12px;">Chưa có hội thoại nào.</p>';
      return;
    }
    listEl.innerHTML = threads.map(t => `
      <div class="copilot-thread-item ${t.id === currentThreadId ? 'is-active' : ''}" role="button" tabindex="0" aria-pressed="${t.id === currentThreadId ? 'true' : 'false'}" data-id="${escapeAttr(t.id)}">
        <span class="copilot-thread-title">💬 ${escapeHtml(t.title)}</span>
      </div>
    `).join('');

    listEl.querySelectorAll('.copilot-thread-item').forEach(item => {
      item.addEventListener('click', () => selectThread(item.dataset.id));
      item.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          selectThread(item.dataset.id);
        }
      });
    });
  }

  // 3. Tạo thread mới
  async function createNewThread() {
    const revision=sessionRevision;
    if(!principal)return;
    const btn = document.getElementById('btn-new-copilot-thread');
    if (btn?.disabled) return;
    if (btn) btn.disabled = true;
    try {
      const data = await api('/threads', {
        method: 'POST',
        body: JSON.stringify({ title: 'Hội thoại mới' })
      });
      if(revision!==sessionRevision)return;
      threads.unshift(data.thread);
      selectThread(data.thread.id);
    } catch (e) {
      if (window.GAERUNotify?.error) window.GAERUNotify.error('Không thể tạo phiên mới: ' + e.message);
      else if (window.GAERUAdmin?.showGlobal) window.GAERUAdmin.showGlobal('Không thể tạo phiên mới: ' + e.message, true);
    } finally {
      if (revision===sessionRevision && btn) btn.disabled = false;
    }
  }

  // 4. Chọn thread
  async function selectThread(threadId) {
    const revision=++selectionRevision;
    currentThreadId = threadId;
    renderThreadList();
    const messagesEl = document.getElementById('copilot-messages');
    if (!messagesEl) return;
    messagesEl.innerHTML = '<p class="help-text" style="margin:auto;">Đang tải tin nhắn...</p>';

    try {
      const { messages } = await api(`/threads/${threadId}`);
      if(revision!==selectionRevision)return;
      if (!messages || messages.length === 0) {
        messagesEl.innerHTML = `
          <div class="copilot-welcome">
            <div class="copilot-avatar" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 3v4"/><circle cx="9.5" cy="13" r="1" fill="currentColor" stroke="none"/><circle cx="14.5" cy="13" r="1" fill="currentColor" stroke="none"/><path d="M9 16.5h6"/></svg></div>
            <h2>Xin chào! Tôi là GAERU AI</h2>
            <p>Trợ lý Điều hành Doanh nghiệp AI thông minh 24/7. Tôi có thể giúp bạn phân tích doanh thu, kiểm tra tồn kho, đối soát đơn hàng và tự động hóa các tác vụ quản trị.</p>
          </div>
        `;
      } else {
        messagesEl.innerHTML = '';
        for (const msg of messages) {
          appendMessageUI(msg.role, msg.content, msg.actionCard);
        }
      }
      scrollMessagesBottom();
    } catch (e) {
      if(revision!==selectionRevision)return;
      messagesEl.innerHTML = `<p class="help-text" style="color:#dc2626;margin:auto;">Lỗi tải tin nhắn: ${escapeHtml(e.message)}</p>`;
    }
  }

  // 5. Xóa thread hiện tại
  async function deleteCurrentThread() {
    const threadId=currentThreadId,revision=sessionRevision;
    if (!threadId) return;
    const clearBtn = document.getElementById('btn-clear-copilot-chat');
    if (clearBtn?.disabled || clearBtn?.dataset.confirming === '1') return;
    if (clearBtn) clearBtn.dataset.confirming = '1';
    let ok = false;
    try {
      ok = await (window.GAERUNotify?.confirm
        ? window.GAERUNotify.confirm('Bạn có chắc muốn xóa phiên hội thoại này? Dữ liệu lịch sử sẽ không thể phục hồi.', { danger: true, confirmText: 'Xóa hội thoại' })
        : Promise.resolve(false));
    } finally {
      if (clearBtn) delete clearBtn.dataset.confirming;
    }
    if (!ok || revision!==sessionRevision || threadId!==currentThreadId) return;
    if (clearBtn) clearBtn.disabled = true;
    try {
      await api(`/threads/${threadId}`, { method: 'DELETE' });
      if(revision!==sessionRevision)return;
      threads = threads.filter(t => t.id !== threadId);
      if(currentThreadId===threadId){currentThreadId=null;selectionRevision++;}
      else{renderThreadList();return;}
      if (window.GAERUNotify?.toast) window.GAERUNotify.toast('Đã xóa phiên hội thoại thành công.', 'success');
      if (threads.length > 0) {
        selectThread(threads[0].id);
      } else {
        createNewThread();
      }
    } catch (e) {
      if (window.GAERUNotify?.error) window.GAERUNotify.error('Lỗi xóa hội thoại: ' + e.message);
      else if (window.GAERUAdmin?.showGlobal) window.GAERUAdmin.showGlobal('Lỗi xóa hội thoại: ' + e.message, true);
    } finally {
      if (revision===sessionRevision && clearBtn) clearBtn.disabled = false;
    }
  }

  // 6. Gửi tin nhắn
  async function handleSendMessage() {
    const input = document.getElementById('copilot-input');
    const sendBtn = document.getElementById('btn-send-copilot');
    const revision=sessionRevision;
    const question = input?.value?.trim();
    if (!question || isSending) return;

    if (!currentThreadId) {
      await createNewThread();
    }
    if (!currentThreadId || revision!==sessionRevision) return;
    const threadId=currentThreadId;

    input.value = '';
    input.style.height = 'auto';
    isSending = true;
    if (sendBtn) sendBtn.disabled = true;

    // Render câu hỏi của user ngay lập tức
    appendMessageUI('user', question);
    scrollMessagesBottom();

    // Tạo placeholder của assistant
    const assistantBubble = appendMessageUI('assistant', '');
    if (assistantBubble) {
      assistantBubble.innerHTML = '<span class="copilot-loading">GAERU AI đang truy vấn dữ liệu...</span>';
    }
    scrollMessagesBottom();

    try {
      // Dùng standard POST JSON
      const res = await api(`/threads/${threadId}/chat`, {
        method: 'POST',
        body: JSON.stringify({ question })
      });

      if(revision!==sessionRevision || !assistantBubble?.isConnected)return;
      // Render nội dung phản hồi hoàn chỉnh
      assistantBubble.innerHTML = renderMarkdown(res.answer);
      if (res.actionCard) {
        appendActionCardUI(assistantBubble, res.actionCard);
      }

      // Cập nhật tiêu đề thread trong danh sách nếu vừa đổi
      loadThreads();
    } catch (err) {
      if(revision===sessionRevision&&assistantBubble?.isConnected)assistantBubble.innerHTML = `<span style="color:#dc2626;">⚠️ Lỗi: ${escapeHtml(err.message)}</span>`;
    } finally {
      if(revision===sessionRevision){isSending=false;if(sendBtn)sendBtn.disabled=false;scrollMessagesBottom();}
    }
  }

  function appendMessageUI(role, content, actionCard = null) {
    const container = document.getElementById('copilot-messages');
    if (!container) return null;

    // Xóa welcome nếu có
    const welcome = container.querySelector('.copilot-welcome');
    if (welcome) welcome.remove();

    const row = document.createElement('div');
    row.className = `copilot-msg-row ${role}`;
    
    const bubble = document.createElement('div');
    bubble.className = 'copilot-msg-bubble';
    bubble.innerHTML = role === 'user' ? escapeHtml(content).replace(/\n/g, '<br>') : renderMarkdown(content);

    if (actionCard) {
      appendActionCardUI(bubble, actionCard);
    }

    row.appendChild(bubble);
    container.appendChild(row);
    return bubble;
  }

  function appendActionCardUI(parentBubble, card) {
    const cardEl = document.createElement('div');
    const statusClass = card.status === 'executed'
      ? 'is-executed'
      : card.status === 'cancelled'
        ? 'is-cancelled'
        : '';
    cardEl.className = `copilot-action-card ${statusClass}`.trim();
    cardEl.id = `action-card-${escapeAttr(card.actionId)}`;

    let statusBody = '';
    if (card.status === 'pending') {
      statusBody = `
        <div class="copilot-action-buttons">
          <button type="button" class="btn-confirm-action" data-action-id="${escapeAttr(card.actionId)}" data-no-action-feedback>✓ Xác nhận thực hiện</button>
          <button type="button" class="btn-cancel-action" data-action-id="${escapeAttr(card.actionId)}" data-no-action-feedback>✕ Hủy bỏ</button>
        </div>
      `;
    } else if (card.status === 'executed') {
      statusBody = `<div style="font-size:12px;color:#14783b;font-weight:600;">✓ Đã thực thi thành công trên hệ thống</div>`;
    } else if (card.status === 'cancelled') {
      statusBody = `<div style="font-size:12px;color:#526176;font-weight:600;">✕ Đã hủy bỏ đề xuất này.</div>`;
    } else {
      statusBody = `<div style="font-size:12px;color:#b45309;font-weight:600;">⚠ Đề xuất không thể thực thi (${escapeHtml(card.status)})</div>`;
    }

    cardEl.innerHTML = `
      <div class="copilot-action-header">${escapeHtml(card.title)}</div>
      <p class="copilot-action-desc">${escapeHtml(card.description)}</p>
      ${statusBody}
    `;

    const confirmBtn = cardEl.querySelector('.btn-confirm-action');
    const cancelBtn = cardEl.querySelector('.btn-cancel-action');
    if (confirmBtn) {
      confirmBtn.addEventListener('click', async () => {
        if (confirmBtn.disabled) return;
        confirmBtn.disabled = true;
        if (cancelBtn) cancelBtn.disabled = true;
        confirmBtn.innerHTML = '⚡ Đang thực thi...';
        try {
          const res = await api(`/actions/${card.actionId}/execute`, { method: 'POST' });
          cardEl.classList.add('is-executed');
          const msg = res.result?.message || 'Đã thực thi thành công trên hệ thống!';
          cardEl.querySelector('.copilot-action-buttons').innerHTML = `<div class="action-executed-badge" style="font-size:12px;color:#14783b;font-weight:600;padding:6px 10px;background:#f0fdf4;border:1px solid #bbf7d0;border-radius:6px;">✓ ${escapeHtml(msg)}</div>`;
          if (window.GAERUNotify?.toast) {
            window.GAERUNotify.toast(msg, 'success');
          } else if (typeof window.notify === 'function') {
            window.notify(msg);
          }
          if (window.GAERUAdmin?.refreshCurrentView) {
            try { window.GAERUAdmin.refreshCurrentView(); } catch (_) {}
          }
        } catch (e) {
          if (window.GAERUNotify?.alert) {
            await window.GAERUNotify.alert('Lỗi thực thi hành động: ' + e.message, { danger: true, title: 'Không thể thực thi' });
          } else if (window.GAERUNotify?.toast) {
            window.GAERUNotify.toast('Lỗi thực thi: ' + e.message, 'error');
          } else {
            console.error('Lỗi thực thi:', e.message);
          }
          confirmBtn.disabled = false;
          if (cancelBtn) cancelBtn.disabled = false;
          confirmBtn.textContent = '✓ Xác nhận thực hiện';
        }
      });
    }

    if (cancelBtn) {
      cancelBtn.addEventListener('click', async () => {
        if (cancelBtn.disabled) return;
        cancelBtn.disabled = true;
        if (confirmBtn) confirmBtn.disabled = true;
        try {
          await api(`/actions/${card.actionId}/cancel`, { method: 'POST' });
          cardEl.classList.add('is-cancelled');
          cardEl.querySelector('.copilot-action-buttons').innerHTML = `<div style="font-size:12px;color:#526176;font-weight:600;padding:4px 0;">✕ Đã hủy bỏ đề xuất này.</div>`;
          if (window.GAERUNotify?.toast) window.GAERUNotify.toast('Đã hủy bỏ đề xuất.', 'info');
        } catch (e) {
          if (window.GAERUNotify?.error) window.GAERUNotify.error('Không thể hủy đề xuất: ' + (e?.message || 'Lỗi kết nối'));
          else if (window.GAERUAdmin?.showGlobal) window.GAERUAdmin.showGlobal('Không thể hủy đề xuất: ' + (e?.message || 'Lỗi kết nối'), true);
          cancelBtn.disabled = false;
          if (confirmBtn) confirmBtn.disabled = false;
        }
      });
    }

    parentBubble.appendChild(cardEl);
  }

  function scrollMessagesBottom() {
    const el = document.getElementById('copilot-messages');
    if (el) el.scrollTop = el.scrollHeight;
  }

  function escapeHtml(str) {
    if (str == null) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, '&quot;');
  }

  document.addEventListener('click', (e) => {
    const sidebar = document.querySelector('.copilot-container .copilot-sidebar');
    const toggleBtn = document.getElementById('btn-mobile-copilot-threads');
    if (!sidebar) return;
    if (e.target.closest('#btn-mobile-copilot-threads')) {
      const open = sidebar.classList.toggle('is-mobile-open');
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      return;
    }
    if (e.target.closest('#btn-close-copilot-threads') || (sidebar.classList.contains('is-mobile-open') && (e.target.closest('.copilot-thread-item') || e.target.closest('#btn-new-copilot-thread')))) {
      sidebar.classList.remove('is-mobile-open');
      if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
    }
  });

  // Trình render Markdown cơ bản an toàn (Bảng, Đậm, Nghiêng, Danh sách, Tiêu đề)
  function renderMarkdown(md) {
    if (!md) return '';
    let sanitized = String(md).replace(/GAERU Copilot/gi, 'GAERU AI').replace(/Copilot/gi, 'GAERU AI');
    let html = escapeHtml(sanitized);

    // Bảng Markdown
    html = html.replace(/(?:^|\n)\|(.+)\|\n\|[-:| ]+\|\n((?:\|.+\|\n?)+)/g, (match, header, rows) => {
      const ths = header.split('|').map(s => s.trim()).filter(Boolean).map(h => `<th>${h}</th>`).join('');
      const trs = rows.trim().split('\n').map(row => {
        const tds = row.split('|').map(s => s.trim()).filter(Boolean).map(d => `<td>${d}</td>`).join('');
        return `<tr>${tds}</tr>`;
      }).join('');
      return `\n<div class="copilot-table-scroll"><table><thead><tr>${ths}</tr></thead><tbody>${trs}</tbody></table></div>\n`;
    });

    // Tiêu đề
    html = html.replace(/^### (.*$)/gim, '<h4>$1</h4>');
    html = html.replace(/^## (.*$)/gim, '<h3>$1</h3>');
    html = html.replace(/^# (.*$)/gim, '<h2>$1</h2>');

    // Chữ đậm, nghiêng, code
    html = html.replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/\*(.*?)\*/g, '<em>$1</em>');
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

    // Bullet points (hỗ trợ nhiều nhóm danh sách tách biệt, không dùng flag s)
    html = html.replace(/^\- (.*$)/gim, '<li>$1</li>');
    html = html.replace(/((?:<li>[^\n]*<\/li>\r?\n?)+)/g, (_, grp) => '<ul>' + grp.replace(/\r?\n/g, '') + '</ul>');

    // Dòng mới sạch xung quanh block tags
    html = html.replace(/\r?\n/g, '<br>');
    html = html.replace(/(?:<br>)*(<\/?(?:ul|h[234]|div)[^>]*>)(?:<br>)*/g, '$1');

    return html;
  }
})();

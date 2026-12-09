(()=>{
  const admin=window.GAERUAdmin,root=document.querySelector('#shopping-chat-view'),h=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  let page=1,selected=null,client=null,loading=false,chatFilter='open';
  const mobileFolders=window.matchMedia('(max-width: 900px)');

  function setFolderDrawer(open,{focus=false}={}){
    const nav=root.querySelector('.chat-folder-nav');
    const toggle=root.querySelector('[data-chat-folder-drawer-toggle]');
    if(!nav||!toggle)return;
    const isOpen=mobileFolders.matches&&open;
    if(focus&&!isOpen&&mobileFolders.matches)toggle.focus();
    nav.classList.toggle('is-mobile-open',isOpen);
    nav.toggleAttribute('inert',mobileFolders.matches&&!isOpen);
    toggle.setAttribute('aria-expanded',String(isOpen));
    root.querySelector('.chat-folder-backdrop')?.classList.toggle('is-active',isOpen);
    if(focus&&isOpen)nav.querySelector('[data-chat-folder-close]')?.focus();
  }

  const syncFolderViewport=()=>setFolderDrawer(false);
  if(mobileFolders.addEventListener)mobileFolders.addEventListener('change',syncFolderViewport);
  else mobileFolders.addListener?.(syncFolderViewport);
  root.addEventListener('keydown',event=>{
    if(event.key!=='Escape'||!root.querySelector('.chat-folder-nav.is-mobile-open'))return;
    event.preventDefault();
    setFolderDrawer(false,{focus:true});
  });

  const FOLDER_NAMES={
    open:'Tất cả',
    assigned:'Đã chỉ định',
    unassigned:'Chưa chỉ định',
    urgent:'Cấp bách',
    overdue:'Quá hạn',
    due_soon:'Sắp hết hạn',
    unanswered:'Chưa trả lời',
    unread:'Chưa đọc',
    starred:'Đã gắn sao',
    closed:'Đã đóng'
  };

  async function load(){
    if(loading||!admin.can('customers.read'))return;
    loading=true;
    try{
      if(!root.querySelector('[data-admin-chat-list]')){
        root.innerHTML=(admin.can('staff.write')?'<details class="chat-email-settings" data-chat-email-settings><summary>Thông báo qua email</summary><div data-chat-email-content></div></details>':'')+
          '<div class="admin-shopping-chat'+(selected?' has-selected-thread':'')+'">'+
            '<nav id="shopping-chat-folders" class="chat-folder-nav" role="navigation" aria-label="Danh mục hộp thư">'+
              '<div class="chat-folder-header">'+
                '<span class="chat-folder-title" title="Hộp thư đến">Hộp thư đến</span>'+
                '<button type="button" class="chat-folder-toggle" data-chat-folder-toggle title="Thu gọn / Mở rộng" aria-label="Thu gọn hoặc mở rộng danh mục">'+
                  '<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'+
                    '<line x1="3" y1="6" x2="15" y2="6"></line><line x1="3" y1="12" x2="15" y2="12"></line><line x1="3" y1="18" x2="15" y2="18"></line><polyline points="18 9 15 12 18 15"></polyline>'+
                  '</svg>'+
                '</button>'+
                '<button type="button" class="chat-folder-close-btn" data-chat-folder-close title="Đóng danh mục" aria-label="Đóng danh mục hộp thư">✕</button>'+
              '</div>'+
              '<div class="chat-folder-group">'+
                '<button type="button" class="chat-folder-item" data-chat-filter="unassigned" aria-pressed="false" title="Chưa chỉ định" aria-label="Chưa chỉ định">'+
                  '<span class="chat-folder-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg></span>'+
                  '<span class="chat-folder-label">Chưa chỉ định</span>'+
                '</button>'+
              '</div>'+
              '<hr class="chat-folder-divider">'+
              '<div class="chat-folder-group">'+
                '<button type="button" class="chat-folder-item is-card" data-chat-filter="assigned" aria-pressed="false" title="Đã chỉ định" aria-label="Đã chỉ định">'+
                  '<span class="chat-folder-icon chat-icon-teal" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg></span>'+
                  '<span class="chat-folder-label">Đã chỉ định</span>'+
                  '<span class="chat-folder-badge" data-chat-count="assigned">0</span>'+
                '</button>'+
                '<button type="button" class="chat-folder-item is-sub is-card is-active" data-chat-filter="open" aria-pressed="true" title="Tất cả" aria-label="Tất cả">'+
                  '<span class="chat-folder-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="22 12 16 12 14 15 10 15 8 12 2 12"/><path d="M5.45 5.11L2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z"/></svg></span>'+
                  '<span class="chat-folder-label">Tất cả</span>'+
                  '<span class="chat-folder-badge" data-chat-count="open">0</span>'+
                '</button>'+
                '<button type="button" class="chat-folder-item is-sub" data-chat-filter="urgent" aria-pressed="false" title="Cấp bách" aria-label="Cấp bách">'+
                  '<span class="chat-folder-icon" aria-hidden="true" style="color:#dc2626"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span>'+
                  '<span class="chat-folder-label">Cấp bách</span>'+
                  '<span class="chat-folder-badge" data-chat-count="urgent">0</span>'+
                '</button>'+
                '<button type="button" class="chat-folder-item is-sub" data-chat-filter="overdue" aria-pressed="false" title="Quá hạn" aria-label="Quá hạn">'+
                  '<span class="chat-folder-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="13" r="8"/><polyline points="12 9 12 13 15 15"/><line x1="5" y1="3" x2="2" y2="6"/><line x1="22" y1="6" x2="19" y2="3"/></svg></span>'+
                  '<span class="chat-folder-label">Quá hạn</span>'+
                  '<span class="chat-folder-badge" data-chat-count="overdue">0</span>'+
                '</button>'+
                '<button type="button" class="chat-folder-item is-sub" data-chat-filter="due_soon" aria-pressed="false" title="Sắp hết hạn" aria-label="Sắp hết hạn">'+
                  '<span class="chat-folder-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 22h14"/><path d="M5 2h14"/><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22"/><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2"/></svg></span>'+
                  '<span class="chat-folder-label">Sắp hết hạn</span>'+
                  '<span class="chat-folder-badge" data-chat-count="due_soon">0</span>'+
                '</button>'+
                '<button type="button" class="chat-folder-item is-sub" data-chat-filter="unanswered" aria-pressed="false" title="Chưa trả lời" aria-label="Chưa trả lời">'+
                  '<span class="chat-folder-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></span>'+
                  '<span class="chat-folder-label">Chưa trả lời</span>'+
                  '<span class="chat-folder-badge" data-chat-count="unanswered">0</span>'+
                '</button>'+
                '<button type="button" class="chat-folder-item is-sub" data-chat-filter="unread" aria-pressed="false" title="Chưa đọc" aria-label="Chưa đọc">'+
                  '<span class="chat-folder-icon" aria-hidden="true" style="color:#0060c7"><svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><circle cx="6" cy="6" r="5"/></svg></span>'+
                  '<span class="chat-folder-label">Chưa đọc</span>'+
                  '<span class="chat-folder-badge" data-chat-count="unread">0</span>'+
                '</button>'+
                '<button type="button" class="chat-folder-item is-sub" data-chat-filter="starred" aria-pressed="false" title="Đã gắn sao" aria-label="Đã gắn sao">'+
                  '<span class="chat-folder-icon" aria-hidden="true" style="color:#b45309"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg></span>'+
                  '<span class="chat-folder-label">Đã gắn sao</span>'+
                '</button>'+
              '</div>'+
              '<hr class="chat-folder-divider">'+
              '<div class="chat-folder-group">'+
                '<button type="button" class="chat-folder-item" data-chat-filter="closed" aria-pressed="false" title="Đã đóng" aria-label="Đã đóng">'+
                  '<span class="chat-folder-icon" aria-hidden="true"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>'+
                  '<span class="chat-folder-label">Đã đóng</span>'+
                  '<span class="chat-folder-badge" data-chat-count="closed" style="display:none">0</span>'+
                '</button>'+
              '</div>'+
            '</nav>'+
            '<div class="chat-folder-backdrop" data-chat-folder-backdrop></div>'+
            '<aside class="chat-threads-aside">'+
              '<div class="admin-chat-aside-header" style="display:flex;align-items:center;justify-content:space-between">'+
                '<div style="display:flex;align-items:center;gap:8px">'+
                  '<button type="button" class="chat-mobile-folder-btn" data-chat-folder-drawer-toggle title="Danh mục" aria-label="Danh mục hộp thư" aria-controls="shopping-chat-folders" aria-expanded="false">'+
                    '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="3" y1="6" x2="21" y2="6"></line><line x1="3" y1="12" x2="21" y2="12"></line><line x1="3" y1="18" x2="21" y2="18"></line></svg>'+
                  '</button>'+
                  '<h2 data-chat-active-folder-title>Tất cả</h2>'+
                '</div>'+
                '<span class="chat-live-badge" data-admin-chat-live title="Kết nối thời gian thực 0ms"><span class="chat-live-dot"></span><span data-admin-chat-live-text>Trực tuyến</span></span>'+
              '</div>'+
              '<div data-admin-chat-list></div>'+
              '<div class="pagination"><button data-chat-page="-1">Trước</button><span data-chat-page-label></span><button data-chat-page="1">Tiếp</button></div>'+
            '</aside>'+
            '<section class="chat-conversation-section">'+
              '<div class="admin-chat-mobile-header">'+
                '<button type="button" class="admin-chat-back-btn" data-chat-back>← Hộp thư</button>'+
                '<span class="admin-chat-mobile-thread-title" data-chat-mobile-title>Hội thoại</span>'+
              '</div>'+
              '<div data-admin-chat-controls></div>'+
              '<div data-admin-chat-thread>'+
                '<div class="admin-chat-empty-selection"><div class="admin-chat-empty-icon" aria-hidden="true"><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div><h3>Hộp thư hỗ trợ trực tuyến</h3><p>Chọn một hội thoại trong danh sách để đọc và phản hồi.</p></div>'+
              '</div>'+
            '</section>'+
          '</div><p role="status" data-admin-chat-status></p>';
        syncFolderViewport();
      }
      const chatWrap=root.querySelector('.admin-shopping-chat');
      if(chatWrap)chatWrap.classList.toggle('has-selected-thread',!!selected);
      root.querySelectorAll('[data-chat-filter]').forEach(btn=>{
        const active=btn.dataset.chatFilter===chatFilter;
        btn.classList.toggle('is-active',active);
        btn.setAttribute('aria-pressed',String(active));
      });
      const titleEl=root.querySelector('[data-chat-active-folder-title]');
      if(titleEl)titleEl.textContent=FOLDER_NAMES[chatFilter]||'Tất cả';

      const d=await admin.request('/api/gaeru_ceo/shopping-chat?page='+encodeURIComponent(page)+'&status='+encodeURIComponent(chatFilter));
      const counts={
        open:d.openCount||0,
        closed:d.closedCount||0,
        unassigned:d.unassignedCount||0,
        assigned:d.assignedCount||0,
        urgent:d.urgentCount||0,
        overdue:d.overdueCount||0,
        due_soon:d.dueSoonCount||0,
        unanswered:d.unansweredCount??d.urgentCount??0,
        unread:d.unreadCount??d.urgentCount??0
      };
      for(const [k,v] of Object.entries(counts)){
        const el=root.querySelector('[data-chat-count="'+k+'"]');
        if(el){
          el.textContent=v;
        }
      }
      const navBadge=document.querySelector('[data-chat-nav-badge]');
      if(navBadge){
        const unreadTotal=Number(counts.unread||0);
        navBadge.textContent=unreadTotal>99?'99+':String(unreadTotal);
        navBadge.hidden=unreadTotal<=0;
      }

      root.querySelector('[data-admin-chat-list]').innerHTML=d.threads.map(t=>'<button type="button" class="chat-thread-item" data-chat-thread="'+h(t.id)+'" aria-pressed="'+(t.id===selected)+'"><strong>'+h(t.product_name)+'</strong><span class="chat-thread-meta"><small>'+(t.status==='closed'?'Đã đóng':t.awaiting_admin?'Cần nhân viên':t.handling_mode==='ai'?'AI đang hỗ trợ':'Nhân viên hỗ trợ')+'</small><time title="'+h(new Date(t.updated_at).toLocaleString('vi-VN'))+'">'+h(new Date(t.updated_at).toLocaleTimeString('vi-VN',{hour:'2-digit',minute:'2-digit'}))+'</time></span></button>').join('')||'<p style="padding:16px 0;font-size:12px;color:var(--muted)">Không có hội thoại trong mục này.</p>';
      root.querySelector('[data-chat-page-label]').textContent='Trang '+page;
      root.querySelector('[data-chat-page="-1"]').disabled=page===1;
      root.querySelector('[data-chat-page="1"]').disabled=d.threads.length<30;
    }catch(e){
      admin.showGlobal(e.message,true);
    }finally{
      loading=false;
    }
  }

  root.addEventListener('click',async e=>{
    const backBtn=e.target.closest('[data-chat-back]'),
          filterBtn=e.target.closest('[data-chat-filter]'),
          thread=e.target.closest('[data-chat-thread]'),
          pager=e.target.closest('[data-chat-page]'),
          status=e.target.closest('[data-chat-status]'),
          folderToggle=e.target.closest('[data-chat-folder-toggle]'),
          mobileFolderToggle=e.target.closest('[data-chat-folder-drawer-toggle]'),
          folderBackdrop=e.target.closest('[data-chat-folder-backdrop]'),
          folderClose=e.target.closest('[data-chat-folder-close]');
    try{
      if(folderBackdrop||folderClose){
        setFolderDrawer(false,{focus:true});
        return;
      }
      if(folderToggle){
        const nav=root.querySelector('.chat-folder-nav');
        if(nav){
          if(window.innerWidth>=901&&window.innerWidth<=1180){
            nav.classList.toggle('is-expanded');
          }else{
            nav.classList.toggle('is-collapsed');
          }
        }
        return;
      }
      if(mobileFolderToggle){
        setFolderDrawer(mobileFolderToggle.getAttribute('aria-expanded')!=='true',{focus:true});
        return;
      }
      if(backBtn){
        selected=null;
        client?.stop();
        client=null;
        const chatWrap=root.querySelector('.admin-shopping-chat');
        if(chatWrap)chatWrap.classList.remove('has-selected-thread');
        const threadView=root.querySelector('[data-admin-chat-thread]');
        if(threadView)threadView.innerHTML='<div class="admin-chat-empty-selection"><div class="admin-chat-empty-icon" aria-hidden="true"><svg width="36" height="36" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg></div><h3>Hộp thư hỗ trợ trực tuyến</h3><p>Chọn một hội thoại trong danh sách để đọc và phản hồi.</p></div>';
        const controls=root.querySelector('[data-admin-chat-controls]');
        if(controls)controls.innerHTML='';
        await load();
        return;
      }
      if(filterBtn){
        chatFilter=filterBtn.dataset.chatFilter;
        page=1;
        setFolderDrawer(false,{focus:mobileFolders.matches});
        await load();
        return;
      }
      if(pager){
        if(loading)return;
        page=Math.max(1,page+Number(pager.dataset.chatPage));
        await load();
        return;
      }
      if(thread){
        selected=thread.dataset.chatThread;
        const chatWrap=root.querySelector('.admin-shopping-chat');
        if(chatWrap)chatWrap.classList.add('has-selected-thread');
        const mobileTitle=root.querySelector('[data-chat-mobile-title]');
        if(mobileTitle)mobileTitle.textContent=thread.querySelector('strong')?.textContent||'Hội thoại';
        client?.stop();
        client=window.GAERUChatClient.mount(root.querySelector('[data-admin-chat-thread]'),{base:'/api/gaeru_ceo/shopping-chat',request:admin.request,id:selected,admin:true});
        const controls=root.querySelector('[data-admin-chat-controls]');
        controls.innerHTML=admin.can('customers.write')?'<button data-chat-status="closed">Đóng hội thoại</button><button data-chat-status="open">Mở lại hội thoại</button>':'<p>Bạn chỉ có quyền xem hội thoại.</p>';
        if(!admin.can('customers.write'))root.querySelector('[data-chat-compose]').hidden=true;
        await load();
        return;
      }
      if(status){
        if(status.disabled)return;
        if(admin.setButtonBusy)admin.setButtonBusy(status,true,'Đang cập nhật…');else status.disabled=true;
        try{
          await client.refresh();
          if(!client.thread)throw Error('Hãy tải hội thoại trước.');
          await admin.request('/api/gaeru_ceo/shopping-chat/'+encodeURIComponent(selected)+'/status',{method:'PUT',body:JSON.stringify({status:status.dataset.chatStatus,version:client.thread.version})});
          await client.refresh();
          await load();
          const stEl=root.querySelector('[data-admin-chat-status]');
          if(stEl)stEl.textContent='';
        }finally{
          if(admin.setButtonBusy)admin.setButtonBusy(status,false);else status.disabled=false;
        }
      }
    }catch(error){
      root.querySelector('[data-admin-chat-status]').textContent=error.message;
    }
  });

  async function loadEmailSettings(){
    const target=root.querySelector('[data-chat-email-content]');
    if(!target)return;
    target.textContent='Đang tải…';
    try{
      const d=await admin.request('/api/gaeru_ceo/shopping-chat/email/preferences');
      target.innerHTML='<p>Chọn người nhận thông báo phiên mới và yêu cầu chuyển nhân viên. Chỉ dùng email đã xác thực của tài khoản có quyền xem chat. Tối đa một email/loại thông báo trong mỗi khung 5 phút.</p>'+(!d.smtpConfigured?'<p>Máy chủ chưa cấu hình SMTP; thư sẽ chờ trong hàng đợi.</p>':'')+'<form data-chat-email-form>'+d.recipients.map(r=>'<label><input type="checkbox" name="account" value="'+h(r.key)+'" '+(r.enabled?'checked ':'')+(!r.eligible?'disabled':'')+'><span>'+h(r.name)+'<small>'+h(r.email||'Chưa có email xác thực')+(!r.allowed?' · Không có quyền xem chat hoặc tài khoản đã khóa':'')+'</small></span></label>').join('')+'<button class="primary-button" type="submit" data-no-action-feedback>Lưu người nhận email</button><p role="status"></p></form><p>Hàng đợi: '+d.counts.map(c=>h(({pending:'Đang chờ',sending:'Đang gửi',sent:'SMTP đã nhận',skipped:'Đã bỏ qua',failed:'Gửi thất bại',unknown:'Cần kiểm tra kết quả'})[c.status])+': '+c.total).join(' · ')+'</p>';
    }catch(e){
      target.textContent=e.message;
    }
  }

  root.addEventListener('toggle',e=>{if(e.target.matches('[data-chat-email-settings]')&&e.target.open)loadEmailSettings();},true);
  root.addEventListener('submit',async e=>{
    if(!e.target.matches('[data-chat-email-form]'))return;
    e.preventDefault();
    const form=e.target;
    if(form.dataset.saving)return;
    const btn=form.querySelector('button[type="submit"]');
    form.dataset.saving='1';
    if(btn&&admin.setButtonBusy)admin.setButtonBusy(btn,true,'Đang lưu…');else if(btn)btn.disabled=true;
    try{
      const accounts=[...form.querySelectorAll('input:checked:not(:disabled)')].map(i=>i.value);
      const d=await admin.request('/api/gaeru_ceo/shopping-chat/email/preferences',{method:'PUT',body:JSON.stringify({accounts})});
      form.querySelector('[role=status]').textContent=d.message;
    }catch(error){
      form.querySelector('[role=status]').textContent=error.message;
    }finally{
      delete form.dataset.saving;
      if(btn&&admin.setButtonBusy)admin.setButtonBusy(btn,false);else if(btn)btn.disabled=false;
    }
  });

  window.GAERUShoppingChat={load};
  const updateAdminLiveStatus=(text)=>{const isRealtime=String(text||'').includes('SSE')||String(text||'').includes('Thời gian thực');const badge=root.querySelector('[data-admin-chat-live]');const label=root.querySelector('[data-admin-chat-live-text]');if(badge){badge.classList.toggle('is-fallback',!isRealtime);badge.title=isRealtime?'Thời gian thực (SSE 0ms)':(text||'Tự cập nhật');}if(label){label.textContent=isRealtime?'Trực tuyến':(String(text||'').includes('Mất')?'Mất mạng':'Đang kết nối');}};
  let adminChatPoll=null;
  const syncChatLiveBadge=()=>{
    if(!admin.user||root.hidden)return;
    if(typeof navigator!=='undefined'&&navigator.onLine===false){updateAdminLiveStatus('Mất kết nối mạng');return;}
    if(admin.isRealtimeConnected?.()){updateAdminLiveStatus('Thời gian thực (SSE)');return;}
    if(typeof EventSource==='function')updateAdminLiveStatus('Đang kết nối');
  };
  const syncChatStream=()=>{
    const activeStream=Boolean(admin.user&&admin.can('customers.read')&&!root.hidden);
    if(activeStream){
      const hasSharedAdminSse=typeof EventSource==='function';
      syncChatLiveBadge();
      if(!adminChatPoll){
        const pollOpts={streamUrl:'/api/gaeru_ceo/realtime-sse',delay:hasSharedAdminSse?20000:5000,active:()=>!root.hidden&&admin.can('customers.read'),run:load,status:hasSharedAdminSse?()=>{syncChatLiveBadge();}:updateAdminLiveStatus};
        if(hasSharedAdminSse)pollOpts.streamUrl=null;
        adminChatPoll=window.GAERUCareLive.poll(pollOpts);
      }else if(!hasSharedAdminSse){
        adminChatPoll.setStreamUrl('/api/gaeru_ceo/realtime-sse');
      }
    }else{
      if(adminChatPoll)adminChatPoll.setStreamUrl(null);
      if(client){client.stop();client=null;}
    }
  };
  new MutationObserver(syncChatStream).observe(root,{attributes:true,attributeFilter:['hidden']});
  syncChatStream();
  document.addEventListener('gaeru:admin-ready',syncChatStream);
  document.addEventListener('gaeru:admin-realtime-state',syncChatLiveBadge);
  document.addEventListener('gaeru:admin-logout',()=>{adminChatPoll?.stop?.();adminChatPoll=null;client?.stop?.();client=null;});
})();

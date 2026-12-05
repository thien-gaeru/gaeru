(function(root){
  const views={"internal-ai":["GAERU AI","Điều hành thông minh","Trợ lý điều hành doanh nghiệp 24/7: Phân tích doanh thu, kiểm tra tồn kho, đối soát đơn hàng và tự động hóa quy trình quản trị.","M12 2a2 2 0 0 1 2 2v1a7 7 0 0 1 6.93 6H21a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-.07A7 7 0 0 1 14 21v1a2 2 0 0 1-4 0v-1a7 7 0 0 1-6.93-4H3a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h.07A7 7 0 0 1 10 5V4a2 2 0 0 1 2-2z"],"file-library":["Thư viện tệp","Nội dung & sản phẩm","Ảnh, video và tài liệu trong kho lưu trữ của website.","M3 5h7l2 2h9v13H3z"],pages:["Quản lý trang","Nội dung & sản phẩm","Nội dung trang, trạng thái xuất bản và metadata SEO.","M3 3h16v17H3z M6 7h10 M6 11h10"],oauth:['Đăng nhập Google','Tổ chức','Thiết lập Google Client ID cho phép khách hàng đăng nhập tài khoản một chạm.','M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2 M9 7a4 4 0 1 0 8 0 4 4 0 1 0-8 0'],logistics:['Vận chuyển và thanh toán','Bán hàng','Trung tâm quản lý tập trung: Biểu phí giao hàng & COD toàn quốc, Đơn vị vận chuyển (Viettel Post, SPX) và Cổng thanh toán (COD, VietQR, MoMo).','M3 6h12v12H3z M15 10h4l2 4v4h-6 M2 18h20'],
    'shopping-chat':['Chat trực tuyến','Bán hàng','Tư vấn mua sắm và phản hồi trực tiếp cho khách.','M4 4h16v12H9l-5 4z'],
    overview:['Trang tổng quan','Không gian vận hành','Các chỉ số kinh doanh, công việc cần xử lý và điều hành quản trị hệ thống.','M3 3h6v6H3z M13 3h6v6h-6z M3 13h6v6H3z M13 13h6v6h-6z'],
    notifications:['Thông báo','Không gian vận hành','Theo dõi cảnh báo và mở đúng hồ sơ cần xử lý.','M5 15V9a6 6 0 0 1 12 0v6l2 2H3z M9 20h4'],
    security:['Cài đặt bảo mật tài khoản','Cài đặt cửa hàng','Mật khẩu, liên hệ khôi phục và xác thực hai yếu tố.','M11 2l8 3v6c0 5-8 9-8 9S3 16 3 11V5z M7 11l3 3 5-6'],
    owner:['Quản trị tối cao','Tài khoản','Trạng thái bảo vệ và quyền kiểm soát của chủ doanh nghiệp.','M11 2l8 3v6c0 5-8 9-8 9S3 16 3 11V5z M8 11h6 M11 8v6'],
    orders:['Đơn hàng','Bán hàng','Tìm kiếm, kiểm tra thanh toán và xử lý theo trạng thái đơn.','M5 3h12v17H5z M8 7h6 M8 11h6 M8 15h4'],
    care:['GAERU CARE+','Bán hàng','Tiếp nhận yêu cầu và trao đổi trực tiếp trong từng hội thoại.','M3 4h16v12H9l-6 4z M7 8h8 M7 12h5'],
    warranty:['Bảo hành sản phẩm','Bán hàng','Hồ sơ theo mã đơn; tự động cho website, đối chiếu đơn bên ngoài.','M11 2l8 3v6c0 5-8 9-8 9S3 16 3 11V5z M7 11l3 3 5-6'],
    loyalty:['GAERU XU','Bán hàng','Số dư, lịch sử tích và dùng Xu, chính sách thành viên và điều chỉnh có đối chiếu.','M12 3a9 9 0 1 0 0 18a9 9 0 1 0 0-18 M8 9h8 M8 15h8 M10 6v12'],
    customers:['Khách hàng','Bán hàng','Thông tin liên hệ, đơn hàng và các yêu cầu tài khoản.','M7 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0 M3 20v-2a8 6 0 0 1 16 0v2'],
    marketing:['Marketing','Bán hàng','Giảm giá sản phẩm, Flash Sale và voucher.','M3 7h18v12H3z M8 3l4 4 4-4 M12 7v12'],
    news:['Tin tức','Nội dung & sản phẩm','Soạn bài, kiểm tra bản nháp và quản lý nội dung xuất bản.','M3 3h16v17H3z M6 7h10 M6 11h4v5H6z M13 11h3 M13 15h3'],
    products:['Sản phẩm','Nội dung & sản phẩm','Danh mục, biến thể, giá bán và trạng thái hiển thị.','M11 2l9 5v10l-9 5-9-5V7z M2 7l9 5 9-5 M11 12v10'],
    inventory:['Tồn kho & điều chuyển','Kho & mua hàng','Theo dõi tồn thực tế và lịch sử nghiệp vụ kho.','M3 5h16v15H3z M3 10h16 M8 5V2 M14 5V2 M7 14h8'],
    barcode:['Quét mã vạch (Barcode)','Kho & mua hàng','Tra cứu, nhập/xuất kho, kiểm kê và kiểm tra đóng gói bằng máy quét mã vạch.','M3 4h2v16H3z M7 4h1v16H7z M10 4h3v16h-3z M15 4h1v16h-1z M18 4h3v16h-3z'],
    warehouses:['Kho hàng','Kho & mua hàng','Danh sách kho và thông tin phục vụ nhập, xuất, điều chuyển.','M2 9l9-7 9 7v12H2z M7 21V11h8v10'],
    suppliers:['Nhà cung cấp','Kho & mua hàng','Thông tin đối tác và liên kết đến nghiệp vụ mua hàng.','M3 21V6h9v15 M12 10h7v11 M6 10h3 M6 14h3 M15 14h1'],
    purchases:['Đơn mua & nhập hàng','Kho & mua hàng','Đối chiếu đơn mua, duyệt và ghi nhận từng lần nhập.','M5 3h12v17H5z M8 7h6 M8 11h6 M8 15h4'],
    finance:['Công nợ & thanh toán','Tài chính','Theo dõi số dư và ghi nhận thu, chi có chứng từ.','M2 5h18v14H2z M2 9h18 M6 15h4'],
    payroll:['Tính lương','Tài chính','Kiểm tra chứng từ lương trước khi duyệt và ghi nhận chi.','M4 3h14v18H4z M7 7h8 M7 11h2 M13 11h2 M7 15h2 M13 15h2'],
    tax:['Đối chiếu thuế','Tài chính','Đối chiếu số liệu theo kỳ và giữ lịch sử chứng từ.','M5 3h12v17H5z M8 7h6 M8 11h6 M8 15h4'],
    invoice:['Hóa đơn điện tử','Tài chính','Chuẩn bị dữ liệu hóa đơn và theo dõi trạng thái chứng từ.','M5 2h12v20l-3-2-3 2-3-2-3 2z M8 7h6 M8 11h6'],
    marketplace:['Quản lý Sàn TMĐT','Tài chính','Kết nối sàn TMĐT, đối soát theo kênh và quản lý lợi nhuận.','M3 20V8 M9 20V3 M15 20v-9 M21 20H1'],
    reports:['Báo cáo kinh doanh','Tài chính','Đọc số liệu theo kỳ và nhận diện phần dữ liệu còn thiếu.','M3 20V8 M9 20V3 M15 20v-9 M21 20H1'],
    staff:['Nhân viên & quyền','Tổ chức','Tài khoản nhân viên, vai trò và trạng thái truy cập.','M7 7a4 4 0 1 0 8 0a4 4 0 1 0-8 0 M3 20v-2a8 6 0 0 1 16 0v2'],
    departments:['Phòng ban','Tổ chức','Sắp xếp nhóm làm việc và thông tin tổ chức.','M8 2h6v5H8z M3 16h6v5H3z M15 16h6v5h-6z M11 7v5 M6 16v-4h12v4'],
    audit:['Nhật ký hoạt động','Tổ chức','Tra cứu lịch sử nghiệp vụ theo quyền được cấp.','M11 2a9 9 0 1 0 9 9 M11 5v6l4 3 M15 2h5v5'],
    settings:['Cài đặt cửa hàng','Vận hành','Cấu hình hệ thống, kho hàng, tiếp thị và bảo mật quản trị viên.','M3 6h16 M3 16h16 M7 3v6 M15 13v6']
  };
  const roles={owner:'Chủ doanh nghiệp',admin:'Quản trị viên',manager:'Quản lý',sales:'Kinh doanh',warehouse:'Nhân viên kho',accountant:'Kế toán',viewer:'Chỉ xem'};
  const staticImages=new Set(['assets/brand/gaeru-logo.png',...['g1-ultra','k9','m3','p01','m3-home-cutout'].map(name=>'assets/products/'+name+'.png'),...[1,2,3,4,6,7,8,9,10,11,12].map(number=>'assets/products/m3-description/'+number+'.png')]);
  const catalogImage=/^\/api\/(?:gaeru_ceo\/)?catalog-images\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
  // Display only: keep DTOs, input values and administrator save payloads canonical.
  function imageUrl(value){
    if(typeof value!=='string')return value;
    if(/^(?:https?:)?\/\//i.test(value))try{const u=new URL(value,'https://gaeru.com');if(/^(?:www\.)?gaeru\.com$/i.test(u.hostname))value=u.pathname+u.search+u.hash;}catch{}
    const suffixAt=value.search(/[?#]/),pathname=suffixAt<0?value:value.slice(0,suffixAt),suffix=suffixAt<0?'':value.slice(suffixAt);
    if(catalogImage.test(pathname)){
      const hashAt=suffix.indexOf('#'),fragment=hashAt<0?'':suffix.slice(hashAt),query=hashAt<0?suffix:suffix.slice(0,hashAt);
      const parameters=new URLSearchParams(query.startsWith('?')?query.slice(1):'');parameters.set('v','webp-20261025');
      return pathname.replace('/api/catalog-images/','/api/gaeru_ceo/catalog-images/')+'?'+parameters.toString()+fragment;
    }
    const relative=pathname.startsWith('/')?pathname.slice(1):pathname;
    return staticImages.has(relative)?pathname.replace(/\.png$/,'.webp')+suffix:value;
  }
  const api={views,imageUrl,roleName:value=>roles[value]||value,title:view=>views[view]?.[0]||(view==='shipping'||view==='payments'?views.logistics[0]:undefined),description:view=>views[view]?.[2]||(view==='shipping'||view==='payments'?views.logistics[2]:undefined)};
  if(typeof module!=='undefined')module.exports=api;
  if(!root.document)return;
  root.GAERUAdminUI=api;
  const document=root.document,nav=document.querySelector('#admin-navigation');
  if(!nav)return;
  // Tables rendered by lazy views need a keyboard entry point when clipped.
  let scrollFocusFrame = 0;
  function syncScrollableTables() {
    scrollFocusFrame = 0;
    for (const node of document.querySelectorAll('.enterprise-table-wrap,.variant-table-wrap')) {
      const needsFocus = node.clientWidth > 0 && node.scrollWidth > node.clientWidth + 1;
      if (needsFocus && !node.hasAttribute('tabindex')) {
        node.tabIndex = 0;
        node.dataset.scrollFocusManaged = 'true';
      } else if (!needsFocus && node.dataset.scrollFocusManaged === 'true') {
        node.removeAttribute('tabindex');
        delete node.dataset.scrollFocusManaged;
      }
      if (needsFocus && !node.hasAttribute('aria-label') && !node.hasAttribute('aria-labelledby')) {
        node.setAttribute('role', 'region');
        node.setAttribute('aria-label', node.querySelector('caption')?.textContent.trim() || 'Bảng dữ liệu cuộn ngang');
      }
    }
  }
  function scheduleScrollFocus() {
    if (!scrollFocusFrame) scrollFocusFrame = requestAnimationFrame(syncScrollableTables);
  }
  document.addEventListener('DOMContentLoaded', () => {
    new MutationObserver(scheduleScrollFocus).observe(document.body, {childList:true,subtree:true});
    scheduleScrollFocus();
  });
  document.addEventListener('gaeru:view-changed', scheduleScrollFocus);
  root.addEventListener('resize', scheduleScrollFocus);

  for(const button of nav.querySelectorAll('[data-view]')){
    const info=views[button.dataset.view];if(!info)continue;
    const icon=document.createElementNS('http://www.w3.org/2000/svg','svg');
    for(const [key,value]of Object.entries({viewBox:'0 0 24 24',fill:'none',stroke:'currentColor','stroke-width':'1.5','stroke-linecap':'round','stroke-linejoin':'round','aria-hidden':'true'}))icon.setAttribute(key,value);
    const path=document.createElementNS('http://www.w3.org/2000/svg','path');path.setAttribute('d',info[3]);icon.append(path);
    const label=document.createElement('span');label.className='admin-nav-label';
    while(button.firstChild)label.append(button.firstChild);button.append(icon,label);
  }
  // Collapsible Navigation Groups with state persistence & active item tracking
  const NAV_STORAGE_KEY = 'gaeru_admin_nav_collapsed';
  let navState = {};
  try { navState = JSON.parse(root.localStorage?.getItem(NAV_STORAGE_KEY) || '{}'); } catch {}

  function setGroupCollapsed(group, collapsed, persist = true) {
    const id = group.dataset.navGroup;
    const toggle = group.querySelector('.nav-group-toggle');
    const dot = group.querySelector('.nav-group-dot');

    group.setAttribute('data-collapsed', collapsed ? 'true' : 'false');
    if (toggle) toggle.setAttribute('aria-expanded', collapsed ? 'false' : 'true');

    if (collapsed) {
      const hasActive = Boolean(group.querySelector('[data-view].is-active'));
      if (dot) dot.hidden = !hasActive;
    } else {
      if (dot) dot.hidden = true;
    }

    if (id && persist) {
      navState[id] = collapsed;
      try { root.localStorage?.setItem(NAV_STORAGE_KEY, JSON.stringify(navState)); } catch {}
    }
  }

  // Hub groupings: collapse secondary sibling views into 1-click sub-tabs inside each parent hub
  const HUBS = [
    { parent: 'customers', tabs: [['customers', 'Khách hàng'], ['loyalty', 'GAERU XU']] },
    { parent: 'inventory', tabs: [['inventory', 'Tồn kho & điều chuyển'], ['warehouses', 'Kho hàng']] },
    { parent: 'purchases', tabs: [['purchases', 'Đơn mua & nhập hàng'], ['suppliers', 'Nhà cung cấp']] },
    { parent: 'invoice', tabs: [['invoice', 'Hóa đơn điện tử'], ['tax', 'Đối chiếu thuế']] },
    { parent: 'news', tabs: [['news', 'Tin tức'], ['pages', 'Quản lý trang'], ['file-library', 'Thư viện tệp']] },
    { parent: 'staff', tabs: [['staff', 'Nhân viên & quyền'], ['departments', 'Phòng ban'], ['audit', 'Nhật ký hoạt động']] },
    { parent: 'settings', tabs: [['settings', 'Cài đặt cửa hàng'], ['security', 'Bảo mật tài khoản (2FA)'], ['oauth', 'Đăng nhập Google']] }
  ];

  // Initialize group states: 'sales' and 'care' start expanded for daily operations; others collapsed by default
  nav.querySelectorAll('.nav-group[data-nav-group]').forEach(group => {
    const id = group.dataset.navGroup;
    const isCollapsed = id in navState ? Boolean(navState[id]) : !['sales', 'care'].includes(id);
    setGroupCollapsed(group, isCollapsed, false);
  });

  // Toggle group on click
  nav.addEventListener('click', event => {
    const toggle = event.target.closest('.nav-group-toggle');
    if (!toggle) return;
    const group = toggle.closest('.nav-group');
    if (!group) return;
    const isCurrentlyCollapsed = group.getAttribute('data-collapsed') === 'true';
    setGroupCollapsed(group, !isCurrentlyCollapsed, true);
  });

  function syncHubOrphans() {
    for (const btn of nav.querySelectorAll('.nav-item[data-hub-child], [data-view][data-hub-child]')) {
      const parentView = btn.dataset.hubChild;
      const parentBtn = parentView ? nav.querySelector('[data-view="' + parentView + '"]') : null;
      btn.classList.toggle('is-hub-orphan', Boolean(!parentBtn || parentBtn.hidden));
    }
  }

  function syncHubTabs() {
    syncHubOrphans();
    const hubBar = document.querySelector('#admin-hub-tabs');
    const activeItem = nav.querySelector('[data-view].is-active');
    const activeView = activeItem?.dataset.view || '';
    nav.querySelectorAll('[data-view].is-hub-parent-active').forEach(el => el.classList.remove('is-hub-parent-active'));
    const hub = HUBS.find(h => h.tabs.some(([v]) => v === activeView));
    if (hub && activeView !== hub.parent) {
      nav.querySelector('[data-view="' + hub.parent + '"]')?.classList.add('is-hub-parent-active');
    }
    if (!hubBar) return;
    if (!hub) {
      hubBar.hidden = true;
      hubBar.innerHTML = '';
      return;
    }
    const visibleTabs = hub.tabs.filter(([v]) => {
      const btn = nav.querySelector('[data-view="' + v + '"]');
      return btn && !btn.hidden;
    });
    if (visibleTabs.length <= 1) {
      hubBar.hidden = true;
      hubBar.innerHTML = '';
      return;
    }
    hubBar.hidden = false;
    hubBar.innerHTML = visibleTabs.map(([v, label]) =>
      '<button type="button" class="admin-hub-tab" data-hub-view="' + v + '" aria-pressed="' + String(v === activeView) + '">' + label + '</button>'
    ).join('');
  }

  document.querySelector('#admin-hub-tabs')?.addEventListener('click', event => {
    const tab = event.target.closest('[data-hub-view]');
    if (!tab) return;
    root.GAERUAdmin?.activateView?.(tab.dataset.hubView);
  });

  // Sync active group to automatically expand when user navigates to an item in that group
  function syncActiveGroup() {
    syncHubOrphans();
    const activeItem = nav.querySelector('[data-view].is-active');
    syncHubTabs();
    if (!activeItem) return;
    const activeGroup = activeItem.closest('.nav-group[data-nav-group]');
    if (activeGroup) {
      setGroupCollapsed(activeGroup, false, true);
    }
    nav.querySelectorAll('.nav-group[data-nav-group]').forEach(group => {
      const isCollapsed = group.getAttribute('data-collapsed') === 'true';
      const dot = group.querySelector('.nav-group-dot');
      if (dot) {
        dot.hidden = !(isCollapsed && group.querySelector('[data-view].is-active'));
      }
    });
  }

  window.addEventListener('hashchange', () => queueMicrotask(syncActiveGroup));
  nav.addEventListener('click', event => {
    if (event.target.closest('[data-view]')) queueMicrotask(syncActiveGroup);
  });
  document.addEventListener('gaeru:admin-ready', () => queueMicrotask(syncActiveGroup));
  document.addEventListener('gaeru:view-changed', () => queueMicrotask(syncActiveGroup));
  setTimeout(syncActiveGroup, 100);

  const search=document.createElement('label');search.className='admin-nav-search';
  search.innerHTML='<span>Tìm mục quản trị</span><input type="search" placeholder="Tìm mục…" autocomplete="off" aria-controls="admin-navigation"><small>⌘ / Ctrl K</small>';
  nav.before(search);const input=search.querySelector('input');
  function filter(){
    syncHubOrphans();
    const q=input.value.normalize('NFD').replace(/\p{Diacritic}/gu,'').replace(/đ/g,'d').toLowerCase().trim();
    nav.toggleAttribute('data-searching',Boolean(q));
    for(const button of nav.querySelectorAll('[data-view]')){
      const hay=button.textContent.normalize('NFD').replace(/\p{Diacritic}/gu,'').replace(/đ/g,'d').toLowerCase();
      button.toggleAttribute('data-search-hidden',Boolean(q&&!hay.includes(q)));
    }
    for(const group of nav.querySelectorAll('.nav-group')){
      const hasVisible = [...group.querySelectorAll('[data-view]')].some(b=>!b.hidden&&!b.hasAttribute('data-search-hidden')&&(q||!b.hasAttribute('data-hub-child')||b.classList.contains('is-hub-orphan')));
      group.toggleAttribute('data-search-empty',!hasVisible);
      if (q && hasVisible && group.hasAttribute('data-nav-group')) {
        setGroupCollapsed(group, false, false);
      } else if (!q && group.hasAttribute('data-nav-group')) {
        const id = group.dataset.navGroup;
        const savedCollapsed = id in navState ? Boolean(navState[id]) : !['sales', 'care'].includes(id);
        setGroupCollapsed(group, savedCollapsed, false);
      }
    }
    if (!q) syncActiveGroup();
  }
  input.addEventListener('input',filter);document.addEventListener('gaeru:admin-ready',()=>queueMicrotask(filter));
  document.addEventListener('keydown',event=>{if((event.ctrlKey||event.metaKey)&&event.key.toLowerCase()==='k'){if(document.querySelector('#admin-app').hidden)return;event.preventDefault();document.querySelector('.sidebar').classList.add('navigation-open');document.querySelector('.sidebar-toggle').setAttribute('aria-expanded','true');input.focus();}if(event.key==='Escape'&&document.activeElement===input){input.value='';filter();}});
    function closeMobileNavigation() {
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar || !sidebar.classList.contains('navigation-open')) return;
    sidebar.classList.remove('navigation-open');
    document.querySelector('.sidebar-toggle')?.setAttribute('aria-expanded', 'false');
  }

  // Tap outside mobile sidebar to dismiss navigation
  document.addEventListener('click', event => {
    const sidebar = document.querySelector('.sidebar');
    if (!sidebar || !sidebar.classList.contains('navigation-open')) return;
    if (!sidebar.contains(event.target)) {
      closeMobileNavigation();
    }
  });

  // Tap any menu item closes mobile navigation
  nav.addEventListener('click', event => {
    if (event.target.closest('[data-view]')) {
      closeMobileNavigation();
    }
  });

  // Escape key closes mobile navigation
  document.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      closeMobileNavigation();
    }
  });

  let heartbeatAt=Date.now(),running=false;
  function activity(event){if(!event.isTrusted||!root.GAERUAdmin?.user||running||Date.now()-heartbeatAt<60000)return;running=true;heartbeatAt=Date.now();root.GAERUAdmin.request('/api/auth/activity',{method:'POST',gaeruBackground:true}).catch(()=>{}).finally(()=>running=false);}
  document.addEventListener('keydown',activity);document.addEventListener('click',activity);
  root.addEventListener('pageshow',event=>{if(event.persisted)root.location.reload();});
})(typeof window==='undefined'?globalThis:window);

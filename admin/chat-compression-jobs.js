(()=>{'use strict';
 const root=document.querySelector('#shopping-chat-view');if(!root)return;
 const box=document.createElement('details');box.className='configuration-panel';box.innerHTML='<summary>Tác vụ tối ưu tệp hội thoại</summary><div><p>Tệp gốc được giữ theo thời hạn lưu hội thoại. Tác vụ gián đoạn tự tiếp tục tối đa 3 lần trong 30 ngày đầu sau khi tải lên.</p><label>Trạng thái<select data-jobs-state><option value="all">Tất cả</option><option value="pending">Đang chờ</option><option value="processing">Đang tối ưu</option><option value="failed">Cần xử lý</option><option value="compressed">Đã nén</option><option value="optimal">Đã tối ưu</option></select></label><button class="secondary-button" data-jobs-refresh type="button">Tải lại</button><p data-jobs-status data-passive-status role="status"></p><div data-jobs-list></div><button class="secondary-button" data-jobs-more type="button">Trang tiếp</button></div>';root.append(box);
 const escape=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));let page=1,busy=false,requestId=0;
 // The inbox builds its view lazily and replaces root.innerHTML on first open.
 // Reattach this independent panel after that render without duplicating it.
 new MutationObserver(()=>{if(!root.contains(box))root.append(box);}).observe(root,{childList:true});
 const syncJobsBox=()=>{requestId++;busy=false;page=1;box.querySelector('[data-jobs-list]').replaceChildren();box.querySelector('[data-jobs-status]').textContent='';box.hidden=!window.GAERUAdmin?.can('customers.read');};
 if(window.GAERUAdmin?.user)syncJobsBox();
 document.addEventListener('gaeru:admin-ready',syncJobsBox);
 async function load(){const id=++requestId,currentPage=page;busy=true;const status=box.querySelector('[data-jobs-status]');try{
  const admin=window.GAERUAdmin,result=await admin.request('/api/gaeru_ceo/shopping-chat/compression-jobs?state='+box.querySelector('select').value+'&page='+currentPage);
  if(id!==requestId)return;
  const names={pending:'Đang chờ',processing:'Đang tối ưu',failed:'Cần xử lý',compressed:'Đã nén',optimal:'Đã tối ưu'};
  box.querySelector('[data-jobs-list]').innerHTML=result.jobs.map(j=>'<article style="padding:12px 0;border-bottom:1px solid #ddd;overflow-wrap:anywhere"><strong>'+escape(j.name)+'</strong><p>'+escape(names[j.state]||j.state)+' · Lần thử '+j.attempts+(j.errorCode?' · '+escape(j.errorCode):'')+'</p>'+((new Date(j.createdAt).getTime()>Date.now()-30*86400000)&&(j.state==='failed'||(j.state==='processing'&&(!j.leaseUntil||new Date(j.leaseUntil)<=new Date())))&&admin.can('customers.write')?'<button class="secondary-button" type="button" data-job-retry="'+escape(j.id)+'">Thử lại</button>':'')+'</article>').join('')||'<p>Chưa có tác vụ phù hợp.</p>';
  status.textContent='Trang '+currentPage+' · '+result.counts.map(c=>(names[c.state]||c.state)+': '+c.count).join(' · ');box.querySelector('[data-jobs-more]').hidden=result.jobs.length<25;
 }catch(e){if(id===requestId)status.textContent=e.message;}finally{if(id===requestId)busy=false;}}
 box.addEventListener('toggle',()=>{if(box.open)load();});box.querySelector('select').onchange=()=>{page=1;load();};
 box.addEventListener('click',async e=>{const retry=e.target.closest('[data-job-retry]');if(retry&&!retry.disabled){retry.disabled=true;try{await window.GAERUAdmin.request('/api/gaeru_ceo/shopping-chat/compression-jobs/'+retry.dataset.jobRetry+'/retry',{method:'POST'});await load();}catch(err){box.querySelector('[data-jobs-status]').textContent=err.message;}finally{if(retry.isConnected)retry.disabled=false;}}if(e.target.closest('[data-jobs-refresh]')&&!busy)load();if(e.target.closest('[data-jobs-more]')&&!busy){page++;load();}});
})();

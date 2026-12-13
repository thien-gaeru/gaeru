const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
function fixture(reduced=false){const handlers={},body={value:'Xin chào',addEventListener:(n,f)=>handlers[n]=f},send={disabled:false},form={elements:{body},querySelector:()=>send,requestSubmit(button){assert.equal(button,send);this.submits=(this.submits||0)+1;}},messages={scrollHeight:1000,scrollTop:500,clientHeight:300,scrollTo(v){this.lastScroll=v;}},root={querySelector:s=>s==='[data-chat-messages]'?messages:s==='form'?form:{}};const source=fs.readFileSync(require.resolve('../shopping-chat-client.js'),'utf8');const window={matchMedia:()=>({matches:reduced})};vm.runInNewContext(source.slice(0,source.indexOf('    function media('))+"return {scrollToLatest,nearBottom};}};})();",{window});const controls=window.GAERUChatClient.mount(root,{base:'/test',request:async()=>{}});const key=(extra={})=>{let e={key:'Enter',preventDefault(){this.prevented=true;},...extra};handlers.keydown(e);return e;};return {body,send,form,messages,handlers,key,controls};}
test('Enter submits once through the form; Shift/modified Enter retain editing',()=>{const f=fixture();assert.equal(f.key().prevented,true);assert.equal(f.form.submits,1);for(const flag of ['shiftKey','ctrlKey','altKey','metaKey'])assert.equal(f.key({[flag]:true}).prevented,undefined);assert.equal(f.form.submits,1);});
test('IME Enter, blank input and disabled send do not submit',()=>{const f=fixture();f.key({isComposing:true});f.key({keyCode:229});f.handlers.compositionstart();f.key();f.handlers.compositionend();assert.equal(f.form.submits,undefined);f.body.value='  ';f.key();assert.equal(f.form.submits,undefined);f.body.value='Ready';f.send.disabled=true;f.key();assert.equal(f.form.submits,undefined);});
test('Latest-message scrolling respects reduced motion and near-bottom threshold',()=>{const f=fixture();assert.equal(f.controls.nearBottom(),false);f.messages.scrollTop=650;assert.equal(f.controls.nearBottom(),true);f.controls.scrollToLatest(true);assert.equal(f.messages.lastScroll.behavior,'smooth');const r=fixture(true);r.controls.scrollToLatest(true);assert.equal(r.messages.lastScroll.behavior,'instant');});

test('AI renders the approved USB guide anchor as a clickable inline link', () => {
  const source = fs.readFileSync(require.resolve('../shopping-chat-client.js'), 'utf8');
  const formatBody = vm.runInNewContext(source.slice(0, source.indexOf('  const ICONS')) + 'return formatMessageBody;})();');
  const guide = '[Xem hướng dẫn USB](/huong-dan#android-usb)';
  assert.match(formatBody(guide, 'ai'), /<a[^>]+href="\/huong-dan#android-usb"/);
  assert.match(formatBody('[K9](/huong-dan/gaeru-k9)', 'ai'), /<a[^>]+href="\/huong-dan\/gaeru-k9"/);
  assert.equal(formatBody('[Liên kết](/huong-dan#other)', 'ai'), '[Liên kết](/huong-dan#other)');
  assert.equal(formatBody(guide, 'customer'), guide);
});

test('AI-LEGAL-LINK-01: AI renders approved MOIT, /phap-ly, and policy links while rejecting unapproved URLs and non-AI senders', () => {
  const source = fs.readFileSync(require.resolve('../shopping-chat-client.js'), 'utf8');
  const formatBody = vm.runInNewContext(source.slice(0, source.indexOf('  const ICONS')) + 'return formatMessageBody;})();');
  const moitUrl = 'https://online.gov.vn/nen-tang/17dfccdb-79ea-48cb-8590-4568eb2a4492';

  // L01 + L02 + L03: both legal links in Vietnamese sentence with & escaping
  const legalReply = `Xác nhận tại [online.gov.vn](${moitUrl}) · Xem [Quy chế & Pháp lý](/phap-ly) và [chính sách đổi, trả 7 ngày](/chinh-sach/giao-hang-doi-tra#doi-tra).`;
  const html = formatBody(legalReply, 'ai');
  assert.match(html, new RegExp(`<a class="chat-inline-link" href="${moitUrl.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}" target="_blank" rel="noopener noreferrer" data-no-action-feedback>online\\.gov\\.vn<\\/a>`));
  assert.match(html, /<a class="chat-inline-link" href="\/phap-ly" data-no-action-feedback>Quy chế &amp; Pháp lý<\/a>/);
  assert.match(html, /<a class="chat-inline-link" href="\/chinh-sach\/giao-hang-doi-tra#doi-tra" data-no-action-feedback>chính sách đổi, trả 7 ngày<\/a>/);
  assert.ok(!html.includes('](/phap-ly)') && !html.includes('](https://online.gov.vn/'), 'No raw Markdown link syntax may leak');

  // L04: capture groups for checkout/product cards remain intact
  const buyCard = formatBody('👉 [Mua ngay GAERU K9](/thanh-toan?variant=v123)', 'ai');
  assert.match(buyCard, /data-chat-buy-variant="v123"/);
  assert.match(buyCard, /data-chat-add-variant="v123"/);
  const prodCard = formatBody('👉 [Xem GAERU K9](/san-pham/gaeru-k9)', 'ai');
  assert.match(prodCard, /class="chat-buy-card is-browse"/);

  // L05: unapproved external URLs, lookalikes, extra query/fragment on MOIT URL, protocol-relative, javascript/data rejected
  for (const bad of [
    `[Fake](${moitUrl}?next=evil)`,
    `[Fake](${moitUrl}#frag)`,
    '[Other](https://online.gov.vn/nen-tang/00000000-0000-0000-0000-000000000000)',
    '[Spoof](https://online.gov.vn.evil.test/nen-tang/17dfccdb-79ea-48cb-8590-4568eb2a4492)',
    '[Example](https://example.test/phap-ly)',
    '[Proto](//online.gov.vn/nen-tang/17dfccdb-79ea-48cb-8590-4568eb2a4492)',
    '[XSS](javascript:alert(1))',
    '[UnknownPolicy](/chinh-sach/khong-ton-tai)'
  ]) {
    assert.ok(!/<a\b/i.test(formatBody(bad, 'ai')), `Must reject unapproved link: ${bad}`);
  }

  // L06: HTML escaping in labels & non-AI senders never render anchors
  const xssLabel = formatBody('[<img src=x onerror=alert(1)>](/phap-ly)', 'ai');
  assert.ok(xssLabel.includes('&lt;img src=x onerror=alert(1)&gt;') && !xssLabel.includes('<img'));
  assert.ok(!/<a\b/i.test(formatBody(`[online.gov.vn](${moitUrl})`, 'customer')));
  assert.ok(!/<a\b/i.test(formatBody('[Pháp lý](/phap-ly)', 'admin')));
});

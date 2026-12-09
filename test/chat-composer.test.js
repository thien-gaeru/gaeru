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

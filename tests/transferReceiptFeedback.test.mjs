import test from 'node:test';
import assert from 'node:assert/strict';
import {playTransferReceiptCelebration} from '../src/ui/settlementCompletionPresentation.mjs';

function fixture({system=false,preference=false,hidden=false,modal=false,complete=false}={}){
 const layers=[],timers=new Map(),listeners=new Map(),frames=new Map();let next=0;
 let targetTop=300;
 const target={getBoundingClientRect:()=>({left:110,top:targetTop,bottom:targetTop+48,width:120,height:48})};
 const doc={hidden,documentElement:{classList:{contains:()=>preference}},defaultView:{innerWidth:393,innerHeight:852,matchMedia:()=>({matches:system}),setTimeout:fn=>{timers.set(++next,fn);return next},clearTimeout:id=>timers.delete(id),requestAnimationFrame:fn=>{frames.set(++next,fn);return next},cancelAnimationFrame:id=>frames.delete(id)},
  createElement:()=>({className:'',innerHTML:'',attrs:{},style:{values:{},setProperty(k,v){this.values[k]=v}},setAttribute(k,v){this.attrs[k]=v},remove(){const i=layers.indexOf(this);if(i>=0)layers.splice(i,1)}}),
  body:{append:layer=>layers.push(layer)},addEventListener:(type,fn)=>listeners.set(type,fn),removeEventListener:(type,fn)=>{if(listeners.get(type)===fn)listeners.delete(type)}};
 const wrapper={getBoundingClientRect:()=>({left:110,top:300,bottom:480,width:120,height:180})};
 const row={dataset:{transferId:'paid-1'},querySelector:selector=>selector.endsWith(' button')?target:wrapper};
 const root={ownerDocument:doc,querySelector:selector=>selector.startsWith('.settlement-celebration-dialog')?(complete?target:null):(modal?{}:null),querySelectorAll:()=>[row]};
 return {root,layers,timers,listeners,frames,moveTarget:top=>{targetTop=top},frame:()=>{const pending=[...frames.values()];frames.clear();for(const fn of pending)fn()}};
}
test('receipt feedback is decorative, bounded and positioned at the confirmed row',()=>{
 const h=fixture(),layer=playTransferReceiptCelebration(h.root,'paid-1');
 assert.equal(h.layers.length,1);assert.equal(layer.attrs['aria-hidden'],'true');assert.equal(layer.style.values['--receipt-x'],'170px');assert.equal(layer.style.values['--receipt-y'],'324px');
 assert.equal((layer.innerHTML.match(/class="payment-receipt-spark"/g)||[]).length,12);assert(!/role=|<button|tabindex|aria-live/.test(layer.innerHTML));
 [...h.timers.values()][0]();assert.equal(h.layers.length,0);assert.equal(h.listeners.size,0);assert.equal(h.timers.size,0);
});
for(const options of [{system:true},{preference:true},{hidden:true},{modal:true}])test(`receipt feedback respects reduced motion, visibility and foreground context ${JSON.stringify(options)}`,()=>{const h=fixture(options);assert.equal(playTransferReceiptCelebration(h.root,'paid-1'),null);assert.equal(h.layers.length,0);assert.equal(h.timers.size,0)});
test('a new receipt replaces the previous burst without accumulating timers or listeners',()=>{const h=fixture();playTransferReceiptCelebration(h.root,'paid-1');playTransferReceiptCelebration(h.root,'paid-1');assert.equal(h.layers.length,1);assert.equal(h.timers.size,1);assert.equal(h.listeners.size,1);h.listeners.get('settle-friends:screen-rendered')();assert.equal(h.layers.length,0);assert.equal(h.timers.size,0)});
test('the final receipt decorates the existing completion mark without adding another check',()=>{const h=fixture({complete:true});assert.match(playTransferReceiptCelebration(h.root,'paid-1').className,/is-completion/)});

test('receipt follows its confirmed control while render scroll or dialog motion settles, then cancels the frame',()=>{
 for(const complete of [false,true]){
  const h=fixture({complete}),layer=playTransferReceiptCelebration(h.root,'paid-1');
  h.moveTarget(225);h.frame();assert.equal(layer.style.values['--receipt-y'],'249px');
  assert.equal(h.frames.size,1);h.listeners.get('settle-friends:screen-rendered')();
  assert.equal(h.frames.size,0);assert.equal(h.layers.length,0);assert.equal(h.timers.size,0);
 }
});

test('receipt holds the edge nearest the confirmed row while WebKit restores scroll', () => {
  const h = fixture();
  h.moveTarget(2186);
  const layer = playTransferReceiptCelebration(h.root, 'paid-1');
  const at = y => {
    assert.equal(layer.style.values['--receipt-x'], '170px');
    assert.equal(layer.style.values['--receipt-y'], y + 'px');
  };
  at(772);
  h.moveTarget(-200);
  h.frame();
  at(48);
  h.moveTarget(180);
  h.frame();
  at(204);
  h.listeners.get('settle-friends:screen-rendered')();
  assert.equal(h.frames.size, 0);
});

test('a missing receipt row does not place a stray check over the middle of the screen', () => {
  const h = fixture();
  assert.equal(playTransferReceiptCelebration(h.root, 'absent'), null);
  assert.equal(h.layers.length, 0);
  assert.equal(h.frames.size, 0);
  assert.equal(h.timers.size, 0);
});

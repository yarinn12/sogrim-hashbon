import {test,expect} from '@playwright/test';
import {personalPinsCloud} from './helpers/personalPinsCloud.mjs';
import {closedSummarySeed,eventId} from './helpers/closedSummaryFixture.mjs';
test.use({serviceWorkers:'block'});
for(const text of [{root:16,suffix:''},{root:32,suffix:' enlarged root32'}])for(const mode of ['motion','system-reduced','app-reduced'])test(`acknowledged receipt feedback ${mode}${text.suffix}`,async({page,baseURL},info)=>{
 await page.emulateMedia({reducedMotion:mode==='system-reduced'?'reduce':'no-preference'});
 expect(await page.evaluate(()=>matchMedia('(prefers-reduced-motion: reduce)').matches)).toBe(mode==='system-reduced');
 if(text.root>16){await page.setViewportSize({width:320,height:852});await page.addInitScript(root=>{const url=new URL(location.href);url.searchParams.set('dynamic-type-preview',String(root));history.replaceState(history.state,'',url);},text.root);}
 const cloud=await personalPinsCloud(page,baseURL,closedSummarySeed({locked:true}),{accountId:'closed-summary-owner',profileUpdatedAt:'2026-09-03T08:00:00.000Z'});
 await expect.poll(()=>page.evaluate(()=>parseFloat(getComputedStyle(document.documentElement).fontSize))).toBe(text.root);
 await page.locator(`[data-action="open-event"][data-event-id="${eventId}"]`).click();await page.locator('.event-workspace-summary').click();
 await expect.poll(()=>cloud.state().events[0].transfers.length).toBe(2);
 const before=cloud.state().events[0].expenses;
 if(mode==='app-reduced')await page.evaluate(()=>document.documentElement.classList.add('accessibility-reduced-motion'));
 await page.evaluate(()=>{window.__receiptLayers=[];new MutationObserver(records=>{for(const r of records)for(const n of r.addedNodes)if(n.nodeType===1&&n.classList.contains('payment-receipt-feedback')){window.__receiptLayers.push({markup:n.outerHTML,pointer:getComputedStyle(n).pointerEvents});for(const a of n.getAnimations({subtree:true}))a.pause();}}).observe(document.body,{childList:true});});
 const transfers=cloud.state().events[0].transfers;
 for(let index=0;index<transfers.length;index++){
  const transfer=transfers[index];await page.locator(`.transfer-row [data-action="mark-paid"][data-transfer-id="${transfer.id}"]`).click();
  await expect.poll(()=>cloud.state().events[0].transfers.find(t=>t.id===transfer.id).status).toBe('paid');
  if(mode==='motion'){
   await expect.poll(()=>page.evaluate(()=>window.__receiptLayers.length)).toBe(index+1);
   const layer=page.locator('.payment-receipt-feedback');await expect(layer).toHaveAttribute('aria-hidden','true');await expect(layer.locator('.payment-receipt-spark')).toHaveCount(12);
   expect(await layer.evaluate(n=>getComputedStyle(n).pointerEvents)).toBe('none');
   expect(await layer.evaluate(n=>n.getAnimations({subtree:true}).length)).toBe(index===0?14:13);
   await layer.evaluate(n=>n.getAnimations({subtree:true}).forEach(a=>{a.currentTime=300}));
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   const anchorError=await layer.evaluate((n,id)=>{
    const target=document.querySelector('.settlement-celebration-mark')||[...document.querySelectorAll('.transfer-row[data-transfer-id]')].find(r=>r.dataset.transferId===id)?.querySelector('.transfer-action-buttons button');
    const a=n.querySelector('.payment-receipt-origin').getBoundingClientRect(),b=target.getBoundingClientRect();
    return Math.hypot(a.left-Math.max(32,Math.min(innerWidth-32,b.left+b.width/2)),a.top-Math.max(48,Math.min(innerHeight-80,b.top+b.height/2)));
   },transfer.id);
   expect(anchorError,'burst follows the confirmed control with the intended viewport edge inset').toBeLessThan(2);
   await page.screenshot({path:info.outputPath(`receipt-${index}.png`)});
   await expect(layer).toHaveCount(0);
  }else{expect(await page.evaluate(()=>window.__receiptLayers.length)).toBe(0);await expect(page.locator('.payment-receipt-feedback')).toHaveCount(0)}
 }
 await expect(page.locator('.settlement-celebration-dialog')).toBeVisible();await page.getByRole('button',{name:'הישאר בסיכום',exact:true}).click();
 await expect(page.locator('[data-app-dialog-inert],[data-app-dialog-inert-container]')).toHaveCount(0);
 expect(cloud.state().events[0].expenses).toEqual(before);expect(cloud.errors).toEqual([]);
});

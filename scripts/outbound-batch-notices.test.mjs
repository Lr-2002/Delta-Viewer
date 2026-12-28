import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "vite";
import { chromium } from "playwright-core";

test("new batches arrive outside the task list, stay quiet during review, identify the batch and clear only after a successful claim", async t => {
  const server = await createServer({logLevel:"error",server:{host:"127.0.0.1",port:0},plugins:[{
    name:"outbound-notice-browser-test",configureServer(vite){
      vite.middlewares.use(async(req,res,next)=>{
        if(req.url!=="/__notices")return next();
        res.setHeader("Content-Type","text/html");
        res.end(await vite.transformIndexHtml(req.url,`<!doctype html><html><body><div id="root"></div><script type="module">
          import React from 'react';import {createRoot} from 'react-dom/client';
          import {useOutboundBatchNotices,OutboundNewBadge,OutboundNewArrival} from '/src/components/OutboundBatchNotices.tsx';
          import {OutboundReviewTasks} from '/src/components/OutboundReviewTasks.tsx';
          window.source=[{id:'first',source:'upload-1',company:'Example',total:4,available:true}];
          window.calls=[];
          window.__TAURI_INTERNALS__={invoke:(command,args)=>{
            window.calls.push(args.input);
            if(command!=='outbound_review_call')throw Error('Unexpected command '+command);
            if(args.input.action==='claim'){
              if(window.failClaim)throw Error('OUTBOUND_VERSION_CONFLICT');
              const row=window.source.find(b=>b.id===args.input.datasetId);row.available=false;
              return {batch:{...row,claim:'alice',version:1,reviewed:0,recordings:[]}};
            }
            if(args.input.action!=='list')throw Error('Unexpected action '+args.input.action);
            if(args.input.newBatches){if(window.offline)throw Error('outage');return {version:1,batches:window.source};}
            return {viewOnly:window.viewOnly,companies:[{id:'company-example',name:'Example'}],
              batches:window.source.filter(b=>!args.input.datasetId||b.id===args.input.datasetId).map(b=>({
                ...b,name:'Batch '+b.id,customerId:'company-example',uploadDate:'2026-12-27',
                claim:b.available?null:"alice",reviewed:0,valid:0,invalid:0,anomalous:0,version:0,recordings:[]
              }))};
          }};
          function App(){
            const [owner,setOwner]=React.useState('alice');const [quiet,setQuiet]=React.useState(false);
            const [focus,setFocus]=React.useState();const [open,setOpen]=React.useState(false);
            window.setNoticeOwner=setOwner;window.setQuiet=setQuiet;
            window.closeQueue=()=>{setOpen(false);setFocus(undefined);};
            const n=useOutboundBatchNotices(owner,quiet);
            return React.createElement(React.Fragment,null,
              React.createElement('header',null,React.createElement(OutboundNewBadge,{count:n.rows.length})),
              React.createElement(OutboundNewArrival,{rows:n.announcement,onOpen:id=>{setFocus({id,request:1});setOpen(true);},onClose:n.dismiss}),
              open&&React.createElement(OutboundReviewTasks,{currentUser:{username:'alice',role:'operator'},newBatchNotices:n.rows,focusRequest:focus,onBatchClaimed:n.claimed,onOpenReview:async()=>{}}));
          }
          createRoot(document.getElementById('root')).render(React.createElement(App));
        </script></body></html>`));
      });
    }}]});
  t.after(()=>server.close());await server.listen();
  const browser=await chromium.launch({headless:true,executablePath:process.env.PLAYWRIGHT_CHROMIUM??
    ["/usr/bin/google-chrome","/usr/bin/chromium"].find(existsSync)??chromium.executablePath()});
  t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.clock.install();
  await page.goto(server.resolvedUrls.local[0]+"__notices");
  const count=(value)=>page.waitForFunction(n=>window.calls.filter(c=>c.newBatches).length>=n,value);
  const badge=page.locator("header .outbound-new-badge");
  const toast=page.locator(".outbound-new-arrival");
  await count(1);
  assert.equal(await badge.count(),0);
  assert.equal(await toast.count(),0);
  await page.evaluate(()=>window.source.push({id:"second",source:"upload-2",company:"Example",total:8,available:true,name:"Batch second",uploadDate:"2026-12-27"}));
  await page.clock.fastForward(30001);
  await badge.getByText("新 1 批").waitFor();
  await toast.getByText("Example新增 1 批，8 条可领取").waitFor();
  assert.equal(await page.evaluate(()=>window.calls.filter(c=>!c.newBatches).length),0,"background polling never fetches the full queue");
  await toast.getByRole("button",{name:"查看新批次"}).click();
  const target=page.locator(".outbound-batch-located").getByRole("button",{name:"Batch second"});
  await target.waitFor();
  assert.equal(await target.getAttribute("aria-expanded"),"true");
  const guide=page.getByRole("region",{name:"新批次待领取"});
  await guide.getByText("Example · 2026-12-27").waitFor();
  await guide.getByText("Batch second").waitFor();
  await badge.getByText("新 1 批").waitFor();
  await page.evaluate(()=>{window.failClaim=true;});
  const claim=page.locator(".outbound-batch-located").getByRole("button",{name:"领取并打开",exact:true});
  await claim.click();
  await page.locator(".outbound-task-error").waitFor();
  await badge.getByText("新 1 批").waitFor();
  await guide.getByText("Batch second").waitFor();
  await page.evaluate(()=>{window.failClaim=false;});
  await claim.click();
  await badge.waitFor({state:"detached"});
  await guide.waitFor({state:"detached"});
  await page.evaluate(()=>{window.closeQueue();window.setQuiet(true);
    window.source.push({id:"third",source:"upload-3",company:"Example",total:5,available:true});
    window.dispatchEvent(new Event("focus"));
  });
  await badge.waitFor();
  assert.equal(await toast.count(),0);
  await page.evaluate(()=>{window.offline=true;window.dispatchEvent(new Event("focus"));});
  await count(4);
  assert.equal(await badge.count(),1,"an outage preserves unviewed batches");
  await page.evaluate(()=>{window.offline=false;window.setNoticeOwner('bob');});
  await count(5);
  await badge.waitFor({state:"detached"});
  assert.equal(await toast.count(),0);
  await page.evaluate(()=>window.setNoticeOwner('alice'));
  await badge.getByText("新 1 批").waitFor();
  assert.equal(await toast.count(),0,"returning to an account does not repeat the popup");
  await page.evaluate(()=>{window.viewOnly=true;window.setQuiet(false);});
  await page.evaluate(()=>{window.source.push({id:"fourth",source:"upload-4",company:"Example",total:6,available:true});
    window.dispatchEvent(new Event("focus"));});
  await toast.getByRole("button",{name:"查看新批次"}).click();
  const fourth=page.locator(".outbound-batch-located");
  await fourth.getByRole("button",{name:"Batch fourth",exact:true}).waitFor();
  assert.equal(await fourth.getByRole("button",{name:"领取并打开",exact:true}).count(),0);
  assert.equal(await page.evaluate(()=>window.calls.filter(c=>c.action==="claim").length),2,"read-only queues never offer another claim");
});

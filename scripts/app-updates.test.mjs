import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile } from 'node:fs/promises';
import { createServer } from 'vite';
import { chromium } from 'playwright-core';

const appVersion = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')).version;

test('update toast floats, pauses while engaged, exits smoothly and remembers this version', async t => {
  const server=await createServer({logLevel:'error',server:{host:'127.0.0.1',port:0},plugins:[{
    name:'isolated-toast',configureServer(server){server.middlewares.use(async(req,res,next)=>{
      if(!req.url?.startsWith('/__toast'))return next();
      res.setHeader('content-type','text/html');
      res.end(await server.transformIndexHtml(req.url,`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module">
        import React from 'react';import {createRoot} from 'react-dom/client';import {AppUpdates} from '/src/components/AppUpdates.tsx';import '/src/styles.css';
        window.histories=0;window.hiddenForTest=false;Object.defineProperty(document,'hidden',{get:()=>window.hiddenForTest,configurable:true});
        createRoot(document.getElementById('root')).render(React.createElement('main',{},
          React.createElement('input',{id:'review',placeholder:'动作描述'}),React.createElement('p',{id:'workspace'},'审核区位置保持固定'),
          React.createElement(AppUpdates,{version:${JSON.stringify(appVersion)},currentSummary:'编号差异提示支持忽略，更新摘要改为平滑消息通知，保留完整更新记录。',currentNotes:['改善审核提示'],busy:false,
            check:async()=>({currentVersion:${JSON.stringify(appVersion)},latestVersion:${JSON.stringify(appVersion)},available:false,ready:false,notes:null}),
            onDownload:async()=>{},onInstall:async()=>{},onViewHistory:()=>window.histories++})));
      </script></body></html>`));
    });}
  }]});await server.listen();t.after(()=>server.close());
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM??chromium.executablePath(),headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:920}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));page.on('console',msg=>{if(msg.type()==='error')errors.push(msg.text())});page.on('requestfailed',req=>errors.push(req.url()));
  await page.clock.install();
  const url=server.resolvedUrls.local[0]+'__toast';await page.goto(url);
  const toast=page.getByLabel('版本更新提示');await toast.waitFor();await page.clock.runFor(300);
  assert.equal(await page.locator('#review').evaluate(e=>e===document.activeElement),false,'toast does not steal focus');
  assert.equal(await toast.evaluate(e=>getComputedStyle(e).position),'fixed');
  await mkdir('artifacts/app-updates',{recursive:true});
  for(const [width,height] of [[1440,920],[960,680],[390,844]]) {
    await page.setViewportSize({width,height});
    for(const button of await toast.getByRole('button').all()){
      const box=await button.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width&&box.y>=0&&box.y+box.height<=height);
      assert.ok(await button.evaluate(e=>parseFloat(getComputedStyle(e).fontSize)>=12));
    }
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`artifacts/app-updates/toast-${width}.png`});
  }
  await page.setViewportSize({width:1440,height:920});
  const before=await page.locator('#workspace').boundingBox();
  await toast.hover();await page.clock.runFor(12_000);assert.equal(await toast.isVisible(),true,'hover pauses timeout');
  await toast.getByRole('button',{name:'查看完整更新记录',exact:true}).focus();
  await page.mouse.move(0,0);await page.clock.runFor(12_000);assert.equal(await toast.isVisible(),true,'keyboard focus pauses timeout');
  await page.locator('#review').focus();
  await page.evaluate(()=>{window.hiddenForTest=true;document.dispatchEvent(new Event('visibilitychange'))});
  await page.clock.runFor(12_000);assert.equal(await toast.isVisible(),true,'hidden page pauses timeout');
  await page.evaluate(()=>{window.hiddenForTest=false;document.dispatchEvent(new Event('visibilitychange'))});
  await page.clock.runFor(10_000);await page.waitForFunction(()=>document.querySelector('.update-notice-closing'));
  await page.clock.runFor(200);await toast.waitFor({state:'detached'});
  assert.deepEqual(await page.locator('#workspace').boundingBox(),before,'notification never moves review content');
  assert.equal(await page.evaluate(()=>localStorage.getItem('delta.updates.release-notes.seen')),appVersion);
  await page.reload();await page.getByRole('button',{name:'版本与更新',exact:true}).waitFor();assert.equal(await toast.count(),0,'acknowledged version stays quiet');
  await page.evaluate(()=>localStorage.removeItem('delta.updates.release-notes.seen'));await page.reload();await toast.waitFor();
  await toast.getByRole('button',{name:'查看完整更新记录',exact:true}).click();await page.clock.runFor(200);await page.waitForFunction(()=>window.histories===1);
  await page.evaluate(()=>localStorage.removeItem('delta.updates.release-notes.seen'));await page.emulateMedia({reducedMotion:'reduce'});await page.reload();await toast.waitFor();
  assert.equal(await toast.evaluate(e=>getComputedStyle(e).animationName),'none');
  await toast.getByRole('button',{name:'关闭更新提示',exact:true}).click();await page.clock.runFor(200);await toast.waitFor({state:'detached'});
  assert.deepEqual(errors,[]);
});

test('updates check in background, require download/install consent and retain work on failure', async t => {
  const server = await createServer({logLevel:'error', server:{host:'127.0.0.1',port:0}, plugins:[{
    name:'isolated-updates', configureServer(server) {
      server.middlewares.use(async(req,res,next)=>{
        if (!req.url?.startsWith('/__updates')) return next();
        res.setHeader('content-type','text/html');
        res.end(await server.transformIndexHtml(req.url,`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root"></div><script type="module">
          import React,{useState} from 'react'; import {createRoot} from 'react-dom/client';
          import {AppUpdates} from '/src/components/AppUpdates.tsx'; import '/src/styles.css';
          window.downloads=0;window.installs=0;window.saved=0;window.histories=0;window.fail='';window.releaseReady=false;const mode=new URLSearchParams(location.search).get('mode');
          window.checks=0;window.deferCheck=true;window.cached=mode==='cached';if(mode==='failed')window.fail='check';
          async function check(){window.checks++;if(window.deferCheck)await new Promise(resolve=>window.finishCheck=resolve);if(window.fail==='check')throw Error('HTTP 503');return {currentVersion:'1.0.63',latestVersion:'1.0.64',available:true,ready:window.cached,notes:'- 改善回放体验。\\n- 修复审核问题。',publishedAt:'2026-10-15T00:00:00Z',downloadSource:mode==='candidate'?'candidate':'github',sourceNote:mode==='candidate'?'公开候选更新，尚未发布为 GitHub 正式版。安装由您确认；保留工作后再重启。':null};}
          function App(){const [busy,setBusy]=useState(false);window.setBusy=setBusy;return React.createElement('main',{},
            React.createElement('p',{id:'data'},'数据已加载，审核可以继续'),
            React.createElement(AppUpdates,{version:'1.0.63',currentSummary:'更新改从 GitHub 正式 Release 获取。',currentNotes:['后台检查','主动下载'],busy,check,
              onViewHistory:()=>{window.histories++}, onDownload:async()=>{window.downloads++;if(window.fail==='download')throw Error('下载中断');window.cached=true},
              onInstall:async()=>{window.saved++;if(window.fail==='save')throw Error('当前修改尚未保存');if(window.fail==='audit')throw Error('审核操作落盘失败');window.installs++;}}));}
          createRoot(document.getElementById('root')).render(React.createElement(App));
        </script></body></html>`));
      });
    }
  }]});
  t.after(()=>server.close()); await server.listen();
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM??chromium.executablePath(),headless:true});
  t.after(()=>browser.close()); const page=await browser.newPage({viewport:{width:1440,height:920}});
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.goto(server.resolvedUrls.local[0]+'__updates');
  await page.getByText('数据已加载，审核可以继续').waitFor();
  assert.equal(await page.getByRole('dialog').count(),0,'background check does not cover loading');
  assert.equal(await page.evaluate(()=>window.downloads),0);
  await page.getByRole('button',{name:'知道了',exact:true}).click();
  await page.evaluate(()=>{window.deferCheck=false;window.finishCheck()});
  await page.getByText('新版本 v1.0.64 可用',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.downloads),0,'discovery never auto downloads');
  const candidatePage=await browser.newPage();await candidatePage.goto(server.resolvedUrls.local[0]+'__updates?mode=candidate');
  await candidatePage.waitForFunction(()=>window.finishCheck);await candidatePage.evaluate(()=>{window.deferCheck=false;window.finishCheck()});
  await candidatePage.getByRole('button',{name:'版本与更新',exact:true}).click();
  await candidatePage.getByRole('dialog').locator('p.muted').filter({hasText:'发布通道：公开候选更新 · 尚未发布 GitHub 正式版'}).waitFor();
  assert.equal(await candidatePage.evaluate(()=>window.downloads+window.installs),0,'public candidate requires explicit download and installation');await candidatePage.close();

  await page.getByRole('button',{name:'稍后提醒',exact:true}).click();
  await page.reload();await page.waitForFunction(()=>window.finishCheck);
  await page.evaluate(()=>{window.deferCheck=false;window.finishCheck()});
  await page.waitForFunction(()=>document.querySelector('.update-dot'));
  assert.equal(await page.getByLabel('版本更新提示').count(),0,'same version notices do not repeat');
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'版本与更新详情'});
  await dialog.getByText(/改善回放体验/).waitFor();
  await page.evaluate(()=>window.setBusy(true));
  await page.waitForFunction(()=>document.querySelector('.app-update-dialog footer .button-primary')?.disabled);
  assert.equal(await dialog.getByRole('button',{name:'下载更新',exact:true}).isDisabled(),true);
  await page.evaluate(()=>{window.setBusy(false);window.fail='download'});
  await page.waitForFunction(()=>document.querySelector('.app-update-dialog footer .button-primary')?.disabled===false);
  await dialog.getByRole('button',{name:'下载更新',exact:true}).click();
  await dialog.getByText(/下载中断/).waitFor();
  assert.equal(await page.evaluate(()=>window.installs),0);
  await page.evaluate(()=>window.fail='');
  await dialog.getByRole('button',{name:'下载更新',exact:true}).click();
  await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).waitFor();
  await dialog.getByText('当前版本 v1.0.63',{exact:true}).waitFor();
  await dialog.getByText('目标版本 v1.0.64',{exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.installs),0,'download never installs');
  await dialog.getByRole('button',{name:'稍后',exact:true}).click();
  await page.getByText('数据已加载，审核可以继续').waitFor();
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  for(const failure of ['save','audit']) {
    await page.evaluate(failure=>window.fail=failure,failure);
    await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).click();
    await dialog.getByRole('alert').waitFor();assert.equal(await page.evaluate(()=>window.installs),0);
  }
  await page.evaluate(()=>window.setBusy(true));
  await page.waitForFunction(()=>document.querySelector('.app-update-dialog footer .button-primary')?.disabled);
  assert.equal(await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).isDisabled(),true);
  await mkdir('artifacts/app-updates',{recursive:true});
  for(const [width,height] of [[1440,920],[960,680],[390,844]]) {
    await page.setViewportSize({width,height});
    const button=dialog.getByRole('button',{name:'保存并重启更新',exact:true});
    for (const action of await dialog.locator('footer button').all()) assert.ok(await action.evaluate(e=>parseFloat(getComputedStyle(e).fontSize)>=12),'all action text remains visible');
    const box=await button.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1);
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await page.screenshot({path:`artifacts/app-updates/ready-${width}.png`});
  }
  await page.evaluate(()=>{window.setBusy(false);window.fail=''});
  await page.waitForFunction(()=>document.querySelector('.app-update-dialog footer .button-primary')?.disabled===false);
  await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).click();
  await page.waitForFunction(()=>window.installs===1);
  await dialog.getByRole('button',{name:'稍后',exact:true}).click();
  await page.goto(server.resolvedUrls.local[0]+'__updates?mode=cached');
  await page.waitForFunction(()=>window.finishCheck);await page.evaluate(()=>{window.deferCheck=false;window.finishCheck()});
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.downloads),0,'verified cache survives restart without another download');
  await dialog.getByRole('button',{name:'稍后',exact:true}).click();
  await page.goto(server.resolvedUrls.local[0]+'__updates?mode=failed');
  await page.waitForFunction(()=>window.finishCheck);await page.evaluate(()=>{window.deferCheck=false;window.finishCheck()});
  await page.waitForFunction(()=>document.querySelector('.app-update-entry svg.lucide-circle-alert'));
  assert.equal(await page.getByRole('dialog').count(),0,'background failure never blocks work');
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  await dialog.getByText(/HTTP 503/).waitFor();
  await page.evaluate(()=>window.fail='');await dialog.getByRole('button',{name:'检查更新',exact:true}).click();
  await dialog.getByRole('button',{name:'下载更新',exact:true}).waitFor();
  assert.deepEqual(errors,[]);
});

test('real workspace saves before install and audit disk failure preserves the active review', async t => {
  const server=await createServer({logLevel:'error',server:{host:'127.0.0.1',port:0}});await server.listen();t.after(()=>server.close());
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM??chromium.executablePath(),headless:true});t.after(()=>browser.close());
  const context=await browser.newContext({viewport:{width:1440,height:920}});const page=await context.newPage();
  await context.addInitScript(()=>{window.failAllAudit=true;window.auditDisk=new Map();window.installCalls=0;localStorage.setItem('delta.updates.release-notes.seen','1.0.63');localStorage.setItem('delta.updates.available.notified','1.0.64')});
  await context.route('**/src/lib/review-audit.ts',async route=>{
    const response=await route.fetch();const original=await response.text();
    const body=original.replace(/from "[^"\n]*\/backend\.ts[^"\n]*"/,'from "/__update-native-audit"');assert.notEqual(body,original);await route.fulfill({response,body});
  });
  await context.route('**/__update-native-audit',route=>route.fulfill({contentType:'application/javascript',body:`
    export const isTauriRuntime=()=>true;
    export const reviewIdentityPath=async path=>path;
    export async function persistReviewAudit(username,serviceId,events){if(window.failAllAudit)throw Error('模拟审核磁盘失败');for(const e of events)window.auditDisk.set(e.eventId,e);return {pending:window.auditDisk.size,blocked:0,error:''}}
    export async function getReviewAuditQueueStatus(){return {pending:window.auditDisk.size,blocked:0,error:''}}
    export async function flushReviewAuditQueue(){return {pending:window.auditDisk.size,blocked:0,error:'offline'}}
    export async function sendReviewAudit(){throw Error('unexpected network')}
  `}));
  await context.route('**/src/lib/backend.ts',async route=>{
    const response=await route.fetch();let body=await response.text();
    body=body.replace(/(export async function checkForAppUpdate\([^]*?\) \{)/,'$1\nreturn {currentVersion:"1.0.63",latestVersion:"1.0.64",available:true,ready:true,notes:"- 测试更新",publishedAt:null};');
    body=body.replace(/(export async function installAppUpdate\([^]*?\) \{)/,'$1\nwindow.installCalls++;return false;');
    await route.fulfill({response,body});
  });
  await page.goto(server.resolvedUrls.local[0]+'?demoScenario=session-activation&machineAnnotation=present');
  if(await page.getByRole('button',{name:'登录工作区'}).count())await page.getByRole('button',{name:'登录工作区'}).click();
  await page.getByLabel('显示名称').fill('Update Test');await page.locator('input[autocomplete="username"]').fill('update-test');
  await page.locator('input[type="password"]').nth(0).fill('demo-password-123');await page.locator('input[type="password"]').nth(1).fill('demo-password-123');
  await page.getByRole('button',{name:'创建并登录'}).click();
  await page.getByRole("navigation", {name:"主导航"}).getByRole("button", {name:"数据工作区",exact:true}).click();
  await page.getByRole('navigation',{name:'工作区视图'}).waitFor();
  await page.waitForFunction(()=>document.querySelector('[aria-label="复核动作描述"]')?.disabled===false);
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();const dialog=page.getByRole('dialog',{name:'版本与更新详情'});
  await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).click();
  await dialog.getByText(/模拟审核磁盘失败/).waitFor();assert.equal(await page.evaluate(()=>window.installCalls),0);
  assert.equal(await page.getByRole('navigation',{name:'工作区视图'}).count(),1);
  await page.evaluate(()=>window.failAllAudit=false);
  await dialog.getByRole('button',{name:'稍后',exact:true}).click();
  await page.getByLabel('复核动作描述').fill('更新前的审核修改应保存');
  await page.waitForFunction(()=>document.querySelector('[aria-label="复核动作描述"]')?.disabled===false);
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).click();await page.waitForFunction(()=>window.installCalls===1);
  const review=await page.evaluate(async()=> (await import('/src/lib/backend.ts')).loadMachineReview('demo://session-activation/session-a'));
  assert.equal(review.segments[0].description,'更新前的审核修改应保存');
  assert.ok(await page.evaluate(()=>window.auditDisk.size>0));
});


test('administrator workspace exposes the same update entry and version history', async t => {
  const server=await createServer({logLevel:'error',server:{host:'127.0.0.1',port:0}});await server.listen();t.after(()=>server.close());
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM??chromium.executablePath(),headless:true});t.after(()=>browser.close());
  const page=await browser.newPage({viewport:{width:1440,height:920}});
  await page.goto(server.resolvedUrls.local[0]+'?demoScenario=operations-cockpit');
  await page.getByRole('heading',{name:'审核监管',exact:true}).waitFor();
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'版本与更新详情'});await dialog.getByText(`当前版本 v${appVersion}`,{exact:true}).waitFor();
  await dialog.getByRole('button',{name:'稍后',exact:true}).click();
  assert.equal(await page.getByRole('heading',{name:'审核监管',exact:true}).isVisible(),true);
});


test('LAN download selection persists, failed checks clear stale actions, and fallback is explicit', async t => {
  const server=await createServer({logLevel:'error',server:{host:'127.0.0.1',port:0},plugins:[{
    name:'lan-update-choice',configureServer(server){server.middlewares.use(async(req,res,next)=>{
      if(!req.url?.startsWith('/__lanupdates'))return next();
      res.setHeader('content-type','text/html');
      res.end(await server.transformIndexHtml(req.url,`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module">
        import React from 'react';import {createRoot} from 'react-dom/client';import {AppUpdates} from '/src/components/AppUpdates.tsx';import '/src/styles.css';
        window.calls=[];window.downloads=0;window.installs=0;window.fail=false;
        createRoot(document.getElementById('root')).render(React.createElement(AppUpdates,{version:'1.4.6',currentSummary:'测试',currentNotes:[],busy:false,
          check:async(source)=>{window.calls.push(source);if(window.fail)throw Error('公司内网服务暂时不可用');return {currentVersion:'1.4.6',latestVersion:'1.4.7',available:true,ready:false,notes:'测试更新',downloadSource:source==='github'?'github':'lan',sourceNote:source==='github'?'GitHub 备用线路':'公司内网已缓存的正式版本'}},
          onDownload:async()=>{window.downloads++},onInstall:async()=>{window.installs++},onViewHistory:()=>{}}));
      </script></body></html>`));
    });}
  }]});await server.listen();t.after(()=>server.close());
  const browser=await chromium.launch({executablePath:process.env.PLAYWRIGHT_CHROMIUM??chromium.executablePath(),headless:true});t.after(()=>browser.close());
  const page=await browser.newPage();
  await page.addInitScript(()=>{localStorage.setItem('delta.updates.release-notes.seen','1.4.6');localStorage.setItem('delta.updates.available.notified','1.4.7')});
  await page.goto(server.resolvedUrls.local[0]+'__lanupdates');
  await page.waitForFunction(()=>window.calls?.length===1);
  assert.deepEqual(await page.evaluate(()=>window.calls),['auto']);
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  const dialog=page.getByRole('dialog',{name:'版本与更新详情'});const choice=dialog.getByLabel('更新下载线路');
  await dialog.getByText(/无需访问 GitHub/).waitFor();
  await choice.selectOption('lan');await page.waitForFunction(()=>window.calls.length===2);
  assert.equal(await page.evaluate(()=>localStorage.getItem('delta.updates.download-source')),'lan');
  await page.reload();await page.waitForFunction(()=>window.calls?.length===1);
  assert.deepEqual(await page.evaluate(()=>window.calls),['lan']);
  await page.getByRole('button',{name:'版本与更新',exact:true}).click();
  await page.evaluate(()=>window.fail=true);await choice.selectOption('github');
  await dialog.getByRole('alert').waitFor();assert.equal(await dialog.getByRole('button',{name:'下载更新',exact:true}).count(),0);
  assert.equal(await dialog.getByRole('button',{name:'检查更新',exact:true}).isEnabled(),true);
  assert.equal(await page.evaluate(()=>window.downloads+window.installs),0);
  await page.evaluate(()=>window.fail=false);await dialog.getByRole('button',{name:'检查更新',exact:true}).click();
  await dialog.getByText('GitHub 备用线路',{exact:true}).waitFor();
  for(const [width,height] of [[1440,920],[960,680],[390,844]]){
    await page.setViewportSize({width,height});
    for(const control of [choice,...await dialog.locator('footer button').all()]) {
      const box=await control.boundingBox();assert.ok(box.x>=0&&box.x+box.width<=width+1&&box.y>=0&&box.y+box.height<=height+1);
    }
    assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true);
    await mkdir('artifacts/app-updates',{recursive:true});await page.screenshot({path:'artifacts/app-updates/lan-'+width+'.png'});
  }
  await choice.selectOption('lan');await dialog.getByText(/无需访问 GitHub/).waitFor();
  await dialog.getByRole('button',{name:'下载更新',exact:true}).click();await dialog.getByRole('button',{name:'保存并重启更新',exact:true}).waitFor();
  assert.equal(await page.evaluate(()=>window.downloads),1);assert.equal(await page.evaluate(()=>window.installs),0);
  assert.equal(await choice.isDisabled(),true,'a verified ready package retains its selected version and transport');
});

test('offline workspace checks GitHub only on demand and offers three official installers', async t => {
  const server = await createServer({logLevel: 'error', server: {host: '127.0.0.1', port: 0}});
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({executablePath: process.env.PLAYWRIGHT_CHROMIUM ?? chromium.executablePath(), headless: true});
  t.after(() => browser.close());
  const context = await browser.newContext();
  const page = await context.newPage();
  await context.addInitScript(version => {
    localStorage.setItem('delta.updates.download-source', 'lan');
    localStorage.setItem('delta.updates.release-notes.seen', version);
    window.updateChecks = [];
    window.installerLinks = [];
  }, appVersion);
  await context.route('**/src/lib/backend.ts', async route => {
    const response = await route.fetch();
    const original = await response.text();
    const body = original.replace(/(export async function checkForAppUpdate\([^]*?\) \{)/, '$1\n' +
      `window.updateChecks.push(source); return {currentVersion:${JSON.stringify(appVersion)},latestVersion:${JSON.stringify(appVersion)},available:false,ready:false,notes:null,downloadSource:"github"};`);
    assert.notEqual(body, original);
    await route.fulfill({response, body});
  });
  await page.goto(server.resolvedUrls.local[0]);
  await page.getByRole('button', {name: '离线模式'}).first().click();
  const entry = page.getByRole('button', {name: '版本与更新', exact: true});
  await entry.waitFor();
  assert.deepEqual(await page.evaluate(() => window.updateChecks), []);
  await page.evaluate(() => {
    window.__TAURI_INTERNALS__ = {
      invoke: async (command, payload) => {
        if (command === 'plugin:opener|open_url') window.installerLinks.push(payload.url);
      },
    };
  });
  await entry.click();
  const dialog = page.getByRole('dialog', {name: '版本与更新详情'});
  await dialog.getByRole('heading', {name: `选择系统下载 v${appVersion} 安装包`}).waitFor();
  assert.deepEqual(await page.evaluate(() => window.updateChecks), ['github']);
  assert.equal(await dialog.getByLabel('更新下载线路').count(), 0);
  for (const name of [/Windows x64/, /macOS/, /Ubuntu 22.04/]) {
    await dialog.getByRole('button', {name}).click();
  }
  const base = `https://github.com/Lr-2002/Delta-Viewer/releases/download/v${appVersion}/Delta-Viewer_${appVersion}_UNSIGNED_`;
  assert.deepEqual(await page.evaluate(() => window.installerLinks), [
    base + 'windows-x64-setup.exe',
    base + 'macos-arm64.dmg',
    base + 'ubuntu-22.04%2B-x64.deb',
  ]);
  assert.equal(await dialog.getByRole('button', {name: '保存并重启更新'}).count(), 0);
});

test('historical installer can pause, resume and cancel, with independent verification progress', async t => {
  const server = await createServer({logLevel: 'error', server: {host: '127.0.0.1', port: 0}, plugins: [{
    name: 'installer-progress-fixture',
    configureServer(vite) {
      vite.middlewares.use(async (req, res, next) => {
        if (req.url !== '/__installer-progress') return next();
        res.setHeader('content-type', 'text/html');
        res.end(await vite.transformIndexHtml(req.url, `<!doctype html><html><body><div id="root"></div><script type="module">
          import React, {useState} from 'react';
          import {createRoot} from 'react-dom/client';
          import {ReleaseDownload} from '/src/components/ReleaseDownload.tsx';
          import '/src/styles.css';
          const size = 8 * 1024 ** 2;
          window.commands = [];
          window.__TAURI_INTERNALS__ = {invoke: async (command, args) => {
            if (command === 'list_historical_installers') return [{key:'windows-x64', label:'Windows x64', size}];
            window.commands.push([command, args]);
            if (command === 'pause_historical_installer') window.report(args.operationId, 3 * 1024 ** 2, args.paused ? '下载已暂停' : '下载历史版本安装包');
            if (command === 'cancel_task') window.cancelDownload();
            return true;
          }};
          let operationId = 0;
          function download(version, platform, onStart) {
            onStart(++operationId);
            return new Promise((resolve, reject) => {
              window.completeDownload = resolve;
              window.failDownload = () => reject(new Error('安装包回读校验未通过'));
              window.cancelDownload = () => reject('任务已取消');
            });
          }
          function App() {
            const [progress, setProgress] = useState(null);
            window.report = (operationId, bytesDone, phase = '下载历史版本安装包', task = 'update-history') =>
              setProgress({operationId, bytesDone, totalBytes:size, phase, task});
            return React.createElement(ReleaseDownload, {version:'1.20.5', current:true, busy:false, progress, onDownload:download});
          }
          createRoot(document.getElementById('root')).render(React.createElement(App));
        </script></body></html>`));
      });
    },
  }]});
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({executablePath: process.env.PLAYWRIGHT_CHROMIUM ?? chromium.executablePath(), headless: true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(server.resolvedUrls.local[0] + '__installer-progress');
  await page.getByRole('button', {name: '下载安装包', exact: true}).click();
  const installer = page.getByRole('button', {name: /Windows x64/});
  const bar = page.getByRole('progressbar', {name: '安装包下载进度'});
  await installer.click();
  await page.getByText('正在准备下载安装包…', {exact: true}).waitFor();
  await page.evaluate(() => window.report(99, 1024 ** 2));
  await page.evaluate(() => window.report(1, 1024 ** 2, '扫描中', 'scan'));
  assert.equal(await bar.count(), 0);
  await page.evaluate(() => window.report(1, 3 * 1024 ** 2));
  await page.getByText('3.0 MB / 8.0 MB', {exact: true}).waitFor();
  await page.getByText('37%', {exact: true}).waitFor();
  assert.equal(await bar.getAttribute('value'), String(3 * 1024 ** 2));
  assert.equal(await installer.isDisabled(), true);
  const pause = page.getByRole('button', {name: '暂停下载'});
  const resume = page.getByRole('button', {name: '继续下载'});
  const cancel = page.getByRole('button', {name: '取消下载'});
  await pause.click();
  await page.getByText('下载已暂停', {exact: true}).waitFor();
  assert.equal(await bar.getAttribute('value'), String(3 * 1024 ** 2));
  await resume.click();
  await page.getByText('正在下载 Windows x64 安装包…', {exact: true}).waitFor();
  await page.evaluate(() => window.report(1, 8 * 1024 ** 2, '保存安装包到磁盘'));
  await page.getByText('正在写入安装包…', {exact: true}).waitFor();
  await page.evaluate(() => window.report(1, 2 * 1024 ** 2, '校验安装包'));
  await page.getByText('正在校验安装包…', {exact: true}).waitFor();
  await page.getByText('25%', {exact: true}).waitFor();
  const verification = page.getByRole('progressbar', {name: '安装包校验进度'});
  assert.equal(await verification.getAttribute('value'), String(2 * 1024 ** 2));
  assert.equal(await pause.count(), 0);
  assert.equal(await cancel.isEnabled(), true);
  assert.equal(await page.getByText(/已保存并校验/).count(), 0);
  await page.evaluate(() => window.failDownload());
  const error = page.getByRole('alert');
  await error.waitFor();
  assert.match(await error.innerText(), /安装包回读校验未通过/);
  await bar.waitFor({state: 'detached'});
  await installer.click();
  await page.getByText('正在准备下载安装包…', {exact: true}).waitFor();
  assert.equal(await bar.count(), 0);
  await page.evaluate(() => window.report(2, 3 * 1024 ** 2));
  await pause.click();
  await resume.waitFor();
  await cancel.click();
  await page.getByText('下载已取消', {exact: true}).waitFor();
  await bar.waitFor({state: 'detached'});
  assert.deepEqual(await page.evaluate(() => window.commands), [
    ['pause_historical_installer', {operationId: 1, paused: true}],
    ['pause_historical_installer', {operationId: 1, paused: false}],
    ['pause_historical_installer', {operationId: 2, paused: true}],
    ['cancel_task', {operationId: 2}],
  ]);
  await installer.click();
  await page.getByText('正在准备下载安装包…', {exact: true}).waitFor();
  await page.evaluate(() => window.completeDownload('C:/Downloads/setup.exe'));
  await page.getByRole('button', {name: '打开所在位置'}).waitFor();
  assert.equal(await bar.count(), 0);
  assert.equal(await page.getByRole('alert').count(), 0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdtemp, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultTargets } from '../server/targets.mjs';

// Browser-only integration test. This fake service never contacts GitHub or writes repository files.
test('browser workflows preserve crop settings and support GitHub collaboration', { timeout: 60000 }, async t => {
  const edge = process.env.EDGE_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  try { await access(edge); } catch { t.skip('Set EDGE_PATH to run the browser integration test.'); return; }
  const calls = [], pageErrors = [], fileConfigRequests = [];
  let conflict = false, forbidFolder = false, writes = 0, configMode = 'ok', ready = true;
  const assets = new Map([
    ['/', ['index.html', 'text/html; charset=utf-8']],
    ['/github-upload.js', ['github-upload.js', 'text/javascript; charset=utf-8']],
    ['/github-upload.css', ['github-upload.css', 'text/css; charset=utf-8']],
    ['/github-config.json', ['github-config.json', 'application/json; charset=utf-8']],
  ]);
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const send = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/github-config.json') {
        if (configMode === 'disconnect') { res.destroy(); return; }
        if (configMode === 'missing') { send({}, 404); return; }
        if (configMode === 'malformed') { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('{'); return; }
        if (configMode === 'invalid') { send({ backendOrigin: {} }); return; }
        send({ backendOrigin: '' }); return;
      }
      if (assets.has(url.pathname)) {
        const [file, type] = assets.get(url.pathname);
        res.writeHead(200, { 'Content-Type': type }); res.end(await readFile(new URL('../' + file, import.meta.url))); return;
      }
      const path = url.pathname.replace('/api/github', '');
      if (path === '/status') { send({ ready }); return; }
      if (path === '/auth/login') {
        const payload = JSON.stringify({ type: 'svg-github-login', nonce: url.searchParams.get('nonce'), session: 'test-browser-session' });
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><script>window.opener.postMessage(' + payload + ',location.origin);window.close();</script>'); return;
      }
      if (!url.pathname.startsWith('/api/github/')) { res.writeHead(404); res.end(); return; }
      assert.equal(req.headers.authorization, 'Bearer test-browser-session');
      if (path === '/session') { send({ user: { login: 'collaborator' }, targets: defaultTargets }); return; }
      if (path === '/folders') {
        if (forbidFolder) { send({ error: '測試：資料夾讀取失敗' }, 403); return; }
        send({ folder: url.searchParams.get('folder') || '', folders: url.searchParams.get('folder') ? [] : url.searchParams.get('target') === 'guide' ? ['03-modules'] : ['02-路口管制'] }); return;
      }
      const parts = []; for await (const chunk of req) parts.push(chunk);
      const body = JSON.parse(Buffer.concat(parts)); calls.push({ path, body });
      if (path === '/preview') {
        send({ plan: 'test-plan', files: body.files.map((file, i) => ({ name: file.name, status: i ? 'new' : 'update' })) }); return;
      }
      if (path === '/upload') {
        assert.equal(body.overwrite, true); assert.equal(body.plan, 'test-plan');
        if (conflict) { send({ error: '其他協作者已更新儲存庫，請重新預覽。' }, 409); return; }
        writes++; send({ count: body.files.length, url: 'https://github.com/WeiLun-bot/traffic-guide/commit/' + 'f'.repeat(40) }); return;
      }
      send({ error: 'Unexpected endpoint' }, 404);
    } catch (error) { pageErrors.push(error.message); res.writeHead(500); res.end('{}'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const profile = await mkdtemp(join(tmpdir(), 'svg-crop-browser-'));
  const browser = spawn(edge, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-background-networking', '--remote-debugging-port=0', '--user-data-dir=' + profile, 'about:blank'], { windowsHide: true, stdio: 'ignore' });
  let socket;
  t.after(async () => {
    if (socket?.readyState === WebSocket.OPEN) { try { socket.send(JSON.stringify({ id: 999999, method: 'Browser.close' })); } catch {} socket.close(); }
    browser.kill(); await new Promise(resolve => server.close(resolve)); server.closeAllConnections();
  });
  async function until(probe) {
    for (let i = 0; i < 100; i++) { const result = await probe().catch(() => false); if (result) return result; await delay(100); }
    throw Error('Browser wait timed out.');
  }
  const port = await until(async () => Number((await readFile(join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0]));
  const tab = await until(async () => (await (await fetch('http://127.0.0.1:' + port + '/json/list')).json()).find(item => item.type === 'page'));
  socket = new WebSocket(tab.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  let nextId = 0; const pending = new Map();
  socket.addEventListener('message', event => {
    const data = JSON.parse(event.data);
    if (data.id && pending.has(data.id)) { const task = pending.get(data.id); pending.delete(data.id); data.error ? task.reject(Error(data.error.message)) : task.resolve(data.result); }
    if (data.method === 'Runtime.exceptionThrown') pageErrors.push(data.params.exceptionDetails.text + ': ' + (data.params.exceptionDetails.exception?.description || ''));
    if (data.method === 'Network.requestWillBeSent' && data.params.request.url.startsWith('file:') && data.params.request.url.endsWith('/github-config.json')) fileConfigRequests.push(data.params.request.url);
  });
  const command = (method, params = {}) => new Promise((resolve, reject) => { const id = ++nextId; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  async function evaluate(expression) {
    const result = await command('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true });
    if (result.exceptionDetails) throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }
  async function selectSVG(svg, name, replace = false) {
    return evaluate(`(async () => {
      const input = document.getElementById(${JSON.stringify(replace ? 'replacementFile' : 'file')});
      const transfer = new DataTransfer();
      transfer.items.add(new File([${JSON.stringify(svg)}], ${JSON.stringify(name)}, { type: 'image/svg+xml' }));
      input.files = transfer.files;
      await input.onchange({ target: input });
      return input.value;
    })()`);
  }
  await command('Runtime.enable'); await command('Page.enable'); await command('Network.enable');
  await command('Emulation.setDeviceMetricsOverride', { width: 1440, height: 960, deviceScaleFactor: 1, mobile: false });
  await t.test('opening the local HTML explains the limitation without making a blocked file fetch', async () => {
    await command('Page.navigate', { url: new URL('../index.html', import.meta.url).href });
    await until(() => evaluate('typeof loadSVG === "function" && !!document.getElementById("githubUpload").onclick'));
    assert.equal(await evaluate('document.getElementById("replaceSource").disabled'), true);
    await evaluate('loadSVG(\'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="50" height="50"/></svg>\',"本機原圖.svg");addCrop("rectangle",{x:0,y:0,w:50,h:50});document.getElementById("githubUpload").click()');
    await until(() => evaluate('document.getElementById("githubStatus").textContent.includes("本機檔案")'));
    assert.equal(await evaluate('document.getElementById("githubSignIn").disabled && document.getElementById("githubPreview").disabled'), true);
    assert.equal(await evaluate('crops.length'), 1, 'local cropping still works');
    assert.deepEqual(fileConfigRequests, []);
  });
  const oldSVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120" data-version="old"><g id="road"><rect width="160" height="100" fill="teal"/></g><g id="signs"><circle cx="30" cy="30" r="10"/></g><rect id="backdrop" width="200" height="120"/></svg>';
  const newSVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120" data-version="new"><g id="signs"><circle cx="45" cy="30" r="12"/></g><g id="road"><rect width="180" height="100" fill="orange"/></g><rect id="backdrop" width="200" height="120"/></svg>';
  const cropState = 'JSON.stringify({crops,selected,globalAngle,defaults:[...defaultHidden]})';
  await t.test('replacing through the file input retains every crop and refreshes preview, export and JSON', async () => {
    await evaluate('document.getElementById("githubClose").click()');
    await selectSVG(oldSVG, '原底圖.svg');
    assert.equal(await evaluate('document.getElementById("replaceSource").disabled'), false);
    await evaluate(`defaultHidden=new Set(['id:backdrop']);
      addCrop('rectangle',{x:10,y:20,w:80,h:60});
      crops[0].name='路口A';crops[0].hidden=['id:signs'];crops[0].panX=3;crops[0].panY=-4;
      addCrop('rectangle',{x:100,y:35,w:60,h:40});
      crops[1].name='路口B';crops[1].hidden=['id:backdrop'];crops[1].angleOverride=90;
      setGlobalRotation(37);renderAll();`);
    const before = await evaluate(cropState);
    assert.equal(await selectSVG(newSVG, '新版底圖.svg', true), '', 'file input resets so the same file can be chosen again');
    assert.equal(await evaluate(cropState), before);
    assert.equal(await evaluate('document.querySelector("#preview svg").getAttribute("data-version")'), 'new');
    assert.equal(await evaluate('document.querySelector("#stage .art #road rect").getAttribute("fill")'), 'orange');
    assert.equal(await evaluate('document.querySelector("#preview #backdrop").style.display'), 'none');
    assert.equal(await evaluate('document.getElementById("cropName").value'), '路口B');
    assert.equal(await evaluate('document.getElementById("sourceNotice").hidden'), true);
    assert.equal(await evaluate('document.getElementById("filename").textContent'), '新版底圖.svg');
    const exported = await evaluate(`(() => {
      const [name,content]=cropEntry(crops[1]);
      const svg=new DOMParser().parseFromString(content,'image/svg+xml').documentElement;
      return {name,version:svg.getAttribute('data-version'),viewBox:svg.getAttribute('viewBox'),width:svg.getAttribute('width')};
    })()`);
    assert.deepEqual(exported, { name: '路口B.svg', version: 'new', viewBox: '100 35 60 40', width: '60' });
    const config = await evaluate('({name:configEntry()[0],data:JSON.parse(configEntry()[1])})');
    assert.equal(config.name, '新版底圖-crops.json');
    assert.equal(config.data.source, '新版底圖.svg');
    assert.deepEqual(config.data.sourceViewBox, { x: 0, y: 0, w: 200, h: 120 });
    assert.deepEqual(config.data.crops, JSON.parse(before).crops);
    await evaluate('selected=0;renderAll()');
    assert.equal(await evaluate('document.querySelector("#preview #signs").style.display'), 'none', 'ID visibility survives a reordered SVG');
  });
  await t.test('different source coordinates warn without moving or scaling the crop frames', async () => {
    const before = await evaluate(cropState);
    await selectSVG(newSVG.replace('0 0 200 120', '-50 25 400 240'), '不同尺寸.svg', true);
    assert.equal(await evaluate(cropState), before);
    assert.equal(await evaluate('document.getElementById("sourceNotice").textContent.includes("未自動縮放")'), true);
    assert.equal(await evaluate('document.getElementById("sourceNotice").hidden'), false);
    assert.deepEqual(await evaluate('bounds'), { x: -50, y: 25, w: 400, h: 240 });
    assert.equal(await evaluate('document.querySelector("#preview svg").getAttribute("viewBox")'), '10 20 80 60');
    if (process.env.SVG_REPLACE_SCREENSHOT) {
      const screenshot = await command('Page.captureScreenshot', { format: 'png' });
      await writeFile(process.env.SVG_REPLACE_SCREENSHOT, Buffer.from(screenshot.data, 'base64'));
    }
    await selectSVG(newSVG.replace('0 0 200 120', '-50 25 400 240'), '相同尺寸.svg', true);
    assert.equal(await evaluate('document.getElementById("sourceNotice").hidden'), true);
  });
  await t.test('malformed SVG and invalid dimensions leave the original source, crop data and visibility undo intact', async () => {
    await evaluate('window.testAlerts=[];window.originalAlert=window.alert;window.alert=message=>testAlerts.push(message);changeVisibility(new Set(["id:signs","id:backdrop"]))');
    const snapshot = 'JSON.stringify({config:configObject(),selected,source:serialize(sourceRoot),stage:document.getElementById("stage").innerHTML,notice:document.getElementById("sourceNotice").textContent,undo:!document.getElementById("undoVisibility").disabled})';
    const before = await evaluate(snapshot);
    for (const svg of ['<svg><broken></svg>', '<html/>', newSVG.replace('0 0 200 120', '0 0 -10 120'), newSVG.replace('0 0 200 120', '0 0 Infinity 120'), '<svg xmlns="http://www.w3.org/2000/svg" width="-10" height="100"/>']) {
      assert.equal(await selectSVG(svg, '無效.svg', true), '');
      assert.equal(await evaluate(snapshot), before);
    }
    assert.equal(await evaluate('testAlerts.length'), 5);
    await evaluate('undoVisibility();window.alert=window.originalAlert');
    assert.deepEqual(await evaluate('crops[selected].hidden'), ['id:signs']);
    await evaluate('document.getElementById("replacementFile").value="";document.getElementById("replacementFile").onchange({target:document.getElementById("replacementFile")})');
    assert.deepEqual(await evaluate('crops[selected].hidden'), ['id:signs'], 'canceling the picker leaves settings alone');
  });
  await t.test('missing IDs remain in settings and changed anonymous elements are never hidden by a stale path', async () => {
    await selectSVG('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="50" height="50" fill="red"/><g id="removed"><circle r="5"/></g></svg>', '舊圖層.svg');
    await evaluate('addCrop("rectangle",{x:0,y:0,w:90,h:90});crops[0].hidden=["path:0","id:removed"];renderAll()');
    await selectSVG('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="50" height="50" fill="red"/><g id="removed"><circle r="5"/></g></svg>', '相同圖層.svg', true);
    assert.equal(await evaluate('document.querySelector("#preview rect").style.display'), 'none', 'an unchanged anonymous element retains its visibility');
    assert.equal(await evaluate('document.getElementById("sourceNotice").hidden'), true);
    await selectSVG('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="80" height="80" fill="blue"/><g id="added"><circle r="6"/></g></svg>', '新圖層.svg', true);
    assert.equal(await evaluate('crops[0].hidden.includes("id:removed")'), true);
    assert.equal(await evaluate('document.getElementById("sourceNotice").textContent.includes("2 個")'), true);
    assert.equal(await evaluate('document.querySelector("#preview rect").getAttribute("fill")'), 'blue');
    assert.equal(await evaluate('document.querySelector("#preview rect").style.display'), '');
    assert.equal(await evaluate('cropEntry(crops[0])[1].includes("blue")'), true);
    await selectSVG(oldSVG, '全新工作.svg');
    assert.equal(await evaluate('crops.length'), 0, 'Open SVG still starts a fresh project');
    assert.equal(await evaluate('globalAngle'), 0);
    assert.equal(await evaluate('document.getElementById("sourceNotice").hidden'), true);
  });
  await t.test('legacy object crops keep the same frame when the matching object geometry changes', async () => {
    await selectSVG(oldSVG, '舊物件.svg');
    await evaluate('targetKey="id:road";addCrop("object");crops[0].angleOverride=25;crops[0].panX=4;renderAll()');
    const before = await evaluate('getRect(crops[0])');
    await selectSVG(newSVG, '新物件.svg', true);
    const after = await evaluate('getRect(crops[0])');
    for (const key of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(after[key] - before[key]) < 1e-8);
    assert.equal(await evaluate('crops[0].angleOverride'), 25);
    assert.equal(await evaluate('crops[0].panX'), 4);
    assert.equal(await evaluate('document.querySelector("#preview #road rect").getAttribute("fill")'), 'orange');
  });
  for (const [mode, expected] of [['disconnect', '請檢查網路連線'], ['missing', '完整部署'], ['malformed', '設定格式無效'], ['invalid', '設定格式無效']]) {
    await t.test('configuration problem ' + mode + ' keeps login disabled and explains the cause', async () => {
      configMode = mode;
      await command('Page.navigate', { url: origin + '/' });
      await until(() => evaluate('!!document.getElementById("githubUpload")?.onclick'));
      await evaluate('document.getElementById("githubUpload").click()');
      await until(() => evaluate('document.getElementById("githubStatus").textContent.includes(' + JSON.stringify(expected) + ')'));
      assert.equal(await evaluate('document.getElementById("githubSignIn").disabled'), true);
      assert.equal(await evaluate('document.getElementById("githubStatus").textContent.includes("Failed to fetch")'), false);
    });
  }
  configMode = 'ok'; ready = false;
  await t.test('an unready backend does not enable the login button', async () => {
    await command('Page.navigate', { url: origin + '/' });
    await until(() => evaluate('!!document.getElementById("githubUpload")?.onclick'));
    await evaluate('document.getElementById("githubUpload").click()');
    await until(() => evaluate('document.getElementById("githubStatus").textContent.includes("尚未啟用")'));
    assert.equal(await evaluate('document.getElementById("githubSignIn").disabled'), true);
  });
  ready = true;
  await command('Page.navigate', { url: origin + '/' });
  await until(() => evaluate('typeof loadSVG === "function" && !!document.getElementById("githubUpload").onclick'));
  await evaluate('loadSVG(\'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect x="10" y="10" width="120" height="80" fill="teal"/></svg>\',"原圖.svg"); addCrop("rectangle",{x:0,y:0,w:150,h:100}); crops[0].name="路口裁切";renderAll();document.getElementById("githubUpload").click()');
  await until(() => evaluate('!document.getElementById("githubSignIn").disabled'));
  await evaluate('document.getElementById("githubSignIn").click()');
  await until(() => evaluate('document.getElementById("githubAccount").textContent === "@collaborator" && !document.getElementById("githubTarget").disabled && !document.getElementById("githubDestination").disabled'));
  await evaluate('document.getElementById("githubTarget").value="materials";document.getElementById("githubTarget").dispatchEvent(new Event("change"))');
  await until(() => evaluate('document.getElementById("githubPath").textContent.includes("traffic-guide / materials") && !document.getElementById("githubDestination").disabled'));
  await evaluate('document.getElementById("githubFolder").value="02-路口管制";document.getElementById("githubFolder").dispatchEvent(new Event("change"))');
  await until(() => evaluate('document.getElementById("githubPath").textContent.includes("materials/02-路口管制") && !document.getElementById("githubPreview").disabled'));
  await evaluate('document.getElementById("githubPreview").click()');
  await until(() => evaluate('document.querySelectorAll("#githubFiles li").length === 2 && !document.getElementById("githubPreview").disabled'));
  assert.equal(await evaluate('document.getElementById("githubConfirm").disabled'), true, 'replacement requires an explicit checkbox');
  assert.equal(await evaluate('document.querySelector("#githubFiles li").textContent.includes("路口裁切.svg")'), true);
  await t.test('changing the source invalidates a previously reviewed GitHub upload', async () => {
    const before = await evaluate(cropState);
    await evaluate('document.getElementById("githubClose").click()');
    await selectSVG(newSVG, '原圖.svg', true);
    assert.equal(await evaluate(cropState), before);
    await evaluate('document.getElementById("githubUpload").click()');
    assert.equal(await evaluate('document.getElementById("githubConfirm").disabled'), true);
    assert.equal(await evaluate('document.querySelectorAll("#githubFiles li").length'), 0);
    await evaluate('document.getElementById("githubPreview").click()');
    await until(() => evaluate('document.querySelectorAll("#githubFiles li").length === 2 && !document.getElementById("githubPreview").disabled'));
  });
  await evaluate('document.getElementById("githubOverwrite").checked=true;document.getElementById("githubOverwrite").dispatchEvent(new Event("change"))');
  assert.equal(await evaluate('document.getElementById("githubConfirm").disabled'), false);
  if (process.env.SVG_UPLOAD_SCREENSHOT) {
    const screenshot = await command('Page.captureScreenshot', { format: 'png' });
    await writeFile(process.env.SVG_UPLOAD_SCREENSHOT, Buffer.from(screenshot.data, 'base64'));
  }
  await evaluate('document.getElementById("githubConfirm").click()');
  await until(() => evaluate('!document.getElementById("githubResult").hidden'));
  assert.equal(writes, 1);
  assert.ok(calls.find(call => call.path === '/upload').body.files[0].content.includes('data-version="new"'), 'GitHub receives the replacement SVG');
  const preview = calls.find(call => call.path === '/preview');
  assert.equal(preview.body.target, 'materials'); assert.equal(preview.body.folder, '02-路口管制');
  assert.deepEqual(preview.body.files.map(file => file.name), ['路口裁切.svg', '原圖-crops.json']);
  assert.equal(preview.body.files.some(file => file.name === '原圖.svg'), false);
  assert.equal(await evaluate('JSON.stringify(localStorage).includes("test-browser-session") || JSON.stringify(sessionStorage).includes("test-browser-session")'), false);

  // A failed navigation must not leave a stale, uploadable folder on screen.
  forbidFolder = true;
  await evaluate('document.getElementById("githubTarget").value="guide";document.getElementById("githubTarget").dispatchEvent(new Event("change"))');
  await until(() => evaluate('document.getElementById("githubStatus").textContent.includes("測試：資料夾讀取失敗")'));
  assert.equal(await evaluate('document.getElementById("githubPreview").disabled'), true);
  forbidFolder = false;
  await evaluate('document.getElementById("githubTarget").dispatchEvent(new Event("change"))');
  await until(() => evaluate('!document.getElementById("githubPreview").disabled'));
  await evaluate('document.getElementById("githubFolder").value="03-modules";document.getElementById("githubFolder").dispatchEvent(new Event("change"))');
  await until(() => evaluate('document.getElementById("githubPath").textContent.includes("media/03-modules") && !document.getElementById("githubPreview").disabled'));
  await evaluate('document.getElementById("githubPreview").click()');
  await until(() => evaluate('document.querySelectorAll("#githubFiles li").length === 2 && !document.getElementById("githubPreview").disabled'));
  conflict = true;
  await evaluate('document.getElementById("githubOverwrite").checked=true;document.getElementById("githubOverwrite").dispatchEvent(new Event("change"));document.getElementById("githubConfirm").click()');
  await until(() => evaluate('document.getElementById("githubStatus").textContent.includes("其他協作者已更新")'));
  assert.equal(await evaluate('document.getElementById("githubConfirm").disabled'), true);
  assert.equal(await evaluate('crops.length'), 1, 'a conflict must preserve the local crop');
  assert.equal(writes, 1, 'the conflicting upload must not produce a commit');
  assert.deepEqual(pageErrors, []);
});

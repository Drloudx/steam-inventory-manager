/* Steam 库存批量上架工具 —— 前端逻辑（无框架，纯 JS） */
(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var STORE_KEY = 'steam-bulk-lister-v1';
  var DEFAULT_WALLET = {
    currency: 23, currencyCode: 'CNY', currencySymbol: '¥',
    // 2025-12 后 Steam 中国区：最低可挂单 0.21 元；Steam/游戏两道手续费各最低 0.07 元
    feePercent: 0.05, feeMinimum: 7, feeBase: 0,
    publisherFeePercent: 0.10, currencyIncrement: 1, marketMinimum: 21, balance: null,
  };

  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (e) { saved = {}; }

  var state = {
    steamid: saved.steamid || '',
    lastSteamId: saved.lastSteamId || '',
    appid: saved.appid || '',
    contextid: saved.contextid || '2',
    cookie: saved.cookie || '',
    mode: saved.mode || 'discount',
    discount: saved.discount != null ? Number(saved.discount) : 20,
    buyOffset: saved.buyOffset != null ? Number(saved.buyOffset) : 0,
    fixedPrice: saved.fixedPrice != null ? Number(saved.fixedPrice) : 1,
    interval: saved.interval != null ? Number(saved.interval) : 1250,
    jitter: saved.jitter != null ? Number(saved.jitter) : 350,
    stack: saved.stack !== false,
    wallet: saved.wallet || null,
    cookiesByAccount: saved.cookiesByAccount || {},
    walletsByAccount: saved.walletsByAccount || {},
    identityByAccount: saved.identityByAccount || {},
    deviceByAccount: saved.deviceByAccount || {},
    legacyCookie: saved.legacyCookie || (saved.cookiesByAccount ? '' : (saved.cookie || '')),
    items: [],
    books: {},
    selected: new Set(),
    filter: '',
    running: false,
    stopRequested: false,
    priceBusy: false,
    stats: { total: 0, done: 0, ok: 0, pending: 0, err: 0 },
    games: [],
    accounts: [],
    listings: [],
    listingSelected: new Set(),
    listingsBusy: false,
    listingBooks: {},
    listingPriceBusy: false,
    confirmBusy: false,
  };

  function persist() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        steamid: state.steamid, appid: state.appid, contextid: state.contextid,
        lastSteamId: state.lastSteamId,
        cookie: state.cookie, mode: state.mode, discount: state.discount,
        buyOffset: state.buyOffset, fixedPrice: state.fixedPrice,
        interval: state.interval, jitter: state.jitter, stack: state.stack,
        wallet: state.wallet,
        cookiesByAccount: state.cookiesByAccount, walletsByAccount: state.walletsByAccount,
        identityByAccount: state.identityByAccount, deviceByAccount: state.deviceByAccount,
        legacyCookie: state.legacyCookie,
      }));
    } catch (e) {}
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  function money(cents) { return (state.wallet && state.wallet.currencySymbol || '¥') + (Number(cents) / 100).toFixed(2); }
  function wallet() { return state.wallet || DEFAULT_WALLET; }
  function publisherFor(item) {
    var p = Number(item.market_fee);
    if (Number.isFinite(p) && p > 0) return p;
    return wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10;
  }

  function toast(msg, kind) {
    var t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (kind === 'err' ? ' err' : '');
    t.classList.remove('hidden');
    clearTimeout(toast._h);
    toast._h = setTimeout(function () { t.classList.add('hidden'); }, 2600);
  }

  async function post(path, body) {
    var r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    var j = null;
    try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    if (j && j.error) throw new Error(j.error);
    return j;
  }

  function withTimeout(promise, ms, message) {
    return Promise.race([
      promise,
      new Promise(function (_, reject) { setTimeout(function () { reject(new Error(message || '请求超时')); }, ms); }),
    ]);
  }

  // Steam 的 sessionid 只是防 CSRF 的两端对齐值（认登录的是 steamLoginSecure）。
  // 登录后 Steam 偶尔不下发 sessionid：自己补一个 32 位随机值，同时写进 Cookie 和表单即可。
  function ensureSessionId(cookie) {
    if (cookie.indexOf('sessionid=') !== -1) return cookie;
    var arr = new Uint8Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (var i = 0; i < 16; i++) arr[i] = Math.floor(Math.random() * 256);
    var hex = Array.prototype.map.call(arr, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    return cookie.replace(/\s+$/, '') + '; sessionid=' + hex;
  }

  // ------------------------------------------------------------ 定价计算

  /**
   * 返回 { ok, buyerCents, sellerCents, fees, warn, why }
   * buyerCents = 买家看到并支付的价，sellerCents = 提交 sellitem 的 price（卖家到手）。
   */
  function computeRow(item) {
    if (!item.marketable) return { ok: false, why: '不可上架' };
    var book = state.books[item.market_hash_name];
    if (!book) return { ok: false, why: '未查价' };

    var buyerCents = 0;
    if (item.overrideCents != null && item.overrideCents > 0) {
      buyerCents = Math.round(item.overrideCents);
    } else if (state.mode === 'discount') {
      if (!book.lowestSell) return { ok: false, why: '无在售' };
      buyerCents = Math.max(1, Math.floor(book.lowestSell * (1 - state.discount / 100)));
    } else if (state.mode === 'buy') {
      if (book.highestBuy > 0) buyerCents = Math.max(1, Math.ceil(book.highestBuy * (1 + state.buyOffset / 100)));
      else if (book.lowestSell > 0) buyerCents = Math.max(1, book.lowestSell); // 无求购 → 按最低在售价兜底
      else return { ok: false, why: '无求购也无在售' };
    } else if (state.mode === 'fixed') {
      buyerCents = Math.max(1, Math.round(state.fixedPrice * 100));
    } else {
      return { ok: false, why: '未知模式' };
    }

    // Steam 有「最低可挂单价」（g_rgWalletInfo.wallet_market_minimum，中国区 ¥0.21）——再低挂不上去
    var minPriceCents = Number(wallet().marketMinimum) || 1;
    var hitFloor = false;
    if (buyerCents < minPriceCents) { buyerCents = minPriceCents; hitFloor = true; }

    var r = window.SteamPricing.fromBuyer(buyerCents, publisherFor(item), wallet());
    if (!r.ok) return { ok: false, why: '价格过低' };

    var warn = '';
    if (state.mode === 'buy' && !book.highestBuy && book.lowestSell) warn = '无求购，已按最低在售价兜底';
    else if (hitFloor) warn = '已到 Steam 最低可挂单价 ' + money(minPriceCents) + '，不能再低';
    else if (book.highestBuy && r.buyerCents <= book.highestBuy) warn = '≤最高求购，会立即成交';
    else if (book.lowestSell && r.buyerCents >= book.lowestSell) warn = '≥最低在售，不会排到首位';

    return {
      ok: true,
      buyerCents: r.buyerCents,
      sellerCents: r.sellerCents,
      fees: r.fees,
      exact: r.exact,
      warn: warn,
    };
  }

  // ------------------------------------------------------------ 渲染

  function statusLabel(item) {
    switch (item.status || 'idle') {
      case 'listed': return '<span class="st st-ok">已上架</span>';
      case 'pending': return '<span class="st st-pending">待手机确认</span>';
      case 'error': return '<span class="st st-err" title="' + esc(item.statusMsg || '') + '">失败</span>';
      case 'skipped': return '<span class="st st-skip">已跳过</span>';
      default: return '<span class="st st-idle">未处理</span>';
    }
  }

  function visibleItems() {
    var f = state.filter.trim().toLowerCase();
    if (!f) return state.items;
    return state.items.filter(function (it) {
      return (it.name || '').toLowerCase().includes(f) || (it.market_hash_name || '').toLowerCase().includes(f);
    });
  }

  function renderTable() {
    var items = visibleItems();
    var tbody = $('#item-tbody');
    var html = '';
    for (var i = 0; i < items.length; i++) {
      var it = items[i];
      var c = computeRow(it);
      var checked = state.selected.has(it.assetid);
      var priceVal = c.ok ? (c.buyerCents / 100).toFixed(2) : '';
      var low = state.books[it.market_hash_name] ? state.books[it.market_hash_name].lowestSell : 0;
      var high = state.books[it.market_hash_name] ? state.books[it.market_hash_name].highestBuy : 0;
      var icon = it.icon_url ? ('https://community.cloudflare.steamstatic.com/economy/image/' + encodeURIComponent(it.icon_url) + '/64fx64f') : '';
      var unavailable = !it.marketable;
      html += '<tr data-id="' + esc(it.assetid) + '" class="' + (checked ? 'selected ' : '') + (unavailable ? 'unavailable' : '') + '">'
        + '<td class="col-check"><input type="checkbox" class="sel" ' + (checked ? 'checked ' : '') + (unavailable ? 'disabled ' : '') + '></td>'
        + '<td class="col-icon">' + (icon ? '<img class="icon" loading="lazy" src="' + esc(icon) + '" alt="">' : '<div class="icon"></div>') + '</td>'
        + '<td class="name-cell"><div class="nm">' + esc(it.name) + '</div><div class="sub">' + esc(it.type || '') + ' · ' + esc(it.market_hash_name) + '</div></td>'
        + '<td class="num">' + it.amount + '</td>'
        + '<td class="num">' + (low ? money(low) : '—') + '</td>'
        + '<td class="num">' + (high ? money(high) : '—') + '</td>'
        + '<td class="num">' + (c.ok ? '<input class="price-in' + (it.overrideCents != null ? ' price-auto' : '') + '" data-id="' + esc(it.assetid) + '" type="number" step="0.01" value="' + priceVal + '" title="可直接改价（买家支付）；改回规则默认价即恢复自动">' : '<span class="price-warn">' + esc(c.why) + '</span>') + '</td>'
        + '<td class="num">' + (c.ok ? money(c.sellerCents) : '—') + (c.warn ? '<div class="price-warn">' + esc(c.warn) + '</div>' : '') + '</td>'
        + '<td>' + statusLabel(it) + '</td>'
        + '</tr>';
    }
    tbody.innerHTML = html;

    $('#count-badge').textContent = String(state.items.length);
    $('#empty-state').style.display = state.items.length ? 'none' : '';
    $('#table-wrap').hidden = !state.items.length;

    var allVisibleChecked = items.length > 0 && items.every(function (it) { return !it.marketable || state.selected.has(it.assetid); });
    $('#chk-all').checked = allVisibleChecked;

    updateSummary();
  }

  function selectedRows() {
    var out = [];
    state.items.forEach(function (it) { if (state.selected.has(it.assetid)) out.push(it); });
    return out;
  }

  function updateSummary() {
    var rows = selectedRows();
    var n = rows.length, units = 0, buyer = 0, seller = 0, bad = 0;
    rows.forEach(function (it) {
      var c = computeRow(it);
      if (!c.ok) { bad++; return; }
      var q = state.stack ? it.amount : 1;
      units += q; buyer += c.buyerCents * q; seller += c.sellerCents * q;
    });
    $('#summary').innerHTML = '已选 <b>' + n + '</b> 个条目（共 <b>' + units + '</b> 件）'
      + ' · 预计买家支付 <b>' + money(buyer) + '</b>'
      + ' · 你到手 <b>' + money(seller) + '</b>'
      + (bad ? ' · <span class="price-warn">' + bad + ' 个暂不可上架</span>' : '');

    var btn = $('#btn-start');
    var startLabel = $('#btn-start-label');
    if (startLabel) startLabel.textContent = '开始批量上架' + (n ? '（' + n + '）' : '');
    btn.disabled = state.running || n === 0;
  }

  function updateRuleExample() {
    var el = $('#rule-example');
    if (state.mode === 'discount') {
      var b = 1500;
      var dc = Math.floor(b * (1 - state.discount / 100));
      var r = window.SteamPricing.fromBuyer(dc, wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10, wallet());
      el.textContent = '示例：最低出售价 ' + money(1500) + ' → 低于 ' + state.discount + '% → 买家支付 ' + money(dc)
        + (r.ok ? '，你到手 ' + money(r.sellerCents) : '（价格过低）');
    } else if (state.mode === 'buy') {
      el.textContent = '按最高求购价加 ' + state.buyOffset + '%：会排到求购第一位；没有求购单时按最低在售价兜底（仍可单行改价）。';
    } else {
      el.textContent = '固定价：所有已选物品都按这个买家支付价挂出。';
    }
  }

  function updateConnPill() {
    var p = $('#conn-pill');
    if (state.wallet) { p.textContent = '已连接'; p.className = 'pill pill-on'; }
    else { p.textContent = '未连接'; p.className = 'pill pill-off'; }

    var info = $('#wallet-info');
    if (state.wallet) {
      var w = state.wallet;
      info.textContent = 'SteamID: ' + (state.steamid || '?')
        + '  ·  币种: ' + w.currencyCode + ' (' + w.currency + ')'
        + '  ·  余额: ' + money(w.balance != null ? w.balance : 0)
        + '\n手续费规则: Steam ' + (w.feePercent * 100).toFixed(2) + '% + 游戏 ' + (w.publisherFeePercent * 100).toFixed(2) + '%  (最低 ' + w.feeMinimum + ' 分)';
    } else info.textContent = '';
  }

  // ------------------------------------------------------------ 库存加载 / 查价

  async function loadInventory() {
    var steamid = $('#inp-steamid').value.trim();
    var appid = $('#inp-appid').value.trim();
    var contextid = $('#inp-contextid').value.trim() || '2';
    if (!steamid || !appid) { toast('请填 SteamID / AppID', 'err'); return; }

    state.steamid = steamid; state.appid = appid; state.contextid = contextid; persist();
    setLoadStatus('加载库存中…');
    try {
      var qs = new URLSearchParams({ steamid: steamid, appid: appid, contextid: contextid, cookie: state.cookie || '' });
      var j = null, lastErr = null;
      for (var attempt = 0; attempt < 2 && !j; attempt++) {
        try {
          var r = await fetch('/api/inventory?' + qs.toString());
          var jj = await r.json();
          if (!r.ok) throw new Error((jj && jj.error) || ('HTTP ' + r.status));
          j = jj;
        } catch (e) {
          lastErr = e;
          if (attempt < 1) await sleep(800);
        }
      }
      if (!j) throw lastErr;

      state.items = (j.items || []).map(function (x) {
        return Object.assign({}, x, { status: 'idle', statusMsg: '', overrideCents: null });
      });
      state.books = {};
      state.selected = new Set();
      syncGameCount();
      renderTable();
      setLoadStatus('已读取 ' + state.items.length + ' 条库存（未查价）');
      if (!state.items.length) toast('库存为空（可能此 AppID 的库存未公开/未登录）', 'err');
    } catch (e) {
      setLoadStatus('加载失败: ' + e.message, true);
      toast('加载库存失败: ' + e.message, 'err');
    }
  }

  function setLoadStatus(t, isErr) {
    var el = $('#load-status');
    el.textContent = t;
    el.className = 'status-text' + (isErr ? ' err' : '');
  }

  async function refreshPrices() {
    if (state.priceBusy) return;
    var names = [];
    state.items.forEach(function (it) { if (it.marketable && it.market_hash_name && !names.includes(it.market_hash_name)) names.push(it.market_hash_name); });
    if (!names.length) { toast('没有可查价的物品'); return; }

    state.priceBusy = true;
    $('#btn-refresh-prices').disabled = true;
    var ok = 0, err = 0;
    for (var i = 0; i < names.length; i++) {
      if (state.stopRequested) break;
      setLoadStatus('查价 ' + (i + 1) + '/' + names.length + '：' + names[i].slice(0, 30));
      try {
        var j = await post('/api/orderbook', { appid: Number(state.appid), marketHashName: names[i], cookie: state.cookie || '',
            currency: state.wallet ? state.wallet.currency : 0, country: state.wallet ? (state.wallet.country || '') : '' });
        state.books[names[i]] = j; ok++;
      } catch (e) {
        err++;
        if (String(e.message || '').indexOf('429') !== -1) await sleep(30000);
      }
      if (i < names.length - 1) await sleep(state.interval + Math.floor(Math.random() * state.jitter));
    }
    state.priceBusy = false;
    $('#btn-refresh-prices').disabled = false;
    setLoadStatus('查价完成：' + ok + ' 个有价' + (err ? '，' + err + ' 个失败' : ''));
    renderTable();
  }

  // ------------------------------------------------------------ 本机 Steam 账号 / 游戏库存

  async function getJson(path) {
    var r = await fetch(path);
    var j = null; try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    if (j && j.error) throw new Error(j.error);
    return j;
  }

  function renderAccountSide() {
    var box = $('#side-account-list'); if (!box) return;
    var list = state.accounts || [];
    var cnt = $('#side-account-count'); if (cnt) cnt.textContent = String(list.length);
    if (!list.length) { box.innerHTML = '<div class="side-empty">点「一键获取本机 Steam 账号」</div>'; return; }
    box.innerHTML = list.map(function (a) {
      var sid = String(a.steamid || '');
      var w = state.walletsByAccount[sid] || null;
      var has = !!state.cookiesByAccount[sid];
      var active = String(state.steamid) === sid;
      var bal = w ? ((w.currencySymbol || '') + (Number(w.balance || 0) / 100).toFixed(2)) : '—';
      return '<button type="button" class="side-account' + (active ? ' active' : '') + '" data-sid="' + esc(sid) + '" title="' + esc(sid) + '">'
        + '<div class="sa-top"><span class="sa-name">' + esc(a.personaName || a.accountName || sid) + '</span><span class="sa-dot' + (has ? ' ok' : '') + '"></span></div>'
        + '<div class="sa-sub">' + esc(a.accountName || '') + ' · ' + esc(sid) + '</div>'
        + '<div class="sa-sub">' + (has ? '已绑 Cookie' : '未绑 Cookie') + ' · ' + esc(bal) + '</div></button>';
    }).join('');
  }

  async function autoGetLocalSteam() {
    var el = $('#localsteam-status');
    el.textContent = '读取本机 Steam 账号…'; el.className = 'status-text';
    $('#btn-localsteam').disabled = true;
    try {
      var r = await getJson('/api/localsteam');
      // 旧版只有一个「全局 cookie」：验证它属于哪个 SteamID 就绑到那个账号上（一次性迁移）
      if (state.legacyCookie && Object.keys(state.cookiesByAccount).length === 0) {
        try {
          var w = await post('/api/wallet', { cookie: state.legacyCookie });
          if (w.steamid) {
            state.cookiesByAccount[w.steamid] = state.legacyCookie;
            state.walletsByAccount[w.steamid] = w.wallet;
            state.legacyCookie = '';
          }
        } catch (e) {}
      }
      var accounts = r.accounts || [];
      state.accounts = accounts;
      var sel = $('#inp-local-account');
      sel.innerHTML = accounts.length
        ? accounts.map(function (a) {
          return '<option value="' + esc(a.steamid) + '">' + esc(a.personaName || a.accountName || a.steamid)
            + (a.accountName ? ' (' + esc(a.accountName) + ')' : '') + ' · ' + esc(a.steamid)
            + (a.steamid === r.activeSteamId ? ' · 自动登录' : '') + '</option>';
        }).join('')
        : '<option value="">未找到本机账号</option>';
      var pick = accounts.find(function (a) { return a.steamid === state.lastSteamId; })
        || accounts.find(function (a) { return a.steamid === r.activeSteamId; }) || accounts[0];
      if (!pick) throw new Error('loginusers.vdf 里没有账号');
      sel.value = pick.steamid;

      activateAccount(pick.steamid);
      renderAccountSide();
      el.textContent = '已读取 ' + accounts.length + ' 个本机账号（' + (pick.personaName || pick.accountName) + '）';
      el.className = 'status-text ok';
      $('#account-hint').textContent = '已读取本机账号 · 选择游戏后自动加载库存';
      await loadGames(pick.steamid);
    } catch (e) {
      el.textContent = e.message; el.className = 'status-text err';
      toast('读取本机 Steam 账号失败: ' + e.message, 'err');
    } finally {
      $('#btn-localsteam').disabled = false;
    }
  }

  async function loadGames(steamid) {
    var sel = $('#inp-game');
    sel.innerHTML = '<option value="">读取中…</option>';
    var j = null, lastErr = null;
    var gck = (state.cookiesByAccount && state.cookiesByAccount[steamid]) || state.cookie || '';
    for (var attempt = 0; attempt < 3 && !j; attempt++) {
      try {
        j = await getJson('/api/games?steamid=' + encodeURIComponent(steamid)
          + (gck ? '&cookie=' + encodeURIComponent(gck) : ''));
      } catch (e) {
        lastErr = e;
        if (attempt < 2) await sleep(1000);
      }
    }
    if (!j) {
      // 请求失败时退回上一次成功读到的游戏列表
      var cached = null;
      try { cached = JSON.parse(localStorage.getItem('smb-games-' + steamid) || 'null'); } catch (e) {}
      if (cached && cached.length) {
        state.games = cached;
        sel.innerHTML = '<option value="">— 请选择游戏 —</option>' + state.games.map(function (g) {
          return '<option value="' + g.appid + '|' + esc(g.contextid) + '">' + esc(g.name) + '（' + (g.asset_count || 0) + ' 件）</option>';
        }).join('');
        sel.value = '';
        $('#load-status').textContent = '游戏列表请求失败，已用上次缓存的 ' + state.games.length + ' 个游戏';
        toast('读取游戏列表失败，已用上次缓存的游戏列表', 'err');
      } else {
        sel.innerHTML = '<option value="">读取游戏列表失败（点一键获取重试）</option>';
        toast('读取游戏列表失败: ' + (lastErr && lastErr.message ? lastErr.message : lastErr), 'err');
      }
      return;
    }
    state.games = j.games || [];
    if (!state.games.length) { sel.innerHTML = '<option value="">没有可读的库存</option>'; $('#load-status').textContent = '该账号库存为空'; return; }
    try { localStorage.setItem('smb-games-' + steamid, JSON.stringify(state.games)); } catch (e) {}
    sel.innerHTML = '<option value="">— 请选择游戏 —</option>' + state.games.map(function (g) {
      return '<option value="' + g.appid + '|' + esc(g.contextid) + '">' + esc(g.name) + '（' + (g.asset_count || 0) + ' 件）</option>';
    }).join('');
    sel.value = '';
    $('#load-status').textContent = '已读取 ' + state.games.length + ' 个有库存的游戏，请选择要查看库存的游戏';
    $('#load-status').className = 'status-text';
  }

  async function useLocalAccount() {
    var steamid = $('#inp-local-account').value;
    if (!steamid) return;
    activateAccount(steamid);
    var ops = $('#inp-local-account').options[$('#inp-local-account').selectedIndex];
    $('#localsteam-status').textContent = '已切换：' + (ops ? ops.textContent : steamid);
    $('#localsteam-status').className = 'status-text ok';
    $('#account-hint').textContent = state.cookie
      ? '已切换账号 · 该账号已绑定 Cookie'
      : '已切换账号 · 该账号未绑定 Cookie，请到「连接设置」粘贴';
    await loadGames(steamid);
  }

  // 切号时：把该账号自己的 Cookie / 钱包 / 库存 / 挂单一并切过去，不再沿用上一个号
  function activateAccount(steamid) {
    state.steamid = steamid;
    state.lastSteamId = steamid;
    $('#inp-steamid').value = steamid;
    state.cookie = state.cookiesByAccount[steamid] || '';
    state.wallet = state.walletsByAccount[steamid] || null;
    state.items = []; state.books = {}; state.selected = new Set();
    state.listings = []; state.listingSelected = new Set(); state.listingBooks = {};
    state.games = []; $('#inp-game').innerHTML = '<option value="">— 请选择游戏 —</option>';
    renderTable(); renderListings();
    updateConnPill(); updateRuleExample(); updateSummary();
    renderAccountSide();
    persist();
  }

  async function useGameSelect() {
    var v = $('#inp-game').value;
    if (!v) return;
    var parts = v.split('|');
    state.appid = parts[0]; state.contextid = parts[1] || '2';
    $('#inp-appid').value = state.appid; $('#inp-contextid').value = state.contextid; persist();
    await loadInventory();
    if (state.items.length) await refreshPrices();
  }

  // 游戏下拉里的「N 件」跟着当前库存实时更新（卖掉/下架后不会再显示旧数量）
  function syncGameCount() {
    if (!state.games || !state.games.length) return;
    var g = state.games.find(function (x) { return String(x.appid) === String(state.appid) && String(x.contextid) === String(state.contextid); });
    if (g) g.asset_count = state.items.length;
    var sel = $('#inp-game'); if (!sel) return;
    var cur = sel.value;
    sel.innerHTML = '<option value="">— 请选择游戏 —</option>' + state.games.map(function (x) {
      return '<option value="' + x.appid + '|' + esc(x.contextid) + '">' + esc(x.name) + '（' + (x.asset_count || 0) + ' 件）</option>';
    }).join('');
    sel.value = cur;
  }

  // ------------------------------------------------------------ 我的挂单 / 批量下架

  // QueryMyListings 的 listing.price 是「你到手」（已扣手续费），fee 是买家另付的手续费；
  // 买家真正看到/支付的挂单价 = price + fee（例如 7 + 14 = 21 分 = ¥0.21）。
  function listingBuyerCents(x) { return (Number(x.price) || 0) + (Number(x.fee) || 0); }

  function normalizeListing(raw) {
    raw = raw || {};
    var l = raw.listing || raw;
    var d = raw.description || l.description || raw;
    var asset = l.asset || raw.asset || {};
    var id = l.listingid != null ? l.listingid : (l.listing_id != null ? l.listing_id : (l.id != null ? l.id : (raw.listingid != null ? raw.listingid : raw.listing_id)));
    return {
      listingid: String(id == null ? '' : id),
      price: Number(l.price != null ? l.price : (raw.price != null ? raw.price : 0)) || 0,
      name: d.name || raw.name || l.name || '',
      market_hash_name: d.market_hash_name || raw.market_hash_name || '',
      amount: Number(asset.amount || l.amount || 1) || 1,
      time_created: Number(l.time_created || raw.time_created || 0) || 0,
      currencyid: Number(l.currencyid || l.converted_currencyid || raw.currencyid || 0) || 0,
      appid: Number(asset.appid || d.appid || 0) || 0,
      fee: Number(l.fee != null ? l.fee : 0) || 0,
      publisherFeePercent: Number(l.publisher_fee_percent != null ? l.publisher_fee_percent : NaN),
    };
  }

  function fmtTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts * 1000);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleString('zh-CN', { hour12: false });
  }

  function renderListings() {
    var rows = state.listings;
    $('#listings-count-badge').textContent = String(rows.length);
    $('#listings-empty').style.display = rows.length ? 'none' : '';
    $('#listings-wrap').hidden = !rows.length;
    var tb = $('#listings-tbody');
    var html = '';
    rows.forEach(function (x) {
      var id = x.listingid;
      var checked = state.listingSelected.has(id);
      var bk = state.listingBooks[(x.appid || '') + '|' + (x.market_hash_name || '')] || null;
      var lowHtml = '—', highHtml = '—';
      var buyerCents = listingBuyerCents(x);
      if (bk) {
        if (bk.lowestSell) lowHtml = money(bk.lowestSell) + (buyerCents > bk.lowestSell ? ' <span class="price-warn">被压价</span>' : '');
        if (bk.highestBuy) highHtml = money(bk.highestBuy) + (bk.highestBuy >= buyerCents ? ' <span class="price-warn">可成交</span>' : '');
      }
      html += '<tr data-lid="' + esc(id) + '" class="' + (checked ? 'selected' : '') + '">'
        + '<td class="col-check"><input type="checkbox" class="listing-sel" ' + (checked ? 'checked ' : '') + '></td>'
        + '<td class="name-cell"><div class="nm">' + esc(x.name || x.market_hash_name || '(未知)') + '</div><div class="sub">' + esc(x.market_hash_name || '') + '</div></td>'
        + '<td class="num">' + money(buyerCents) + '<div class="sub">你到手 ' + money(x.price) + '</div></td>'
        + '<td class="num">' + lowHtml + '</td>'
        + '<td class="num">' + highHtml + '</td>'
        + '<td class="num"><input class="price-in reprice-in" data-lid="' + esc(id) + '" type="number" step="0.01" value="' + (buyerCents / 100).toFixed(2) + '"></td>'
        + '<td><button type="button" class="btn sm reprice-btn" data-lid="' + esc(id) + '">改价</button></td>'
        + '<td class="num">' + x.amount + '</td>'
        + '<td>' + fmtTime(x.time_created) + '</td><td class="muted">' + esc(id) + '</td></tr>';
    });
    tb.innerHTML = html;
    $('#chk-listings-all').checked = rows.length > 0 && rows.every(function (x) { return state.listingSelected.has(x.listingid); });
    $('#chk-listings-head').checked = $('#chk-listings-all').checked;
    updateCancelBtn();
  }

  function updateCancelBtn() {
    var n = state.listingSelected.size;
    var b = $('#btn-cancel-selected');
    b.textContent = '下架选中 (' + n + ')';
    b.disabled = n === 0 || state.listingsBusy;
  }

  async function loadListings() {
    if (state.listingsBusy) return;
    if (!state.cookie) { toast('读取挂单需要在「连接设置」里保存 Cookie', 'err'); openSettings(); return; }
    state.listingsBusy = true;
    $('#btn-load-listings').disabled = true;
    $('#listings-status').textContent = '读取挂单中…'; $('#listings-status').className = 'status-text';
    try {
      var all = [], start = 0, total = 0;
      for (var page = 0; page < 200; page++) {
        var j = await post('/api/listings', { cookie: state.cookie, start: start, count: 50, category: 'active' });
        total = Number(j.total || 0);
        var items = j.items || [];
        if (!items.length) break;
        all = all.concat(items);
        if (all.length >= total) break;
        start += 50;
        await sleep(200);
      }
      state.listings = all.map(normalizeListing).filter(function (x) { return x.listingid; });
      state.listingSelected = new Set();
      state.listingBooks = {};
      renderListings();
      $('#listings-status').textContent = '读取到 ' + state.listings.length + ' 条在售挂单';
      showLog('已读取我的挂单：' + state.listings.length + ' 条');
      if (state.listings.length) await refreshListingPrices();
    } catch (e) {
      $('#listings-status').textContent = e.message; $('#listings-status').className = 'status-text err';
      toast('读取挂单失败: ' + e.message, 'err');
    } finally {
      state.listingsBusy = false; $('#btn-load-listings').disabled = false; updateCancelBtn();
    }
  }

  async function refreshListingPrices() {
    if (state.listingPriceBusy) return;
    if (!state.listings.length) { toast('先点「读取我的挂单」', 'err'); return; }
    var seen = {}, keys = [];
    state.listings.forEach(function (x) {
      if (!x.market_hash_name) return;
      var k = (x.appid || 0) + '|' + x.market_hash_name;
      if (!seen[k]) { seen[k] = x; keys.push(k); }
    });
    if (!keys.length) { toast('没有可查价的挂单'); return; }
    state.listingPriceBusy = true;
    $('#btn-refresh-listing-prices').disabled = true;
    var ok = 0, err = 0;
    for (var i = 0; i < keys.length; i++) {
      var x = seen[keys[i]];
      $('#listings-status').textContent = '查价 ' + (i + 1) + '/' + keys.length + '：' + x.market_hash_name.slice(0, 30);
      try {
        var j = await post('/api/orderbook', { appid: Number(x.appid || state.appid) || 0, marketHashName: x.market_hash_name,
            cookie: state.cookie || '', currency: state.wallet ? state.wallet.currency : 0, country: state.wallet ? (state.wallet.country || '') : '' });
        state.listingBooks[keys[i]] = j; ok++;
      } catch (e) {
        err++;
        if (String(e.message || '').indexOf('429') !== -1) await sleep(30000);
      }
      if (i < keys.length - 1) await sleep(state.interval + Math.floor(Math.random() * state.jitter));
    }
    state.listingPriceBusy = false;
    $('#btn-refresh-listing-prices').disabled = false;
    $('#listings-status').textContent = '已刷新价格：' + ok + ' 个' + (err ? '，' + err + ' 个失败' : '');
    renderListings();
  }

  async function cancelSelectedListings() {
    if (state.listingsBusy) return;
    var ids = Array.from(state.listingSelected);
    if (!ids.length) return;
    if (!window.confirm('确认下架选中的 ' + ids.length + ' 条挂单？\n下架后物品会回到库存，可以重新上架。')) return;
    state.listingsBusy = true; updateCancelBtn(); $('#btn-load-listings').disabled = true;
    var ok = 0, fail = 0;
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      try {
        var resp = await post('/api/cancel', { cookie: state.cookie, listingid: id });
        var d = resp.data;
        var good = d === 1 || (d && (d.data === 1 || d.success === true || d.eResult === 1));
        if (good) {
          ok++; state.listingSelected.delete(id);
          state.listings = state.listings.filter(function (x) { return x.listingid !== id; });
          showLog('已下架 listingid=' + id);
        } else {
          fail++; showLog('下架失败 listingid=' + id + '：' + JSON.stringify(d).slice(0, 200));
        }
      } catch (e) {
        fail++; showLog('下架报错 listingid=' + id + '：' + e.message);
      }
      renderListings();
      if (i < ids.length - 1) await sleep(800);
    }
    state.listingsBusy = false; $('#btn-load-listings').disabled = false;
    $('#listings-status').textContent = '下架完成：成功 ' + ok + '，失败 ' + fail;
    toast('下架完成：成功 ' + ok + '，失败 ' + fail);
    renderListings();
    if (ok > 0 && state.appid) await loadInventory(); // 下架后物品回库存：顺手刷新当前游戏库存列表
  }

  async function repriceListing(id, val) {
    if (state.listingsBusy) return;
    var x = null;
    state.listings.forEach(function (t) { if (t.listingid === id) x = t; });
    if (!x) return;
    var buyerCents = Math.round(Number(String(val).trim()) * 100);
    if (!(buyerCents > 0)) { toast('请输入新价格（买家支付，元）', 'err'); return; }
    // 输入的是「买家支付」，UpdateSellListingPrice 的 price 参数是「你到手」→ 用同一套手续费反推
    var pubPct = isFinite(x.publisherFeePercent) ? x.publisherFeePercent : (wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10);
    var pr = window.SteamPricing.fromBuyer(buyerCents, pubPct, wallet());
    if (!pr.ok) { toast('这个买家价太低，算不出可挂的到手价', 'err'); return; }
    var cents = pr.sellerCents;
    var cid = x.currencyid || (state.wallet && state.wallet.currency ? 2000 + Number(state.wallet.currency) : 0);
    state.listingsBusy = true; updateCancelBtn(); $('#btn-load-listings').disabled = true;
    try {
      var resp = await post('/api/reprice', { cookie: state.cookie, listingid: id, price: cents, currency: cid });
      var dd = resp.data || {};
      var root = dd && dd.data ? dd.data : dd;
      var good = dd === 1 || (root && (root.eResult === 1 || root.eResult === '1' || root.success === true || root.success === 1));
      if (good) {
        if (root && (root.bRequiresConfirmation === true || root.bRequiresConfirmation === 1)) {
          showLog('改价已提交，待手机 Steam 令牌确认 listingid=' + id + ' → 买家支付 ' + money(buyerCents) + ' / 你到手 ' + money(cents));
          $('#listings-status').textContent = '改价已提交，请到手机 Steam 令牌 → 确认 里确认';
          toast('改价已提交，待手机确认');
          if (state.identityByAccount[state.steamid]) autoConfirmPending();
        } else {
          x.price = cents; x.fee = buyerCents - cents;
          showLog('已改价 listingid=' + id + ' → 买家支付 ' + money(buyerCents) + ' / 你到手 ' + money(cents));
          $('#listings-status').textContent = '改价成功：买家支付 ' + money(buyerCents) + ' / 你到手 ' + money(cents);
          toast('已改价 → ' + money(buyerCents));
        }
      } else {
        showLog('改价失败 listingid=' + id + '：' + JSON.stringify(dd).slice(0, 200));
        toast('改价失败: ' + JSON.stringify(dd).slice(0, 120), 'err');
      }
    } catch (e) {
      showLog('改价报错 listingid=' + id + '：' + e.message); toast('改价失败: ' + e.message, 'err');
    }
    state.listingsBusy = false; $('#btn-load-listings').disabled = false; updateCancelBtn(); renderListings();
  }

  // ------------------------------------------------------------ 连接设置

  function openSettings() {
    $('#inp-cookie').value = state.cookie || '';
    $('#inp-identity-secret').value = state.identityByAccount[state.steamid] || '';
    $('#inp-device-id').value = state.deviceByAccount[state.steamid] || '';
    $('#modal-settings').classList.remove('hidden');
  }
  function closeSettings() { $('#modal-settings').classList.add('hidden'); }

  function saveIdentitySecret() {
    if (!state.steamid) { toast('先选一个 SteamID', 'err'); return; }
    var sec = $('#inp-identity-secret').value.trim();
    var dev = $('#inp-device-id').value.trim();
    if (sec) state.identityByAccount[state.steamid] = sec; else delete state.identityByAccount[state.steamid];
    if (dev) state.deviceByAccount[state.steamid] = dev; else delete state.deviceByAccount[state.steamid];
    persist();
    $('#identity-status').textContent = sec ? '已保存（该账号 identity_secret）' : '已清空';
    $('#identity-status').className = 'status-text ok';
  }

  var steamLoginBusy = false;

  async function startSteamLogin() {
    if (steamLoginBusy) return;
    steamLoginBusy = true;
    $('#btn-steam-login').disabled = true;
    var el = $('#login-status');
    el.className = 'status-text';
    el.textContent = '正在打开 Steam 登录窗口…';
    try {
      var r = await post('/api/login/start', {});
      el.textContent = '登录窗口已打开 — 请在弹出的 Chrome 窗口里登录 Steam…';
      for (var i = 0; i < 360; i++) {
        await sleep(1200);
        var s;
        try { s = await getJson('/api/login/status?session=' + encodeURIComponent(r.session)); } catch (e) { continue; }
        if (s.state === 'loggedin') {
          s.cookie = ensureSessionId(s.cookie);
          $('#inp-cookie').value = s.cookie;
          if (s.steamid) {
            state.steamid = s.steamid; $('#inp-steamid').value = s.steamid;
            state.cookie = s.cookie;
            state.cookiesByAccount[s.steamid] = s.cookie;
            persist();
          }
          el.textContent = '已拿到 Cookie，正在验证登录…';
          await saveAndVerifyCookie();
          el.textContent = $('#wallet-status').textContent.indexOf('登录有效') !== -1
            ? ('登录成功，Cookie 已自动绑定到 ' + state.steamid)
            : ('Cookie 已保存，但钱包验证：' + $('#wallet-status').textContent);
          break;
        }
        if (s.state === 'timeout' || s.state === 'notfound' || s.state === 'error') { el.textContent = s.error || s.message || '登录已取消'; break; }
        el.textContent = s.message || '等待登录…';
      }
    } catch (e) {
      el.textContent = e.message; el.className = 'status-text err';
    } finally {
      steamLoginBusy = false; $('#btn-steam-login').disabled = false;
    }
  }

  async function saveAndVerifyCookie() {
    var cookie = $('#inp-cookie').value.trim();
    if (!cookie) { $('#wallet-status').textContent = '请先粘贴 Cookie'; $('#wallet-status').className = 'status-text err'; return; }
    cookie = ensureSessionId(cookie); $('#inp-cookie').value = cookie;
    $('#wallet-status').textContent = '验证中…'; $('#wallet-status').className = 'status-text';
    try {
      var j = await withTimeout(post('/api/wallet', { cookie: cookie }), 20000, '钱包验证请求超时（20s）');
      var sid = j.steamid || state.steamid;
      state.steamid = sid; $('#inp-steamid').value = sid;
      state.cookie = cookie;
      state.wallet = j.wallet;
      state.cookiesByAccount[sid] = cookie;   // Cookie 按 SteamID 绑定，切号不串
      state.walletsByAccount[sid] = j.wallet;
      state.lastSteamId = sid;
      var lsel = $('#inp-local-account');
      for (var li = 0; li < lsel.options.length; li++) { if (lsel.options[li].value === sid) { lsel.value = sid; break; } }
      persist();
      post('/api/extraaccount', { steamid: sid })
        .then(function () { return getJson('/api/localsteam'); })
        .then(function (r) { state.accounts = r.accounts || []; renderAccountSide(); })
        .catch(function () {});
      $('#wallet-status').textContent = '登录有效';
      $('#wallet-status').className = 'status-text ok';
      $('#account-hint').textContent = '已连接 · SteamID ' + state.steamid + ' · ' + state.wallet.currencyCode;
      updateConnPill(); updateRuleExample(); renderTable(); updateSummary();
      toast('连接成功，钱包 ' + money(state.wallet.balance || 0));
      loadGames(sid).catch(function () {});   // 验证通过后顺手把游戏列表拉起来（这次带 Cookie 走 /my/inventory）
    } catch (e) {
      $('#wallet-status').textContent = e.message;
      $('#wallet-status').className = 'status-text err';
      state.wallet = null;
      updateConnPill();
    }
  }

  async function autoConfirmPending() {
    if (state.confirmBusy) return;
    var sec = state.identityByAccount[state.steamid] || '';
    if (!sec) { toast('先在「连接设置」填手机令牌 identity_secret', 'err'); openSettings(); return; }
    state.confirmBusy = true; $('#btn-auto-confirm').disabled = true;
    try {
      var j = await post('/api/confirm/auto', { cookie: state.cookie, steamid: state.steamid,
        identity_secret: sec, device_id: state.deviceByAccount[state.steamid] || '' });
      if (j.success === false) {
        showLog('自动手机确认失败：' + (j.raw || 'identity_secret/device_id 不对'));
        toast('自动手机确认失败：' + (j.raw || 'identity_secret 不对'), 'err');
      } else {
        showLog('自动手机确认：待确认 ' + (j.total || 0) + ' 条，已确认 ' + (j.accepted || 0) + ' 条');
        toast('自动手机确认：' + (j.accepted || 0) + '/' + (j.total || 0) + ' 条已确认');
        if (j.errors && j.errors.length) showLog('  确认报错：' + JSON.stringify(j.errors).slice(0, 200));
      }
    } catch (e) {
      showLog('自动手机确认报错：' + e.message); toast('自动手机确认失败: ' + e.message, 'err');
    }
    state.confirmBusy = false; $('#btn-auto-confirm').disabled = false;
  }

  // ------------------------------------------------------------ 批量执行

  function showLog(line) {
    var box = $('#log-box');
    var t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    box.textContent += '[' + t + '] ' + line + '\n';
    box.scrollTop = box.scrollHeight;
  }

  function updateProgress() {
    var s = state.stats;
    $('#progress-text').textContent = '进度 ' + s.done + '/' + s.total + ' · 成功 ' + s.ok + ' · 待确认 ' + s.pending + ' · 失败 ' + s.err;
    $('#progress-bar').style.width = (s.total ? Math.round(100 * s.done / s.total) : 0) + '%';
  }

  async function startBatch() {
    if (state.running) return;
    if (!state.cookie) { toast('请先在「连接设置」里保存 Cookie', 'err'); openSettings(); return; }

    var targets = selectedRows().filter(function (it) { return it.marketable && it.status !== 'listed' && it.status !== 'pending'; });
    var valid = targets.filter(function (it) { return computeRow(it).ok; });
    if (!valid.length) { toast('没有可上架的已选物品（先查价/选物品）', 'err'); return; }

    if (!window.confirm('将批量上架 ' + valid.length + ' 个条目。\n\n请确认：这是你本人的 Steam 账号，价格无误。\n开始后按顺序提交，随时可以点停止。')) return;

    state.running = true;
    state.stopRequested = false;
    state.stats = { total: valid.length, done: 0, ok: 0, pending: 0, err: 0 };
    $('#btn-start').disabled = true;
    $('#btn-stop').hidden = false;
    $('#progress-wrap').hidden = false;
    $('#run-status').textContent = '运行中…';
    updateProgress();

    for (var i = 0; i < valid.length; i++) {
      if (state.stopRequested) break;
      var it = valid[i];
      var c = computeRow(it);
      if (!c.ok) { it.status = 'skipped'; state.stats.done++; updateProgress(); renderTable(); continue; }

      showLog('上架「' + it.name + '」×' + (state.stack ? it.amount : 1) + ' — 买家支付 ' + money(c.buyerCents) + ' / 到手 ' + money(c.sellerCents));
      var done = false;
      for (var attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          var resp = await post('/api/sell', {
            cookie: state.cookie,
            steamid: state.steamid,
            appid: state.appid,
            contextid: state.contextid,
            assetid: it.assetid,
            amount: state.stack ? it.amount : 1,
            price: c.sellerCents,
            referer: 'https://steamcommunity.com/profiles/' + state.steamid + '/inventory',
          });
          if (resp.status === 429) {
            var wait = 30 + Math.floor(Math.random() * 30);
            showLog('  ↳ 429 被限流，等待 ' + wait + ' 秒后重试（第 ' + attempt + ' 次）');
            await sleep(wait * 1000); continue;
          }
          var d = resp.data || {};
          var ok = d.success === true || d.success === 1 || d.success === '1';
          if (ok) {
            if (d.requires_confirmation || d.needs_mobile_confirmation || d.needs_email_confirmation) {
              it.status = 'pending'; it.statusMsg = '等待手机确认';
              state.stats.pending++;
              showLog('  ↳ 已提交，等待手机 Steam 确认');
            } else {
              it.status = 'listed'; it.statusMsg = '已上架';
              state.stats.ok++;
              showLog('  ↳ 成功上架' + (d.listingid ? ' listingid=' + d.listingid : ''));
              // 已上架成功 → 从库存清单移除，不再占着位置/被重复选中
              state.selected.delete(it.assetid);
              state.items = state.items.filter(function (x) { return x.assetid !== it.assetid; });
              syncGameCount();
            }
            done = true; break;
          }
          var msg = d.message || resp.text || ('HTTP ' + resp.status);
          showLog('  ↳ 失败：' + msg);
          it.status = 'error'; it.statusMsg = String(msg).slice(0, 200); state.stats.err++;
          done = true;
        } catch (e) {
          showLog('  ↳ 请求错误：' + e.message + (attempt < 3 ? '，重试…' : ''));
          if (attempt >= 3) { it.status = 'error'; it.statusMsg = e.message; state.stats.err++; }
          else await sleep(2000);
        }
      }
      state.stats.done++;
      updateProgress(); renderTable();
      if (i < valid.length - 1) await sleep(state.interval + Math.floor(Math.random() * state.jitter));
    }

    state.running = false;
    $('#btn-stop').hidden = true;
    $('#run-status').textContent = state.stopRequested ? '已停止'
      : (state.stats.pending ? '完成（还有 ' + state.stats.pending + ' 条待手机确认，确认后请重新加载库存）' : '完成');
    $('#btn-start').disabled = false;
    updateSummary();
    syncGameCount();
    showLog(state.stopRequested ? '已停止（已发出去的请求仍然有效）' : '批量上架结束。');
    toast('批量上架结束：成功 ' + state.stats.ok + '，待确认 ' + state.stats.pending + '，失败 ' + state.stats.err);
    if (state.stats.pending > 0 && (state.identityByAccount[state.steamid] || '')) {
      showLog('有待确认 ' + state.stats.pending + ' 条 → 自动手机确认…');
      await autoConfirmPending();
    }
  }

  // ------------------------------------------------------------ 事件绑定

  function bind() {
    // 页面值回填
    $('#inp-steamid').value = state.steamid;
    $('#inp-appid').value = state.appid;
    $('#inp-contextid').value = state.contextid;
    $('#inp-discount').value = state.discount;
    $('#inp-buyoffset').value = state.buyOffset;
    $('#inp-fixed').value = state.fixedPrice;
    $('#inp-interval').value = state.interval;
    $('#inp-jitter').value = state.jitter;
    $('#chk-stack').checked = state.stack;

    document.querySelectorAll('input[name="pricemode"]').forEach(function (r) {
      r.checked = r.value === state.mode;
      r.addEventListener('change', function () {
        state.mode = this.value; persist(); markRadio(); updateRuleExample(); renderTable();
      });
    });
    markRadio();

    $('#inp-discount').addEventListener('input', function () { state.discount = Number(this.value) || 0; persist(); updateRuleExample(); renderTable(); });
    $('#inp-buyoffset').addEventListener('input', function () { state.buyOffset = Number(this.value) || 0; persist(); updateRuleExample(); renderTable(); });
    $('#inp-fixed').addEventListener('input', function () { state.fixedPrice = Number(this.value) || 0; persist(); updateRuleExample(); renderTable(); });
    $('#inp-interval').addEventListener('input', function () { state.interval = Math.max(300, Number(this.value) || 1250); persist(); });
    $('#inp-jitter').addEventListener('input', function () { state.jitter = Math.max(0, Number(this.value) || 0); persist(); });
    $('#chk-stack').addEventListener('change', function () { state.stack = this.checked; persist(); renderTable(); });
    $('#inp-search').addEventListener('input', function () { state.filter = this.value; renderTable(); });

    $('#btn-load').addEventListener('click', loadInventory);
    $('#btn-refresh-games').addEventListener('click', function () {
      if (state.steamid) loadGames(state.steamid);
    });
    $('#btn-localsteam').addEventListener('click', autoGetLocalSteam);
    $('#inp-local-account').addEventListener('change', useLocalAccount);
    $('#inp-game').addEventListener('change', useGameSelect);
    $('#btn-refresh-prices').addEventListener('click', refreshPrices);
    $('#btn-select-all').addEventListener('click', function () {
      var vis = visibleItems().filter(function (it) { return it.marketable; });
      var all = vis.length > 0 && vis.every(function (it) { return state.selected.has(it.assetid); });
      vis.forEach(function (it) { if (all) state.selected.delete(it.assetid); else state.selected.add(it.assetid); });
      renderTable();
    });
    $('#chk-all').addEventListener('change', function () {
      visibleItems().forEach(function (it) { if (it.marketable) { if (this.checked) state.selected.add(it.assetid); else state.selected.delete(it.assetid); } }, this);
      renderTable();
    });

    $('#item-tbody').addEventListener('change', function (e) {
      var tr = e.target.closest('tr'); if (!tr) return;
      var id = tr.getAttribute('data-id');
      if (e.target.classList.contains('sel')) {
        if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
        tr.classList.toggle('selected', e.target.checked);
        updateSummary();
      }
      if (e.target.classList.contains('price-in')) {
        var it = state.items.find(function (x) { return x.assetid === id; });
        if (!it) return;
        var v = Number(e.target.value);
        if (!(v > 0)) { it.overrideCents = null; }
        else {
          var cents = Math.round(v * 100);
          // 等于规则默认价时视为恢复自动
          var old = it.overrideCents; it.overrideCents = null;
          var auto = computeRow(it);
          it.overrideCents = old;
          it.overrideCents = (auto.ok && auto.buyerCents === cents) ? null : cents;
        }
        renderTable();
      }
    });

    $('#btn-settings').addEventListener('click', openSettings);
    $('#btn-side-add').addEventListener('click', openSettings);
    $('#side-account-list').addEventListener('click', function (e) {
      var b = e.target && e.target.closest ? e.target.closest('.side-account') : null;
      if (!b) return;
      var sid = b.getAttribute('data-sid');
      var sel = $('#inp-local-account');
      if (sel) sel.value = sid;
      useLocalAccount();
    });
    $('#btn-modal-close').addEventListener('click', closeSettings);
    $('#modal-settings').addEventListener('click', function (e) { if (e.target === this) closeSettings(); });
    $('#btn-save-cookie').addEventListener('click', saveAndVerifyCookie);
    $('#btn-steam-login').addEventListener('click', startSteamLogin);
    $('#btn-save-identity').addEventListener('click', saveIdentitySecret);
    $('#btn-auto-confirm').addEventListener('click', autoConfirmPending);
    $('#btn-theme').addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-theme') || 'dark';
      var next = cur === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('smb-theme', next); } catch (e) {}
      $('#theme-label').textContent = next === 'light' ? '浅色' : '深色';
    });
    $('#btn-quit').addEventListener('click', function () {
      if (!window.confirm('退出本地服务？退出后需要重新双击 Steam批量上架工具.exe 才能再打开。')) return;
      post('/api/quit', {}).then(function () {
        document.body.innerHTML = '<div style="padding:40px;font:16px/1.7 system-ui;color:#888">本地服务已退出，可以关闭这个页面了。</div>';
      }).catch(function (e) { toast('退出失败: ' + e.message, 'err'); });
    });
    $('#btn-log-export').addEventListener('click', function () {
      var text = $('#log-box').textContent || '';
      var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'steam-bulk-log-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    });

    $('#btn-load-listings').addEventListener('click', loadListings);
    $('#btn-refresh-listing-prices').addEventListener('click', refreshListingPrices);
    $('#btn-cancel-selected').addEventListener('click', cancelSelectedListings);
    $('#chk-listings-all').addEventListener('change', function () {
      if (this.checked) state.listings.forEach(function (x) { state.listingSelected.add(x.listingid); });
      else state.listingSelected.clear();
      renderListings();
    });
    $('#chk-listings-head').addEventListener('change', function () {
      $('#chk-listings-all').checked = this.checked;
      $('#chk-listings-all').dispatchEvent(new Event('change'));
    });
    $('#listings-tbody').addEventListener('change', function (e) {
      if (!e.target.classList.contains('listing-sel')) return;
      var tr = e.target.closest('tr');
      var id = tr.getAttribute('data-lid');
      if (e.target.checked) state.listingSelected.add(id); else state.listingSelected.delete(id);
      tr.classList.toggle('selected', e.target.checked);
      updateCancelBtn();
    });
    $('#listings-tbody').addEventListener('click', function (e) {
      var btn = e.target && e.target.closest ? e.target.closest('.reprice-btn') : null;
      if (!btn) return;
      var tr = btn.closest('tr');
      var inp = tr ? tr.querySelector('.reprice-in') : null;
      repriceListing(btn.getAttribute('data-lid'), inp ? inp.value : '');
    });

    $('#btn-start').addEventListener('click', startBatch);
    $('#btn-stop').addEventListener('click', function () {
      state.stopRequested = true;
      $('#run-status').textContent = '停止中（等当前请求完成）…';
    });

    window.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeSettings(); });
  }

  function markRadio() {
    document.querySelectorAll('.radio-card').forEach(function (lab) {
      var input = lab.querySelector('input[type="radio"]');
      lab.classList.toggle('active', !!input && input.checked);
    });
  }

  // ------------------------------------------------------------ 启动

  document.addEventListener('DOMContentLoaded', function () {
    $('#theme-label').textContent = (document.documentElement.getAttribute('data-theme') === 'light') ? '浅色' : '深色';
    bind();
    updateRuleExample();
    updateConnPill();
    updateSummary();
    if (state.wallet) {
      $('#account-hint').textContent = '已连接 · SteamID ' + state.steamid + ' · ' + state.wallet.currencyCode;
    }
    // 打开页面自动读一次本机 Steam 账号（没有装 Steam 时只显示提示，不影响手动输入）
    autoGetLocalSteam();
  });
})();

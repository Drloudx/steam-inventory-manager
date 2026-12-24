/* Steam 库存管理 —— 前端逻辑（无框架，纯 JS） */
(function () {
  'use strict';

  var $ = function (s) { return document.querySelector(s); };
  var $$ = function (s) { return Array.prototype.slice.call(document.querySelectorAll(s)); };
  var STORE_KEY = 'steam-bulk-lister-v1';
  var DEFAULT_WALLET = {
    currency: 23, currencyCode: 'CNY', currencySymbol: '¥',
    feePercent: 0.05, feeMinimum: 7, feeBase: 0,
    publisherFeePercent: 0.10, currencyIncrement: 1, marketMinimum: 21, balance: null,
  };

  var saved = {};
  try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || '{}') || {}; } catch (e) { saved = {}; }

  var state = {
    steamid: saved.steamid || '',
    lastSteamId: saved.lastSteamId || '',
    lastGameByAccount: saved.lastGameByAccount || {},
    appid: saved.appid || '',
    contextid: saved.contextid || '2',
    cookie: saved.cookie || '',
    mode: saved.mode || 'discount',
    discount: saved.discount != null ? Number(saved.discount) : 20,
    undercut: saved.undercut != null ? Number(saved.undercut) : 0.01,
    buyOffset: saved.buyOffset != null ? Number(saved.buyOffset) : 0,
    fixedPrice: saved.fixedPrice != null ? Number(saved.fixedPrice) : 1,
    floorPrice: saved.floorPrice != null ? Number(saved.floorPrice) : 0,
    interval: saved.interval != null ? Number(saved.interval) : 1250,
    jitter: saved.jitter != null ? Number(saved.jitter) : 350,
    stack: saved.stack !== false,
    groupMode: saved.groupMode === true,
    withOverview: saved.withOverview === true,
    autoRefreshOnStart: saved.autoRefreshOnStart === true,
    showHiddenAccounts: saved.showHiddenAccounts === true,
    watchEnabled: saved.watchEnabled === true,
    watchMinutes: Number(saved.watchMinutes) || 30,
    watchAutoReprice: saved.watchAutoReprice === true,
    watchStep: saved.watchStep != null ? Number(saved.watchStep) : 0.01,
    watchNextAt: 0,
    watchTimer: null,
    watchBusy: false,
    priceTemplatesByGame: saved.priceTemplatesByGame || {},
    activeSteamId: '',
    wallet: saved.wallet || null,
    cookiesByAccount: saved.cookiesByAccount || {},
    walletsByAccount: saved.walletsByAccount || {},
    identityByAccount: saved.identityByAccount || {},
    deviceByAccount: saved.deviceByAccount || {},
    sharedByAccount: saved.sharedByAccount || {},
    dpapiEnabled: false,
    legacyCookie: saved.legacyCookie || (saved.cookiesByAccount ? '' : (saved.cookie || '')),
    tokenStatuses: {},
    items: [],
    books: {},
    selected: new Set(),
    filter: '',
    invFilter: 'all',
    invSort: { key: '', dir: 1 },
    lastCheckedAssetId: '',
    running: false,
    stopRequested: false,
    priceBusy: false,
    priceStopRequested: false,
    stats: { total: 0, done: 0, ok: 0, pending: 0, err: 0 },
    games: [],
    accounts: [],
    listings: [],
    listingSelected: new Set(),
    listingCategory: 'active',
    listingsLoadedFor: '',
    invLoadedFor: '',
    listingsBusy: false,
    listingBooks: {},
    listingPriceBusy: false,
    listingPriceStopRequested: false,
    refreshBusy: false,
    listingFilter: '',
    listingModeFilter: 'all',
    listingSort: { key: '', dir: 1 },
    bulkRepriceBusy: false,
    confirmBusy: false,
    history: [],
    marketHistory: [],
    marketHistoryByAccount: {},
    overviewLoadedFor: '',
    overviewLoading: false,
    overviewSeq: 0,
    ovQueue: [],
    ovQueueBusy: false,
    ovQueueLastAt: 0,
    ovRange: 'month',
    ovMonthOffset: 0,
    ovPartial: false,
    ovTotal: 0,
    ovApp: 'all',
    appNames: {},
    tradeSearch: '',
    tradeFrom: '',
    tradeTo: '',
    tradeQuick: 'all',
    activeTab: 'inventory',
    loginSessionId: '',
    loginCancelRequested: false,
    gamesSeq: 0,
    invSeq: 0,
    listingsSeq: 0,
    totpTimer: null,
    topbarTotpTimer: null,
    aliasTargetSid: '',
  };

  function persist() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        steamid: state.steamid, appid: state.appid, contextid: state.contextid,
        lastSteamId: state.lastSteamId, lastGameByAccount: state.lastGameByAccount,
        cookie: state.cookie, mode: state.mode, discount: state.discount,
        undercut: state.undercut, buyOffset: state.buyOffset,
        fixedPrice: state.fixedPrice, floorPrice: state.floorPrice,
        interval: state.interval, jitter: state.jitter, stack: state.stack,
        groupMode: state.groupMode, withOverview: state.withOverview,
        autoRefreshOnStart: state.autoRefreshOnStart, showHiddenAccounts: state.showHiddenAccounts,
        watchEnabled: state.watchEnabled, watchMinutes: state.watchMinutes,
        watchAutoReprice: state.watchAutoReprice, watchStep: state.watchStep,
        priceTemplatesByGame: state.priceTemplatesByGame,
        wallet: state.wallet,
        cookiesByAccount: state.cookiesByAccount, walletsByAccount: state.walletsByAccount,
        identityByAccount: state.dpapiEnabled ? {} : state.identityByAccount,
        deviceByAccount: state.dpapiEnabled ? {} : state.deviceByAccount,
        sharedByAccount: state.dpapiEnabled ? {} : state.sharedByAccount,
        legacyCookie: state.legacyCookie,
      }));
    } catch (e) {}
  }

  async function saveSecretsEncrypted() {
    try {
      var r = await post('/api/secrets/save', {
        data: {
          identityByAccount: state.identityByAccount || {},
          deviceByAccount: state.deviceByAccount || {},
          sharedByAccount: state.sharedByAccount || {},
        },
      });
      state.dpapiEnabled = !!(r && r.encrypted);
      var ds = $('#dpapi-status');
      if (ds) ds.textContent = state.dpapiEnabled ? 'DPAPI 已加密' : '';
      persist();
    } catch (e) {}
  }

  async function loadSecretsEncrypted() {
    try {
      var r = await post('/api/secrets/load', {});
      if (r && r.encrypted && r.data && typeof r.data === 'object') {
        state.dpapiEnabled = true;
        if (r.data.identityByAccount) state.identityByAccount = Object.assign({}, state.identityByAccount, r.data.identityByAccount);
        if (r.data.deviceByAccount) state.deviceByAccount = Object.assign({}, state.deviceByAccount, r.data.deviceByAccount);
        if (r.data.sharedByAccount) state.sharedByAccount = Object.assign({}, state.sharedByAccount, r.data.sharedByAccount);
        persist();
      } else if (Object.keys(state.identityByAccount || {}).length || Object.keys(state.sharedByAccount || {}).length) {
        // 自动将旧版明文令牌迁移到 DPAPI 加密文件
        await saveSecretsEncrypted();
      }
      var ds = $('#dpapi-status');
      if (ds) ds.textContent = state.dpapiEnabled ? 'DPAPI 已加密' : '';
    } catch (e) {}
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
  async function sleepInterruptible(ms, shouldStop, onTick) {
    var left = Math.max(0, Math.round(ms));
    while (left > 0) {
      if (shouldStop && shouldStop()) return false;
      if (onTick) onTick(Math.ceil(left / 1000));
      var step = Math.min(1000, left);
      await sleep(step);
      left -= step;
    }
    return true;
  }
  function minBuyerCents() {
    var w = wallet();
    var m = Number(w.marketMinimum) || 1;
    var f = Number(w.feeMinimum) || 1;
    var hasPub = (w.publisherFeePercent == null || Number(w.publisherFeePercent) > 0);
    // 中国区 feeMinimum=7 → 最低买家价 3×7=21 分（¥0.21）；美区 3×1=3 分（$0.03）
    return Math.max(m, hasPub ? f * 3 : f * 2);
  }
  function wallet() { return state.wallet || DEFAULT_WALLET; }
  function curSym() { return (state.wallet && state.wallet.currencySymbol) || '¥'; }
  function money(cents) { return curSym() + (Number(cents || 0) / 100).toFixed(2); }
  function moneyFor(cents, w) { return ((w && w.currencySymbol) || '¥') + (Number(cents || 0) / 100).toFixed(2); }
  function publisherFor(item) {
    var p = Number(item && item.market_fee);
    if (Number.isFinite(p) && p > 0) return p;
    return wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10;
  }
  function isBusy() { return state.running || state.listingsBusy || state.bulkRepriceBusy; }

  function toast(msg, kind) {
    var t = $('#toast');
    t.textContent = msg;
    t.className = 'toast' + (kind === 'err' ? ' err' : '');
    t.classList.remove('hidden');
    clearTimeout(toast._h);
    toast._h = setTimeout(function () { t.classList.add('hidden'); }, 3000);
  }

  async function post(path, body) {
    var r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) });
    var j = null;
    try { j = await r.json(); } catch (e) {}
    if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
    if (j && j.error) throw new Error(j.error);
    return j;
  }

  async function getJson(path) {
    var r = await fetch(path);
    var j = null; try { j = await r.json(); } catch (e) {}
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

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('已复制：' + text); }).catch(function () { toast('复制失败', 'err'); });
    } else {
      var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('已复制：' + text); } catch (e) { toast('复制失败', 'err'); }
      ta.remove();
    }
  }

  function openMarketPage(appid, marketHashName) {
    if (!appid || !marketHashName) return;
    var url = 'https://steamcommunity.com/market/listings/' + encodeURIComponent(String(appid)) + '/' + encodeURIComponent(marketHashName);
    post('/api/open_url', { url: url }).catch(function (e) { toast('打开网页失败: ' + e.message, 'err'); });
  }

  function appendHistory(rec) {
    post('/api/history/append', Object.assign({
      steamid: state.steamid || '',
      appid: String(rec.appid || state.appid || ''),
      symbol: curSym(),
    }, rec)).catch(function () {});
  }

  function ensureSessionId(cookie) {
    if (cookie.indexOf('sessionid=') !== -1) return cookie;
    var arr = new Uint8Array(16);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (var i = 0; i < 16; i++) arr[i] = Math.floor(Math.random() * 256);
    var hex = Array.prototype.map.call(arr, function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
    return cookie.replace(/\s+$/, '') + '; sessionid=' + hex;
  }

  function steamidFromCookie(cookie) {
    var m = /steamLoginSecure=(\d{17})/.exec(cookie || '');
    return m ? m[1] : '';
  }

  async function retryWalletVerify(sid, cookie) {
    for (var i = 0; i < 3; i++) {
      await sleep(1200 + i * 1500);
      try {
        var w = await withTimeout(post('/api/wallet', { cookie: cookie }), 20000, '钱包验证请求超时（20s）');
        if (w && w.wallet) {
          state.walletsByAccount[sid] = w.wallet;
          if (String(state.steamid) === String(sid)) {
            state.wallet = w.wallet; state.cookie = cookie; state.cookiesByAccount[sid] = cookie;
            syncCurrencyUI(); updateConnPill(); updateRuleExample(); updateSummary(); renderAccountSide();
            $('#account-hint').textContent = '已连接 · SteamID ' + state.steamid + ' · ' + state.wallet.currencyCode;
          }
          persist();
          $('#wallet-status').textContent = '登录有效';
          $('#wallet-status').className = 'status-text ok';
          var ls = $('#login-status');
          if (ls && ls.textContent.indexOf('Cookie 已保存') !== -1) ls.textContent = '登录成功，Cookie 已绑定到 ' + sid + '（钱包信息已恢复）';
          toast('钱包信息已恢复：余额 ' + money(w.wallet.balance || 0));
          return true;
        }
      } catch (e) {}
    }
    $('#wallet-status').textContent = 'Cookie 已保存，但钱包信息暂时读取不到——可稍后再点「尝试静默续期」';
    $('#wallet-status').className = 'status-text err';
    return false;
  }

  function debounce(fn, ms) {
    var h = null;
    return function () {
      var ctx = this, args = arguments;
      clearTimeout(h);
      h = setTimeout(function () { fn.apply(ctx, args); }, ms);
    };
  }

  // ------------------------------------------------------------ 自定义确认弹窗

  var _confirmResolver = null;
  function showConfirmModal(opts) {
    opts = opts || {};
    $('#confirm-title').textContent = opts.title || '确认操作';
    $('#confirm-body').innerHTML = opts.html || esc(opts.text || '确认继续？');
    $('#btn-confirm-ok').textContent = opts.okText || '确认执行';
    $('#btn-confirm-ok').className = 'btn ' + (opts.danger ? 'danger' : 'primary');
    $('#btn-confirm-cancel').textContent = opts.cancelText || '取消';
    $('#modal-confirm').classList.remove('hidden');
    return new Promise(function (resolve) { _confirmResolver = resolve; });
  }
  function closeConfirmModal(val) {
    $('#modal-confirm').classList.add('hidden');
    if (_confirmResolver) { var fn = _confirmResolver; _confirmResolver = null; fn(!!val); }
  }

  // ------------------------------------------------------------ Token 状态

  function fmtLeft(sec) {
    sec = Number(sec || 0);
    if (sec <= 0) return '已过期';
    if (sec < 3600) return '剩' + Math.max(1, Math.floor(sec / 60)) + 'm';
    if (sec < 86400 * 2) return '剩' + Math.floor(sec / 3600) + 'h';
    return '剩' + Math.floor(sec / 86400) + 'd';
  }

  function tokenInfoFor(sid) {
    var ck = state.cookiesByAccount[sid];
    if (!ck) return { status: 'missing', secondsLeft: 0 };
    var t = state.tokenStatuses[sid];
    if (!t) return { status: 'unknown', secondsLeft: 0 };
    return t;
  }

  async function checkAllTokens(silent) {
    try {
      var j = await post('/api/token/check', { cookies: state.cookiesByAccount || {} });
      state.tokenStatuses = j.statuses || {};
      renderAccountSide();
      updateConnPill();
      if (!silent) {
        var expired = 0, valid = 0, expiring = 0;
        Object.keys(state.cookiesByAccount).forEach(function (sid) {
          if (!state.cookiesByAccount[sid]) return;
          var s = (state.tokenStatuses[sid] || {}).status;
          if (s === 'valid') valid++;
          else if (s === 'expiring') expiring++;
          else if (s === 'expired') expired++;
        });
        toast('登录态检测完成：有效 ' + valid + '，将过期 ' + expiring + '，已过期 ' + expired);
      }
    } catch (e) {
      if (!silent) toast('检测登录态失败: ' + e.message, 'err');
    }
  }

  // ------------------------------------------------------------ 货币 / 费率 UI 同步

  function syncCurrencyUI() {
    var sym = curSym();
    $$('.cur-sym').forEach(function (el) { el.textContent = sym; });
    var w = wallet();
    var steamPct = ((w.feePercent != null ? w.feePercent : 0.05) * 100).toFixed(1).replace(/\.0$/, '');
    var pubPct = ((w.publisherFeePercent != null ? w.publisherFeePercent : 0.10) * 100).toFixed(1).replace(/\.0$/, '');
    var minFee = money(w.feeMinimum != null ? w.feeMinimum : 7);
    var feeNote = $('#fee-rule-note');
    if (feeNote) {
      feeNote.textContent = '按「买家支付」价算 · 到手 = 买家支付 − Steam ' + steamPct + '% − 游戏默认 ' + pubPct + '%（每项最低 ' + minFee + '）';
    }
  }

  // ------------------------------------------------------------ 定价计算

  function computeRow(item) {
    if (!item.marketable) return { ok: false, why: '不可上架' };
    if (item.tradable === false) return { ok: false, why: '不可交易（可能冷却中）' };
    var book = state.books[item.market_hash_name];
    if (!book && !(item.overrideCents > 0) && state.mode !== 'fixed') return { ok: false, why: '未查价' };

    var buyerCents = 0;
    var hitFloor = false;
    var hitUserFloor = false;
    if (item.overrideCents != null && item.overrideCents > 0) {
      buyerCents = Math.round(item.overrideCents);
    } else if (state.mode === 'discount') {
      if (!book || !book.lowestSell) return { ok: false, why: '无在售' };
      buyerCents = Math.max(1, Math.floor(book.lowestSell * (1 - state.discount / 100)));
    } else if (state.mode === 'undercut') {
      if (!book || !book.lowestSell) return { ok: false, why: '无在售' };
      var diff = Math.max(0, Math.round(Number(state.undercut || 0) * 100));
      buyerCents = Math.max(1, book.lowestSell - diff);
    } else if (state.mode === 'buy') {
      if (book && book.highestBuy > 0) buyerCents = Math.max(1, Math.ceil(book.highestBuy * (1 + state.buyOffset / 100)));
      else if (book && book.lowestSell > 0) buyerCents = Math.max(1, book.lowestSell);
      else return { ok: false, why: '无求购也无在售' };
    } else if (state.mode === 'fixed') {
      buyerCents = Math.max(1, Math.round(state.fixedPrice * 100));
    } else {
      return { ok: false, why: '未知模式' };
    }

    // 用户保底价（仅对自动规则生效，手动改价时尊重用户输入）
    var userFloorCents = Math.round(Number(state.floorPrice || 0) * 100);
    if (!(item.overrideCents > 0) && userFloorCents > 0 && buyerCents < userFloorCents) {
      buyerCents = userFloorCents;
      hitUserFloor = true;
    }

    var minPriceCents = minBuyerCents();
    if (buyerCents < minPriceCents) { buyerCents = minPriceCents; hitFloor = true; }

    var r = window.SteamPricing.fromBuyer(buyerCents, publisherFor(item), wallet());
    if (!r.ok) return { ok: false, why: '价格过低' };

    var warn = '';
    var warnLevel = 'warn';
    if (state.mode === 'buy' && book && !book.highestBuy && book.lowestSell) {
      warn = (book.highestBuyUnavailable && book.cBuyOrders > 0)
        ? ('有 ' + book.cBuyOrders + ' 条求购，但 Cookie 过期没换算成当前币种 → 暂按最低在售兜底（先续期）')
        : '无求购，已按最低在售兜底';
    }
    else if (hitUserFloor) warn = '已按保底价 ' + money(userFloorCents) + ' 抬价';
    else if (hitFloor) warn = '已到最低可挂价 ' + money(minPriceCents);
    else if (book && book.highestBuy && r.buyerCents <= book.highestBuy) { warn = '≤最高求购，会立即成交'; warnLevel = 'warn'; }
    else if (book && book.lowestSell && r.buyerCents < book.lowestSell * 0.5) { warn = '低于最低价 50%！'; warnLevel = 'bad'; }
    else if (book && book.lowestSell && r.buyerCents >= book.lowestSell) warn = '≥最低在售，不会排首位';

    return {
      ok: true,
      buyerCents: r.buyerCents,
      sellerCents: r.sellerCents,
      fees: r.fees,
      exact: r.exact,
      warn: warn,
      warnLevel: warnLevel,
    };
  }

  // ------------------------------------------------------------ 概览（Steam 市场历史）

  function ovRangeInfo() {
    var now = new Date();
    var a, b, label;
    if (state.ovRange === 'week') {
      a = new Date(now); a.setHours(0, 0, 0, 0);
      a.setDate(a.getDate() - ((a.getDay() + 6) % 7));
      b = new Date(a); b.setDate(b.getDate() + 7);
      label = '本周';
    } else if (state.ovRange === 'year') {
      a = new Date(now.getFullYear(), 0, 1); b = new Date(now.getFullYear() + 1, 0, 1);
      label = now.getFullYear() + '年';
    } else if (state.ovRange === 'all') {
      a = new Date(2000, 0, 1); b = new Date(2100, 0, 1); label = '全部';
    } else {
      a = new Date(now.getFullYear(), now.getMonth() + state.ovMonthOffset, 1);
      b = new Date(a.getFullYear(), a.getMonth() + 1, 1);
      label = (state.ovMonthOffset === 0 ? '本月 ' : (state.ovMonthOffset === -1 ? '上个月 ' : (state.ovMonthOffset === 1 ? '下个月 ' : '')))
        + a.getFullYear() + '-' + String(a.getMonth() + 1).padStart(2, '0');
    }
    return { from: Math.floor(a.getTime() / 1000), to: Math.floor(b.getTime() / 1000), fromD: a, toD: b, label: label };
  }

  function ovUpdateBusyUI() {
    var pane = $('#pane-overview');
    if (!pane) return;
    var busy = !!(state.overviewLoading || state.ovQueueBusy);
    pane.classList.toggle('ov-busy', busy);
    pane.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  async function loadOverview(force) {
    if (!state.steamid) { $('#ov-status').textContent = '先选一个账号'; return; }
    var reqSid = state.steamid;
    var key = reqSid + '|' + (state.cookie ? '1' : '0');
    if (!force && state.overviewLoadedFor === key) { renderOverview(); return; }
    var mySeq = ++state.overviewSeq;
    state.overviewLoading = true;
    ovUpdateBusyUI();
    $('#ov-status').textContent = '读取 Steam 市场历史…'; $('#ov-status').className = 'status-text';
    try {
      var j = await post('/api/market-history', { steamid: reqSid, cookie: state.cookie || '', force: !!force });
      if (mySeq !== state.overviewSeq || state.steamid !== reqSid) return; // 切号了：这次结果作废
      state.marketHistory = j.items || [];
      state.marketHistoryByAccount[reqSid] = state.marketHistory;
      state.ovPartial = !!j.partial;
      state.ovTotal = Number(j.total || state.marketHistory.length || 0);
      state.overviewLoadedFor = key;
      $('#ov-status').textContent = state.ovPartial
        ? ('已读最近 ' + state.marketHistory.length + ' 条 / 共 ' + state.ovTotal + ' 条（点「拉全部历史」补齐）')
        : ('已读取 ' + state.marketHistory.length + ' 条市场记录' + (j.newCount ? '（新增 ' + j.newCount + ' 条）' : ''));
      ovLoadAppNames();
      renderOverview();
    } catch (e) {
      if (mySeq !== state.overviewSeq || state.steamid !== reqSid) return;
      $('#ov-status').textContent = e.message; $('#ov-status').className = 'status-text err';
      renderOverview();
    } finally {
      if (mySeq === state.overviewSeq) {
        state.overviewLoading = false;
        $('#btn-ov-full').disabled = !state.ovPartial;
        ovUpdateBusyUI();
      }
    }
  }

  async function loadOverviewFull() {
    if (!state.steamid || !state.cookie) { $('#ov-status').textContent = '先登录/续期再拉历史'; return; }
    var reqSid = state.steamid;
    var mySeq = ++state.overviewSeq;
    state.overviewLoading = true;
    ovUpdateBusyUI();
    $('#btn-ov-full').disabled = true;
    $('#ov-status').textContent = '正在拉全部历史（分页防限流，约 20-30 秒）…';
    $('#ov-status').className = 'status-text';
    try {
      var j = await post('/api/market-history', { steamid: reqSid, cookie: state.cookie || '', full: true });
      if (mySeq !== state.overviewSeq || state.steamid !== reqSid) return;
      state.marketHistory = j.items || [];
      state.marketHistoryByAccount[reqSid] = state.marketHistory;
      state.ovPartial = !!j.partial;
      state.ovTotal = Number(j.total || state.marketHistory.length || 0);
      state.overviewLoadedFor = state.steamid + '|' + (state.cookie ? '1' : '0');
      $('#ov-status').textContent = '已拉全部 ' + state.marketHistory.length + ' 条市场记录';
      ovLoadAppNames();
      renderOverview();
    } catch (e) {
      $('#ov-status').textContent = e.message; $('#ov-status').className = 'status-text err';
    } finally {
      if (mySeq === state.overviewSeq) {
        state.overviewLoading = false;
        $('#btn-ov-full').disabled = !state.ovPartial;
        ovUpdateBusyUI();
      }
    }
  }

  function ovAccountLabel(sid) {
    var a = null;
    (state.accounts || []).forEach(function (x) { if (String(x.steamid) === String(sid)) a = x; });
    if (!a) return String(sid || '');
    return a.personaName || a.accountName || String(sid);
  }

  function ovQueueAll() {
    var sids = (state.accounts || []).map(function (a) { return String(a.steamid); });
    if (!sids.length && state.steamid) sids = [String(state.steamid)];
    sids.sort(function (a, b) { return (b === String(state.steamid) ? 1 : 0) - (a === String(state.steamid) ? 1 : 0); });
    sids.forEach(function (sid) {
      if (state.cookiesByAccount[sid] && state.ovQueue.indexOf(sid) < 0) state.ovQueue.push(sid);
    });
    ovQueueRun();
  }

  async function ovQueueRun() {
    if (state.ovQueueBusy) return;
    state.ovQueueBusy = true;
    $('#btn-ov-queue').disabled = true;
    ovUpdateBusyUI();
    try {
      while (state.ovQueue.length) {
        var wait = 3000 - (Date.now() - state.ovQueueLastAt);
        if (wait > 0) await sleep(wait);
        var sid = state.ovQueue.shift();
        if (!state.cookiesByAccount[sid]) continue;
        $('#ov-status').textContent = '排队刷新 ' + ovAccountLabel(sid) + ' 的市场历史…';
        $('#ov-status').className = 'status-text';
        try {
          var j = await post('/api/market-history', { steamid: sid, cookie: state.cookiesByAccount[sid], force: true });
          state.ovQueueLastAt = Date.now();
          state.marketHistoryByAccount[sid] = j.items || [];
          if (String(sid) === String(state.steamid)) {
            state.marketHistory = j.items || [];
            state.ovPartial = !!j.partial;
            state.ovTotal = Number(j.total || state.marketHistory.length || 0);
            state.overviewLoadedFor = sid + '|' + (state.cookie ? '1' : '0');
            ovLoadAppNames(); renderOverview();
          }
          showCornerNotify(ovAccountLabel(sid) + ' 拉取完成',
            '市场历史 ' + (j.items || []).length + ' 条' + (j.newCount ? '（新增 ' + j.newCount + '）' : ''), false);
          $('#ov-status').textContent = '已拉取：' + ovAccountLabel(sid);
          $('#ov-status').className = 'status-text ok';
        } catch (e2) {
          state.ovQueueLastAt = Date.now();
          var em = String(e2.message || e2);
          if (em.indexOf('429') !== -1) {
            state.ovQueue.push(sid);
            showCornerNotify('Steam 限流，自动排队等待', ovAccountLabel(sid) + ' 的拉取已排回队列，30 秒后重试', false);
            $('#ov-status').textContent = 'Steam 限流，30 秒后重试 ' + ovAccountLabel(sid) + '…';
            await sleep(30000);
          } else {
            $('#ov-status').textContent = '拉取失败：' + ovAccountLabel(sid) + ' ' + em;
            $('#ov-status').className = 'status-text err';
          }
        }
      }
    } finally {
      state.ovQueueBusy = false;
      $('#btn-ov-queue').disabled = false;
      ovUpdateBusyUI();
    }
  }

  function ovFmtDate(sec) {
    var d = new Date(sec * 1000);
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }

  function ovBuildBuckets(r, list) {
    var isMonthly = (state.ovRange === 'year' || state.ovRange === 'all');
    var labels = [], keys = [];
    if (isMonthly) {
      var y0 = (state.ovRange === 'year') ? r.fromD.getFullYear() : new Date().getFullYear() - 1;
      var y1 = (state.ovRange === 'year') ? y0 : new Date().getFullYear();
      for (var y = y0; y <= y1; y++) for (var m = 0; m < 12; m++) { labels.push((m + 1) + '月'); keys.push(y + '-' + (m + 1)); }
    } else {
      var d = new Date(r.fromD);
      while (d < r.toD) {
        labels.push(String(d.getDate()));
        keys.push(d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate());
        var nd = new Date(d); nd.setDate(nd.getDate() + 1); d = nd;
      }
    }
    var idx = {}; keys.forEach(function (k, i) { idx[k] = i; });
    var sell = keys.map(function () { return 0; }), buy = keys.map(function () { return 0; });
    var sellCount = keys.map(function () { return 0; }), buyCount = keys.map(function () { return 0; });
    list.forEach(function (x) {
      var dt = new Date(x.ts * 1000);
      var k = isMonthly ? (dt.getFullYear() + '-' + (dt.getMonth() + 1)) : (dt.getFullYear() + '-' + (dt.getMonth() + 1) + '-' + dt.getDate());
      var i = idx[k]; if (i == null) return;
      if (x.type === 'sale') { sell[i] += x.cents; sellCount[i]++; } else { buy[i] += x.cents; buyCount[i]++; }
    });
    return { labels: labels, sell: sell, buy: buy, sellCount: sellCount, buyCount: buyCount,
             net: sell.map(function (v, i) { return v - buy[i]; }) };
  }

  function ovChartSvg(b) {
    var W = 920, H = 220, L = 52, R = 14, T = 16, B = 26;
    var all = b.sell.concat(b.buy, b.net, [0]);
    var max = Math.max.apply(null, all), min = Math.min.apply(null, all);
    if (max === min) max = min + 1;
    var n = b.labels.length || 1;
    var x = function (i) { return n === 1 ? L + (W - L - R) / 2 : L + i * (W - L - R) / (n - 1); };
    var y = function (v) { return T + (max - v) * (H - T - B) / (max - min); };
    var parts = ['<svg class="ov-svg" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="none">'];
    for (var g = 0; g <= 3; g++) {
      var gv = min + (max - min) * g / 3, gy = y(gv);
      parts.push('<line x1="' + L + '" y1="' + gy.toFixed(1) + '" x2="' + (W - R) + '" y2="' + gy.toFixed(1) + '" stroke="var(--border-soft)"/>');
      parts.push('<text x="' + (L - 6) + '" y="' + (gy + 3).toFixed(1) + '" text-anchor="end" fill="var(--muted)">¥' + (gv / 100).toFixed(2) + '</text>');
    }
    function line(arr, color, dash) {
      var pts = arr.map(function (v, i) { return x(i).toFixed(1) + ',' + y(v).toFixed(1); }).join(' ');
      return '<polyline points="' + pts + '" fill="none" stroke="' + color + '" stroke-width="2"' + (dash ? ' stroke-dasharray="4 3"' : '') + '/>';
    }
    parts.push('<line class="ov-cross" x1="0" y1="' + T + '" x2="0" y2="' + (H - B) + '" stroke="var(--accent)" stroke-dasharray="3 3" visibility="hidden"/>');
    parts.push(line(b.sell, 'var(--good)', true));
    parts.push(line(b.buy, 'var(--bad)', true));
    parts.push(line(b.net, 'var(--accent)', false));
    for (var i = 0; i < n; i++) {
      if (n > 16 && i % Math.ceil(n / 10) !== 0) continue;
      parts.push('<text x="' + x(i).toFixed(1) + '" y="' + (H - 6) + '" text-anchor="middle" fill="var(--muted)">' + esc(b.labels[i]) + '</text>');
    }
    var step = n > 1 ? (W - L - R) / (n - 1) : (W - L - R);
    for (var hi = 0; hi < n; hi++) {
      parts.push('<rect class="ov-hit" data-i="' + hi + '" x="' + (x(hi) - Math.max(step / 2, 4)).toFixed(1) + '" y="' + T
        + '" width="' + Math.max(step, 8).toFixed(1) + '" height="' + (H - T - B) + '" fill="transparent"/>');
    }
    parts.push('</svg>');
    return '<div class="ov-legend"><span>┄ 卖出收入</span><span style="color:var(--bad)">┄ 买入支出</span><span style="color:var(--accent)">— 净额</span></div>' + parts.join('');
  }

  function ovFillAppFilter() {
    var sel = $('#ov-app-filter');
    if (!sel) return;
    var counts = {};
    (state.marketHistory || []).forEach(function (x) { if (x.appid) counts[x.appid] = (counts[x.appid] || 0) + 1; });
    var ids = Object.keys(counts).sort(function (a, b) { return counts[b] - counts[a]; });
    var cur = state.ovApp || 'all';
    sel.innerHTML = '<option value="all">全部游戏</option>' + ids.map(function (id) {
      return '<option value="' + esc(id) + '">' + esc(state.appNames[id] || ('AppID ' + id)) + '（' + counts[id] + '）</option>';
    }).join('');
    sel.value = ids.indexOf(cur) >= 0 ? cur : 'all';
    if (sel.value !== cur) state.ovApp = sel.value;
  }

  async function ovLoadAppNames() {
    var ids = {};
    (state.marketHistory || []).forEach(function (x) { if (x.appid && !state.appNames[x.appid]) ids[x.appid] = 1; });
    var arr = Object.keys(ids);
    if (!arr.length) return;
    try {
      var j = await post('/api/app-names', { appids: arr });
      Object.assign(state.appNames, j.names || {});
      ovFillAppFilter();
      renderTradeStats();
    } catch (e) {}
  }

  function renderOverview() {
    var r = ovRangeInfo();
    $('#ov-period').textContent = r.label;
    $$('.ov-range-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-ov-range') === state.ovRange); });
    ovFillAppFilter();
    var nav = (state.ovRange === 'month');
    $('#ov-prev').style.visibility = nav ? '' : 'hidden';
    $('#ov-next').style.visibility = nav ? '' : 'hidden';
    var list = (state.marketHistory || []).filter(function (x) { return x.ts >= r.from && x.ts < r.to; });
    if (state.ovApp && state.ovApp !== 'all') list = list.filter(function (x) { return String(x.appid) === String(state.ovApp); });
    var sale = list.filter(function (x) { return x.type === 'sale'; });
    var buy = list.filter(function (x) { return x.type === 'buy'; });
    var sellCents = sale.reduce(function (a, x) { return a + (x.cents || 0); }, 0);
    var buyCents = buy.reduce(function (a, x) { return a + (x.cents || 0); }, 0);
    var net = sellCents - buyCents, cnt = sale.length + buy.length;
    var uniq = {}; list.forEach(function (x) { if (x.name) uniq[x.name] = 1; });
    var yrs = {}; list.forEach(function (x) { yrs[new Date(x.ts * 1000).getFullYear()] = 1; });
    $('#ov-sell').textContent = money(sellCents);
    $('#ov-sell-sub').textContent = sale.length + ' 笔 · 笔均 ' + money(sale.length ? Math.round(sellCents / sale.length) : 0);
    $('#ov-buy').textContent = money(buyCents);
    $('#ov-buy-sub').textContent = buy.length + ' 笔';
    $('#ov-net').textContent = (net > 0 ? '+' : (net < 0 ? '-' : '')) + money(Math.abs(net));
    $('#ov-net-sub').textContent = '收入 − 支出';
    $('#ov-count').textContent = String(cnt);
    $('#ov-count-sub').textContent = Object.keys(uniq).length + ' 件物品 · ' + Object.keys(yrs).length + ' 个年份';

    var groups = {};
    buy.forEach(function (x) {
      var k = x.name || '(未知)';
      if (!groups[k]) groups[k] = { name: k, count: 0, total: 0, last: 0 };
      groups[k].count++; groups[k].total += (x.cents || 0); groups[k].last = Math.max(groups[k].last, x.ts);
    });
    var gv = Object.keys(groups).map(function (k) { return groups[k]; }).sort(function (a, b) { return b.total - a.total; });
    $('#ov-spend-meta').textContent = gv.length ? ('共 ' + gv.length + ' 种 · 累计 ' + money(buyCents)) : '';
    var tb = $('#ov-spend-tbody');
    tb.innerHTML = gv.slice(0, 30).map(function (g) {
      return '<tr><td>' + esc(g.name) + '</td><td class="num">' + money(Math.round(g.total / g.count)) + '</td><td class="num">' + g.count
        + '</td><td>' + esc(ovFmtDate(g.last)) + '</td><td class="num">' + money(g.total) + '</td></tr>';
    }).join('');
    $('#ov-spend-wrap').hidden = !gv.length;
    $('#ov-spend-empty').style.display = gv.length ? 'none' : '';

    var b = ovBuildBuckets(r, list);
    $('#ov-chart').innerHTML = list.length ? ovChartSvg(b) : '<div class="ov-empty">该时间段暂无 Steam 市场交易记录（先确认已登录并有市场历史）。</div>';
    var days = {}; list.forEach(function (x) { days[ovFmtDate(x.ts)] = 1; });
    $('#ov-trend-meta').textContent = r.label + ' · ' + Object.keys(days).length + ' 天有交易 · 收入 ' + money(sellCents) + ' / 支出 ' + money(buyCents) + ' / 净 ' + (net >= 0 ? '+' : '-') + money(Math.abs(net));
    state.ovBuckets = b;
    var tx = list.slice().sort(function (a, b2) { return b2.ts - a.ts; }).slice(0, 100);
    $('#ov-tx-meta').textContent = list.length ? ('共 ' + list.length + ' 条，显示最近 ' + tx.length + ' 条') : '';
    $('#ov-tx-tbody').innerHTML = tx.map(function (x) {
      var d = new Date(x.ts * 1000);
      var ds = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
        + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      var isSale = x.type === 'sale';
      return '<tr><td class="muted">' + esc(ds) + '</td><td><span class="st ' + (isSale ? 'st-ok' : 'st-pending') + '">' + (isSale ? '卖出' : '买入') + '</span></td>'
        + '<td class="name-cell"><div class="nm">' + esc(x.name || x.market_hash_name || '—') + '</div></td>'
        + '<td class="num">' + (isSale ? '+' : '−') + money(x.cents || 0) + '</td></tr>';
    }).join('');
    $('#ov-tx-wrap').hidden = !tx.length;
    $('#ov-tx-empty').style.display = tx.length ? 'none' : '';
    renderTradeStats();
  }

  // ------------------------------------------------------------ 交易统计（按游戏）

  function tsDateStr(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function tsSetQuickActive() {
    $$('#ts-quick .ov-range-btn').forEach(function (b) {
      b.classList.toggle('active', (b.getAttribute('data-ts-quick') || '') === state.tradeQuick);
    });
  }
  function tsApplyQuick(kind) {
    state.tradeQuick = kind || 'all';
    if (state.tradeQuick === 'all') {
      state.tradeFrom = ''; state.tradeTo = '';
    } else {
      var now = new Date(), from;
      if (state.tradeQuick === 'year') from = new Date(now.getFullYear(), 0, 1);
      else if (state.tradeQuick === 'month') from = new Date(now.getFullYear(), now.getMonth(), 1);
      else from = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      state.tradeFrom = tsDateStr(from); state.tradeTo = tsDateStr(now);
    }
    $('#ts-from').value = state.tradeFrom; $('#ts-to').value = state.tradeTo;
    tsSetQuickActive();
    renderTradeStats();
  }

  function tsFilteredList() {
    var q = (state.tradeSearch || '').trim().toLowerCase();
    var from = state.tradeFrom ? (new Date(state.tradeFrom + 'T00:00:00').getTime() / 1000) : -Infinity;
    var to = state.tradeTo ? (new Date(state.tradeTo + 'T23:59:59').getTime() / 1000) : Infinity;
    return (state.marketHistory || []).filter(function (x) {
      if (x.ts < from || x.ts > to) return false;
      if (q) {
        var gn = String(state.appNames[x.appid] || '').toLowerCase();
        if (String(x.name || '').toLowerCase().indexOf(q) < 0 && gn.indexOf(q) < 0 && String(x.appid).indexOf(q) < 0) return false;
      }
      return true;
    });
  }

  function tsCurrencyName(id) {
    var n = Number(id) || 0;
    if (n >= 2000) n = n - 2000;
    try {
      var m = window.SteamPricing && window.SteamPricing.CURRENCY_CODE;
      if (m && m[n]) return m[n];
    } catch (e) {}
    return (state.wallet && state.wallet.currencyCode) || 'CNY';
  }

  function tsAggregate(list) {
    var groups = {};
    list.forEach(function (x) {
      var k = String(x.appid || 0);
      if (!groups[k]) groups[k] = { appid: k, name: state.appNames[k] || ('AppID ' + k), currency: tsCurrencyName(x.currencyid), buyCount: 0, buyCents: 0, saleCount: 0, saleCents: 0 };
      var g = groups[k];
      if (x.type === 'sale') { g.saleCount++; g.saleCents += (x.cents || 0); }
      else { g.buyCount++; g.buyCents += (x.cents || 0); }
    });
    var total = 0; Object.keys(groups).forEach(function (k) { total += groups[k].buyCents + groups[k].saleCents; });
    var rows = Object.keys(groups).map(function (k) { var g = groups[k]; g.net = g.saleCents - g.buyCents; g.flow = g.buyCents + g.saleCents; g.share = total ? g.flow / total * 100 : 0; return g; });
    rows.sort(function (a, b) { return b.flow - a.flow; });
    return rows;
  }

  function renderTradeStats() {
    tsSetQuickActive();
    var list = tsFilteredList();
    var cc = (list[0] && tsCurrencyName(list[0].currencyid)) || (state.wallet && state.wallet.currencyCode) || 'CNY';
    var bl = $('#ts-buy').previousElementSibling, sl = $('#ts-sell').previousElementSibling, nl = $('#ts-net').previousElementSibling;
    if (bl) bl.textContent = '买入 · ' + cc; if (sl) sl.textContent = '卖出 · ' + cc; if (nl) nl.textContent = '净收支 · ' + cc;
    var buyCents = 0, saleCents = 0;
    list.forEach(function (x) { if (x.type === 'sale') saleCents += (x.cents || 0); else buyCents += (x.cents || 0); });
    $('#ts-buy').textContent = money(buyCents);
    $('#ts-sell').textContent = money(saleCents);
    var net = saleCents - buyCents;
    $('#ts-net').textContent = (net >= 0 ? '+' : '-') + money(Math.abs(net));
    $('#ts-net').style.color = net >= 0 ? 'var(--good)' : 'var(--bad)';
    var rows = tsAggregate(list);
    state.tsRows = rows;
    state.tsList = list;
    $('#ts-tbody').innerHTML = rows.map(function (g) {
      return '<tr><td>' + esc(g.name) + '</td><td>' + esc(g.currency) + '</td><td class="num">' + g.buyCount
        + '</td><td class="num">' + money(g.buyCents) + '</td><td class="num">' + g.saleCount + '</td><td class="num">' + money(g.saleCents)
        + '</td><td class="num" style="color:' + (g.net >= 0 ? 'var(--good)' : 'var(--bad)') + '">' + (g.net >= 0 ? '+' : '-') + money(Math.abs(g.net))
        + '</td><td><span class="ts-meter"><i style="width:' + Math.min(100, g.share).toFixed(1) + '%"></i></span><span class="ts-meter-txt">' + g.share.toFixed(1) + '%</span></td></tr>';
    }).join('');
    $('#ts-table-wrap').hidden = !rows.length;
    $('#ts-empty').style.display = rows.length ? 'none' : '';
    $('#ts-status').textContent = list.length ? ('筛选后 ' + list.length + ' 条 / 共 ' + (state.marketHistory || []).length + ' 条') : '';
  }

  function tsDownload(filename, text, mime) {
    var blob = new Blob(['\uFEFF' + text], { type: mime || 'text/plain;charset=utf-8' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = filename;
    document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  }
  function tsCsvCell(v) { return '"' + String(v == null ? '' : v).replace(/"/g, '""') + '"'; }
  function tsExportSummary() {
    var rows = state.tsRows || tsAggregate(tsFilteredList());
    var lines = ['游戏,币种,买入次数,买入金额,卖出次数,卖出金额,净收支'];
    rows.forEach(function (g) {
      lines.push([g.name, g.currency, g.buyCount, (g.buyCents / 100).toFixed(2), g.saleCount, (g.saleCents / 100).toFixed(2), (g.net / 100).toFixed(2)].map(tsCsvCell).join(','));
    });
    tsDownload('steam-trade-summary.csv', lines.join('\r\n'), 'text/csv;charset=utf-8');
  }
  function tsExportDetail() {
    var list = state.tsList || tsFilteredList();
    var lines = ['时间,类型,游戏,物品,appid,金额,币种'];
    list.slice().sort(function (a, b) { return b.ts - a.ts; }).forEach(function (x) {
      var d = new Date(x.ts * 1000);
      var t = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0') + ' ' + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      lines.push([t, x.type === 'sale' ? '卖出' : '买入', state.appNames[x.appid] || ('AppID ' + x.appid), x.name || '', x.appid, (x.cents / 100).toFixed(2), 'CNY'].map(tsCsvCell).join(','));
    });
    tsDownload('steam-trade-detail.csv', lines.join('\r\n'), 'text/csv;charset=utf-8');
  }
  function tsExportJson() {
    var list = state.tsList || tsFilteredList();
    tsDownload('steam-trade-stats.json', JSON.stringify({ exportedAt: new Date().toISOString(), count: list.length, items: list }, null, 2), 'application/json;charset=utf-8');
  }

  // ------------------------------------------------------------ Tab 切换

  function switchTab(tab) {
    state.activeTab = tab;
    $$('.tab-btn').forEach(function (b) { b.classList.toggle('active', b.getAttribute('data-tab') === tab); });
    $('#pane-overview').hidden = tab !== 'overview';
    $('#pane-trades').hidden = tab !== 'trades';
    $('#pane-inventory').hidden = tab !== 'inventory';
    $('#pane-listings').hidden = tab !== 'listings';
    $('#pane-history').hidden = tab !== 'history';
    if (tab === 'overview') {
      loadOverview(false);
    } else if (tab === 'trades') {
      if (!state.marketHistory.length) loadOverview(false);
      else renderTradeStats();
      ovLoadAppNames();
    } else if (tab === 'history') {
      loadHistory();
    } else if (tab === 'listings') {
      var lkey = (state.steamid || '') + '|' + (state.listingCategory || 'active');
      var ti = tokenInfoFor(state.steamid);
      if (state.cookie && ti.status !== 'expired' && !state.listingsBusy && state.listingsLoadedFor !== lkey) {
        loadListings({});
      }
    } else if (tab === 'inventory') {
      var ikey = (state.steamid || '') + '|' + (state.appid || '') + '|' + (state.contextid || '2');
      if (state.steamid && state.appid && !state.items.length && state.invLoadedFor !== ikey) {
        loadInventory({ silent: true });
      }
    }
  }

  // ------------------------------------------------------------ 渲染库存

  function statusLabel(item) {
    switch (item.status || 'idle') {
      case 'listed': return '<span class="st st-ok">已上架</span>';
      case 'pending': return '<span class="st st-pending" title="手机确认后会自动同步从库存移除">待手机确认</span>';
      case 'error': return '<span class="st st-err" title="' + esc(item.statusMsg || '') + '">失败</span>';
      case 'skipped': return '<span class="st st-skip">已跳过</span>';
      default: return '<span class="st st-idle">未处理</span>';
    }
  }

  function statusRank(s) {
    return ({ error: 0, pending: 1, idle: 2, skipped: 3, listed: 4 })[s || 'idle'] || 2;
  }

  function visibleItems() {
    var f = state.filter.trim().toLowerCase();
    var mf = state.invFilter || 'all';
    var out = state.items.filter(function (it) {
      if (f && !(it.name || '').toLowerCase().includes(f) && !(it.market_hash_name || '').toLowerCase().includes(f)) return false;
      if (mf === 'marketable' && (!it.marketable || it.tradable === false)) return false;
      if (mf === 'selected' && !state.selected.has(it.assetid)) return false;
      if (mf === 'priced' && !state.books[it.market_hash_name]) return false;
      if (mf === 'pending' && it.status !== 'pending') return false;
      if (mf === 'error' && it.status !== 'error') return false;
      return true;
    });
    var sk = state.invSort.key, dir = state.invSort.dir;
    if (sk) {
      out = out.slice().sort(function (a, b) {
        var ba = state.books[a.market_hash_name] || {}, bb = state.books[b.market_hash_name] || {};
        var ca = computeRow(a), cb = computeRow(b);
        var va = 0, vb = 0;
        if (sk === 'name') return dir * String(a.name || '').localeCompare(String(b.name || ''));
        if (sk === 'amount') { va = a.amount || 0; vb = b.amount || 0; }
        else if (sk === 'lowest') { va = ba.lowestSell || 0; vb = bb.lowestSell || 0; }
        else if (sk === 'buy') { va = ba.highestBuy || 0; vb = bb.highestBuy || 0; }
        else if (sk === 'buyer') { va = ca.ok ? ca.buyerCents : -1; vb = cb.ok ? cb.buyerCents : -1; }
        else if (sk === 'seller') { va = ca.ok ? ca.sellerCents : -1; vb = cb.ok ? cb.sellerCents : -1; }
        else if (sk === 'status') { va = statusRank(a.status); vb = statusRank(b.status); }
        return dir * (va - vb);
      });
    }
    return out;
  }

  function updateSortIndicators(selector, attr, sortObj) {
    $$(selector).forEach(function (th) {
      var ind = th.querySelector('.sort-ind');
      if (!ind) return;
      var k = th.getAttribute(attr);
      ind.textContent = sortObj.key === k ? (sortObj.dir > 0 ? '▲' : '▼') : '';
    });
  }

  function renderTable() {
    var items = visibleItems();
    var tbody = $('#item-tbody');
    var html = '';
    if (state.groupMode) {
      var groups = [];
      var map = {};
      items.forEach(function (it) {
        var key = it.market_hash_name || ('__id_' + it.assetid);
        if (!map[key]) {
          map[key] = { key: key, sample: it, items: [], totalAmt: 0, selCount: 0, availItems: [] };
          groups.push(map[key]);
        }
        var g = map[key];
        g.items.push(it);
        g.totalAmt += (it.amount || 1);
        if (state.selected.has(it.assetid)) g.selCount++;
        if (it.marketable && it.tradable !== false) g.availItems.push(it);
      });
      groups.forEach(function (g) {
        var it = g.sample;
        var c = computeRow(it);
        var bk = state.books[it.market_hash_name];
        var low = bk ? bk.lowestSell : 0;
        var high = bk ? bk.highestBuy : 0;
        var highTxt = high ? money(high) : (bk && bk.cBuyOrders ? ('有' + bk.cBuyOrders + '条求购·需续期') : '—');
        var icon = it.icon_url ? ('https://community.cloudflare.steamstatic.com/economy/image/' + encodeURIComponent(it.icon_url) + '/64fx64f') : '';
        var unavailable = g.availItems.length === 0;
        var allChecked = g.availItems.length > 0 && g.selCount === g.availItems.length;
        var marketBtn = it.market_hash_name
          ? '<button type="button" class="mini-btn open-mkt" data-appid="' + esc(state.appid) + '" data-mhn="' + esc(it.market_hash_name) + '" title="在浏览器打开市场页"><svg class="i"><use href="#i-ext"></use></svg></button>'
          : '';
        html += '<tr class="group-row ' + (g.selCount > 0 ? 'selected ' : '') + (unavailable ? 'unavailable' : '') + '" data-gkey="' + esc(g.key) + '">'
          + '<td class="col-check"><input type="checkbox" class="grp-sel" ' + (allChecked ? 'checked ' : '') + (unavailable ? 'disabled ' : '') + '></td>'
          + '<td class="col-icon">' + (icon ? '<img class="icon" loading="lazy" src="' + esc(icon) + '" alt="" onerror="this.style.visibility=\'hidden\'">' : '<div class="icon"></div>') + '</td>'
          + '<td class="name-cell"><div class="nm-row"><span class="nm">' + esc(it.name) + '</span>' + marketBtn + '</div>'
          + '<div class="sub">' + esc(g.items.length + ' 项同名物品') + ' · ' + esc(it.market_hash_name) + '</div></td>'
          + '<td class="num"><input type="number" class="grp-qty" min="0" max="' + g.availItems.length + '" value="' + g.selCount + '" title="输入要勾选上架的同名物品条数（共 ' + g.availItems.length + ' 条可上架）"><div class="vol-tag">共 ' + g.totalAmt + ' 件</div></td>'
          + '<td class="num">' + (low ? money(low) : '—') + (bk && (bk.volume || bk._ts) ? '<div class="vol-tag">' + (bk.volume ? '24h:' + esc(bk.volume) : '') + (bk.volume && bk._ts ? ' · ' : '') + (bk._ts ? esc(fmtAge(bk._ts)) : '') + '</div>' : '') + '</td>'
          + '<td class="num">' + highTxt + '</td>'
          + '<td class="num">' + (c.ok ? '<input class="price-in grp-price-in' + (it.overrideCents != null ? ' price-auto' : '') + '" data-gkey="' + esc(g.key) + '" type="number" step="0.01" value="' + (c.buyerCents / 100).toFixed(2) + '" title="批量改该组所有同名物品定价">' : '<span class="price-warn">' + esc(c.why) + '</span>') + '</td>'
          + '<td class="num">' + (c.ok ? money(c.sellerCents) : '—') + (c.warn ? '<div class="' + (c.warnLevel === 'bad' ? 'price-bad' : 'price-warn') + '">' + esc(c.warn) + '</div>' : '') + '</td>'
          + '<td>' + (g.selCount > 0 ? '<span class="st st-ok">已选 ' + g.selCount + '/' + g.availItems.length + '</span>' : statusLabel(it)) + '</td>'
          + '</tr>';
      });
    } else {
      for (var i = 0; i < items.length; i++) {
        var it = items[i];
        var c = computeRow(it);
        var checked = state.selected.has(it.assetid);
        var priceVal = c.ok ? (c.buyerCents / 100).toFixed(2) : '';
        var bk = state.books[it.market_hash_name];
        var low = bk ? bk.lowestSell : 0;
        var high = bk ? bk.highestBuy : 0;
        var highTxt = high ? money(high) : (bk && bk.cBuyOrders ? ('有' + bk.cBuyOrders + '条求购·需续期') : '—');
        var icon = it.icon_url ? ('https://community.cloudflare.steamstatic.com/economy/image/' + encodeURIComponent(it.icon_url) + '/64fx64f') : '';
        var unavailable = !it.marketable || it.tradable === false;
        var marketBtn = it.market_hash_name
          ? '<button type="button" class="mini-btn open-mkt" data-appid="' + esc(state.appid) + '" data-mhn="' + esc(it.market_hash_name) + '" title="在浏览器打开市场页"><svg class="i"><use href="#i-ext"></use></svg></button>'
          : '';
        html += '<tr data-id="' + esc(it.assetid) + '" class="' + (checked ? 'selected ' : '') + (unavailable ? 'unavailable' : '') + '">'
          + '<td class="col-check"><input type="checkbox" class="sel" ' + (checked ? 'checked ' : '') + (unavailable ? 'disabled ' : '') + '></td>'
          + '<td class="col-icon">' + (icon ? '<img class="icon" loading="lazy" src="' + esc(icon) + '" alt="" onerror="this.style.visibility=\'hidden\'">' : '<div class="icon"></div>') + '</td>'
          + '<td class="name-cell"><div class="nm-row"><span class="nm">' + esc(it.name) + '</span>' + marketBtn + '</div>'
          + '<div class="sub">' + esc(it.type || '') + (it.market_hash_name ? ' · ' + esc(it.market_hash_name) : '') + '</div></td>'
          + '<td class="num">' + it.amount + '</td>'
          + '<td class="num">' + (low ? money(low) : '—') + (bk && (bk.volume || bk._ts) ? '<div class="vol-tag">' + (bk.volume ? '24h:' + esc(bk.volume) : '') + (bk.volume && bk._ts ? ' · ' : '') + (bk._ts ? esc(fmtAge(bk._ts)) : '') + '</div>' : '') + '</td>'
          + '<td class="num">' + highTxt + '</td>'
          + '<td class="num">' + (c.ok ? '<input class="price-in' + (it.overrideCents != null ? ' price-auto' : '') + '" data-id="' + esc(it.assetid) + '" type="number" step="0.01" value="' + priceVal + '" title="可直接改价（买家支付）；清空即恢复自动">' : '<span class="price-warn">' + esc(c.why) + '</span>') + '</td>'
          + '<td class="num">' + (c.ok ? money(c.sellerCents) : '—') + (c.warn ? '<div class="' + (c.warnLevel === 'bad' ? 'price-bad' : 'price-warn') + '">' + esc(c.warn) + '</div>' : '') + '</td>'
          + '<td>' + statusLabel(it) + '</td>'
          + '</tr>';
      }
    }
    tbody.innerHTML = html;

    $('#count-badge').textContent = String(state.items.length);
    $('#empty-state').style.display = state.items.length ? 'none' : '';
    $('#table-wrap').hidden = !state.items.length;
    $('#summary').hidden = !state.items.length;

    var failedCount = state.items.filter(function (x) { return x.status === 'error'; }).length;
    $('#btn-retry-failed').hidden = failedCount === 0;
    $('#btn-retry-failed').textContent = '重试失败 (' + failedCount + ')';

    var uniqueNames = {};
    state.items.forEach(function (x) { if (x.marketable && x.market_hash_name) uniqueNames[x.market_hash_name] = 1; });
    var uniqCount = Object.keys(uniqueNames).length;
    var pendingCount = state.items.filter(function (x) { return x.status === 'pending'; }).length;
    $('#inv-meta').textContent = state.items.length
      ? ('共 ' + state.items.length + ' 条（' + uniqCount + ' 种不重复可上架物品）' + (pendingCount ? ' · ' + pendingCount + ' 条待手机确认' : '') + ' · 支持按住 Shift 连选')
      : '提示：支持按住 Shift 连选多行；上架/确认后会自动同步移除已在售物品。';

    var allVisibleChecked = items.length > 0 && items.every(function (it) { return !it.marketable || it.tradable === false || state.selected.has(it.assetid); });
    $('#chk-all').checked = allVisibleChecked;
    updateSortIndicators('#item-table th.sortable', 'data-sort', state.invSort);
    updateSummary();
  }

  function selectedRows() {
    var out = [];
    state.items.forEach(function (it) { if (state.selected.has(it.assetid)) out.push(it); });
    return out;
  }

  function updateSummary() {
    var rows = selectedRows();
    var n = rows.length, units = 0, buyer = 0, seller = 0, bad = 0, instaSell = 0;
    rows.forEach(function (it) {
      var c = computeRow(it);
      if (!c.ok) { bad++; return; }
      var q = state.stack ? it.amount : 1;
      units += q; buyer += c.buyerCents * q; seller += c.sellerCents * q;
      var bk = state.books[it.market_hash_name];
      if (bk && bk.highestBuy && c.buyerCents <= bk.highestBuy) instaSell++;
    });
    $('#summary').innerHTML = '已选 <b>' + n + '</b> 条（<b>' + units + '</b> 件）'
      + ' · 预计买家支付 <b>' + money(buyer) + '</b>'
      + ' · 你到手 <b>' + money(seller) + '</b>'
      + (instaSell ? ' · <span class="price-warn">' + instaSell + ' 条将立即成交</span>' : '')
      + (bad ? ' · <span class="price-bad">' + bad + ' 条暂不可上架</span>' : '');

    $('#run-summary-inline').textContent = n ? ('已选 ' + n + ' 条 · 到手 ' + money(seller)) : '未选择物品';
    var btn = $('#btn-start');
    var startLabel = $('#btn-start-label');
    if (startLabel) startLabel.textContent = '开始批量上架' + (n ? '（' + n + '）' : '');
    btn.disabled = state.running || n === 0;
  }

  function updateRuleExample() {
    var el = $('#rule-example');
    var sym = curSym();
    var base = wallet().currency === 1 ? 150 : 1500;
    var pub = wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10;
    var df = $('#rule-foot-discount');
    if (df) df.textContent = '例：最低 ' + money(base) + ' → 买家支付 ' + money(Math.floor(base * (1 - state.discount / 100)));

    if (state.mode === 'discount') {
      var dc = Math.floor(base * (1 - state.discount / 100));
      var r = window.SteamPricing.fromBuyer(dc, pub, wallet());
      el.textContent = '示例：最低在售 ' + money(base) + ' → 低于 ' + state.discount + '% → 买家支付 ' + money(dc)
        + (r.ok ? '，你到手 ' + money(r.sellerCents) : '（价格过低）');
    } else if (state.mode === 'undercut') {
      var diff = Math.max(0, Math.round(Number(state.undercut || 0) * 100));
      var uc = Math.max(1, base - diff);
      var r2 = window.SteamPricing.fromBuyer(uc, pub, wallet());
      el.textContent = '示例：最低在售 ' + money(base) + ' → 低 ' + sym + (diff / 100).toFixed(2) + ' → 买家支付 ' + money(uc)
        + (r2.ok ? '，你到手 ' + money(r2.sellerCents) : '（价格过低）');
    } else if (state.mode === 'buy') {
      el.textContent = '按最高求购价加 ' + state.buyOffset + '% 出货；没有求购单时按最低在售价兜底（仍可单行改价）。';
    } else {
      el.textContent = '固定价：所有已选物品统一按 ' + money(Math.round(state.fixedPrice * 100)) + ' 挂出。';
    }
  }

  function updateConnPill() {
    var p = $('#conn-pill');
    var ti = tokenInfoFor(state.steamid);
    if (!state.cookie) {
      p.textContent = '未连接'; p.className = 'pill pill-off';
    } else if (ti.status === 'expired') {
      p.textContent = '已过期'; p.className = 'pill pill-bad';
    } else if (ti.status === 'expiring') {
      p.textContent = '将过期 · ' + fmtLeft(ti.secondsLeft); p.className = 'pill pill-warn';
    } else if (state.wallet) {
      p.textContent = '已连接' + (ti.secondsLeft ? ' · ' + fmtLeft(ti.secondsLeft) : ''); p.className = 'pill pill-on';
    } else {
      p.textContent = '已绑待验'; p.className = 'pill pill-warn';
    }

    var info = $('#wallet-info');
    if (state.wallet) {
      var w = state.wallet;
      info.textContent = 'SteamID: ' + (state.steamid || '?')
        + '  ·  币种: ' + w.currencyCode + ' (' + w.currency + ')'
        + '  ·  余额: ' + money(w.balance != null ? w.balance : 0)
        + '\n手续费规则: Steam ' + (w.feePercent * 100).toFixed(2) + '% + 游戏 ' + (w.publisherFeePercent * 100).toFixed(2) + '%  (最低 ' + w.feeMinimum + ' 分)';
    } else info.textContent = '';
  }

  // ------------------------------------------------------------ 状态交叉同步（解决“上架了库存里还在”）

  function reconcileInventoryWithListings() {
    if (!state.items.length || !state.listings.length) return 0;
    var activeAssetIds = new Set();
    var activeNamesCount = {};
    state.listings.forEach(function (l) {
      if (l.appid && state.appid && String(l.appid) !== String(state.appid)) return;
      if (l.assetid) activeAssetIds.add(String(l.assetid));
      if (l.market_hash_name) {
        activeNamesCount[l.market_hash_name] = (activeNamesCount[l.market_hash_name] || 0) + 1;
      }
    });
    var removed = 0;
    var kept = [];
    state.items.forEach(function (it) {
      if (activeAssetIds.has(String(it.assetid))) {
        state.selected.delete(it.assetid);
        removed++;
        return;
      }
      // 某些接口返回挂单不含原 assetid：只对本轮标为「待手机确认」且同名已在售的条目做兜底消除
      if (it.status === 'pending' && it.market_hash_name && activeNamesCount[it.market_hash_name] > 0) {
        activeNamesCount[it.market_hash_name]--;
        state.selected.delete(it.assetid);
        removed++;
        return;
      }
      kept.push(it);
    });
    if (removed > 0) {
      state.items = kept;
      syncGameCount();
      renderTable();
      showLog('已根据在售挂单自动同步移除 ' + removed + ' 条已上架物品');
    }
    return removed;
  }

  async function syncAfterMarketAction(reason) {
    if (!state.cookie) return;
    showLog((reason || '状态同步') + '：刷新挂单 / 库存 / 钱包…');
    try {
      await loadListings({ silent: true, skipPrice: true });
    } catch (e) {}
    if (state.appid) {
      try {
        await loadInventory({ preserveBooks: true, preserveSelection: true, silent: true });
      } catch (e) {}
    }
    reconcileInventoryWithListings();
    // 静默更新钱包余额
    post('/api/wallet', { cookie: state.cookie }).then(function (w) {
      if (w && w.wallet) {
        state.wallet = w.wallet;
        state.walletsByAccount[state.steamid] = w.wallet;
        if (w.token) {
          state.tokenStatuses[state.steamid] = {
            status: w.token.fresh ? (w.token.secondsLeft < 7200 ? 'expiring' : 'valid') : 'expired',
            secondsLeft: w.token.secondsLeft, exp: w.token.exp,
          };
        }
        persist(); updateConnPill(); renderAccountSide();
      }
    }).catch(function () {});
  }

  // ------------------------------------------------------------ 库存加载 / 查价

  function setLoadStatus(t, isErr) {
    var el = $('#load-status');
    el.textContent = t;
    el.className = 'status-text' + (isErr ? ' err' : '');
  }

  async function loadInventory(opts) {
    opts = opts || {};
    var steamid = ($('#inp-steamid').value || state.steamid || '').trim();
    var appid = ($('#inp-appid').value || state.appid || '').trim();
    var contextid = ($('#inp-contextid').value || state.contextid || '2').trim();
    if (!steamid || !appid) { if (!opts.silent) toast('请先选择游戏或填 SteamID / AppID', 'err'); return; }

    var mySeq = ++state.invSeq;
    var reqSid = steamid;
    state.steamid = steamid; state.appid = appid; state.contextid = contextid; persist();
    if (!opts.silent) setLoadStatus('加载库存中…');
    try {
      var j = null, lastErr = null;
      for (var attempt = 0; attempt < 2 && !j; attempt++) {
        try {
          j = await post('/api/inventory', { steamid: steamid, appid: appid, contextid: contextid, cookie: state.cookie || '' });
        } catch (e) {
          lastErr = e;
          if (attempt < 1) await sleep(800);
        }
      }
      if (!j) throw lastErr;
      if (mySeq !== state.invSeq || reqSid !== state.steamid) return;

      var prevStatus = {};
      var prevOverride = {};
      if (opts.preserveBooks) {
        state.items.forEach(function (x) {
          prevStatus[x.assetid] = { status: x.status, statusMsg: x.statusMsg };
          if (x.overrideCents != null) prevOverride[x.assetid] = x.overrideCents;
        });
      }
      var newItems = (j.items || []).map(function (x) {
        var ps = prevStatus[x.assetid];
        return Object.assign({}, x, {
          status: ps ? ps.status : 'idle',
          statusMsg: ps ? ps.statusMsg : '',
          overrideCents: prevOverride[x.assetid] != null ? prevOverride[x.assetid] : null,
        });
      });
      state.items = newItems;
      if (!opts.preserveBooks) state.books = {};
      var cachedCnt = loadBookCache(appid);
      if (!opts.preserveSelection) {
        state.selected = new Set();
      } else {
        var validIds = new Set(newItems.map(function (x) { return x.assetid; }));
        var nextSel = new Set();
        state.selected.forEach(function (id) { if (validIds.has(id)) nextSel.add(id); });
        state.selected = nextSel;
      }
      reconcileInventoryWithListings();
      state.invLoadedFor = (state.steamid || '') + '|' + (state.appid || '') + '|' + (state.contextid || '2');
      syncGameCount();
      renderTable();
      setLoadStatus('已读取 ' + state.items.length + ' 条库存'
        + (opts.preserveBooks ? '（已保留价格缓存）' : (cachedCnt ? '（已恢复 ' + cachedCnt + ' 个历史缓存价）' : '（未查价）')));
      if (!opts.silent && !state.items.length) toast('库存为空（可能此 AppID 的库存已全部上架/未公开）');
    } catch (e) {
      if (mySeq !== state.invSeq) return;
      setLoadStatus('加载失败: ' + e.message, true);
      if (!opts.silent) toast('加载库存失败: ' + e.message, 'err');
    }
  }

  function applyGameTemplate(appid) {
    var tpl = appid ? state.priceTemplatesByGame[String(appid)] : null;
    var clr = $('#btn-clear-game-tpl');
    var st = $('#tpl-status');
    if (!tpl) {
      if (clr) clr.hidden = true;
      if (st) st.textContent = '';
      return;
    }
    state.mode = tpl.mode || state.mode;
    if (tpl.discount != null) state.discount = Number(tpl.discount);
    if (tpl.undercut != null) state.undercut = Number(tpl.undercut);
    if (tpl.buyOffset != null) state.buyOffset = Number(tpl.buyOffset);
    if (tpl.fixedPrice != null) state.fixedPrice = Number(tpl.fixedPrice);
    if (tpl.floorPrice != null) state.floorPrice = Number(tpl.floorPrice);
    $$('input[name="pricemode"]').forEach(function (r) { r.checked = r.value === state.mode; });
    $('#inp-discount').value = state.discount;
    $('#inp-undercut').value = state.undercut;
    $('#inp-buyoffset').value = state.buyOffset;
    $('#inp-fixed').value = state.fixedPrice;
    $('#inp-floor-price').value = state.floorPrice;
    markRadio(); updateRuleExample();
    if (clr) clr.hidden = false;
    if (st) st.textContent = '已套用本游戏模板';
  }

  function saveCurrentGameTemplate() {
    if (!state.appid) { toast('请先选择一个游戏', 'err'); return; }
    state.priceTemplatesByGame[String(state.appid)] = {
      mode: state.mode,
      discount: state.discount,
      undercut: state.undercut,
      buyOffset: state.buyOffset,
      fixedPrice: state.fixedPrice,
      floorPrice: state.floorPrice,
    };
    persist();
    $('#btn-clear-game-tpl').hidden = false;
    $('#tpl-status').textContent = '已存为 App ' + state.appid + ' 模板';
    toast('已保存本游戏定价模板');
  }

  function clearCurrentGameTemplate() {
    if (!state.appid) return;
    delete state.priceTemplatesByGame[String(state.appid)];
    persist();
    $('#btn-clear-game-tpl').hidden = true;
    $('#tpl-status').textContent = '';
    toast('已清除本游戏模板');
  }

  async function refreshPrices(scope) {
    if (state.priceBusy) return;
    var src = state.items;
    if (scope === 'selected') {
      src = state.items.filter(function (it) { return state.selected.has(it.assetid); });
      if (!src.length) { toast('请先勾选要查价的物品', 'err'); return; }
    } else if (scope === 'missing') {
      src = state.items.filter(function (it) { return it.marketable && it.market_hash_name && !state.books[it.market_hash_name]; });
    } else if (scope === 'stale') {
      var now = Date.now();
      src = state.items.filter(function (it) {
        if (!it.marketable || !it.market_hash_name) return false;
        var b = state.books[it.market_hash_name];
        return !b || !b._ts || (now - b._ts > 30 * 60 * 1000);
      });
    }
    var names = [];
    src.forEach(function (it) {
      if (it.marketable && it.market_hash_name && !names.includes(it.market_hash_name)) names.push(it.market_hash_name);
    });
    if (!names.length) {
      if (scope === 'stale') { setLoadStatus('已全部命中 30 分钟内缓存价（可点「刷新价格」强制更新）'); return; }
      toast('没有需要查价的物品'); return;
    }

    var reqSid = state.steamid;
    var reqAppId = String(state.appid);
    state.priceBusy = true;
    state.priceStopRequested = false;
    $('#btn-refresh-prices').disabled = true;
    $('#btn-refresh-selected-prices').disabled = true;
    $('#btn-refresh-missing-prices').disabled = true;
    $('#btn-stop-prices').hidden = false;
    var ok = 0, err = 0;
    for (var i = 0; i < names.length; i++) {
      if (state.priceStopRequested || state.steamid !== reqSid || String(state.appid) !== reqAppId) break;
      setLoadStatus('查价 ' + (i + 1) + '/' + names.length + '：' + names[i].slice(0, 28));
      try {
        var j = await post('/api/orderbook', {
          appid: Number(reqAppId), marketHashName: names[i], cookie: state.cookie || '',
          currency: state.wallet ? state.wallet.currency : 0,
          country: state.wallet ? (state.wallet.country || '') : '',
          withOverview: !!state.withOverview,
          force: scope === 'all' || scope === 'selected',
        });
        if (state.steamid !== reqSid || String(state.appid) !== reqAppId) break;
        j._ts = Date.now();
        state.books[names[i]] = j; ok++;
        _saveBookCacheDeb(reqAppId);
        renderTable();
      } catch (e) {
        err++;
        if (String(e.message || '').indexOf('429') !== -1 && i < names.length - 1 && !state.priceStopRequested) {
          await sleepInterruptible(30000, function () { return state.priceStopRequested || state.steamid !== reqSid || String(state.appid) !== reqAppId; }, function (sec) {
            setLoadStatus('触发 429 限流，等待 ' + sec + 's 后继续…', true);
          });
        }
      }
      if (i < names.length - 1 && !state.priceStopRequested && state.steamid === reqSid && String(state.appid) === reqAppId) {
        await sleep(state.interval + Math.floor(Math.random() * state.jitter));
      }
    }
    state.priceBusy = false;
    $('#btn-refresh-prices').disabled = false;
    $('#btn-refresh-selected-prices').disabled = false;
    $('#btn-refresh-missing-prices').disabled = false;
    $('#btn-stop-prices').hidden = true;
    var aborted = state.steamid !== reqSid || String(state.appid) !== reqAppId;
    setLoadStatus((state.priceStopRequested || aborted ? '已停止查价：' : '查价完成：') + ok + ' 个有价' + (err ? '，' + err + ' 个失败' : ''));
    renderTable();
  }

  // ------------------------------------------------------------ 本机 Steam 账号 / 侧边栏

  function accountDisplayName(a) {
    return a.alias || a.personaName || a.accountName || a.steamid;
  }

  function renderAccountSide() {
    var box = $('#side-account-list'); if (!box) return;
    var list = (state.accounts || []).filter(function (a) { return state.showHiddenAccounts || !a.hidden; });
    var hiddenCount = (state.accounts || []).filter(function (a) { return a.hidden; }).length;
    var togBtn = $('#btn-toggle-hidden');
    if (togBtn) {
      togBtn.title = (state.showHiddenAccounts ? '隐藏已隐藏账号' : '显示已隐藏账号') + (hiddenCount ? '（' + hiddenCount + ' 个）' : '');
      togBtn.style.opacity = state.showHiddenAccounts ? '1' : (hiddenCount ? '.85' : '.45');
    }
    var cnt = $('#side-account-count'); if (cnt) cnt.textContent = String(list.length);
    if (!list.length) {
      box.innerHTML = '<div class="side-empty">点「一键获取本机 Steam 账号」</div>';
      $('#side-total').hidden = true;
      return;
    }
    // 汇总余额（按币种）
    var byCur = {};
    list.forEach(function (a) {
      var w = state.walletsByAccount[String(a.steamid)];
      if (w && w.currencyCode) {
        if (!byCur[w.currencyCode]) byCur[w.currencyCode] = { sym: w.currencySymbol || '', sum: 0 };
        byCur[w.currencyCode].sum += Number(w.balance || 0);
      }
    });
    var curKeys = Object.keys(byCur);
    if (curKeys.length) {
      $('#side-total').hidden = false;
      $('#side-total').innerHTML = '总余额：' + curKeys.map(function (k) {
        return '<b>' + esc(byCur[k].sym + (byCur[k].sum / 100).toFixed(2)) + '</b>';
      }).join(' / ');
    } else {
      $('#side-total').hidden = true;
    }

    box.innerHTML = list.map(function (a) {
      var sid = String(a.steamid || '');
      var w = state.walletsByAccount[sid] || null;
      var ti = tokenInfoFor(sid);
      var active = String(state.steamid) === sid;
      var bal = w ? moneyFor(w.balance || 0, w) : '—';
      var dotCls = ti.status === 'valid' ? ' ok' : (ti.status === 'expiring' ? ' warn' : (ti.status === 'expired' ? ' bad' : ''));
      var tokCls = ti.status === 'valid' ? 'ok' : (ti.status === 'expiring' ? 'warn' : (ti.status === 'expired' ? 'bad' : 'miss'));
      var tokTxt = ti.status === 'missing' ? '未绑'
        : (ti.status === 'expired' ? '已过期'
          : (ti.status === 'unknown' ? '已绑' : fmtLeft(ti.secondsLeft)));
      var shortSid = sid.length > 8 ? ('…' + sid.slice(-6)) : sid;
      return '<div class="side-account' + (active ? ' active' : '') + (a.hidden ? ' is-hidden' : '') + '" data-sid="' + esc(sid) + '" title="' + esc((a.personaName || '') + '\n' + (a.accountName || '') + '\n' + sid + (a.hasProfile ? '\n已保存独立浏览器登录态' : '') + (a.hidden ? '\n（已隐藏）' : '')) + '">'
        + '<div class="sa-top">'
        + '<span class="sa-name">' + esc(accountDisplayName(a)) + '</span>'
        + '<span class="sa-actions">'
        + '<button type="button" class="sa-edit" data-edit-sid="' + esc(sid) + '" title="备注/管理"><svg class="i" style="width:12px;height:12px"><use href="#i-edit"></use></svg></button>'
        + '<span class="sa-dot' + dotCls + '"></span>'
        + '</span></div>'
        + '<div class="sa-sub">' + esc(a.accountName || '') + (a.accountName ? ' · ' : '') + esc(shortSid) + (a.hasProfile ? ' · 可续期' : '') + '</div>'
        + '<div class="sa-meta"><span class="sa-bal">' + esc(bal) + '</span><span class="sa-tok ' + tokCls + '">' + esc(tokTxt) + '</span></div>'
        + '</div>';
    }).join('');
  }

  function renderLocalAccountSelect(accounts, activeSteamId) {
    var sel = $('#inp-local-account');
    sel.innerHTML = accounts.length
      ? accounts.map(function (a) {
        return '<option value="' + esc(a.steamid) + '">' + esc(accountDisplayName(a))
          + (a.accountName ? ' (' + esc(a.accountName) + ')' : '') + ' · ' + esc(a.steamid)
          + (a.steamid === activeSteamId ? ' · 自动登录' : '') + '</option>';
      }).join('')
      : '<option value="">未找到本机账号</option>';
  }

  async function autoGetLocalSteam() {
    var el = $('#localsteam-status');
    el.textContent = '读取本机 Steam 账号…'; el.className = 'status-text';
    $('#btn-localsteam').disabled = true;
    try {
      var r = await getJson('/api/localsteam');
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
      state.activeSteamId = r.activeSteamId || '';
      renderLocalAccountSelect(accounts, state.activeSteamId);
      var pick = accounts.find(function (a) { return a.steamid === state.lastSteamId; })
        || accounts.find(function (a) { return a.steamid === r.activeSteamId; }) || accounts[0];
      if (!pick) throw new Error('loginusers.vdf 里没有账号');
      $('#inp-local-account').value = pick.steamid;

      activateAccount(pick.steamid);
      await checkAllTokens(true);
      if (state.autoRefreshOnStart) {
        var pickTi = tokenInfoFor(pick.steamid);
        if (pick.hasProfile && (pickTi.status === 'expired' || pickTi.status === 'missing')) {
          await silentRefreshToken(pick.steamid, { silent: true });
        }
      }
      el.textContent = '已读取 ' + accounts.length + ' 个账号（' + accountDisplayName(pick) + '）';
      el.className = 'status-text ok';
      await loadGames(pick.steamid, true);
      if (state.autoRefreshOnStart) {
        var otherNeed = accounts.filter(function (a) {
          if (a.steamid === pick.steamid || !a.hasProfile) return false;
          var ti = tokenInfoFor(a.steamid);
          return ti.status === 'expired' || ti.status === 'missing';
        });
        if (otherNeed.length) {
          (async function () {
            for (var ri = 0; ri < otherNeed.length; ri++) {
              await silentRefreshToken(otherNeed[ri].steamid, { silent: true });
            }
          })();
        }
      }
    } catch (e) {
      el.textContent = e.message; el.className = 'status-text err';
      toast('读取本机 Steam 账号失败: ' + e.message, 'err');
    } finally {
      $('#btn-localsteam').disabled = false;
    }
  }

  async function loadGames(steamid, tryRestoreLast, forceRefresh) {
    var mySeq = ++state.gamesSeq;
    var sel = $('#inp-game');
    var cached = null;
    try { cached = JSON.parse(localStorage.getItem('smb-games-' + steamid) || 'null'); } catch (e) {}
    if (cached && cached.length) {
      // 先秒开本地缓存的游戏列表，不再让用户盯着「读取中…」干等
      state.games = cached;
      fillGameSelect(state.games, tryRestoreLast ? state.lastGameByAccount[steamid] : sel.value);
      $('#load-status').textContent = '已显示缓存（' + state.games.length + ' 个游戏），正在后台更新…';
      $('#load-status').className = 'status-text';
    } else {
      sel.innerHTML = '<option value="">读取中…</option>';
    }
    var t0 = Date.now();
    var j = null, lastErr = null;
    var gck = (state.cookiesByAccount && state.cookiesByAccount[steamid]) || state.cookie || '';
    for (var attempt = 0; attempt < 2 && !j; attempt++) {
      try {
        j = await post('/api/games', { steamid: steamid, cookie: gck, force: !!forceRefresh });
      } catch (e) {
        lastErr = e;
        if (attempt < 1) await sleep(500);
      }
    }
    if (mySeq !== state.gamesSeq || steamid !== state.steamid) return;
    var sec = ((Date.now() - t0) / 1000).toFixed(1) + 's';
    if (!j) {
      if (cached && cached.length) {
        $('#load-status').textContent = '更新游戏列表失败，保留缓存 ' + state.games.length + ' 个游戏（' + sec + '）';
        toast('更新游戏列表失败，已保留上次缓存', 'err');
        if (sel.value) await useGameSelect();
      } else {
        sel.innerHTML = '<option value="">读取游戏列表失败（重试）</option>';
        toast('读取游戏列表失败: ' + (lastErr && lastErr.message ? lastErr.message : lastErr), 'err');
      }
      return;
    }
    state.games = j.games || [];
    if (!state.games.length) { sel.innerHTML = '<option value="">没有可读的库存</option>'; $('#load-status').textContent = '该账号库存为空（' + sec + '）'; return; }
    try { localStorage.setItem('smb-games-' + steamid, JSON.stringify(state.games)); } catch (e) {}
    var keepVal = tryRestoreLast ? (state.lastGameByAccount[steamid] || sel.value) : sel.value;
    fillGameSelect(state.games, keepVal);
    $('#load-status').textContent = '已读取 ' + state.games.length + ' 个有库存的游戏（' + sec + '）';
    $('#load-status').className = 'status-text';
    // 少点一步：恢复了上次游戏（或只有一个游戏）时，直接自动加载库存到查价，不再等用户点「加载库存」
    if (!sel.value && state.games.length) {
      // 没恢复过上次游戏：默认挑件数最多的那个（1 个游戏时当然就是它）
      var pickGame = state.games.slice().sort(function (a, b) { return (b.asset_count || 0) - (a.asset_count || 0); })[0];
      if (pickGame) { sel.value = pickGame.appid + '|' + pickGame.contextid; fillGameSelect(state.games, sel.value); }
    }
    if (sel.value) await useGameSelect();
  }

  function fillGameSelect(games, restoreVal) {
    var sel = $('#inp-game');
    sel.innerHTML = '<option value="">— 请选择游戏 —</option>' + games.map(function (g) {
      return '<option value="' + g.appid + '|' + esc(g.contextid) + '">' + esc(g.name) + '（' + (g.asset_count || 0) + ' 件）</option>';
    }).join('');
    if (restoreVal && games.some(function (g) { return (g.appid + '|' + g.contextid) === restoreVal; })) {
      sel.value = restoreVal;
      var parts = restoreVal.split('|');
      state.appid = parts[0]; state.contextid = parts[1] || '2';
      $('#inp-appid').value = state.appid; $('#inp-contextid').value = state.contextid;
    } else {
      sel.value = '';
    }
  }

  async function useLocalAccount(sidOverride) {
    if (isBusy()) {
      toast('当前有批量任务正在执行，请先停止后再切号', 'err');
      $('#inp-local-account').value = state.steamid;
      return;
    }
    var steamid = sidOverride || $('#inp-local-account').value;
    if (!steamid) return;
    $('#inp-local-account').value = steamid;
    activateAccount(steamid);
    var acc = state.accounts.find(function (a) { return String(a.steamid) === String(steamid); });
    $('#localsteam-status').textContent = '已切换：' + (acc ? accountDisplayName(acc) : steamid);
    $('#localsteam-status').className = 'status-text ok';
    var ti = tokenInfoFor(steamid);
    if (state.autoRefreshOnStart && acc && acc.hasProfile && (ti.status === 'expired' || ti.status === 'missing')) {
      $('#account-hint').textContent = '登录态已过期，正在尝试自动静默续期…';
      await silentRefreshToken(steamid, { silent: true });
      ti = tokenInfoFor(steamid);
    }
    $('#account-hint').textContent = !state.cookie
      ? '该账号未绑定 Cookie，请点「连接设置」登录'
      : (ti.status === 'expired' ? '该账号 Cookie 已过期，建议点「续期登录态」' : '已切换账号');
    await loadGames(steamid, true);
    if (state.activeTab === 'overview') loadOverview(false);
  }

  function activateAccount(steamid) {
    state.steamid = steamid;
    state.lastSteamId = steamid;
    $('#inp-steamid').value = steamid;
    state.cookie = state.cookiesByAccount[steamid] || '';
    state.wallet = state.walletsByAccount[steamid] || null;
    state.items = []; state.books = {}; state.selected = new Set();
    state.listings = []; state.listingSelected = new Set(); state.listingBooks = {};
    state.listingsLoadedFor = ''; state.invLoadedFor = '';
    state.ovApp = 'all';
    state.marketHistory = state.marketHistoryByAccount[steamid] || [];
    state.overviewLoadedFor = state.marketHistory.length ? (steamid + '|' + (state.cookie ? '1' : '0')) : '';
    state.games = [];
    $('#inp-game').innerHTML = '<option value="">— 请选择游戏 —</option>';
    syncCurrencyUI();
    renderTable(); renderListings(); renderOverview();
    updateConnPill(); updateRuleExample(); updateSummary();
    renderAccountSide();
    syncTopbarTotp();
    persist();
  }

  async function useGameSelect() {
    var v = $('#inp-game').value;
    if (!v) return;
    var parts = v.split('|');
    state.appid = parts[0]; state.contextid = parts[1] || '2';
    if (state.steamid) state.lastGameByAccount[state.steamid] = v;
    $('#inp-appid').value = state.appid; $('#inp-contextid').value = state.contextid;
    applyGameTemplate(state.appid);
    persist();
    await loadInventory();
    if (state.items.length) await refreshPrices('stale');
  }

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

  // ------------------------------------------------------------ 我的挂单 / 改价 / 下架

  function listingBuyerCents(x) { return (Number(x.price) || 0) + (Number(x.fee) || 0); }

  function normalizeListing(raw) {
    raw = raw || {};
    var l = raw.listing || raw;
    var d = raw.description || l.description || raw;
    var asset = l.asset || raw.asset || {};
    var id = l.listingid != null ? l.listingid : (l.listing_id != null ? l.listing_id : (l.id != null ? l.id : (raw.listingid != null ? raw.listingid : raw.listing_id)));
    return {
      listingid: String(id == null ? '' : id),
      assetid: String(asset.id || asset.assetid || l.assetid || ''),
      price: Number(l.price != null ? l.price : (raw.price != null ? raw.price : 0)) || 0,
      name: d.name || raw.name || l.name || '',
      market_hash_name: d.market_hash_name || raw.market_hash_name || '',
      amount: Number(asset.amount || l.amount || 1) || 1,
      time_created: Number(l.time_created || raw.time_created || 0) || 0,
      time_can_reprice: Number(l.time_can_reprice || raw.time_can_reprice || 0) || 0,
      currencyid: Number(l.currencyid || l.converted_currencyid || raw.currencyid || 0) || 0,
      appid: Number(asset.appid || d.appid || 0) || 0,
      fee: Number(l.fee != null ? l.fee : 0) || 0,
      publisherFeePercent: Number(l.publisher_fee_percent != null ? l.publisher_fee_percent : NaN),
      hasPendingPriceChange: !!(l.has_pending_price_change || raw.has_pending_price_change),
      pendingBuyerCents: 0,
    };
  }

  function fmtAge(ts) {
    if (!ts) return '';
    var diff = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
    if (diff < 60) return '刚刚';
    if (diff < 3600) return Math.floor(diff / 60) + 'm前';
    if (diff < 86400) return Math.floor(diff / 3600) + 'h前';
    return Math.floor(diff / 86400) + 'd前';
  }

  var _CACHE_TTL = 7 * 86400 * 1000;
  function _invCacheKey(appid) {
    // v2：旧缓存是 Cookie 过期时查的（eCurrency=16，highestBuy=0），不能再读
    return 'smb-price-cache-v2-' + String(appid || state.appid) + '-' + String(wallet().currency || 23);
  }
  function _listingCacheKey(sid) {
    return 'smb-listing-cache-' + String(sid || state.steamid);
  }

  function saveBookCache(appid) {
    var key = _invCacheKey(appid);
    try {
      var now = Date.now();
      var clean = {};
      var keys = Object.keys(state.books || {});
      keys.forEach(function (k) {
        var b = state.books[k];
        if (!b || !b.lowestSell && !b.highestBuy) return;
        if (b._ts && now - b._ts > _CACHE_TTL) return;
        clean[k] = {
          lowestSell: b.lowestSell || 0,
          highestBuy: b.highestBuy || 0,
          cBuyOrders: b.cBuyOrders || 0,
          highestBuyUnavailable: !!b.highestBuyUnavailable,
          currency: b.currency || 0,
          volume: b.volume || '',
          _ts: b._ts || now,
        };
      });
      var ckeys = Object.keys(clean);
      if (ckeys.length > 800) {
        ckeys.sort(function (a, b) { return (clean[b]._ts || 0) - (clean[a]._ts || 0); });
        var capped = {};
        ckeys.slice(0, 800).forEach(function (k) { capped[k] = clean[k]; });
        clean = capped;
      }
      localStorage.setItem(key, JSON.stringify(clean));
    } catch (e) {}
  }

  function loadBookCache(appid) {
    var key = _invCacheKey(appid);
    var count = 0;
    try {
      var raw = JSON.parse(localStorage.getItem(key) || '{}') || {};
      var now = Date.now();
      Object.keys(raw).forEach(function (k) {
        var b = raw[k];
        if (b && b._ts && now - b._ts <= _CACHE_TTL && !state.books[k]) {
          state.books[k] = b;
          count++;
        }
      });
    } catch (e) {}
    return count;
  }

  function saveListingBookCache(sid) {
    var key = _listingCacheKey(sid);
    try {
      var now = Date.now();
      var clean = {};
      Object.keys(state.listingBooks || {}).forEach(function (k) {
        var b = state.listingBooks[k];
        if (!b || (!b.lowestSell && !b.highestBuy)) return;
        if (b._ts && now - b._ts > _CACHE_TTL) return;
        clean[k] = { lowestSell: b.lowestSell || 0, highestBuy: b.highestBuy || 0, currency: b.currency || 0, volume: b.volume || '', _ts: b._ts || now };
      });
      localStorage.setItem(key, JSON.stringify(clean));
    } catch (e) {}
  }

  function loadListingBookCache(sid) {
    var key = _listingCacheKey(sid);
    var count = 0;
    try {
      var raw = JSON.parse(localStorage.getItem(key) || '{}') || {};
      var now = Date.now();
      Object.keys(raw).forEach(function (k) {
        var b = raw[k];
        if (b && b._ts && now - b._ts <= _CACHE_TTL && !state.listingBooks[k]) {
          state.listingBooks[k] = b;
          count++;
        }
      });
    } catch (e) {}
    return count;
  }

  var _saveBookCacheDeb = debounce(saveBookCache, 600);
  var _saveListingCacheDeb = debounce(saveListingBookCache, 600);

  function fmtShortTime(ts) {
    if (!ts) return '—';
    var d = new Date(ts * 1000);
    if (isNaN(d.getTime())) return '—';
    var pad = function (n) { return ('0' + n).slice(-2); };
    return pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function listingBook(x) {
    return state.listingBooks[(x.appid || '') + '|' + (x.market_hash_name || '')] || null;
  }

  function isListingCooldown(x) {
    return x.time_can_reprice && x.time_can_reprice > Math.floor(Date.now() / 1000);
  }

  function visibleListings() {
    var f = (state.listingFilter || '').trim().toLowerCase();
    var mf = state.listingModeFilter || 'all';
    var out = state.listings.filter(function (x) {
      if (f && !(x.name || '').toLowerCase().includes(f) && !(x.market_hash_name || '').toLowerCase().includes(f) && !String(x.listingid).includes(f)) return false;
      var bk = listingBook(x);
      var buyer = listingBuyerCents(x);
      if (mf === 'undercut' && !(bk && bk.lowestSell && buyer > bk.lowestSell)) return false;
      if (mf === 'fillable' && !(bk && bk.highestBuy && bk.highestBuy >= buyer)) return false;
      if (mf === 'cooldown' && !isListingCooldown(x)) return false;
      return true;
    });
    var sk = state.listingSort.key, dir = state.listingSort.dir;
    if (sk) {
      out = out.slice().sort(function (a, b) {
        var ba = listingBook(a) || {}, bb = listingBook(b) || {};
        var va = 0, vb = 0;
        if (sk === 'price') { va = listingBuyerCents(a); vb = listingBuyerCents(b); }
        else if (sk === 'lowest') { va = ba.lowestSell || 0; vb = bb.lowestSell || 0; }
        else if (sk === 'buy') { va = ba.highestBuy || 0; vb = bb.highestBuy || 0; }
        else if (sk === 'time') { va = a.time_created || 0; vb = b.time_created || 0; }
        return dir * (va - vb);
      });
    }
    return out;
  }

  function renderListings() {
    var allRows = state.listings;
    var rows = visibleListings();
    $('#listings-count-badge').textContent = String(allRows.length);
    $('#listings-empty').style.display = allRows.length ? 'none' : '';
    $('#listings-wrap').hidden = !allRows.length;
    var nowSec = Math.floor(Date.now() / 1000);
    var tb = $('#listings-tbody');
    var html = '';
    rows.forEach(function (x) {
      var id = x.listingid;
      var checked = state.listingSelected.has(id);
      var bk = listingBook(x);
      var lowHtml = '—', highHtml = '—';
      var buyerCents = listingBuyerCents(x);
      var effBuyer = x.pendingBuyerCents > 0 ? x.pendingBuyerCents : buyerCents;
      if (bk) {
        if (bk.lowestSell) {
          var badge = '';
          if (x.pendingBuyerCents > 0 || x.hasPendingPriceChange) {
            badge = effBuyer > bk.lowestSell ? ' <span class="price-warn">改价待确认</span>' : ' <span class="price-ok">首位(待确认)</span>';
          } else {
            badge = buyerCents > bk.lowestSell ? ' <span class="price-warn">被压价</span>' : (buyerCents <= bk.lowestSell ? ' <span class="price-ok">首位</span>' : '');
          }
          lowHtml = money(bk.lowestSell) + badge + (bk._ts ? '<div class="vol-tag">' + esc(fmtAge(bk._ts)) + '</div>' : '');
        }
        if (bk.highestBuy) highHtml = money(bk.highestBuy) + (bk.highestBuy >= buyerCents ? ' <span class="price-warn">可成交</span>' : '');
      }
      var coolSec = x.time_can_reprice > nowSec ? (x.time_can_reprice - nowSec) : 0;
      var shortId = id.length > 8 ? ('…' + id.slice(-6)) : id;
      var marketBtn = x.market_hash_name
        ? '<button type="button" class="mini-btn open-mkt" data-appid="' + esc(x.appid || state.appid) + '" data-mhn="' + esc(x.market_hash_name) + '" title="在浏览器打开市场页"><svg class="i"><use href="#i-ext"></use></svg></button>'
        : '';
      html += '<tr data-lid="' + esc(id) + '" class="' + (checked ? 'selected' : '') + '">'
        + '<td class="col-check"><input type="checkbox" class="listing-sel" ' + (checked ? 'checked ' : '') + '></td>'
        + '<td class="name-cell"><div class="nm-row"><span class="nm">' + esc(x.name || x.market_hash_name || '(未知)') + '</span>' + marketBtn + '</div>'
        + '<div class="sub"><span>' + esc(x.market_hash_name || '') + '</span>'
        + '<button type="button" class="mini-btn copy-lid" data-lid="' + esc(id) + '" title="复制 listingid: ' + esc(id) + '">#' + esc(shortId) + '</button>'
        + (coolSec ? '<span class="st st-cool">冷却 ' + Math.ceil(coolSec / 60) + 'm</span>' : '')
        + '</div></td>'
        + '<td class="num">' + money(buyerCents) + '<div class="sub">到手 ' + money(x.price) + '</div>'
        + (x.pendingBuyerCents > 0 ? '<div class="price-warn">待确认→' + money(x.pendingBuyerCents) + '</div>' : (x.hasPendingPriceChange ? '<div class="price-warn">改价待确认</div>' : ''))
        + '</td>'
        + '<td class="num">' + lowHtml + '</td>'
        + '<td class="num">' + highHtml + '</td>'
        + '<td class="num"><input class="price-in reprice-in" data-lid="' + esc(id) + '" type="number" step="0.01" value="' + (buyerCents / 100).toFixed(2) + '"></td>'
        + '<td><button type="button" class="btn sm reprice-btn" data-lid="' + esc(id) + '"' + (coolSec ? ' disabled title="改价冷却中"' : '') + '>改价</button></td>'
        + '<td class="num">' + x.amount + '</td>'
        + '<td class="muted">' + fmtShortTime(x.time_created) + '</td></tr>';
    });
    tb.innerHTML = html;
    var allChk = rows.length > 0 && rows.every(function (x) { return state.listingSelected.has(x.listingid); });
    $('#chk-listings-all').checked = allChk;
    $('#chk-listings-head').checked = allChk;
    updateSortIndicators('#listings-table th.l-sortable', 'data-lsort', state.listingSort);
    updateCancelBtn();
  }

  function updateCancelBtn() {
    var n = state.listingSelected.size;
    var b = $('#btn-cancel-selected');
    b.textContent = '下架选中 (' + n + ')';
    b.disabled = n === 0 || state.listingsBusy;
    var dis = n === 0 || state.listingsBusy || state.bulkRepriceBusy;
    ['#btn-reprice-lowest', '#btn-reprice-undercut', '#btn-reprice-buy'].forEach(function (id) {
      var el = $(id); if (el) el.disabled = dis;
    });
  }

  async function loadListings(opts) {
    opts = opts || {};
    if (state.listingsBusy) return;
    if (!state.cookie) { if (!opts.silent) { toast('读取挂单需要在「连接设置」里保存 Cookie', 'err'); openSettings(); } return; }
    var mySeq = ++state.listingsSeq;
    var reqSid = state.steamid;
    state.listingsBusy = true;
    $('#btn-load-listings').disabled = true;
    if (!opts.silent) { $('#listings-status').textContent = '读取挂单中…'; $('#listings-status').className = 'status-text'; }
    try {
      var all = [], start = 0, total = 0;
      for (var page = 0; page < 200; page++) {
        var cat = state.listingCategory || 'active';
        var j = null;
        for (var tries = 0; tries < 2 && !j; tries++) {
          try {
            j = await post('/api/listings', { cookie: state.cookie, start: start, count: 50, category: cat });
          } catch (re) {
            if (tries === 0 && String(re.message || '').indexOf('429') !== -1) {
              if (!opts.silent) $('#listings-status').textContent = '触发 429，2 秒后自动重试…';
              await sleep(2200);
              continue;
            }
            throw re;
          }
        }
        total = Number(j.total || 0);
        var items = j.items || [];
        if (!items.length) break;
        all = all.concat(items);
        if (all.length >= total) break;
        start += 50;
        await sleep(200);
      }
      if (mySeq !== state.listingsSeq || reqSid !== state.steamid) return;
      state.listings = all.map(normalizeListing).filter(function (x) { return x.listingid; });
      state.listingSelected = new Set();
      if (!opts.silent) state.listingBooks = {};
      state.listingsLoadedFor = reqSid + '|' + (state.listingCategory || 'active');
      var lCached = loadListingBookCache(reqSid);
      var synced = reconcileInventoryWithListings();
      renderListings();
      $('#listings-status').textContent = '读取到 ' + state.listings.length + ' 条挂单'
        + (synced ? '（已同步移除库存中 ' + synced + ' 条已上架物品）' : '')
        + (lCached ? ' · 已恢复 ' + lCached + ' 个缓存价' : '');
      if (!opts.silent) showLog('已读取我的挂单：' + state.listings.length + ' 条');
      if (state.listings.length && !opts.skipPrice) await refreshListingPrices();
    } catch (e) {
      if (mySeq !== state.listingsSeq) return;
      $('#listings-status').textContent = e.message; $('#listings-status').className = 'status-text err';
      if (!opts.silent) toast('读取挂单失败: ' + e.message, 'err');
    } finally {
      state.listingsBusy = false; $('#btn-load-listings').disabled = false; updateCancelBtn();
    }
  }

  async function refreshListingPrices(opts) {
    opts = opts || {};
    if (state.listingPriceBusy) return;
    if (!state.listings.length) { toast('先点「读取我的挂单」', 'err'); return; }
    // 手动点「刷新价格」时先同步一次最新挂单价，避免刚改价后拿旧挂单价对比新最低在售，误判「被自己压价」
    if (opts.syncListings && state.cookie && !state.listingsBusy) {
      $('#listings-status').textContent = '先同步最新挂单价…';
      await loadListings({ silent: true, skipPrice: true });
    }
    var seen = {}, keys = [];
    state.listings.forEach(function (x) {
      if (!x.market_hash_name) return;
      var k = (x.appid || 0) + '|' + x.market_hash_name;
      if (!seen[k]) { seen[k] = x; keys.push(k); }
    });
    if (!keys.length) { toast('没有可查价的挂单'); return; }
    var reqSid = state.steamid;
    state.listingPriceBusy = true;
    state.listingPriceStopRequested = false;
    $('#btn-refresh-listing-prices').disabled = true;
    $('#btn-stop-listing-prices').hidden = false;
    var ok = 0, err = 0;
    for (var i = 0; i < keys.length; i++) {
      if (state.listingPriceStopRequested || state.steamid !== reqSid) break;
      var x = seen[keys[i]];
      $('#listings-status').textContent = '查价 ' + (i + 1) + '/' + keys.length + '：' + x.market_hash_name.slice(0, 28);
      try {
        var j = await post('/api/orderbook', {
          appid: Number(x.appid || state.appid) || 0, marketHashName: x.market_hash_name,
          cookie: state.cookie || '', currency: state.wallet ? state.wallet.currency : 0,
          country: state.wallet ? (state.wallet.country || '') : '',
          withOverview: !!state.withOverview,
          force: !!opts.force,
        });
        if (state.steamid !== reqSid) break;
        j._ts = Date.now();
        state.listingBooks[keys[i]] = j; ok++;
        _saveListingCacheDeb(reqSid);
        renderListings();
      } catch (e) {
        err++;
        if (String(e.message || '').indexOf('429') !== -1 && i < keys.length - 1 && !state.listingPriceStopRequested) {
          await sleepInterruptible(30000, function () { return state.listingPriceStopRequested || state.steamid !== reqSid; }, function (sec) {
            $('#listings-status').textContent = '触发 429 限流，等待 ' + sec + 's 后继续…';
          });
        }
      }
      if (i < keys.length - 1 && !state.listingPriceStopRequested && state.steamid === reqSid) {
        await sleep(state.interval + Math.floor(Math.random() * state.jitter));
      }
    }
    state.listingPriceBusy = false;
    $('#btn-refresh-listing-prices').disabled = false;
    $('#btn-stop-listing-prices').hidden = true;
    $('#listings-status').textContent = (state.listingPriceStopRequested ? '已停止查价：' : '已刷新价格：') + ok + ' 个' + (err ? '，' + err + ' 个失败' : '');
    renderListings();
    if (ok > 0) saveListingBookCache(reqSid);
  }

  // ------------------------------------------------------------ 挂单被压价定时巡检（仅提醒、不改价）

  function playGentleChime() {
    try {
      var Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      var ctx = new Ctx();
      var osc = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.setValueAtTime(880, ctx.currentTime + 0.12);
      gain.gain.setValueAtTime(0.06, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35);
      osc.connect(gain); gain.connect(ctx.destination);
      osc.start(); osc.stop(ctx.currentTime + 0.36);
    } catch (e) {}
  }

  function updateWatchCountdown() {
    var el = $('#watch-status');
    if (!el) return;
    if (!state.watchEnabled) { el.textContent = ''; return; }
    if (state.watchBusy) { el.textContent = '巡检中…'; return; }
    var left = Math.max(0, Math.ceil((state.watchNextAt - Date.now()) / 1000));
    var m = Math.floor(left / 60), s = left % 60;
    el.textContent = '下次巡检 ' + m + ':' + ('0' + s).slice(-2);
  }

  function stopWatchTimer() {
    if (state.watchTimer) { clearInterval(state.watchTimer); state.watchTimer = null; }
    state.watchNextAt = 0;
    updateWatchCountdown();
  }

  function startWatchTimer() {
    stopWatchTimer();
    if (!state.watchEnabled) return;
    state.watchNextAt = Date.now() + Math.max(15, Number(state.watchMinutes) || 30) * 60 * 1000;
    updateWatchCountdown();
    state.watchTimer = setInterval(function () {
      if (!state.watchEnabled) { stopWatchTimer(); return; }
      if (Date.now() >= state.watchNextAt && !state.watchBusy) {
        state.watchNextAt = Date.now() + Math.max(15, Number(state.watchMinutes) || 30) * 60 * 1000;
        runUndercutWatchOnce();
      }
      updateWatchCountdown();
    }, 1000);
  }

  function watchStepCents() {
    var v = Number(state.watchStep);
    if (!isFinite(v) || v <= 0) v = 0.01;
    return Math.max(1, Math.round(v * 100));
  }

  function syncWatchStepLabels() {
    var txt = '一键改价(−' + curSym() + (watchStepCents() / 100).toFixed(2) + ')';
    var b1 = $('#btn-watch-reprice'), b2 = $('#btn-cn-reprice');
    if (b1) b1.textContent = txt;
    if (b2) b2.textContent = txt;
  }

  function showCornerNotify(title, body, showRepriceBtn) {
    var el = $('#corner-notify');
    if (!el) return;
    $('#cn-title').textContent = title || '巡检提醒';
    $('#cn-body').textContent = body || '';
    var rb = $('#btn-cn-reprice');
    if (rb) rb.hidden = !showRepriceBtn;
    syncWatchStepLabels();
    el.classList.remove('hidden');
    // 同步弹 Windows 系统右下角通知（窗口最小化/被遮挡也能看到）
    post('/api/notify', { title: title || 'Steam 库存管理', message: body || '' }).catch(function () {});
  }

  function hideCornerNotify() {
    var el = $('#corner-notify');
    if (el) el.classList.add('hidden');
  }

  async function repriceUndercutListings(undercuts) {
    var list = undercuts || state.listings.filter(function (x) {
      var bk = listingBook(x);
      return bk && bk.lowestSell && listingBuyerCents(x) > bk.lowestSell && !x.hasPendingPriceChange && !(x.pendingBuyerCents > 0);
    });
    if (!list.length) return { ok: 0, pend: 0, fail: 0, skip: 0 };
    var step = watchStepCents();
    var minFloor = minBuyerCents();
    var userFloor = Math.round(Number(state.floorPrice || 0) * 100);
    var floor = userFloor > 0 ? Math.max(minFloor, userFloor) : minFloor;
    var ok = 0, pend = 0, fail = 0, skip = 0;

    state.bulkRepriceBusy = true; state.listingsBusy = true;
    $('#btn-load-listings').disabled = true; updateCancelBtn();
    try {
      for (var i = 0; i < list.length; i++) {
        var x = list[i];
        var bk = listingBook(x);
        if (!bk || !bk.lowestSell || isListingCooldown(x)) { skip++; continue; }
        var curBuyer = listingBuyerCents(x);
        var target = bk.lowestSell - step;
        if (target < floor) target = floor;
        var pubPct = isFinite(x.publisherFeePercent) ? x.publisherFeePercent : (wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10);
        var pr = window.SteamPricing.fromBuyer(target, pubPct, wallet());
        if (!pr.ok) { skip++; continue; }
        target = pr.buyerCents;
        if (target >= curBuyer) { skip++; continue; }
        var r = await repriceListing(x.listingid, (target / 100).toFixed(2), { inBulk: true });
        if (r.result === 'ok') ok++;
        else if (r.result === 'pending') pend++;
        else fail++;
        renderListings();
        if (i < list.length - 1) await sleep(800);
      }
    } finally {
      state.bulkRepriceBusy = false; state.listingsBusy = false;
      $('#btn-load-listings').disabled = false; updateCancelBtn(); renderListings();
    }
    if (pend > 0 && state.identityByAccount[state.steamid]) {
      await autoConfirmPending({ silent: true });
    }
    return { ok: ok, pend: pend, fail: fail, skip: skip };
  }

  async function runUndercutWatchOnce() {
    if (!state.cookie || isBusy() || state.listingPriceBusy || state.priceBusy || state.watchBusy) return;
    if ((state.listingCategory || 'active') !== 'active') return;
    var ti = tokenInfoFor(state.steamid);
    if (ti.status === 'expired') {
      $('#watch-status').textContent = '登录已过期，暂停巡检';
      return;
    }
    state.watchBusy = true;
    updateWatchCountdown();
    try {
      await loadListings({ silent: true, skipPrice: true });
      if (state.listings.length) {
        await refreshListingPrices({ force: true });
      }
      var undercuts = state.listings.filter(function (x) {
        var bk = listingBook(x);
        return bk && bk.lowestSell && listingBuyerCents(x) > bk.lowestSell && !x.hasPendingPriceChange && !(x.pendingBuyerCents > 0);
      });
      var n = undercuts.length;
      var nowStr = new Date().toLocaleTimeString('zh-CN', { hour12: false });
      var stepTxt = '−' + curSym() + (watchStepCents() / 100).toFixed(2);
      if (n > 0) {
        var names = undercuts.slice(0, 3).map(function (x) { return x.name || x.market_hash_name; }).join('、') + (n > 3 ? ' 等' : '');
        if (state.watchAutoReprice) {
          showLog('定时巡检：发现 ' + n + ' 条被压价 → 自动按最低 ' + stepTxt + ' 改价…');
          var res = await repriceUndercutListings(undercuts);
          var msgAuto = '发现 ' + n + ' 条被压价（' + names + '）\n已自动按最低 ' + stepTxt + ' 改价：成功 ' + res.ok + '，待确认 ' + res.pend + '，失败 ' + res.fail + (res.skip ? '，跳过 ' + res.skip + '（冷却/保底）' : '');
          document.title = res.fail || res.skip ? ('(' + (res.fail + res.skip) + '需处理) Steam 库存管理') : 'Steam 库存管理';
          $('#watch-banner-text').textContent = '自动改价（' + nowStr + '）：' + msgAuto.replace('\n', ' · ');
          $('#watch-banner').hidden = false;
          showCornerNotify('自动改价提醒（' + nowStr + '）', msgAuto, res.skip > 0);
          toast('自动改价完成：成功 ' + res.ok + '，待确认 ' + res.pend);
          showLog('自动改价结果：' + msgAuto.replace('\n', ' · '));
          playGentleChime();
        } else {
          var msgWarn = '发现 ' + n + ' 条挂单被压价：' + names + '\n（未开启自动改价，可点下方一键按 ' + stepTxt + ' 改价）';
          document.title = '(' + n + '被压价) Steam 库存管理';
          $('#watch-banner-text').textContent = '巡检提醒（' + nowStr + '）：发现 ' + n + ' 条在售挂单被压价（' + names + '）。';
          $('#watch-banner').hidden = false;
          syncWatchStepLabels();
          showCornerNotify('被压价提醒（' + nowStr + '）', msgWarn, true);
          toast('巡检提醒：' + n + ' 条挂单被压价！');
          showLog('定时巡检：发现 ' + n + ' 条在售挂单被压价（' + names + '）');
          playGentleChime();
        }
      } else {
        document.title = 'Steam 库存管理';
        $('#watch-banner').hidden = true;
        showLog('定时巡检：全部 ' + state.listings.length + ' 条在售挂单均未被压价');
      }
    } catch (e) {
      showLog('定时巡检失败：' + e.message);
    } finally {
      state.watchBusy = false;
      updateWatchCountdown();
    }
  }

  async function cancelSelectedListings() {
    if (state.listingsBusy) return;
    var ids = Array.from(state.listingSelected);
    if (!ids.length) return;
    var okConfirm = await showConfirmModal({
      title: '确认批量下架',
      html: '将下架选中的 <b>' + ids.length + '</b> 条挂单，下架后物品会回到库存并自动刷新。',
      okText: '确认下架',
      danger: true,
    });
    if (!okConfirm) return;
    state.listingsBusy = true; updateCancelBtn(); $('#btn-load-listings').disabled = true;
    var ok = 0, fail = 0;
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      var found = state.listings.find(function (t) { return t.listingid === id; });
      try {
        var resp = await post('/api/cancel', { cookie: state.cookie, listingid: id });
        var d = resp.data;
        var good = d === 1 || (d && (d.data === 1 || d.success === true || d.eResult === 1));
        if (good) {
          ok++; state.listingSelected.delete(id);
          state.listings = state.listings.filter(function (x) { return x.listingid !== id; });
          showLog('已下架 listingid=' + id);
          if (found) appendHistory({ action: 'cancel', appid: found.appid, name: found.name, market_hash_name: found.market_hash_name, amount: found.amount, buyerCents: listingBuyerCents(found), sellerCents: found.price, status: 'ok' });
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
    toast('下架完成：成功 ' + ok + '，失败 ' + fail, fail && !ok ? 'err' : '');
    renderListings();
    if (ok > 0) await syncAfterMarketAction('下架后自动同步');
  }

  async function repriceListing(id, val, opts) {
    opts = opts || {};
    if (!opts.inBulk && state.listingsBusy) return { result: 'busy' };
    var x = state.listings.find(function (t) { return t.listingid === id; });
    if (!x) return { result: 'missing' };
    var buyerCents = Math.round(Number(String(val).trim()) * 100);
    var minPrice = minBuyerCents();
    if (!(buyerCents > 0)) { if (!opts.inBulk) toast('请输入新价格（买家支付）', 'err'); return { result: 'invalid' }; }
    if (buyerCents < minPrice) buyerCents = minPrice;
    var pubPct = isFinite(x.publisherFeePercent) ? x.publisherFeePercent : (wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10);
    var pr = window.SteamPricing.fromBuyer(buyerCents, pubPct, wallet());
    if (!pr.ok) { if (!opts.inBulk) toast('这个买家价太低，算不出可挂的到手价', 'err'); return { result: 'invalid' }; }
    var cents = pr.sellerCents;
    var realBuyer = pr.buyerCents;
    var cid = x.currencyid || (state.wallet && state.wallet.currency ? 2000 + Number(state.wallet.currency) : 0);
    if (!opts.inBulk) { state.listingsBusy = true; updateCancelBtn(); $('#btn-load-listings').disabled = true; }
    var res = { result: 'err' };
    try {
      var resp = await post('/api/reprice', { cookie: state.cookie, listingid: id, price: cents, currency: cid });
      var dd = resp.data || {};
      var root = dd && dd.data ? dd.data : dd;
      var good = dd === 1 || (root && (root.eResult === 1 || root.eResult === '1' || root.success === true || root.success === 1));
      if (good) {
        if (root && (root.bRequiresConfirmation === true || root.bRequiresConfirmation === 1)) {
          x.pendingBuyerCents = realBuyer;
          x.hasPendingPriceChange = true;
          showLog('改价已提交，待确认 listingid=' + id + ' → ' + money(realBuyer) + ' / 到手 ' + money(cents));
          $('#listings-status').textContent = '改价已提交，待手机确认';
          appendHistory({ action: 'reprice', appid: x.appid, name: x.name, market_hash_name: x.market_hash_name, amount: x.amount, buyerCents: realBuyer, sellerCents: cents, status: 'pending' });
          if (!opts.inBulk) toast('改价已提交，待手机确认');
          if (!opts.inBulk && state.identityByAccount[state.steamid]) await autoConfirmPending({ silent: true });
          res = { result: 'pending' };
        } else {
          x.price = cents; x.fee = realBuyer - cents;
          x.pendingBuyerCents = 0; x.hasPendingPriceChange = false;
          x.time_can_reprice = Math.floor(Date.now() / 1000) + 300;
          var lb = listingBook(x);
          if (lb && (!lb.lowestSell || realBuyer < lb.lowestSell)) {
            lb.lowestSell = realBuyer;
            lb._ts = Date.now();
            _saveListingCacheDeb(state.steamid);
          }
          showLog('已改价 listingid=' + id + ' → ' + money(realBuyer) + ' / 到手 ' + money(cents));
          $('#listings-status').textContent = '改价成功：买家支付 ' + money(realBuyer) + ' / 到手 ' + money(cents);
          appendHistory({ action: 'reprice', appid: x.appid, name: x.name, market_hash_name: x.market_hash_name, amount: x.amount, buyerCents: realBuyer, sellerCents: cents, status: 'ok' });
          if (!opts.inBulk) toast('已改价 → ' + money(realBuyer));
          res = { result: 'ok' };
        }
      } else {
        showLog('改价失败 listingid=' + id + '：' + JSON.stringify(dd).slice(0, 200));
        if (!opts.inBulk) toast('改价失败: ' + JSON.stringify(dd).slice(0, 120), 'err');
      }
    } catch (e) {
      showLog('改价报错 listingid=' + id + '：' + e.message);
      if (!opts.inBulk) toast('改价失败: ' + e.message, 'err');
    }
    if (!opts.inBulk) { state.listingsBusy = false; $('#btn-load-listings').disabled = false; updateCancelBtn(); renderListings(); }
    if (!opts.inBulk && res.result === 'ok') { try { await syncAfterMarketAction('改价后自动同步'); } catch (e) {} }
    return res;
  }

  function listingDiscountPct() {
    var v = Number($('#inp-listing-discount').value);
    if (!isFinite(v)) v = 5;
    return Math.max(0, Math.min(99, v));
  }
  function syncListingDiscountLabel() {
    $('#btn-reprice-lowest').textContent = '最低 −' + listingDiscountPct() + '%';
  }

  async function bulkRepriceSelected(kind) {
    if (state.listingsBusy || state.bulkRepriceBusy) return;
    var ids = Array.from(state.listingSelected);
    if (!ids.length) { toast('先勾选要改价的挂单', 'err'); return; }
    var pct = kind === 'lowest' ? listingDiscountPct() : 0;
    var minPrice = minBuyerCents();
    var plan = [], skip = [];
    ids.forEach(function (id) {
      var x = state.listings.find(function (t) { return t.listingid === id; });
      if (!x) return;
      if (isListingCooldown(x)) { skip.push((x.name || id) + '（冷却中）'); return; }
      var bk = listingBook(x);
      if (!bk) { skip.push((x.name || id) + '（没查价）'); return; }
      var target = 0;
      if (kind === 'lowest') {
        if (!bk.lowestSell) { skip.push((x.name || id) + '（无最低在售）'); return; }
        target = Math.round(bk.lowestSell * (100 - pct) / 100);
      } else if (kind === 'undercut') {
        if (!bk.lowestSell) { skip.push((x.name || id) + '（无最低在售）'); return; }
        target = bk.lowestSell - 1;
      } else {
        if (!bk.highestBuy) { skip.push((x.name || id) + '（无求购）'); return; }
        target = Number(bk.highestBuy);
      }
      if (target < minPrice) target = minPrice;
      var pubPct = isFinite(x.publisherFeePercent) ? x.publisherFeePercent : (wallet().publisherFeePercent != null ? wallet().publisherFeePercent : 0.10);
      var pr = window.SteamPricing.fromBuyer(target, pubPct, wallet());
      if (pr.ok) target = pr.buyerCents;
      plan.push({ id: id, item: x, oldCents: listingBuyerCents(x), target: target });
    });
    if (!plan.length) {
      toast('没有可改价的挂单（可能冷却中/缺价）', 'err');
      return;
    }
    var kindText = kind === 'lowest' ? ('最低在售 −' + pct + '%') : (kind === 'undercut' ? '最低在售 −1分' : '最高求购价');
    var previewRows = plan.slice(0, 15).map(function (p) {
      var diff = p.target - p.oldCents;
      var diffTxt = (diff >= 0 ? '+' : '') + (diff / 100).toFixed(2);
      return '<tr><td>' + esc(p.item.name || p.id) + '</td><td class="num">' + money(p.oldCents) + '</td><td class="num"><b>' + money(p.target) + '</b></td><td class="num">' + esc(diffTxt) + '</td></tr>';
    }).join('');
    var okConfirm = await showConfirmModal({
      title: '预览批量改价 · ' + kindText,
      html: '将修改 <b>' + plan.length + '</b> 条挂单' + (skip.length ? '（跳过 ' + skip.length + ' 条：冷却/缺价）' : '') + '：'
        + '<table class="preview-table"><thead><tr><th>物品</th><th style="text-align:right">原价</th><th style="text-align:right">新价</th><th style="text-align:right">变化</th></tr></thead><tbody>'
        + previewRows + '</tbody></table>'
        + (plan.length > 15 ? '<div class="muted" style="margin-top:6px">…另 ' + (plan.length - 15) + ' 条省略</div>' : ''),
      okText: '确认批量改价',
    });
    if (!okConfirm) return;

    state.bulkRepriceBusy = true; state.listingsBusy = true;
    $('#btn-load-listings').disabled = true; updateCancelBtn();
    var okCnt = 0, pendCnt = 0, failCnt = 0;
    for (var i = 0; i < plan.length; i++) {
      $('#listings-status').textContent = '批量改价 ' + (i + 1) + '/' + plan.length + '…';
      var r = await repriceListing(plan[i].id, (plan[i].target / 100).toFixed(2), { inBulk: true });
      if (r.result === 'ok') okCnt++;
      else if (r.result === 'pending') pendCnt++;
      else failCnt++;
      renderListings();
      if (i < plan.length - 1) await sleep(800);
    }
    state.bulkRepriceBusy = false; state.listingsBusy = false;
    $('#btn-load-listings').disabled = false; updateCancelBtn(); renderListings();
    var summary = '批量改价完成：成功 ' + okCnt + '，待确认 ' + pendCnt + '，失败 ' + failCnt + (skip.length ? '，跳过 ' + skip.length : '');
    $('#listings-status').textContent = summary;
    toast(summary, failCnt && !okCnt && !pendCnt ? 'err' : '');
    if (pendCnt > 0 && state.identityByAccount[state.steamid]) {
      await autoConfirmPending({ silent: true });
    }
    if (okCnt || pendCnt) { try { await syncAfterMarketAction('批量改价后自动同步'); } catch (e) {} }
  }

  // ------------------------------------------------------------ 操作历史

  async function loadHistory() {
    try {
      var j = await getJson('/api/history?limit=300');
      state.history = j.items || [];
      renderHistory();
    } catch (e) {
      toast('读取历史失败: ' + e.message, 'err');
    }
  }

  function renderHistory() {
    var onlyCur = $('#chk-history-cur').checked;
    var rows = onlyCur ? state.history.filter(function (r) { return r.steamid === state.steamid; }) : state.history;
    $('#history-count-badge').textContent = String(rows.length);
    $('#history-empty').style.display = rows.length ? 'none' : '';
    $('#history-wrap').hidden = !rows.length;
    var cSell = 0, cRep = 0, cCan = 0;
    rows.forEach(function (r) {
      if (r.action === 'sell') cSell++;
      else if (r.action === 'reprice') cRep++;
      else if (r.action === 'cancel') cCan++;
    });
    $('#history-summary').textContent = '共 ' + rows.length + ' 条（上架 ' + cSell + ' / 改价 ' + cRep + ' / 下架 ' + cCan + '）';
    var actMap = { sell: '上架', reprice: '改价', cancel: '下架' };
    var stMap = { ok: '<span class="st st-ok">成功</span>', pending: '<span class="st st-pending">待确认</span>', error: '<span class="st st-err">失败</span>' };
    $('#history-tbody').innerHTML = rows.map(function (r) {
      var sym = r.symbol || '¥';
      return '<tr><td class="muted">' + fmtShortTime(r.ts) + '</td>'
        + '<td>' + esc(actMap[r.action] || r.action) + '</td>'
        + '<td class="name-cell"><div class="nm">' + esc(r.name || r.market_hash_name || '—') + '</div></td>'
        + '<td class="num">' + (r.amount || 1) + '</td>'
        + '<td class="num">' + esc(sym + (Number(r.buyerCents || 0) / 100).toFixed(2)) + '</td>'
        + '<td class="num">' + esc(sym + (Number(r.sellerCents || 0) / 100).toFixed(2)) + '</td>'
        + '<td>' + (stMap[r.status] || esc(r.status || '')) + '</td></tr>';
    }).join('');
  }

  // ------------------------------------------------------------ 连接设置 / 登录续期 / maFile

  function openSettings() {
    $('#inp-cookie').value = state.cookie || '';
    $('#inp-identity-secret').value = state.identityByAccount[state.steamid] || '';
    $('#inp-device-id').value = state.deviceByAccount[state.steamid] || '';
    $('#inp-shared-secret').value = state.sharedByAccount[state.steamid] || '';
    $('#identity-status').textContent = '';
    $('#modal-settings').classList.remove('hidden');
    startTotpLoop();
  }
  function closeSettings() {
    $('#modal-settings').classList.add('hidden');
    $('#inp-identity-secret').type = 'password';
    $('#inp-shared-secret').type = 'password';
    stopTotpLoop();
  }

  function stopTotpLoop() {
    if (state.totpTimer) { clearInterval(state.totpTimer); state.totpTimer = null; }
  }
  async function updateTotpOnce() {
    var sec = ($('#inp-shared-secret').value || '').trim();
    var box = $('#totp-box');
    var hint = $('#totp-hint');
    if (!sec) { box.hidden = true; if (hint) hint.hidden = false; return; }
    try {
      var j = await post('/api/totp', { shared_secret: sec });
      box.hidden = false;
      if (hint) hint.hidden = true;
      $('#totp-code').textContent = j.code || '-----';
      $('#totp-left').textContent = (j.secondsLeft || 0) + 's';
    } catch (e) {
      box.hidden = true;
      if (hint) hint.hidden = false;
    }
  }
  function stopTopbarTotpLoop() {
    if (state.topbarTotpTimer) { clearInterval(state.topbarTotpTimer); state.topbarTotpTimer = null; }
  }
  async function updateTopbarTotpOnce() {
    var sec = (state.sharedByAccount && state.steamid) ? (state.sharedByAccount[state.steamid] || '').trim() : '';
    var btn = $('#topbar-totp');
    if (!btn) return;
    if (!sec) { btn.hidden = true; stopTopbarTotpLoop(); return; }
    try {
      var j = await post('/api/totp', { shared_secret: sec });
      btn.hidden = false;
      $('#topbar-totp-code').textContent = j.code || '-----';
      $('#topbar-totp-left').textContent = (j.secondsLeft || 0) + 's';
    } catch (e) {
      btn.hidden = true;
      stopTopbarTotpLoop();
    }
  }
  function syncTopbarTotp() {
    stopTopbarTotpLoop();
    var sec = (state.sharedByAccount && state.steamid) ? (state.sharedByAccount[state.steamid] || '').trim() : '';
    var btn = $('#topbar-totp');
    if (!sec) { if (btn) btn.hidden = true; return; }
    updateTopbarTotpOnce();
    state.topbarTotpTimer = setInterval(updateTopbarTotpOnce, 1000);
  }
  function startTotpLoop() {
    stopTotpLoop();
    updateTotpOnce();
    state.totpTimer = setInterval(function () {
      if ($('#modal-settings').classList.contains('hidden')) { stopTotpLoop(); return; }
      updateTotpOnce();
    }, 1000);
  }

  function importMaFile(file) {
    if (!file) return;
    var reader = new FileReader();
    reader.onload = function () {
      try {
        var j = JSON.parse(String(reader.result || '{}'));
        if (j.identity_secret) $('#inp-identity-secret').value = j.identity_secret;
        if (j.device_id) $('#inp-device-id').value = j.device_id;
        if (j.shared_secret) $('#inp-shared-secret').value = j.shared_secret;
        var sid = j.Session && j.Session.SteamID ? String(j.Session.SteamID) : '';
        $('#identity-status').textContent = '已导入 maFile' + (sid ? '（SteamID ' + sid + '，请点保存）' : '，请点保存');
        $('#identity-status').className = 'status-text ok';
        if (sid && state.steamid && sid !== state.steamid) {
          toast('注意：该 maFile 属于 ' + sid + '，与当前账号不同！', 'err');
        }
        updateTotpOnce();
      } catch (e) {
        toast('maFile 解析失败: ' + e.message, 'err');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function saveIdentitySecret() {
    if (!state.steamid) { toast('先选一个 SteamID', 'err'); return; }
    var sec = $('#inp-identity-secret').value.trim();
    var dev = $('#inp-device-id').value.trim();
    var shr = $('#inp-shared-secret').value.trim();
    if (sec) state.identityByAccount[state.steamid] = sec; else delete state.identityByAccount[state.steamid];
    if (dev) state.deviceByAccount[state.steamid] = dev; else delete state.deviceByAccount[state.steamid];
    if (shr) state.sharedByAccount[state.steamid] = shr; else delete state.sharedByAccount[state.steamid];
    saveSecretsEncrypted();
    $('#identity-status').textContent = (sec || shr) ? '已保存（该账号令牌密钥）' : '已清空';
    $('#identity-status').className = 'status-text ok';
    updateTotpOnce();
    syncTopbarTotp();
  }

  async function clearIdentitySecret() {
    if (!state.steamid) { toast('先选一个 SteamID', 'err'); return; }
    var hasAny = !!(state.identityByAccount[state.steamid] || state.deviceByAccount[state.steamid] || state.sharedByAccount[state.steamid]);
    if (hasAny) {
      var ok = await showConfirmModal({
        title: '清空当前账号手机令牌',
        text: '将清空账号 ' + state.steamid + ' 已保存的 identity_secret / device_id / shared_secret（不影响 Steam 本身绑定，若该号已改为邮件令牌可放心清空）。',
        okText: '确认清空',
        danger: true,
      });
      if (!ok) return;
    }
    $('#inp-identity-secret').value = '';
    $('#inp-device-id').value = '';
    $('#inp-shared-secret').value = '';
    delete state.identityByAccount[state.steamid];
    delete state.deviceByAccount[state.steamid];
    delete state.sharedByAccount[state.steamid];
    saveSecretsEncrypted();
    $('#identity-status').textContent = '已清空该账号手机令牌';
    $('#identity-status').className = 'status-text ok';
    updateTotpOnce();
    syncTopbarTotp();
    toast('已清空该账号手机令牌');
  }

  async function silentRefreshToken(targetSid, opts) {
    opts = opts || {};
    var sid = targetSid || state.steamid;
    if (!sid) { if (!opts.silent) toast('先选择一个账号', 'err'); return false; }
    if (state.refreshBusy) { if (!opts.silent) toast('正在续期，请稍候…'); return false; }
    state.refreshBusy = true;
    var isCur = (sid === state.steamid);
    var btn = $('#btn-refresh-token');
    if (btn && !opts.silent) btn.disabled = true;
    if (!opts.silent || isCur) {
      $('#localsteam-status').textContent = '尝试静默续期登录态…';
      $('#localsteam-status').className = 'status-text';
    }
    try {
      var r = await post('/api/login/refresh', { steamid: sid });
      if (r.refreshed && r.cookie) {
        var ck = ensureSessionId(r.cookie);
        state.cookiesByAccount[sid] = ck;
        if (sid === state.steamid) {
          state.cookie = ck;
          $('#inp-cookie').value = ck;
        }
        state.tokenStatuses[sid] = { status: r.secondsLeft < 7200 ? 'expiring' : 'valid', secondsLeft: r.secondsLeft, exp: r.exp };
        persist();
        renderAccountSide();
        updateConnPill();
        // 过期时查过的 orderbook 可能是韩元/求购被归0的旧结果：续期成功就作废，拿新 cookie 重查
        if (sid === state.steamid) {
          state.books = {};
          state.listingBooks = {};
          try { saveBookCache(state.appid); saveListingBookCache(state.steamid); } catch (e) {}
          if (state.items && state.items.length) setTimeout(function () { refreshPrices('all'); }, 0);
          if (state.listings && state.listings.length) setTimeout(function () { refreshListingPrices(); }, 0);
        }
        if (!opts.silent || sid === state.steamid) {
          $('#localsteam-status').textContent = '静默续期成功（' + fmtLeft(r.secondsLeft) + '）';
          $('#localsteam-status').className = 'status-text ok';
        }
        if (!opts.silent) toast('静默续期成功！');
        else showLog('后台静默续期成功：' + sid + '（' + fmtLeft(r.secondsLeft) + '）');
        // 顺手更新钱包与独立 profile 标记
        try {
          var w = await post('/api/wallet', { cookie: ck });
          if (w && w.wallet) {
            state.walletsByAccount[sid] = w.wallet;
            if (sid === state.steamid) { state.wallet = w.wallet; syncCurrencyUI(); updateConnPill(); }
            persist(); renderAccountSide();
          }
        } catch (e) {}
        getJson('/api/localsteam').then(function (lr) {
          if (lr && lr.accounts) { state.accounts = lr.accounts; renderAccountSide(); }
        }).catch(function () {});
        if (sid === state.steamid && (!state.games || !state.games.length)) {
          loadGames(sid, true).catch(function () {});
        }
        return true;
      } else {
        if (!opts.silent) {
          $('#localsteam-status').textContent = r.message || '未能静默续期，请打开登录窗口';
          $('#localsteam-status').className = 'status-text err';
          toast(r.message || '未能静默续期，请打开登录窗口', 'err');
        } else {
          showLog('后台静默续期跳过/未成功（' + sid + '）：' + (r.message || r.reason || ''));
        }
        return false;
      }
    } catch (e) {
      if (!opts.silent) {
        $('#localsteam-status').textContent = '续期失败: ' + e.message;
        $('#localsteam-status').className = 'status-text err';
        toast('续期失败: ' + e.message, 'err');
      } else {
        showLog('后台静默续期失败（' + sid + '）：' + e.message);
      }
      return false;
    } finally {
      state.refreshBusy = false;
      if (btn && !opts.silent) btn.disabled = false;
    }
  }

  var steamLoginBusy = false;

  async function startSteamLogin(isNewAccount) {
    if (steamLoginBusy) return;
    steamLoginBusy = true;
    state.loginCancelRequested = false;
    $('#btn-steam-login').disabled = true;
    $('#btn-steam-login-new').disabled = true;
    $('#btn-steam-login-cancel').hidden = false;
    var el = $('#login-status');
    el.className = 'status-text';
    el.textContent = '正在打开 Steam 登录窗口…';
    try {
      var targetSid = isNewAccount ? '' : (state.steamid || '');
      var r = await post('/api/login/start', { steamid: targetSid });
      state.loginSessionId = r.session;
      el.textContent = '登录窗口已打开' + (r.profileIsolated ? '（使用该账号独立 profile）' : '（空白新号 profile）') + ' — 请完成登录…';
      for (var i = 0; i < 360; i++) {
        if (state.loginCancelRequested) break;
        await sleep(1200);
        if (state.loginCancelRequested) break;
        var s;
        try { s = await getJson('/api/login/status?session=' + encodeURIComponent(r.session)); } catch (e) { continue; }
        if (s.state === 'loggedin') {
          s.cookie = ensureSessionId(s.cookie);
          $('#inp-cookie').value = s.cookie;
          // 登录窗口已确认拿到新鲜 steamLoginSecure + sessionid：先落盘（后面钱包验证偶发失败不能把 Cookie 丢了）
          if (s.steamid) {
            state.steamid = s.steamid; $('#inp-steamid').value = s.steamid; state.lastSteamId = s.steamid;
            state.cookie = s.cookie; state.cookiesByAccount[s.steamid] = s.cookie;
            persist(); renderAccountSide();
          }
          el.textContent = '已拿到 Cookie，正在验证登录…';
          await saveAndVerifyCookie();
          el.textContent = $('#wallet-status').textContent.indexOf('登录有效') !== -1
            ? ('登录成功，已绑定到 ' + state.steamid + '（独立 profile 已保存）')
            : ('Cookie 已保存，钱包验证：' + $('#wallet-status').textContent);
          setTimeout(function () {
            getJson('/api/localsteam').then(function (lr) {
              if (lr && lr.accounts) {
                state.accounts = lr.accounts;
                renderLocalAccountSelect(state.accounts, lr.activeSteamId || state.activeSteamId);
                if (state.steamid) $('#inp-local-account').value = state.steamid;
                renderAccountSide();
              }
            }).catch(function () {});
          }, 2600);
          break;
        }
        if (s.state === 'timeout' || s.state === 'notfound' || s.state === 'error') {
          el.textContent = s.error || s.message || '登录已取消';
          el.className = 'status-text err';
          break;
        }
        el.textContent = s.message || '等待登录…';
      }
    } catch (e) {
      el.textContent = e.message; el.className = 'status-text err';
    } finally {
      steamLoginBusy = false;
      state.loginSessionId = '';
      $('#btn-steam-login').disabled = false;
      $('#btn-steam-login-new').disabled = false;
      $('#btn-steam-login-cancel').hidden = true;
    }
  }

  function cancelSteamLogin() {
    state.loginCancelRequested = true;
    post('/api/login/cancel', { session: state.loginSessionId }).catch(function () {});
    $('#login-status').textContent = '已取消登录';
  }

  async function saveAndVerifyCookie() {
    var cookie = $('#inp-cookie').value.trim();
    if (!cookie) { $('#wallet-status').textContent = '请先粘贴 Cookie'; $('#wallet-status').className = 'status-text err'; return; }
    cookie = ensureSessionId(cookie); $('#inp-cookie').value = cookie;
    $('#wallet-status').textContent = '验证中…'; $('#wallet-status').className = 'status-text';
    try {
      var j = await withTimeout(post('/api/wallet', { cookie: cookie }), 20000, '钱包验证请求超时（20s）');
      var sid = j.steamid || state.steamid;
      if (!sid) throw new Error('未能解析到 SteamID');
      var switched = sid !== state.steamid;
      state.steamid = sid; $('#inp-steamid').value = sid;
      state.cookie = cookie;
      state.wallet = j.wallet;
      state.cookiesByAccount[sid] = cookie;
      state.walletsByAccount[sid] = j.wallet;
      state.lastSteamId = sid;
      if (j.token) {
        state.tokenStatuses[sid] = {
          status: j.token.fresh ? (j.token.secondsLeft < 7200 ? 'expiring' : 'valid') : 'expired',
          secondsLeft: j.token.secondsLeft, exp: j.token.exp,
        };
      }
      if (switched) {
        state.items = []; state.books = {}; state.selected = new Set();
        state.listings = []; state.listingSelected = new Set(); state.listingBooks = {};
    state.listingsLoadedFor = ''; state.invLoadedFor = '';
        state.games = [];
        $('#inp-game').innerHTML = '<option value="">读取中…</option>';
      }
      persist();
      post('/api/extraaccount', { steamid: sid })
        .then(function () { return getJson('/api/localsteam'); })
        .then(function (r) { state.accounts = r.accounts || []; renderLocalAccountSelect(state.accounts, r.activeSteamId); $('#inp-local-account').value = sid; renderAccountSide(); })
        .catch(function () {});
      $('#wallet-status').textContent = '登录有效';
      $('#wallet-status').className = 'status-text ok';
      $('#account-hint').textContent = '已连接 · SteamID ' + state.steamid + ' · ' + state.wallet.currencyCode;
      syncCurrencyUI(); updateConnPill(); updateRuleExample(); renderTable(); updateSummary(); renderAccountSide();
      toast('连接成功，钱包 ' + money(state.wallet.balance || 0));
      loadGames(sid, true).catch(function () {});
    } catch (e) {
      // 钱包接口偶尔抽风/超时，不代表刚登录拿到的 Cookie 无效：先把 Cookie 存下来，别把扫码登录白丢了
      if (cookie) {
        var fbSid = steamidFromCookie(cookie) || state.steamid || '';
        if (fbSid) {
          state.cookie = cookie;
          state.cookiesByAccount[fbSid] = cookie;
          state.lastSteamId = fbSid;
          persist();
          checkAllTokens(true).catch(function () {});
          renderAccountSide(); updateConnPill(); updateSummary();
        }
      }
      $('#wallet-status').textContent = 'Cookie 已保存，登录态有效；钱包信息读取失败，自动重试中…（' + e.message + '）';
      $('#wallet-status').className = 'status-text';
      updateConnPill();
      if (fbSid) setTimeout(function () { retryWalletVerify(fbSid, cookie); }, 500);
    }
  }

  // ------------------------------------------------------------ 手机令牌确认（可视化弹窗 + 自动确认市场项）

  async function autoConfirmPending(opts) {
    opts = opts || {};
    if (state.confirmBusy) return;
    var sec = state.identityByAccount[state.steamid] || '';
    if (!sec) {
      if (!opts.silent) { toast('先在「连接设置」填手机令牌 identity_secret', 'err'); openSettings(); }
      return;
    }
    state.confirmBusy = true; $('#btn-auto-confirm').disabled = true;
    try {
      var j = await post('/api/confirm/auto', {
        cookie: state.cookie, steamid: state.steamid,
        identity_secret: sec, device_id: state.deviceByAccount[state.steamid] || '',
        market_only: true,
      });
      if (j.success === false) {
        var errMsg = j.needauth ? '登录态已过期，请先点「续期登录态」或重新登录' : (j.raw || 'identity_secret/device_id 不对');
        showLog('自动确认失败：' + errMsg);
        toast('自动确认失败：' + errMsg, 'err');
      } else {
        var msg = '自动确认市场项：已确认 ' + (j.accepted || 0) + '/' + (j.targeted != null ? j.targeted : j.total || 0)
          + (j.skipped ? '（已安全跳过 ' + j.skipped + ' 条非市场项）' : '');
        showLog(msg);
        toast(msg);
        if (j.errors && j.errors.length) showLog('  确认报错：' + JSON.stringify(j.errors).slice(0, 200));
        if ((j.accepted || 0) > 0) {
          await sleep(1200);
          await syncAfterMarketAction('确认完成');
        }
      }
    } catch (e) {
      showLog('自动确认报错：' + e.message); toast('自动确认失败: ' + e.message, 'err');
    } finally {
      state.confirmBusy = false; $('#btn-auto-confirm').disabled = false;
    }
  }

  var _mcItems = [];
  function openMobileConfModal() {
    var sec = state.identityByAccount[state.steamid] || '';
    if (!sec) { toast('请先在「连接设置」导入 maFile 或填写 identity_secret', 'err'); openSettings(); return; }
    $('#modal-mobileconf').classList.remove('hidden');
    loadMobileConfList();
  }
  function closeMobileConfModal() { $('#modal-mobileconf').classList.add('hidden'); }

  async function loadMobileConfList() {
    var refreshBtn = $('#btn-mc-refresh-login');
    if (refreshBtn) refreshBtn.hidden = true;
    $('#mc-status').textContent = '读取待确认列表…'; $('#mc-status').className = 'status-text';
    $('#mc-list').innerHTML = '';
    updateMcAcceptBtn();
    var ti = tokenInfoFor(state.steamid);
    if (!state.cookie || ti.status === 'expired') {
      $('#mc-status').textContent = '当前账号登录态已过期，请点「续期登录态」或前往「连接设置」重新登录。';
      $('#mc-status').className = 'status-text err';
      if (refreshBtn) refreshBtn.hidden = false;
      return;
    }
    try {
      var j = await post('/api/confirm/list', {
        cookie: state.cookie, steamid: state.steamid,
        identity_secret: state.identityByAccount[state.steamid] || '',
        device_id: state.deviceByAccount[state.steamid] || '',
      });
      if (j.success === false) {
        $('#mc-status').textContent = j.needauth
          ? '登录态已过期（Steam 返回 needauth），请点「续期登录态」或重新登录。'
          : ('读取失败：' + (j.raw || '请检查 identity_secret / device_id'));
        $('#mc-status').className = 'status-text err';
        if (refreshBtn && j.needauth) refreshBtn.hidden = false;
        return;
      }
      _mcItems = j.conf || [];
      if (!_mcItems.length) {
        $('#mc-status').textContent = '当前没有待确认项';
        $('#mc-list').innerHTML = '<div class="empty">暂无待确认项</div>';
        updateMcAcceptBtn();
        return;
      }
      $('#mc-status').textContent = '共 ' + _mcItems.length + ' 条待确认';
      $('#mc-list').innerHTML = _mcItems.map(function (c) {
        var isMkt = !!c.is_market;
        var sum = Array.isArray(c.summary) ? c.summary.join(' · ') : (c.summary || '');
        return '<label class="mc-item' + (isMkt ? '' : ' trade') + '">'
          + '<input type="checkbox" class="mc-chk" value="' + esc(c.id || '') + '" ' + (isMkt ? 'checked' : '') + '>'
          + '<div class="mc-info">'
          + '<div class="mc-head"><span class="st ' + (isMkt ? 'st-ok' : 'st-err') + '">' + (isMkt ? '市场挂单/改价' : '交易/其他') + '</span>'
          + '<span>' + esc(c.headline || c.type_name || ('#' + c.id)) + '</span></div>'
          + '<div class="mc-sub">' + esc(sum) + (c.creation_time ? ' · ' + fmtShortTime(c.creation_time) : '') + '</div>'
          + '</div></label>';
      }).join('');
      updateMcAcceptBtn();
    } catch (e) {
      $('#mc-status').textContent = '读取失败: ' + e.message;
      $('#mc-status').className = 'status-text err';
    }
  }
  function updateMcAcceptBtn() {
    var n = $$('.mc-chk:checked').length;
    var b = $('#btn-mc-accept');
    b.textContent = '确认所选 (' + n + ')';
    b.disabled = n === 0;
  }
  async function acceptSelectedMc() {
    var ids = $$('.mc-chk:checked').map(function (el) { return el.value; }).filter(Boolean);
    if (!ids.length) return;
    $('#btn-mc-accept').disabled = true;
    $('#mc-status').textContent = '正在提交确认…';
    try {
      var j = await post('/api/confirm/auto', {
        cookie: state.cookie, steamid: state.steamid,
        identity_secret: state.identityByAccount[state.steamid] || '',
        device_id: state.deviceByAccount[state.steamid] || '',
        conf_ids: ids,
      });
      toast('已确认 ' + (j.accepted || 0) + '/' + ids.length + ' 条');
      showLog('手动勾选确认：' + (j.accepted || 0) + '/' + ids.length + ' 条');
      await loadMobileConfList();
      if ((j.accepted || 0) > 0) {
        await sleep(1200);
        await syncAfterMarketAction('确认完成');
      }
    } catch (e) {
      toast('确认失败: ' + e.message, 'err');
      $('#mc-status').textContent = e.message; $('#mc-status').className = 'status-text err';
    }
    updateMcAcceptBtn();
  }

  // ------------------------------------------------------------ 账号备注 / 移除

  function openAliasModal(sid) {
    var acc = state.accounts.find(function (a) { return String(a.steamid) === String(sid); });
    if (!acc) return;
    state.aliasTargetSid = sid;
    $('#alias-sid').textContent = 'SteamID: ' + sid + (acc.personaName ? '（' + acc.personaName + '）' : '');
    $('#inp-alias').value = acc.alias || '';
    $('#btn-alias-hide').textContent = acc.hidden ? '取消隐藏' : '隐藏账号';
    $('#btn-alias-remove').hidden = !acc.extra;
    $('#modal-alias').classList.remove('hidden');
  }
  function closeAliasModal() { $('#modal-alias').classList.add('hidden'); }

  async function saveAlias() {
    var sid = state.aliasTargetSid;
    if (!sid) return;
    var alias = $('#inp-alias').value.trim();
    try {
      await post('/api/account/meta', { steamid: sid, alias: alias });
      var acc = state.accounts.find(function (a) { return String(a.steamid) === String(sid); });
      if (acc) acc.alias = alias;
      renderLocalAccountSelect(state.accounts, state.activeSteamId);
      $('#inp-local-account').value = state.steamid;
      renderAccountSide();
      closeAliasModal();
      toast('备注已保存');
    } catch (e) {
      toast('保存失败: ' + e.message, 'err');
    }
  }

  async function toggleHideAliasAccount() {
    var sid = state.aliasTargetSid;
    var acc = state.accounts.find(function (a) { return String(a.steamid) === String(sid); });
    if (!acc) return;
    var nextHidden = !acc.hidden;
    try {
      await post('/api/account/meta', { steamid: sid, hidden: nextHidden });
      acc.hidden = nextHidden;
      renderAccountSide();
      closeAliasModal();
      toast(nextHidden ? '已隐藏该账号（点左栏时钟图标可查看）' : '已取消隐藏');
    } catch (e) {
      toast('操作失败: ' + e.message, 'err');
    }
  }

  async function removeExtraAccount() {
    var sid = state.aliasTargetSid;
    if (!sid) return;
    var ok = await showConfirmModal({ title: '移除手动账号', text: '从左侧列表中移除 ' + sid + '？（本地登录态目录不会被删除）', okText: '确认移除', danger: true });
    if (!ok) return;
    try {
      await post('/api/extraaccount/remove', { steamid: sid });
      state.accounts = state.accounts.filter(function (a) { return String(a.steamid) !== String(sid); });
      delete state.cookiesByAccount[sid];
      delete state.walletsByAccount[sid];
      delete state.tokenStatuses[sid];
      delete state.lastGameByAccount[sid];
      persist();
      renderLocalAccountSelect(state.accounts, state.activeSteamId);
      if (String(state.steamid) === String(sid)) {
        var nextAcc = state.accounts[0];
        if (nextAcc) {
          $('#inp-local-account').value = nextAcc.steamid;
          activateAccount(nextAcc.steamid);
        } else {
          activateAccount('');
        }
      } else {
        $('#inp-local-account').value = state.steamid;
        renderAccountSide();
      }
      closeAliasModal();
      toast('已移除账号');
    } catch (e) {
      toast('移除失败: ' + e.message, 'err');
    }
  }

  // ------------------------------------------------------------ 批量执行

  function showLog(line) {
    var box = $('#log-box');
    var t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    box.textContent += '[' + t + '] ' + line + '\n';
    box.scrollTop = box.scrollHeight;
  }

  function updateProgress(doneState) {
    var s = state.stats;
    var pct = s.total ? Math.round(100 * s.done / s.total) : 0;
    $('#progress-text').textContent = '进度 ' + s.done + '/' + s.total + ' · 成功 ' + s.ok + ' · 待确认 ' + s.pending + ' · 失败 ' + s.err;
    var bar = $('#progress-bar');
    bar.style.width = pct + '%';
    bar.className = 'progress-bar' + (doneState ? (s.err > 0 ? ' has-err' : ' ok') : '');
  }

  async function startBatch(overrideTargets) {
    if (state.running) return;
    if (!state.cookie) { toast('请先在「连接设置」里保存 Cookie', 'err'); openSettings(); return; }

    var pool = overrideTargets || selectedRows();
    var targets = pool.filter(function (it) { return it.marketable && it.tradable !== false && it.status !== 'listed' && it.status !== 'pending'; });
    var valid = targets.filter(function (it) { return computeRow(it).ok; });
    if (!valid.length) { toast('没有可上架的已选物品（先查价/勾选）', 'err'); return; }

    // 预览与防呆校验
    var instaList = [], lowHalfList = [], totalBuyer = 0, totalSeller = 0;
    valid.forEach(function (it) {
      var c = computeRow(it);
      var q = state.stack ? it.amount : 1;
      totalBuyer += c.buyerCents * q; totalSeller += c.sellerCents * q;
      var bk = state.books[it.market_hash_name];
      if (bk && bk.highestBuy && c.buyerCents <= bk.highestBuy) instaList.push(it.name);
      if (bk && bk.lowestSell && c.buyerCents < bk.lowestSell * 0.5) lowHalfList.push(it.name);
    });
    var warnHtml = '';
    if (lowHalfList.length) warnHtml += '<div class="bad-banner">⚠ 注意：<b>' + lowHalfList.length + '</b> 条定价低于最低在售 50%：' + esc(lowHalfList.slice(0, 4).join('、')) + (lowHalfList.length > 4 ? '…' : '') + '</div>';
    if (instaList.length) warnHtml += '<div class="warn-banner">提示：<b>' + instaList.length + '</b> 条定价 ≤ 最高求购价，挂出后可能会立即成交：' + esc(instaList.slice(0, 4).join('、')) + (instaList.length > 4 ? '…' : '') + '</div>';

    var okConfirm = await showConfirmModal({
      title: '确认批量上架（' + valid.length + ' 条）',
      html: '预计买家支付合计 <b>' + money(totalBuyer) + '</b> · 你到手 <b>' + money(totalSeller) + '</b>' + warnHtml
        + '<div class="muted" style="margin-top:8px">开始后按顺序提交，随时可点底部「停止」。上架/确认完成后会自动同步库存与挂单。</div>',
      okText: '确认开始上架',
    });
    if (!okConfirm) return;

    state.running = true;
    state.stopRequested = false;
    state.stats = { total: valid.length, done: 0, ok: 0, pending: 0, err: 0 };
    $('#btn-start').disabled = true;
    $('#btn-stop').hidden = false;
    $('#progress-wrap').hidden = false;
    $('#log-drawer').hidden = false;
    $('#run-status').textContent = '运行中…';
    updateProgress(false);

    for (var i = 0; i < valid.length; i++) {
      if (state.stopRequested) break;
      var it = valid[i];
      var c = computeRow(it);
      if (!c.ok) { it.status = 'skipped'; state.stats.done++; updateProgress(false); renderTable(); continue; }

      var qty = state.stack ? it.amount : 1;
      showLog('上架「' + it.name + '」×' + qty + ' — 买家 ' + money(c.buyerCents) + ' / 到手 ' + money(c.sellerCents));
      var done = false;
      for (var attempt = 1; attempt <= 3 && !done; attempt++) {
        try {
          var resp = await post('/api/sell', {
            cookie: state.cookie,
            steamid: state.steamid,
            appid: state.appid,
            contextid: state.contextid,
            assetid: it.assetid,
            amount: qty,
            price: c.sellerCents,
            referer: 'https://steamcommunity.com/profiles/' + state.steamid + '/inventory',
          });
          if (resp.status === 429) {
            if (attempt < 3 && !state.stopRequested) {
              var wait = 30 + Math.floor(Math.random() * 30);
              showLog('  ↳ 429 限流，等待 ' + wait + ' 秒后重试（第 ' + attempt + ' 次）');
              await sleepInterruptible(wait * 1000, function () { return state.stopRequested; });
              continue;
            }
            it.status = 'error'; it.statusMsg = 'HTTP 429 限流'; state.stats.err++;
            done = true; break;
          }
          var d = resp.data || {};
          var ok = d.success === true || d.success === 1 || d.success === '1';
          if (ok) {
            if (d.requires_confirmation || d.needs_mobile_confirmation || d.needs_email_confirmation) {
              it.status = 'pending'; it.statusMsg = '等待手机确认';
              state.stats.pending++;
              showLog('  ↳ 已提交，等待手机 Steam 确认');
              appendHistory({ action: 'sell', name: it.name, market_hash_name: it.market_hash_name, amount: qty, buyerCents: c.buyerCents, sellerCents: c.sellerCents, status: 'pending' });
            } else {
              it.status = 'listed'; it.statusMsg = '已上架';
              state.stats.ok++;
              showLog('  ↳ 成功上架' + (d.listingid ? ' listingid=' + d.listingid : ''));
              appendHistory({ action: 'sell', name: it.name, market_hash_name: it.market_hash_name, amount: qty, buyerCents: c.buyerCents, sellerCents: c.sellerCents, status: 'ok' });
              state.selected.delete(it.assetid);
              state.items = state.items.filter(function (x) { return x.assetid !== it.assetid; });
              syncGameCount();
            }
            done = true; break;
          }
          var msg = d.message || resp.text || ('HTTP ' + resp.status);
          if (String(msg).indexOf('上架时出现问题') !== -1) msg += '（可能冷却中或库存快照过期）';
          showLog('  ↳ 失败：' + msg + ' [HTTP ' + resp.status + ']');
          if (attempt < 3 && String(msg).indexOf('上架时出现问题') !== -1) {
            showLog('  ↳ 保留价格和勾选，静默刷新库存后重试（第 ' + attempt + ' 次）');
            await loadInventory({ preserveBooks: true, preserveSelection: true, silent: true });
            var fresh = state.items.find(function (x) { return x.assetid === it.assetid; });
            if (!fresh) {
              showLog('  ↳ 刷新后库存已无该物品（可能已上架/被买走）');
              state.selected.delete(it.assetid);
              done = true; break;
            }
            it = fresh; c = computeRow(it);
            if (!c.ok) { showLog('  ↳ 刷新后不可上架：' + c.why); it.status = 'skipped'; done = true; break; }
            continue;
          }
          it.status = 'error'; it.statusMsg = String(msg).slice(0, 200); state.stats.err++;
          appendHistory({ action: 'sell', name: it.name, market_hash_name: it.market_hash_name, amount: qty, buyerCents: c.buyerCents, sellerCents: c.sellerCents, status: 'error', detail: msg });
          done = true;
        } catch (e) {
          showLog('  ↳ 请求错误：' + e.message + (attempt < 3 ? '，重试…' : ''));
          if (attempt >= 3) { it.status = 'error'; it.statusMsg = e.message; state.stats.err++; }
          else await sleep(2000);
        }
      }
      state.stats.done++;
      updateProgress(false); renderTable();
      if (i < valid.length - 1 && !state.stopRequested) {
        await sleep(state.interval + Math.floor(Math.random() * state.jitter));
      }
    }

    state.running = false;
    $('#btn-stop').hidden = true;
    $('#btn-start').disabled = false;
    updateProgress(true);
    var remain = Math.max(0, state.stats.total - state.stats.done);
    $('#run-status').textContent = state.stopRequested
      ? ('已停止（完成 ' + state.stats.done + '，剩 ' + remain + ' 条未执行）')
      : ('完成：成功 ' + state.stats.ok + '，待确认 ' + state.stats.pending + '，失败 ' + state.stats.err);
    updateSummary();
    syncGameCount();
    showLog(state.stopRequested ? '已停止。' : '批量上架结束。');
    toast('上架结束：成功 ' + state.stats.ok + '，待确认 ' + state.stats.pending + '，失败 ' + state.stats.err);

    if (state.stats.pending > 0 && (state.identityByAccount[state.steamid] || '')) {
      showLog('有待确认 ' + state.stats.pending + ' 条 → 自动确认市场项并同步库存…');
      await autoConfirmPending({ silent: true });
    } else if (state.stats.ok > 0 || state.stats.pending > 0) {
      await sleep(1000);
      await syncAfterMarketAction('上架结束');
    }
  }

  // ------------------------------------------------------------ 事件绑定

  function bind() {
    $('#inp-steamid').value = state.steamid;
    $('#inp-appid').value = state.appid;
    $('#inp-contextid').value = state.contextid;
    $('#inp-discount').value = state.discount;
    $('#inp-undercut').value = state.undercut;
    $('#inp-buyoffset').value = state.buyOffset;
    $('#inp-fixed').value = state.fixedPrice;
    $('#inp-floor-price').value = state.floorPrice;
    $('#inp-interval').value = state.interval;
    $('#inp-jitter').value = state.jitter;
    $('#chk-stack').checked = state.stack;
    $('#chk-group').checked = state.groupMode;

    // Tabs
    $$('.tab-btn').forEach(function (b) {
      b.addEventListener('click', function () { switchTab(b.getAttribute('data-tab')); });
    });
    $$('.ov-range-btn').forEach(function (b) {
      b.addEventListener('click', function () { state.ovRange = b.getAttribute('data-ov-range') || 'month'; state.ovMonthOffset = 0; renderOverview(); });
    });
    $('#ov-prev').addEventListener('click', function () { state.ovMonthOffset--; renderOverview(); });
    $('#ov-next').addEventListener('click', function () { state.ovMonthOffset++; renderOverview(); });
    $('#btn-ov-refresh').addEventListener('click', function () { loadOverview(true); });
    $('#btn-ov-full').addEventListener('click', loadOverviewFull);
    $('#btn-ov-full').disabled = !state.ovPartial;
    $('#btn-ov-queue').addEventListener('click', ovQueueAll);
    $('#ov-app-filter').addEventListener('change', function () { state.ovApp = this.value || 'all'; renderOverview(); });
    $('#ov-chart').addEventListener('mousemove', function (e) {
      var hit = e.target && e.target.closest ? e.target.closest('.ov-hit') : null;
      var tip = $('#ov-tip');
      var b = state.ovBuckets;
      if (!hit || !b) { tip.hidden = true; return; }
      var i = Number(hit.getAttribute('data-i'));
      var sc = b.sell[i] || 0, bc = b.buy[i] || 0;
      tip.innerHTML = '<div class="tt-date">' + esc(b.labels[i]) + '</div>'
        + '<div class="tt-row tt-good">卖出 ' + money(sc) + ' · ' + (b.sellCount[i] || 0) + ' 笔</div>'
        + '<div class="tt-row tt-bad">买入 ' + money(bc) + ' · ' + (b.buyCount[i] || 0) + ' 笔</div>'
        + '<div class="tt-row">净额 ' + ((sc - bc) >= 0 ? '+' : '-') + money(Math.abs(sc - bc)) + '</div>';
      tip.hidden = false;
      tip.style.left = Math.min(window.innerWidth - 180, e.clientX + 14) + 'px';
      tip.style.top = Math.max(8, e.clientY - 10) + 'px';
      var cross = $('#ov-chart').querySelector('.ov-cross');
      if (cross) {
        var cx = Number(hit.getAttribute('x')) + Number(hit.getAttribute('width')) / 2;
        cross.setAttribute('x1', cx); cross.setAttribute('x2', cx); cross.setAttribute('visibility', 'visible');
      }
    });
    $('#ov-chart').addEventListener('mouseleave', function () {
      var tip = $('#ov-tip'); if (tip) tip.hidden = true;
      var cross = $('#ov-chart').querySelector('.ov-cross'); if (cross) cross.setAttribute('visibility', 'hidden');
    });
    $('#ts-search').addEventListener('input', function () { state.tradeSearch = this.value || ''; renderTradeStats(); });
    $$('#ts-quick .ov-range-btn').forEach(function (b) {
      b.addEventListener('click', function () { tsApplyQuick(b.getAttribute('data-ts-quick') || 'all'); });
    });
    $('#ts-from').addEventListener('change', function () { state.tradeFrom = this.value || ''; state.tradeQuick = 'custom'; tsSetQuickActive(); renderTradeStats(); });
    $('#ts-to').addEventListener('change', function () { state.tradeTo = this.value || ''; state.tradeQuick = 'custom'; tsSetQuickActive(); renderTradeStats(); });
    $('#ts-reset').addEventListener('click', function () {
      state.tradeSearch = ''; state.tradeQuick = 'all';
      $('#ts-search').value = ''; $('#ts-from').value = ''; $('#ts-to').value = '';
      tsApplyQuick('all');
    });
    $('#btn-ts-export-summary').addEventListener('click', tsExportSummary);
    $('#btn-ts-export-detail').addEventListener('click', tsExportDetail);
    $('#btn-ts-export-json').addEventListener('click', tsExportJson);

    // 定价模式
    $$('input[name="pricemode"]').forEach(function (r) {
      r.checked = r.value === state.mode;
      r.addEventListener('change', function () {
        state.mode = this.value; persist(); markRadio(); updateRuleExample(); renderTable();
      });
    });
    markRadio();

    $('#inp-discount').addEventListener('input', function () { state.discount = Number(this.value) || 0; persist(); updateRuleExample(); renderTable(); });
    $('#inp-undercut').addEventListener('input', function () { state.undercut = Math.max(0, Number(this.value) || 0); persist(); updateRuleExample(); renderTable(); });
    $('#inp-buyoffset').addEventListener('input', function () { state.buyOffset = Number(this.value) || 0; persist(); updateRuleExample(); renderTable(); });
    $('#inp-fixed').addEventListener('input', function () { state.fixedPrice = Number(this.value) || 0; persist(); updateRuleExample(); renderTable(); });
    $('#inp-floor-price').addEventListener('input', function () { state.floorPrice = Math.max(0, Number(this.value) || 0); persist(); updateRuleExample(); renderTable(); });
    $('#inp-interval').addEventListener('input', function () { state.interval = Math.max(300, Number(this.value) || 1250); persist(); });
    $('#inp-jitter').addEventListener('input', function () { state.jitter = Math.max(0, Number(this.value) || 0); persist(); });
    $('#chk-stack').addEventListener('change', function () { state.stack = this.checked; persist(); renderTable(); });
    $('#chk-group').addEventListener('change', function () { state.groupMode = this.checked; persist(); renderTable(); });

    $('#inp-search').addEventListener('input', debounce(function () { state.filter = this.value; renderTable(); }, 120));
    $('#inp-inv-filter').addEventListener('change', function () { state.invFilter = this.value; renderTable(); });
    $('#inp-listing-search').addEventListener('input', debounce(function () { state.listingFilter = this.value; renderListings(); }, 120));
    $('#inp-listing-filter').addEventListener('change', function () { state.listingModeFilter = this.value; renderListings(); });

    // 表头排序
    $$('#item-table th.sortable').forEach(function (th) {
      th.addEventListener('click', function () {
        var k = th.getAttribute('data-sort');
        if (state.invSort.key === k) state.invSort.dir = -state.invSort.dir;
        else { state.invSort.key = k; state.invSort.dir = (k === 'name' ? 1 : -1); }
        renderTable();
      });
    });
    $$('#listings-table th.l-sortable').forEach(function (th) {
      th.addEventListener('click', function () {
        var k = th.getAttribute('data-lsort');
        if (state.listingSort.key === k) state.listingSort.dir = -state.listingSort.dir;
        else { state.listingSort.key = k; state.listingSort.dir = -1; }
        renderListings();
      });
    });

    // 账号 / 库存操作
    $('#btn-load').addEventListener('click', function () { loadInventory(); });
    $('#btn-sync-all').addEventListener('click', function () { syncAfterMarketAction('手动同步'); });
    $('#btn-refresh-games').addEventListener('click', function () { if (state.steamid) loadGames(state.steamid, true, true); });
    $('#btn-localsteam').addEventListener('click', autoGetLocalSteam);
    $('#btn-refresh-token').addEventListener('click', function () { silentRefreshToken(state.steamid); });
    $('#btn-modal-refresh-token').addEventListener('click', function () { silentRefreshToken(state.steamid); });
    $('#btn-check-all-tokens').addEventListener('click', function () { checkAllTokens(false); });
    $('#inp-local-account').addEventListener('change', function () { useLocalAccount(); });
    $('#inp-game').addEventListener('change', useGameSelect);
    $('#btn-refresh-prices').addEventListener('click', function () { refreshPrices('all'); });
    $('#btn-refresh-selected-prices').addEventListener('click', function () { refreshPrices('selected'); });
    $('#btn-refresh-missing-prices').addEventListener('click', function () { refreshPrices('missing'); });
    $('#chk-with-overview').checked = !!state.withOverview;
    $('#chk-with-overview').addEventListener('change', function () { state.withOverview = this.checked; persist(); });
    $('#chk-auto-refresh-start').checked = !!state.autoRefreshOnStart;
    $('#chk-auto-refresh-start').addEventListener('change', function () { state.autoRefreshOnStart = this.checked; persist(); });
    $('#btn-toggle-hidden').addEventListener('click', function () { state.showHiddenAccounts = !state.showHiddenAccounts; persist(); renderAccountSide(); });
    $('#btn-save-game-tpl').addEventListener('click', saveCurrentGameTemplate);
    $('#btn-clear-game-tpl').addEventListener('click', clearCurrentGameTemplate);
    $('#inp-listing-cat').addEventListener('change', function () { state.listingCategory = this.value; loadListings({}); });
    $('#chk-watch-undercut').checked = !!state.watchEnabled;
    $('#inp-watch-min').value = String(state.watchMinutes || 30);
    $('#chk-watch-auto').checked = !!state.watchAutoReprice;
    $('#inp-watch-step').value = Number(state.watchStep != null ? state.watchStep : 0.01).toFixed(2);
    syncWatchStepLabels();
    $('#chk-watch-undercut').addEventListener('change', function () {
      state.watchEnabled = this.checked; persist();
      if (state.watchEnabled) {
        startWatchTimer();
        toast('已开启定时巡检（每 ' + state.watchMinutes + ' 分钟' + (state.watchAutoReprice ? ' · 自动改价' : ' · 仅提醒') + '）');
      } else {
        stopWatchTimer(); document.title = 'Steam 库存管理'; toast('已关闭定时巡检');
      }
    });
    $('#inp-watch-min').addEventListener('change', function () {
      state.watchMinutes = Number(this.value) || 30; persist();
      if (state.watchEnabled) startWatchTimer();
    });
    $('#chk-watch-auto').addEventListener('change', function () {
      state.watchAutoReprice = this.checked; persist();
      if (this.checked) {
        toast('已开启巡检自动改价（最低在售 −' + curSym() + (watchStepCents() / 100).toFixed(2) + '，受保底价限制）');
      } else {
        toast('已关闭自动改价，仅保留提醒');
      }
    });
    $('#inp-watch-step').addEventListener('input', function () {
      var v = Math.max(0.01, Number(this.value) || 0.01);
      state.watchStep = v; persist(); syncWatchStepLabels();
    });
    $('#btn-watch-reprice').addEventListener('click', async function () {
      if (isBusy()) { toast('当前有任务执行中', 'err'); return; }
      var res = await repriceUndercutListings();
      var summary = '一键改价完成：成功 ' + res.ok + '，待确认 ' + res.pend + '，失败 ' + res.fail + (res.skip ? '，跳过 ' + res.skip : '');
      toast(summary, res.fail && !res.ok && !res.pend ? 'err' : '');
      if (res.ok || res.pend) { $('#watch-banner').hidden = true; hideCornerNotify(); document.title = 'Steam 库存管理'; }
    });
    $('#btn-watch-select').addEventListener('click', function () {
      switchTab('listings');
      $('#btn-select-undercut').click();
      $('#watch-banner').hidden = true;
      hideCornerNotify();
      document.title = 'Steam 库存管理';
    });
    $('#btn-watch-dismiss').addEventListener('click', function () {
      $('#watch-banner').hidden = true;
      document.title = 'Steam 库存管理';
    });
    $('#btn-cn-close').addEventListener('click', hideCornerNotify);
    $('#btn-cn-view').addEventListener('click', function () {
      switchTab('listings');
      $('#btn-select-undercut').click();
      hideCornerNotify();
      document.title = 'Steam 库存管理';
    });
    $('#btn-cn-reprice').addEventListener('click', function () {
      hideCornerNotify();
      $('#btn-watch-reprice').click();
    });
    $('#btn-stop-prices').addEventListener('click', function () { state.priceStopRequested = true; });
    $('#btn-stop-listing-prices').addEventListener('click', function () { state.listingPriceStopRequested = true; });

    $('#btn-select-all').addEventListener('click', function () {
      var vis = visibleItems().filter(function (it) { return it.marketable && it.tradable !== false; });
      var all = vis.length > 0 && vis.every(function (it) { return state.selected.has(it.assetid); });
      vis.forEach(function (it) { if (all) state.selected.delete(it.assetid); else state.selected.add(it.assetid); });
      renderTable();
    });
    $('#btn-retry-failed').addEventListener('click', function () {
      var fails = state.items.filter(function (it) { return it.status === 'error'; });
      fails.forEach(function (it) { it.status = 'idle'; it.statusMsg = ''; state.selected.add(it.assetid); });
      startBatch(fails);
    });
    $('#chk-all').addEventListener('change', function () {
      visibleItems().forEach(function (it) {
        if (it.marketable && it.tradable !== false) {
          if (this.checked) state.selected.add(it.assetid); else state.selected.delete(it.assetid);
        }
      }, this);
      renderTable();
    });

    // 库存表点击（Shift 连选 + 市场外链）
    $('#item-tbody').addEventListener('click', function (e) {
      var ext = e.target.closest('.open-mkt');
      if (ext) { openMarketPage(ext.getAttribute('data-appid'), ext.getAttribute('data-mhn')); return; }
      if (e.target.classList.contains('sel') && e.shiftKey && state.lastCheckedAssetId) {
        var tr = e.target.closest('tr');
        var curId = tr && tr.getAttribute('data-id');
        if (curId) {
          var vis = visibleItems();
          var i1 = vis.findIndex(function (x) { return x.assetid === state.lastCheckedAssetId; });
          var i2 = vis.findIndex(function (x) { return x.assetid === curId; });
          if (i1 >= 0 && i2 >= 0) {
            var lo = Math.min(i1, i2), hi = Math.max(i1, i2);
            for (var k = lo; k <= hi; k++) {
              if (vis[k].marketable && vis[k].tradable !== false) {
                if (e.target.checked) state.selected.add(vis[k].assetid); else state.selected.delete(vis[k].assetid);
              }
            }
            renderTable();
          }
        }
      }
    });

    $('#item-tbody').addEventListener('change', function (e) {
      var tr = e.target.closest('tr'); if (!tr) return;
      var id = tr.getAttribute('data-id');
      var gkey = tr.getAttribute('data-gkey');

      if (e.target.classList.contains('sel') && id) {
        if (e.target.checked) state.selected.add(id); else state.selected.delete(id);
        state.lastCheckedAssetId = id;
        tr.classList.toggle('selected', e.target.checked);
        updateSummary();
      }
      if (e.target.classList.contains('grp-sel') && gkey) {
        state.items.forEach(function (it) {
          var k = it.market_hash_name || ('__id_' + it.assetid);
          if (k === gkey && it.marketable && it.tradable !== false) {
            if (e.target.checked) state.selected.add(it.assetid); else state.selected.delete(it.assetid);
          }
        });
        renderTable();
      }
      if (e.target.classList.contains('grp-qty') && gkey) {
        var want = Math.max(0, Math.floor(Number(e.target.value) || 0));
        var avail = state.items.filter(function (it) {
          var k = it.market_hash_name || ('__id_' + it.assetid);
          return k === gkey && it.marketable && it.tradable !== false;
        });
        avail.forEach(function (it, idx) {
          if (idx < want) state.selected.add(it.assetid); else state.selected.delete(it.assetid);
        });
        renderTable();
      }
      if (e.target.classList.contains('grp-price-in')) {
        var gk = e.target.getAttribute('data-gkey');
        var gv = Number(e.target.value);
        var gc = gv > 0 ? Math.round(gv * 100) : null;
        state.items.forEach(function (it) {
          var k = it.market_hash_name || ('__id_' + it.assetid);
          if (k === gk) it.overrideCents = gc;
        });
        renderTable();
      }
      if (e.target.classList.contains('price-in') && !e.target.classList.contains('grp-price-in') && id) {
        var it = state.items.find(function (x) { return x.assetid === id; });
        if (!it) return;
        var v = Number(e.target.value);
        if (!(v > 0)) { it.overrideCents = null; }
        else {
          var cents = Math.round(v * 100);
          var old = it.overrideCents; it.overrideCents = null;
          var auto = computeRow(it);
          it.overrideCents = old;
          it.overrideCents = (auto.ok && auto.buyerCents === cents) ? null : cents;
          var pr = window.SteamPricing.fromBuyer(cents, publisherFor(it), wallet());
          if (pr.ok && !pr.exact) {
            toast('因 Steam 手续费阶梯，买家价 ' + money(cents) + ' 不可达，已调为 ' + money(pr.buyerCents));
          }
        }
        renderTable();
      }
    });

    // 侧边栏账号
    $('#btn-settings').addEventListener('click', openSettings);
    $('#btn-side-add').addEventListener('click', openSettings);
    $('#side-account-list').addEventListener('click', function (e) {
      var editBtn = e.target.closest('.sa-edit');
      if (editBtn) { e.stopPropagation(); openAliasModal(editBtn.getAttribute('data-edit-sid')); return; }
      var card = e.target.closest('.side-account');
      if (card) useLocalAccount(card.getAttribute('data-sid'));
    });

    // 弹窗事件
    $('#btn-modal-close').addEventListener('click', closeSettings);
    $('#modal-settings').addEventListener('click', function (e) { if (e.target === this) closeSettings(); });
    $('#btn-save-cookie').addEventListener('click', saveAndVerifyCookie);
    $('#btn-steam-login').addEventListener('click', function () { startSteamLogin(false); });
    $('#btn-steam-login-new').addEventListener('click', function () { startSteamLogin(true); });
    $('#btn-steam-login-cancel').addEventListener('click', cancelSteamLogin);
    $('#btn-save-identity').addEventListener('click', saveIdentitySecret);
    $('#btn-clear-identity').addEventListener('click', clearIdentitySecret);
    $('#btn-toggle-identity').addEventListener('click', function () {
      var el = $('#inp-identity-secret');
      el.type = el.type === 'password' ? 'text' : 'password';
    });
    $('#btn-toggle-shared').addEventListener('click', function () {
      var el = $('#inp-shared-secret');
      el.type = el.type === 'password' ? 'text' : 'password';
    });
    $('#topbar-totp').addEventListener('click', function () {
      var code = $('#topbar-totp-code').textContent || '';
      if (code && code !== '-----') copyText(code);
    });
    $('#inp-mafile').addEventListener('change', function () { importMaFile(this.files && this.files[0]); this.value = ''; });
    $('#inp-shared-secret').addEventListener('input', updateTotpOnce);
    $('#btn-totp-copy').addEventListener('click', function () { copyText($('#totp-code').textContent); });

    // 通用确认弹窗
    $('#btn-confirm-close').addEventListener('click', function () { closeConfirmModal(false); });
    $('#btn-confirm-cancel').addEventListener('click', function () { closeConfirmModal(false); });
    $('#btn-confirm-ok').addEventListener('click', function () { closeConfirmModal(true); });
    $('#modal-confirm').addEventListener('click', function (e) { if (e.target === this) closeConfirmModal(false); });

    // 手机确认清单弹窗
    $('#btn-open-mobileconf').addEventListener('click', openMobileConfModal);
    $('#btn-mc-close').addEventListener('click', closeMobileConfModal);
    $('#btn-mc-cancel').addEventListener('click', closeMobileConfModal);
    $('#btn-mc-reload').addEventListener('click', loadMobileConfList);
    $('#btn-mc-refresh-login').addEventListener('click', async function () {
      var btn = this;
      btn.disabled = true;
      var ok = await silentRefreshToken(state.steamid);
      btn.disabled = false;
      if (ok) {
        btn.hidden = true;
        await loadMobileConfList();
      } else {
        closeMobileConfModal();
        openSettings();
      }
    });
    $('#btn-mc-accept').addEventListener('click', acceptSelectedMc);
    $('#mc-list').addEventListener('change', updateMcAcceptBtn);
    $('#modal-mobileconf').addEventListener('click', function (e) { if (e.target === this) closeMobileConfModal(); });

    // 账号备注弹窗
    $('#btn-alias-close').addEventListener('click', closeAliasModal);
    $('#btn-alias-cancel').addEventListener('click', closeAliasModal);
    $('#btn-alias-save').addEventListener('click', saveAlias);
    $('#btn-alias-hide').addEventListener('click', toggleHideAliasAccount);
    $('#btn-alias-remove').addEventListener('click', removeExtraAccount);
    $('#modal-alias').addEventListener('click', function (e) { if (e.target === this) closeAliasModal(); });

    // 顶栏与日志
    $('#btn-auto-confirm').addEventListener('click', function () { autoConfirmPending({}); });
    $('#btn-theme').addEventListener('click', function () {
      var cur = document.documentElement.getAttribute('data-theme') || 'dark';
      var next = cur === 'light' ? 'dark' : 'light';
      document.documentElement.setAttribute('data-theme', next);
      try { localStorage.setItem('smb-theme', next); } catch (e) {}
      $('#theme-label').textContent = next === 'light' ? '浅色' : '深色';
    });
    $('#btn-quit').addEventListener('click', async function () {
      var ok = await showConfirmModal({ title: '退出程序', text: '退出本地服务后，需要重新双击 Steam批量上架工具.exe 打开。', okText: '确认退出', danger: true });
      if (!ok) return;
      post('/api/quit', {}).then(function () {
        document.body.innerHTML = '<div style="padding:40px;font:16px/1.7 system-ui;color:#888">本地服务已退出，可以关闭这个窗口了。</div>';
      }).catch(function (e) { toast('退出失败: ' + e.message, 'err'); });
    });

    $('#btn-toggle-log').addEventListener('click', function () { $('#log-drawer').hidden = !$('#log-drawer').hidden; });
    $('#btn-log-close').addEventListener('click', function () { $('#log-drawer').hidden = true; });
    $('#btn-log-clear').addEventListener('click', function () { $('#log-box').textContent = ''; });
    $('#btn-log-export').addEventListener('click', function () {
      var text = $('#log-box').textContent || '';
      var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'steam-bulk-log-' + new Date().toISOString().replace(/[:.]/g, '-') + '.txt';
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    });

    // 挂单 Tab
    $('#btn-load-listings').addEventListener('click', function () { loadListings({}); });
    $('#btn-refresh-listing-prices').addEventListener('click', function () { refreshListingPrices({ syncListings: true, force: true }); });
    $('#btn-reprice-lowest').addEventListener('click', function () { bulkRepriceSelected('lowest'); });
    $('#btn-reprice-undercut').addEventListener('click', function () { bulkRepriceSelected('undercut'); });
    $('#btn-reprice-buy').addEventListener('click', function () { bulkRepriceSelected('buy'); });
    $('#btn-select-undercut').addEventListener('click', function () {
      state.listingSelected.clear();
      state.listings.forEach(function (x) {
        var bk = listingBook(x);
        if (bk && bk.lowestSell && listingBuyerCents(x) > bk.lowestSell) state.listingSelected.add(x.listingid);
      });
      renderListings();
      toast('已选中 ' + state.listingSelected.size + ' 条被压价挂单');
    });
    $('#inp-listing-discount').addEventListener('input', syncListingDiscountLabel);
    syncListingDiscountLabel();
    $('#btn-cancel-selected').addEventListener('click', cancelSelectedListings);
    $('#chk-listings-all').addEventListener('change', function () {
      var rows = visibleListings();
      rows.forEach(function (x) { if (this.checked) state.listingSelected.add(x.listingid); else state.listingSelected.delete(x.listingid); }, this);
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
      var ext = e.target.closest('.open-mkt');
      if (ext) { openMarketPage(ext.getAttribute('data-appid'), ext.getAttribute('data-mhn')); return; }
      var cp = e.target.closest('.copy-lid');
      if (cp) { copyText(cp.getAttribute('data-lid')); return; }
      var btn = e.target.closest('.reprice-btn');
      if (!btn) return;
      var tr = btn.closest('tr');
      var inp = tr ? tr.querySelector('.reprice-in') : null;
      repriceListing(btn.getAttribute('data-lid'), inp ? inp.value : '', {});
    });

    // 历史 Tab
    $('#btn-load-history').addEventListener('click', loadHistory);
    $('#chk-history-cur').addEventListener('change', renderHistory);
    $('#btn-history-csv').addEventListener('click', function () {
      var rows = $('#chk-history-cur').checked ? state.history.filter(function (r) { return r.steamid === state.steamid; }) : state.history;
      if (!rows.length) { toast('没有可导出的记录', 'err'); return; }
      var q = function (s) { return '"' + String(s == null ? '' : s).replace(/"/g, '""') + '"'; };
      var lines = ['时间,SteamID,操作,物品,市场英文名,数量,买家支付,你到手,币种,结果'];
      rows.forEach(function (r) {
        lines.push([
          fmtShortTime(r.ts), r.steamid, r.action, r.name, r.market_hash_name,
          r.amount || 1, (Number(r.buyerCents || 0) / 100).toFixed(2), (Number(r.sellerCents || 0) / 100).toFixed(2),
          r.symbol || '', r.status || ''
        ].map(q).join(','));
      });
      var blob = new Blob(['\uFEFF' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'steam-history-' + new Date().toISOString().slice(0, 10) + '.csv';
      document.body.appendChild(a); a.click(); setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
    });
    $('#btn-history-clear').addEventListener('click', async function () {
      var ok = await showConfirmModal({ title: '清空操作历史', text: '确定删除本地 history.jsonl 中的全部记录？', okText: '确认清空', danger: true });
      if (!ok) return;
      try {
        await post('/api/history/clear', {});
        state.history = [];
        renderHistory();
        toast('已清空操作历史');
      } catch (e) { toast('清空失败: ' + e.message, 'err'); }
    });

    // 执行栏
    $('#btn-start').addEventListener('click', function () { startBatch(); });
    $('#btn-stop').addEventListener('click', function () {
      state.stopRequested = true;
      $('#run-status').textContent = '停止中（等当前请求完成）…';
    });

    window.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        closeSettings();
        closeConfirmModal(false);
        closeMobileConfModal();
        closeAliasModal();
      }
    });
  }

  function markRadio() {
    $$('.radio-card').forEach(function (lab) {
      var input = lab.querySelector('input[type="radio"]');
      lab.classList.toggle('active', !!input && input.checked);
    });
  }

  // ------------------------------------------------------------ 启动

  document.addEventListener('DOMContentLoaded', function () {
    $('#theme-label').textContent = (document.documentElement.getAttribute('data-theme') === 'light') ? '浅色' : '深色';
    bind();
    syncCurrencyUI();
    updateRuleExample();
    updateConnPill();
    updateSummary();
    if (state.wallet) {
      $('#account-hint').textContent = '已连接 · SteamID ' + state.steamid + ' · ' + state.wallet.currencyCode;
    }
    if (state.watchEnabled) startWatchTimer();
    loadSecretsEncrypted().finally(function () {
      syncTopbarTotp();
      autoGetLocalSteam();
    });
  });
})();

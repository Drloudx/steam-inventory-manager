#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Steam 库存管理 —— 本地服务（Python 版，用于打包成 EXE）
静态页面 / Steam API 代理 / 127.0.0.1:3187；窗口用 pywebview(WebView2)
依赖：pywebview、websocket-client（见 requirements.txt）
"""
import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import webbrowser
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.error import HTTPError
from urllib.parse import urlencode, urlsplit, parse_qs, quote, unquote
from urllib.request import Request, urlopen

HOST = "127.0.0.1"
PORT = int(os.environ.get("SMB_PORT", "3187"))
APP_VERSION = "1.0.0"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")

if getattr(sys, "frozen", False):
    BASE_DIR = getattr(sys, "_MEIPASS", os.path.dirname(os.path.abspath(sys.executable)))
else:
    BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
}

CURRENCY_CODE = {
    1: "USD", 2: "GBP", 3: "EUR", 4: "CHF", 5: "RUB", 6: "PLN", 7: "BRL", 8: "JPY",
    9: "NOK", 10: "IDR", 11: "MYR", 12: "PHP", 13: "SGD", 14: "THB", 15: "VND",
    16: "KRW", 17: "TRY", 18: "UAH", 19: "MXN", 20: "CAD", 21: "AUD", 22: "NZD",
    23: "CNY", 24: "INR", 25: "CLP", 26: "PEN", 27: "COP", 28: "ZAR", 29: "HKD",
    30: "TWD", 31: "SAR", 32: "AED", 33: "ARS", 34: "ILS", 35: "BYN", 36: "KZT",
    37: "KWD", 38: "QAR", 39: "CRC", 40: "UYU", 41: "EGP",
}
CURRENCY_SYMBOL = {
    "USD": "$", "GBP": "£", "EUR": "€", "JPY": "¥", "CNY": "¥", "HKD": "HK$", "TWD": "NT$",
    "KRW": "₩", "VND": "₫", "RUB": "₽", "THB": "฿", "MYR": "RM", "SGD": "S$", "AUD": "A$",
    "CAD": "C$", "NZD": "NZ$", "BRL": "R$", "INR": "₹", "UAH": "₴", "KZT": "₸", "TRY": "₺",
}


def _num(v, d=0):
    try:
        n = float(v)
        return n if n == n else d
    except Exception:
        return d


def base_headers(cookie, extra=None):
    h = {
        "User-Agent": UA,
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        "Accept": "application/json, text/plain, */*",
    }
    if extra:
        h.update(extra)
    if cookie:
        h["Cookie"] = cookie
    return h


def steam_fetch(url, method="GET", headers=None, body=None, timeout=25):
    """返回 (status, text)。失败抛异常由上层转 JSON error。"""
    global _chrome_preferred
    if _chrome_preferred:
        try:
            return _steam_fetch_via_chrome(url, method, headers, body)
        except Exception:
            # 无头 Chrome 的 CDP 连接断了/进程没了：重启它再试一次
            try:
                _chrome_fetcher.shutdown()
                out = _steam_fetch_via_chrome(url, method, headers, body)
                return out
            except Exception as e2:
                raise RuntimeError("无头浏览器兜底失败: %s" % e2)
    data = body.encode("utf-8") if isinstance(body, str) else body
    req = Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except HTTPError as e:
        # urllib 被 Steam 429/403 时，Chrome 往往还能拿到 200（TLS/指纹差异）
        # 429/403/401 是反爬；301/302/303/307/308 是 Steam 的跳转（urllib 不跟）——两种都走 Chrome 再取
        if e.code in (429, 403, 401, 301, 302, 303, 307, 308) and not _chrome_preferred:
            try:
                out = _steam_fetch_via_chrome(url, method, headers, body)
                _chrome_preferred = True
                return out
            except Exception:
                pass
        return e.code, e.read().decode("utf-8", "replace")
    except Exception:
        # 本机 Python 直连 steamcommunity 被重置（WinError 10054）时，改走本机 Chrome 的 CDP 同源 fetch
        try:
            out = _steam_fetch_via_chrome(url, method, headers, body)
            _chrome_preferred = True
            return out
        except Exception:
            try:
                _chrome_fetcher.shutdown()
                out = _steam_fetch_via_chrome(url, method, headers, body)
                _chrome_preferred = True
                return out
            except Exception as e2:
                raise RuntimeError("无头浏览器兜底失败: %s" % e2)


class _ChromeFetcher:
    """本机直连 steamcommunity 被重置时的兜底：借本机 Chrome（无头 CDP）同源 fetch。"""

    def __init__(self):
        self.lock = threading.RLock()
        self.proc = None
        self.ws = None
        self.msgid = 0
        self.port = None

    @staticmethod
    def _find_chrome():
        try:
            d = _default_chromium_browser()
            if d:
                return d
        except Exception:
            pass
        cands = [
            os.path.join(os.environ.get("ProgramFiles(x86)", ""), "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(os.environ.get("ProgramFiles", ""), "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(os.environ.get("LOCALAPPDATA", ""), "Google", "Chrome", "Application", "chrome.exe"),
            os.path.join(os.environ.get("ProgramFiles(x86)", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
            os.path.join(os.environ.get("ProgramFiles", ""), "Microsoft", "Edge", "Application", "msedge.exe"),
        ]
        for c in cands:
            if c and os.path.isfile(c):
                return c
        return shutil.which("chrome") or shutil.which("msedge")

    def _call(self, method, params=None, timeout=30):
        self.msgid += 1
        i = self.msgid
        self.ws.send(json.dumps({"id": i, "method": method, "params": params or {}}))
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                msg = json.loads(self.ws.recv())
            except Exception as e:
                raise TimeoutError("CDP recv: %s" % e)
            if msg.get("id") == i:
                if "error" in msg:
                    raise RuntimeError("CDP error: %s" % msg["error"])
                return msg.get("result", {})
        raise TimeoutError("CDP timeout: " + method)

    def _eval(self, expr, timeout=30):
        r = self._call("Runtime.evaluate", {"expression": expr, "awaitPromise": True, "returnByValue": True}, timeout)
        if r.get("exceptionDetails"):
            raise RuntimeError("JS exception: %s" % json.dumps(r["exceptionDetails"])[:300])
        return r.get("result", {}).get("value")

    def _ensure(self):
        with self.lock:
            if self.ws is not None:
                return
            chrome = self._find_chrome()
            if not chrome:
                raise RuntimeError("找不到 Chrome/Edge 可执行文件")
            s = socket.socket()
            s.bind(("127.0.0.1", 0))
            self.port = s.getsockname()[1]
            s.close()
            ud = tempfile.mkdtemp(prefix="smb-chrome-")
            self.proc = subprocess.Popen(
                [chrome, "--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run",
                 "--disable-background-networking", "--remote-allow-origins=*",
                 "--remote-debugging-port=%d" % self.port, "--user-data-dir=" + ud, "about:blank"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            tabs = None
            for _ in range(100):
                try:
                    with urlopen("http://127.0.0.1:%d/json" % self.port, timeout=2) as r:
                        tabs = json.loads(r.read().decode("utf-8", "replace"))
                    if tabs:
                        break
                except Exception:
                    time.sleep(0.2)
            if not tabs:
                raise RuntimeError("Chrome 调试端口未就绪")
            tab = next((t for t in tabs if t.get("type") == "page"), tabs[0])
            import websocket  # websocket-client
            self.ws = websocket.create_connection(tab["webSocketDebuggerUrl"], timeout=30, suppress_origin=True)
            self._call("Page.enable")
            self._call("Runtime.enable")
            self._call("Network.enable")
            self._call("Page.navigate", {"url": "https://steamcommunity.com/robots.txt"})
            for _ in range(100):
                try:
                    rs = self._eval("document.readyState")
                    host = self._eval("location.host")
                    if rs == "complete" and host == "steamcommunity.com":
                        break
                except Exception:
                    pass
                time.sleep(0.1)

    def set_cookies(self, cookie):
        if not cookie:
            return
        with self.lock:
            self._ensure()
            # 页面自己会种一个匿名 sessionid（host-only）。不清掉的话会同时出现两个同名 sessionid，
            # Steam 读到前一个就会报 "Session mismatch"。所以先用用户给的 Cookie 整包替换。
            try:
                self._call("Network.clearBrowserCookies")
            except Exception:
                pass
            for part in cookie.split(";"):
                if "=" not in part:
                    continue
                name, val = part.split("=", 1)
                name = name.strip()
                if not name:
                    continue
                try:
                    self._call("Network.setCookie", {"name": name, "value": val.strip(),
                                                      "url": "https://steamcommunity.com/", "path": "/", "secure": True})
                except Exception:
                    pass

    def fetch(self, url, method="GET", headers=None, body=None, cookie=""):
        with self.lock:
            self._ensure()
            self.set_cookies(cookie)
            # 以浏览器里实际的 sessionid cookie 为准（Cookie 头里的值可能经过 URL 编解码）
            if method.upper() == "POST" and isinstance(body, str) and "sessionid=" in body:
                try:
                    ds = self._eval('(document.cookie.match(/(?:^|; )sessionid=([^;]*)/)||["",""])[1]||""')
                    if ds:
                        body = re.sub(r"(^|&)sessionid=[^&]*", lambda m: m.group(1) + "sessionid=" + quote(ds, safe=""),
                                      body, count=1)
                except Exception:
                    pass
            hs = {}
            referer = None
            for k, v in (headers or {}).items():
                if k.lower() in ("cookie", "content-length", "host", "connection", "accept-encoding"):
                    continue
                if k.lower() == "referer":
                    referer = v
                    continue
                hs[k] = v
            for k in list(hs.keys()):
                if k.lower() == "user-agent":
                    hs.pop(k)
            opts = {"method": method, "credentials": "include", "headers": hs, "cache": "no-store"}
            if referer:
                # 用 headers 传 Referer 会被 Chrome 当禁用头丢掉（实际 Referer 还是 _ensure 的 robots.txt）→
                # Steam 的 sellitem 判 "Session mismatch"。要用 fetch() 的 referrer 选项才真的生效。
                opts["referrer"] = referer
            if body is not None:
                opts["body"] = body
            js = ("(async()=>{try{const r=await fetch(%s,%s); const t=await r.text(); return JSON.stringify({status:r.status,text:t});}"
                  "catch(e){return JSON.stringify({error:String(e && e.message || e)});}})()"
                  % (json.dumps(url), json.dumps(opts)))
            val = self._eval(js, 60)
            if not val:
                raise RuntimeError("Chrome fetch 无返回")
            out = json.loads(val)
            if "error" in out:
                raise RuntimeError("Chrome fetch: %s" % out["error"])
            return int(out.get("status", 0)), out.get("text", "")

    def inventory_via_page(self, steamid, appid, contextid):
        """不依赖登录 Cookie：直接读 Steam 库存页 JS 里的 g_ActiveInventory。"""
        with self.lock:
            self._ensure()
            self._call("Page.navigate", {"url": "https://steamcommunity.com/profiles/%s/inventory/" % steamid})
            ready = False
            for _ in range(120):
                try:
                    if self._eval("document.readyState === 'complete' && typeof ShowItemInventory === 'function'"):
                        ready = True
                        break
                except Exception:
                    pass
                time.sleep(0.2)
            if not ready:
                raise RuntimeError("Steam 库存页没有加载完成")
            try:
                self._eval("ShowItemInventory(%d, %s, '', true); 'ok'" % (int(appid), json.dumps(str(contextid))))
            except Exception:
                pass
            ok = False
            for _ in range(100):
                try:
                    expr = ("typeof g_ActiveInventory !== 'undefined' && g_ActiveInventory &&"
                            "String(g_ActiveInventory.m_appid) === %s && String(g_ActiveInventory.m_contextid) === %s")
                    if self._eval(expr % (json.dumps(str(appid)), json.dumps(str(contextid)))):
                        ok = True
                        break
                except Exception:
                    pass
                time.sleep(0.2)
            if not ok:
                raise RuntimeError("切换游戏库存超时（%s/%s）" % (appid, contextid))
            # 有些游戏（如饥荒联机版）第一次只加载 75/160 条，要再等 LoadCompleteInventory 把分页拉完
            try:
                self._eval("(async()=>{const inv=g_ActiveInventory; if(inv && !inv.m_bFullyLoaded &&"
                           " typeof inv.LoadCompleteInventory === 'function'){await new Promise((res)=>{"
                           "try{inv.LoadCompleteInventory().done(res).fail(res)}catch(e){res()}});} return 'ok';})()", 120)
            except Exception:
                pass
            js = r"""
            (() => {
              const inv = g_ActiveInventory;
              const out = []; const seen = new Set();
              const push = (a) => {
                if (!a) return;
                const id = String(a.assetid || a.id || '');
                if (!id || seen.has(id)) return;
                seen.add(id);
                const d = a.description || a;
                out.push({
                  assetid: id,
                  amount: parseInt(a.amount || 1, 10) || 1,
                  classid: String(a.classid || ''),
                  instanceid: String(a.instanceid || '0'),
                  name: d.name || '',
                  market_hash_name: d.market_hash_name || '',
                  marketable: (d.marketable === 1 || d.marketable === true) && !!d.market_hash_name,
                  tradable: (d.tradable === 1 || d.tradable === true),
                  type: d.type || '',
                  icon_url: d.icon_url || '',
                  market_fee: d.market_fee != null ? Number(d.market_fee) : null
                });
              };
              if (inv.m_rgChildInventories) for (const k of Object.keys(inv.m_rgChildInventories)) {
                const c = inv.m_rgChildInventories[k]; if (c && c.m_rgAssets) for (const kk of Object.keys(c.m_rgAssets)) push(c.m_rgAssets[kk]);
              }
              if (inv.m_rgAssets) for (const k of Object.keys(inv.m_rgAssets)) push(inv.m_rgAssets[k]);
              out.sort((x, y) => (Number(y.marketable) - Number(x.marketable)) || String(x.market_hash_name).localeCompare(String(y.market_hash_name)) || x.assetid.localeCompare(y.assetid));
              return JSON.stringify(out);
            })()
            """
            val = self._eval(js, 60)
            return json.loads(val or "[]")

    def shutdown(self):
        with self.lock:
            try:
                if self.ws:
                    self.ws.close()
            except Exception:
                pass
            if self.proc is not None:
                try:
                    self.proc.terminate()
                    self.proc.wait(timeout=3)
                except Exception:
                    try:
                        self.proc.kill()
                    except Exception:
                        pass
            self.ws = None
            self.proc = None


_chrome_fetcher = _ChromeFetcher()
_chrome_preferred = False


def _steam_fetch_via_chrome(url, method="GET", headers=None, body=None):
    cookie = ""
    for k, v in (headers or {}).items():
        if k.lower() == "cookie":
            cookie = v
            break
    return _chrome_fetcher.fetch(url, method, headers, body, cookie)


def get_cookie_value(cookie, name):
    m = re.search(r"(?:^|;\s*)" + re.escape(name) + r"=([^;]*)", cookie or "")
    return unquote(m.group(1)) if m else ""


def wallet_to_client(raw):
    cur = int(_num(raw.get("wallet_currency"), 23))
    code = CURRENCY_CODE.get(cur, "C%d" % cur)
    return {
        "currency": cur,
        "currencyCode": code,
        "currencySymbol": CURRENCY_SYMBOL.get(code, code + " "),
        "country": raw.get("wallet_country") or "CN",
        "feePercent": _num(raw.get("wallet_fee_percent"), 0.05),
        "feeMinimum": _num(raw.get("wallet_fee_minimum"), 1),
        "feeBase": _num(raw.get("wallet_fee_base"), 0),
        "publisherFeePercent": _num(raw.get("wallet_publisher_fee_percent_default"), 0.10),
        "currencyIncrement": _num(raw.get("wallet_currency_increment"), 1),
        "marketMinimum": _num(raw.get("wallet_market_minimum"), 1),
        "tradeMaxBalance": _num(raw.get("wallet_trade_max_balance"), 0),
        "balance": _num(raw.get("wallet_balance"), 0),
        "hasWallet": raw.get("wallet_fee") is not None and str(raw.get("wallet_fee")) != "0",
    }


def find_wallet_deep(obj, depth=0):
    if not isinstance(obj, dict) or depth > 6:
        return None
    if "wallet_currency" in obj:
        return obj
    for k in ("wallet_info", "walletInfo", "wallet", "data"):
        if k in obj:
            f = find_wallet_deep(obj[k], depth + 1)
            if f:
                return f
    for v in obj.values():
        if isinstance(v, dict):
            f = find_wallet_deep(v, depth + 1)
            if f:
                return f
    return None


def api_wallet(body):
    cookie = str(body.get("cookie") or "").strip()
    if not cookie:
        raise ValueError("请先在「连接设置」粘贴 Cookie")

    wallet_raw = None
    steamid = None
    errors = []

    try:
        st, text = steam_fetch("https://steamcommunity.com/market/?l=schinese", headers=base_headers(cookie))
        if st == 200:
            m = re.search(r"g_rgWalletInfo\s*=\s*(\{.*?\})\s*;", text, re.S)
            if m:
                try:
                    wallet_raw = json.loads(m.group(1))
                except Exception:
                    wallet_raw = None
            m2 = re.search(r'g_steamID\s*=\s*["\'](\d{17})["\']', text)
            if m2:
                steamid = m2.group(1)
            if not wallet_raw:
                if re.search(r"g_rgWalletInfo\s*=\s*null", text):
                    errors.append("市场首页没有 g_rgWalletInfo，可能未登录或 Cookie 已过期")
        else:
            errors.append("市场首页 HTTP %d" % st)
    except Exception as e:
        errors.append("市场首页请求失败: %s" % e)

    if not wallet_raw:
        try:
            st, text = steam_fetch("https://steamcommunity.com/market/userbillinginfo",
                                   headers=base_headers(cookie, {"X-Requested-With": "XMLHttpRequest",
                                                                  "Referer": "https://steamcommunity.com/market/"}))
            if st == 200 and text.strip().startswith("{"):
                wallet_raw = find_wallet_deep(json.loads(text))
        except Exception:
            pass

    if not wallet_raw:
        try:
            qp = quote(json.dumps([], separators=(",", ":")))
            st, text = steam_fetch("https://steamcommunity.com/market/actions?q=QueryUserBillingInfo&qp=" + qp,
                                   headers=base_headers(cookie, {"x-valve-request-type": "queryAction",
                                                                  "X-Requested-With": "XMLHttpRequest"}))
            if st == 200:
                wallet_raw = find_wallet_deep(json.loads(text))
        except Exception:
            pass

    if not wallet_raw:
        raise ValueError("读取钱包信息失败，Cookie 可能已失效。" + (" " + "；".join(errors) if errors else ""))

    if not steamid:
        # 市场页有时没有 g_steamID；steamLoginSecure = "<steamid>%7C%7C<JWT>"，从 cookie 里兜底解析
        try:
            v = unquote(get_cookie_value(cookie, "steamLoginSecure"))
            cand = v.split("|")[0].strip()
            if cand.isdigit() and len(cand) == 17:
                steamid = cand
        except Exception:
            pass

    return {"ok": True, "steamid": steamid, "wallet": wallet_to_client(wallet_raw), "walletRaw": wallet_raw}


def api_inventory(q):
    steamid = str(q.get("steamid") or "").strip()
    appid = str(q.get("appid") or "").strip()
    contextid = str(q.get("contextid") or "2").strip()
    cookie = str(q.get("cookie") or "").strip()
    if not re.fullmatch(r"\d{17}", steamid):
        raise ValueError("SteamID 应为 17 位数字")
    if not re.fullmatch(r"\d+", appid):
        raise ValueError("AppID 应为数字")

    start_assetid = None
    guard = 0
    assets = []
    seen = set()
    desc_map = {}
    total = 0

    while True:
        params = {"l": "schinese", "count": "500"}
        if start_assetid:
            params["start_assetid"] = start_assetid
        url = ("https://steamcommunity.com/inventory/%s/%s/%s?%s" %
               (quote(steamid), quote(appid), quote(contextid), urlencode(params)))
        st, text = steam_fetch(url, headers=base_headers(cookie))
        if st != 200:
            # /inventory 接口在未登录时会 401：退回用本机 Chrome 读库存页的 g_ActiveInventory
            try:
                pitems = _chrome_fetcher.inventory_via_page(steamid, appid, contextid)
                return {"ok": True, "steamid": steamid, "appid": int(appid), "contextid": contextid,
                        "total": len(pitems), "items": pitems}
            except Exception:
                pass
            raise ValueError("库存接口 HTTP %d%s" % (st, "（库存未公开）" if st == 403 else ""))
        try:
            j = json.loads(text)
        except Exception:
            raise ValueError("库存接口返回不是 JSON（Cookie 可能已过期）")
        if not j or not j.get("success"):
            try:
                pitems = _chrome_fetcher.inventory_via_page(steamid, appid, contextid)
                return {"ok": True, "steamid": steamid, "appid": int(appid), "contextid": contextid,
                        "total": len(pitems), "items": pitems}
            except Exception:
                pass
            raise ValueError(j.get("message") or "库存接口返回 success=false")

        total = int(_num(j.get("total_inventory_count"), total))
        for a in j.get("assets") or []:
            aid = str(a.get("assetid") or a.get("id") or "")
            if aid and aid not in seen:
                seen.add(aid)
                assets.append(a)
        for d in j.get("descriptions") or []:
            desc_map[str(d.get("classid")) + "_" + str(d.get("instanceid") or "0")] = d

        if j.get("more_items"):
            last = j.get("last_assetid")
            if not last or last == start_assetid:
                break
            start_assetid = str(last)
        else:
            break
        guard += 1
        if guard > 200:
            break

    items = []
    for a in assets:
        d = desc_map.get(str(a.get("classid")) + "_" + str(a.get("instanceid") or "0"), {})
        mhn = d.get("market_hash_name") or ""
        try:
            amount = max(1, int(_num(a.get("amount"), 1)))
        except Exception:
            amount = 1
        fee = d.get("market_fee")
        try:
            fee = float(fee) if fee is not None else None
        except Exception:
            fee = None
        items.append({
            "assetid": str(a.get("assetid")),
            "amount": amount,
            "classid": str(a.get("classid") or ""),
            "instanceid": str(a.get("instanceid") or "0"),
            "name": d.get("name") or mhn or "(未知物品)",
            "market_hash_name": mhn,
            "marketable": str(d.get("marketable")) == "1" and bool(mhn),
            "tradable": str(d.get("tradable")) == "1",
            "type": d.get("type") or "",
            "icon_url": d.get("icon_url") or "",
            "market_fee": fee,
        })

    items.sort(key=lambda x: (not x["marketable"], x["market_hash_name"], x["assetid"]))
    return {"ok": True, "steamid": steamid, "appid": int(appid), "contextid": contextid,
            "total": total or len(items), "items": items}


_orderbook_cache = {}


def _compact_pairs(arr):
    out = []
    if not isinstance(arr, list):
        return out
    for i in range(0, len(arr) - 1, 2):
        try:
            p = float(arr[i]); q = float(arr[i + 1])
            if p > 0:
                out.append([int(p), int(q)])
        except Exception:
            pass
    return out


_priceoverview_cache = {}


def price_overview(appid, name, currency=23, country="CN"):
    """调用 priceoverview（显式 currency）拿该币种最低价。Steam 这个接口容易 429，带短缓存+重试。"""
    key = "%s|%s|%s|%s" % (appid, name, currency, country)
    hit = _priceoverview_cache.get(key)
    if hit and time.time() - hit["t"] < 300:
        return hit["data"]
    url = ("https://steamcommunity.com/market/priceoverview/?country=%s&currency=%d&appid=%d&market_hash_name=%s"
           % (quote(str(country or "CN")), int(currency), int(appid), quote(name)))
    for attempt in range(2):
        try:
            st, txt = steam_fetch(url, headers=base_headers(""))
            if st == 200:
                j = json.loads(txt)
                if j.get("success") and j.get("lowest_price"):
                    _priceoverview_cache[key] = {"t": time.time(), "data": j}
                    return j
            if st == 429:
                time.sleep(2)
                continue
        except Exception:
            pass
        break
    return None


def price_overview_cny(appid, name):
    return price_overview(appid, name, 23, "CN")


def api_orderbook(body):
    appid = int(body.get("appid") or 0)
    name = str(body.get("marketHashName") or body.get("market_hash_name") or "").strip()
    cookie = str(body.get("cookie") or "").strip()
    # 钱包币种（由前端从该账号的 wallet 里带过来）：钱包是美元的就按美元算，不能再当人民币
    expected_currency = int(_num(body.get("currency"), 23)) or 23
    expected_country = str(body.get("country") or ("CN" if expected_currency == 23 else "US")).strip()
    if not appid or not name:
        raise ValueError("缺少 appid 或 market_hash_name")

    key = "%s|%s|%d|%d|%s" % (appid, name, 1 if cookie else 0, expected_currency, expected_country)
    hit = _orderbook_cache.get(key)
    if hit and time.time() - hit["t"] < 60:
        return hit["data"]

    qp = json.dumps([appid, name], ensure_ascii=False, separators=(",", ":"))
    url = ("https://steamcommunity.com/market/orderbook?q=Load&qp=" + quote(qp) +
           "&cc=CN&l=schinese&currency=23")
    referer = "https://steamcommunity.com/market/listings/%d/%s" % (appid, quote(name))
    st, text = steam_fetch(url, headers=base_headers(cookie, {
        "x-valve-request-type": "queryAction",
        "X-Requested-With": "XMLHttpRequest",
        "Accept": "application/json, text/plain, */*",
        "Referer": referer,
    }))
    if st == 429:
        raise ValueError("Steam 限流 429，请稍后重试")
    if st != 200:
        raise ValueError("orderbook HTTP %d" % st)
    try:
        j = json.loads(text)
    except Exception:
        raise ValueError("orderbook 返回非 JSON")
    cur = j
    d = None
    for _ in range(5):
        if isinstance(cur, dict) and ("amtMinSellOrder" in cur or "amtMaxBuyOrder" in cur):
            d = cur
            break
        if isinstance(cur, dict) and isinstance(cur.get("data"), dict):
            cur = cur["data"]
        else:
            break
    if not d:
        raise ValueError("orderbook 返回中没有订单簿数据")

    data = {
        "ok": True,
        "lowestSell": int(_num(d.get("amtMinSellOrder"), 0)),
        "highestBuy": int(_num(d.get("amtMaxBuyOrder"), 0)),
        "currency": int(_num(d.get("eCurrency"), 0)),
        "cBuyOrders": int(_num(d.get("cBuyOrders"), 0)),
        "cSellOrders": int(_num(d.get("cSellOrders"), 0)),
        "sellOrders": _compact_pairs(d.get("rgCompactSellOrders"))[:30],
        "buyOrders": _compact_pairs(d.get("rgCompactBuyOrders"))[:30],
    }
    # /market/orderbook 的 eCurrency 是「钱包币种」；带登录 Cookie 时就是该账号钱包的币种。
    # 只有 eCurrency 和钱包币种对不上时（未登录/出口 IP 的韩元等，eCurrency=16），才用 priceoverview
    # 按钱包币种重新取价（USD 账号：$0.03 → 3 分，不能拿人民币的 ¥0.21 当 21 分显示）。
    if data["currency"] != expected_currency:
        try:
            j2 = price_overview(appid, name, expected_currency, expected_country)
            if j2 and j2.get("lowest_price"):
                m = re.search(r"[\d.,]+", str(j2["lowest_price"]))
                if m:
                    raw = m.group(0)
                    if "," in raw and "." not in raw:
                        raw = raw.replace(",", ".")
                    else:
                        raw = raw.replace(",", "")
                    data["lowestSell"] = int(round(float(raw) * 100))
                    data["priceSource"] = "priceoverview-%s" % (CURRENCY_CODE.get(expected_currency, str(expected_currency)))
                    data["originalCurrency"] = data["currency"]
                    data["medianPrice"] = j2.get("median_price")
                    data["volume"] = j2.get("volume")
                    data["currency"] = expected_currency
                    # 该币种下的求购价不可信，先归零避免显示错误数字
                    if data["highestBuy"]:
                        data["highestBuy"] = 0
                        data["highestBuyUnavailable"] = True
        except Exception:
            pass
    _orderbook_cache[key] = {"t": time.time(), "data": data}
    return data


def api_sell(body):
    cookie = str(body.get("cookie") or "").strip()
    sid = get_cookie_value(cookie, "sessionid")
    if not cookie:
        raise ValueError("缺少 Cookie")
    if not sid:
        # sessionid 只是防 CSRF 的 cookie<->表单对齐值；Steam 登录后偶尔不下发，自己补一个即可
        sid = os.urandom(16).hex()
        cookie = cookie.rstrip("; ") + "; sessionid=" + sid
    if not body.get("assetid"):
        raise ValueError("缺少 assetid")

    form = {
        "sessionid": sid,
        "appid": str(body.get("appid")),
        "contextid": str(body.get("contextid") or "2"),
        "assetid": str(body.get("assetid")),
        "amount": str(body.get("amount") or 1),
        "price": str(body.get("price")),
    }
    referer = body.get("referer") or ("https://steamcommunity.com/profiles/%s/inventory" % (body.get("steamid") or ""))
    st, text = steam_fetch("https://steamcommunity.com/market/sellitem/", method="POST",
                           headers=base_headers(cookie, {
                               "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                               "Origin": "https://steamcommunity.com",
                               "Referer": referer,
                               "X-Requested-With": "XMLHttpRequest",
                               "Accept": "application/json, text/javascript, */*; q=0.01",
                           }), body=urlencode(form))
    try:
        data = json.loads(text)
        return {"ok": True, "status": st, "data": data}
    except Exception:
        return {"ok": True, "status": st, "data": None, "text": text[:300]}


def api_buyorder(body):
    cookie = str(body.get("cookie") or "").strip()
    sid = get_cookie_value(cookie, "sessionid")
    if not cookie or not sid:
        raise ValueError("缺少 Cookie 或 sessionid")
    if not body.get("market_hash_name"):
        raise ValueError("缺少 market_hash_name")
    form = {
        "sessionid": sid,
        "currency": str(body.get("currency") or 23),
        "appid": str(body.get("appid")),
        "market_hash_name": str(body.get("market_hash_name")),
        "price_total": str(body.get("price_total")),
        "quantity": str(body.get("quantity") or 1),
    }
    if body.get("confirmation"):
        form["confirmation"] = str(body.get("confirmation"))
    st, text = steam_fetch("https://steamcommunity.com/market/createbuyorder/", method="POST",
                           headers=base_headers(cookie, {
                               "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
                               "Origin": "https://steamcommunity.com",
                               "Referer": "https://steamcommunity.com/market/listings/%s/%s" % (
                                   body.get("appid"), quote(str(body.get("market_hash_name")))),
                               "X-Requested-With": "XMLHttpRequest",
                           }), body=urlencode(form))
    try:
        return {"ok": True, "status": st, "data": json.loads(text)}
    except Exception:
        return {"ok": True, "status": st, "data": None, "text": text[:300]}


def api_listings(body):
    cookie = str(body.get("cookie") or "").strip()
    start = int(body.get("start") or 0)
    count = int(body.get("count") or 50)
    category = str(body.get("category") or "active")
    qp = json.dumps([start, count, {"bGetAllData": True, "category": category}], separators=(",", ":"))
    url = "https://steamcommunity.com/market/actions?q=QueryMyListings&qp=" + quote(qp)
    st, text = steam_fetch(url, headers=base_headers(cookie, {"x-valve-request-type": "queryAction",
                                                             "X-Requested-With": "XMLHttpRequest"}))
    if st != 200:
        raise ValueError("QueryMyListings HTTP %d" % st)
    j = json.loads(text)
    root = j.get("data") if isinstance(j.get("data"), dict) and (
        "eResult" in j["data"] or "rgItems" in j["data"] or "rgListings" in j["data"]) else j
    items = root.get("rgItems") or root.get("rgListings") or []
    total = _num(root.get("cTotal", root.get("cTotalListings", len(items))), len(items))
    return {"ok": True, "total": int(total), "items": items,
            "eResult": root.get("eResult", j.get("eResult"))}


def api_cancel(body):
    cookie = str(body.get("cookie") or "").strip()
    if not cookie:
        raise ValueError("缺少 Cookie")
    payload = json.dumps({"m": "CancelSellListing", "mp": [str(body.get("listingid"))]})
    st, text = steam_fetch("https://steamcommunity.com/market/actions", method="POST",
                           headers=base_headers(cookie, {
                               "Content-Type": "application/json; charset=utf-8",
                               "x-valve-request-type": "mutationAction",
                               "Origin": "https://steamcommunity.com",
                               "Referer": "https://steamcommunity.com/market/",
                           }), body=payload)
    try:
        return {"ok": True, "status": st, "data": json.loads(text)}
    except Exception:
        return {"ok": True, "status": st, "data": None, "text": text[:300]}


def api_reprice(body):
    """改在售挂单的价格：POST /market/actions  m=UpdateSellListingPrice  mp=[listingid, newPrice, currencyid]。"""
    cookie = str(body.get("cookie") or "").strip()
    if not cookie:
        raise ValueError("缺少 Cookie")
    listingid = str(body.get("listingid") or "").strip()
    if not listingid:
        raise ValueError("缺少 listingid")
    price = int(_num(body.get("price"), 0))
    currency = int(_num(body.get("currency"), 0))
    if price <= 0:
        raise ValueError("新价格必须大于 0")
    if not currency:
        raise ValueError("缺少 currency（挂单的 currencyid）")
    payload = json.dumps({"m": "UpdateSellListingPrice", "mp": [listingid, price, currency]})
    st, text = steam_fetch("https://steamcommunity.com/market/actions", method="POST",
                           headers=base_headers(cookie, {
                               "Content-Type": "application/json; charset=utf-8",
                               "x-valve-request-type": "mutationAction",
                               "Origin": "https://steamcommunity.com",
                               "Referer": "https://steamcommunity.com/market/",
                               "X-Requested-With": "XMLHttpRequest",
                           }), body=payload)
    try:
        return {"ok": True, "status": st, "data": json.loads(text)}
    except Exception:
        return {"ok": True, "status": st, "data": None, "text": text[:300]}


# ---------------------------------------------------------------- 手机令牌自动确认

def _confirmation_key(identity_secret, tag, ts):
    try:
        secret = base64.b64decode(identity_secret)
    except Exception:
        raise ValueError("identity_secret 不是合法 base64（应是 maFile 里的 identity_secret）")
    data = struct.pack(">Q", int(ts)) + tag.encode("ascii")
    return base64.b64encode(hmac.new(secret, data, hashlib.sha1).digest()).decode("ascii")


def _confirmation_device_id(steamid):
    """node-steam-totp getDeviceID 同款算法（maFile 里没 device_id 时兜底用）"""
    h = hashlib.sha1(str(steamid).encode("ascii")).hexdigest()
    return "android:%s-%s-%s-%s-%s" % (h[:8], h[8:12], h[12:16], h[16:20], h[20:32])


def _mobileconf_headers(cookie):
    return base_headers(cookie, {
        "Accept": "application/json, text/plain, */*",
        "User-Agent": "Steam Mobile/10372190 CFNetwork/3860.100.1 Darwin/25.0.0",
        "X-Requested-With": "com.valvesoftware.android.steam.community",
    })


def _mobileconf_params(steamid, identity_secret, device_id, tag):
    ts = int(time.time())
    return {
        "p": device_id or _confirmation_device_id(steamid),
        "a": str(steamid),
        "k": _confirmation_key(identity_secret, tag, ts),
        "t": ts,
        "m": "react",
        "tag": tag,
    }


def api_confirm_list(body):
    cookie = str(body.get("cookie") or "").strip()
    steamid = str(body.get("steamid") or "").strip()
    sec = str(body.get("identity_secret") or "").strip()
    dev = unquote(str(body.get("device_id") or "").strip())
    if not cookie:
        raise ValueError("缺少 Cookie")
    if not re.fullmatch(r"\d{17}", steamid):
        raise ValueError("SteamID 应为 17 位数字")
    if not sec:
        raise ValueError("缺少 identity_secret")
    qs = _mobileconf_params(steamid, sec, dev, "conf")
    url = "https://steamcommunity.com/mobileconf/getlist?" + urlencode(qs)
    st, text = steam_fetch(url, headers=_mobileconf_headers(cookie))
    if st != 200:
        raise ValueError("手机确认 getlist HTTP %d" % st)
    try:
        j = json.loads(text)
    except Exception:
        raise ValueError("手机确认 getlist 返回不是 JSON: " + text[:200])
    conf = j.get("conf") if isinstance(j.get("conf"), list) else []
    return {"ok": True, "success": bool(j.get("success")), "conf": conf,
            "raw": None if j.get("success") else str(j)[:300]}


def api_confirm_auto(body):
    """读取待确认列表并全部点允许（Steam 手机令牌确认，identity_secret 本地签名）。"""
    r = api_confirm_list(body)
    confs = r.get("conf") or []
    if not confs:
        return {"ok": True, "total": 0, "accepted": 0, "errors": [],
                "success": r.get("success"), "raw": r.get("raw")}
    cookie = str(body.get("cookie") or "").strip()
    steamid = str(body.get("steamid") or "").strip()
    sec = str(body.get("identity_secret") or "").strip()
    dev = unquote(str(body.get("device_id") or "").strip())
    ts = int(time.time())
    base = {"p": dev or _confirmation_device_id(steamid), "a": str(steamid),
            "k": _confirmation_key(sec, "accept", ts), "t": ts, "m": "react",
            "tag": "accept", "op": "allow"}
    accepted = 0
    errors = []
    for c in confs:
        qs = dict(base)
        qs["cid"] = str(c.get("id") or "")
        qs["ck"] = str(c.get("nonce") or "")
        try:
            st, txt = steam_fetch("https://steamcommunity.com/mobileconf/ajaxop?" + urlencode(qs),
                                  headers=_mobileconf_headers(cookie))
            try:
                jj = json.loads(txt)
                if jj.get("success"):
                    accepted += 1
                else:
                    errors.append(str(jj)[:200])
            except Exception:
                errors.append("HTTP %s %s" % (st, txt[:120]))
        except Exception as e:
            errors.append(str(e)[:200])
    return {"ok": True, "total": len(confs), "accepted": accepted, "errors": errors[:5]}


def _reg_str(root, path, name):
    try:
        import winreg
        with winreg.OpenKey(root, path) as k:
            v, _ = winreg.QueryValueEx(k, name)
            return v
    except Exception:
        return None


def api_localsteam(_body=None):
    """读本机 Steam：注册表拿 Steam 路径 / 自动登录账号，loginusers.vdf 拿登录过的账号列表。"""
    info = {"ok": True, "steamPath": None, "activeSteamId": None, "autoLoginUser": None, "accounts": []}
    try:
        import winreg
        steam_path = _reg_str(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam", "SteamPath")
        auto_user = _reg_str(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam", "AutoLoginUser")
        active = _reg_str(winreg.HKEY_CURRENT_USER, r"Software\Valve\Steam\ActiveProcess", "ActiveUser")
        if steam_path:
            info["steamPath"] = os.path.normpath(str(steam_path))
        info["autoLoginUser"] = auto_user
        if active:
            try:
                a = int(active)
                if a > 0:
                    info["activeSteamId"] = str(76561197960265728 + a)
            except Exception:
                pass
    except Exception:
        pass

    candidates = []
    if info.get("steamPath"):
        candidates.append(os.path.join(info["steamPath"], "config", "loginusers.vdf"))
    candidates += [
        os.path.join(os.environ.get("ProgramFiles(x86)", ""), "Steam", "config", "loginusers.vdf"),
        os.path.join(os.environ.get("ProgramFiles", ""), "Steam", "config", "loginusers.vdf"),
    ]
    text = None
    for c in candidates:
        try:
            if c and os.path.isfile(c):
                text = open(c, "r", encoding="utf-8-sig", errors="ignore").read()
                break
        except Exception:
            continue

    accounts = []
    if text:
        for m in re.finditer(r'"(\d{17})"\s*\{(.*?)\}', text, re.S):
            block = m.group(2)
            def field(n):
                mm = re.search(r'"' + n + r'"\s+"([^"]*)"', block)
                return mm.group(1) if mm else ""
            accounts.append({
                "steamid": m.group(1),
                "accountName": field("AccountName"),
                "personaName": field("PersonaName"),
                "rememberPassword": field("RememberPassword"),
                "autoLogin": field("AutoLogin"),
                "timestamp": int(_num(field("timestamp"), 0)),
                "isActive": m.group(1) == info.get("activeSteamId"),
            })
    accounts.sort(key=lambda x: (not x.get("isActive"), -(x.get("timestamp") or 0)))
    # 额外加进来的号（没有 Steam loginusers 记录）：数据存在 extra_accounts.json
    try:
        ef = os.path.join(_app_dir(), "extra_accounts.json")
        if os.path.isfile(ef):
            exj = json.load(open(ef, "r", encoding="utf-8"))
            have = set(a["steamid"] for a in accounts)
            for sid2, ex in (exj or {}).items():
                if sid2 not in have:
                    accounts.append({"steamid": str(sid2), "accountName": ex.get("accountName", ""),
                                     "personaName": ex.get("personaName", ""), "rememberPassword": "",
                                     "autoLogin": "", "timestamp": 0, "isActive": False, "extra": True})
    except Exception:
        pass
    info["accounts"] = accounts
    return info


def api_extra_account(body):
    """软件内登录/粘贴 Cookie 成功后，把这个号记进 extra_accounts.json（下次下拉里能看到）。"""
    sid = str(body.get("steamid") or "").strip()
    if not re.fullmatch(r"\d{17}", sid):
        raise ValueError("SteamID 应为 17 位数字")
    ef = os.path.join(_app_dir(), "extra_accounts.json")
    ex = {}
    try:
        if os.path.isfile(ef):
            ex = json.load(open(ef, "r", encoding="utf-8")) or {}
    except Exception:
        ex = {}
    name = str(body.get("personaName") or "").strip()
    if sid not in ex or not ex.get(sid, {}).get("personaName"):
        if not name:
            try:
                st, txt = steam_fetch("https://steamcommunity.com/profiles/%s" % sid, headers=base_headers(""))
                m = re.search(r"<title>\s*Steam 社区\s*::\s*(.*?)\s*</title>", txt or "", re.S)
                if m and m.group(1).strip():
                    name = m.group(1).strip()
            except Exception:
                pass
        ex[sid] = {"accountName": str(body.get("accountName") or ""), "personaName": name or sid}
        try:
            json.dump(ex, open(ef, "w", encoding="utf-8"), ensure_ascii=False)
        except Exception:
            pass
    return {"ok": True, "steamid": sid}


def _version_tuple(s):
    return tuple(int(x) for x in re.findall(r"\d+", str(s or ""))[:4]) or (0,)


def _update_sources():
    """检查更新的地址：update_sources.json 可写 github/gitee 的 owner/repo。"""
    cfg = {}
    try:
        cfg = json.load(open(os.path.join(_app_dir(), "update_sources.json"), "r", encoding="utf-8")) or {}
    except Exception:
        pass
    srcs = []
    g = str(cfg.get("gitee") or "").strip()
    if g:
        srcs.append(("gitee", "https://gitee.com/api/v5/repos/%s/releases/latest" % g))
    gh = str(cfg.get("github") or "").strip() or "Drloudx/steam-inventory-manager"
    srcs.append(("github", "https://api.github.com/repos/%s/releases/latest" % gh))
    return srcs


def api_check_update(_body=None):
    errs = []
    for src, url in _update_sources():
        try:
            req = Request(url, headers={"User-Agent": "SteamInventoryManager/" + APP_VERSION,
                                        "Accept": "application/json"})
            with urlopen(req, timeout=8) as r:
                data = json.loads(r.read().decode("utf-8", "replace"))
            tag = str(data.get("tag_name") or data.get("name") or "").strip()
            latest = re.sub(r"^[vV]", "", tag) or tag
            assets = data.get("assets") or []
            dl = ""
            for a in assets:
                if str(a.get("name") or "").lower().endswith(".exe"):
                    dl = a.get("browser_download_url") or a.get("html_url") or ""
                    break
            if not dl and assets:
                dl = assets[0].get("browser_download_url") or ""
            return {"ok": True, "current": APP_VERSION, "latest": latest,
                    "has_update": _version_tuple(latest) > _version_tuple(APP_VERSION),
                    "name": data.get("name") or "", "notes": (data.get("body") or "")[:2000],
                    "html_url": data.get("html_url") or "", "asset_url": dl, "source": src}
        except Exception as e:
            errs.append("%s: %s" % (src, e))
    return {"ok": False, "current": APP_VERSION, "error": "检查更新失败：" + "；".join(errs)}


def _ps_single(s):
    return "'" + str(s).replace("'", "''") + "'"


def api_update_install(_body=None):
    """下载最新 exe → 起一个等自己退出后替换并重开的 PowerShell → 退出当前进程。"""
    info = api_check_update()
    if not info.get("ok"):
        return {"ok": False, "error": info.get("error") or "检查更新失败"}
    if not info.get("has_update"):
        return {"ok": False, "error": "已是最新版本 v" + APP_VERSION}
    url = info.get("asset_url") or ""
    if not url:
        return {"ok": False, "error": "新版本没有可下载的 exe 附件"}
    try:
        req = Request(url, headers={"User-Agent": "SteamInventoryManager/" + APP_VERSION})
        with urlopen(req, timeout=180) as r:
            data = r.read()
        if len(data) < 1000000:
            return {"ok": False, "error": "下载的文件不对（%d 字节）" % len(data)}
        newp = os.path.join(_app_dir(), "_update_new.exe")
        with open(newp, "wb") as f:
            f.write(data)
        exe = os.path.join(_app_dir(), "Steam批量上架工具.exe")
        old = os.path.join(_app_dir(), "_update_old.exe")
        ps = (
            "$ErrorActionPreference='SilentlyContinue'\n"
            "$exe=%s\n$new=%s\n$old=%s\n"
            "for($i=0;$i -lt 240;$i++){\n"
            "  $p=Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $exe }\n"
            "  if(-not $p){break}\n"
            "  Start-Sleep -Milliseconds 500\n"
            "}\n"
            "Start-Sleep -Milliseconds 800\n"
            "if(Test-Path -LiteralPath $old){Remove-Item -Force -LiteralPath $old}\n"
            "Move-Item -Force -LiteralPath $exe -Destination $old\n"
            "Move-Item -Force -LiteralPath $new -Destination $exe\n"
            "Start-Process -FilePath $exe -WorkingDirectory (Split-Path -Parent $exe)\n"
            "Start-Sleep -Milliseconds 1000\n"
            "Remove-Item -Force -LiteralPath $old\n"
            "Remove-Item -Force -LiteralPath $PSCommandPath\n"
        ) % (_ps_single(exe), _ps_single(newp), _ps_single(old))
        ps1 = os.path.join(tempfile.gettempdir(), "smb_update_%d.ps1" % int(time.time()))
        with open(ps1, "w", encoding="utf-8-sig") as f:
            f.write(ps)
        logf = os.path.join(tempfile.gettempdir(), "smb_update_log.txt")
        log = open(logf, "wb")
        # 只用 CREATE_NEW_PROCESS_GROUP（DETACHED_PROCESS / CREATE_NO_WINDOW 组合下 powershell 会直接退、脚本不跑）
        subprocess.Popen(["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", ps1],
                         stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                         creationflags=0x00000200)
        threading.Timer(1.0, _quit_app).start()
        return {"ok": True, "message": "更新已下载，正在替换并重启…"}
    except Exception as e:
        return {"ok": False, "error": "下载更新失败: %s" % e}


def api_games(q):
    """从 Steam 库存页的 g_rgAppContextData 里解析该账号有库存的游戏列表。"""
    steamid = str(q.get("steamid") or "").strip()
    if not re.fullmatch(r"\d{17}", steamid):
        raise ValueError("SteamID 应为 17 位数字")
    cookie = str(q.get("cookie") or "").strip()
    urls = []
    _ts = int(time.time() * 1000)
    if cookie:
        # 带登录 Cookie 时必须走 /my/inventory：别人的（匿名）页会被 Steam 判成「私密状态」返回空数组
        urls.append("https://steamcommunity.com/my/inventory/?l=schinese&_=%d" % _ts)
    urls.append("https://steamcommunity.com/profiles/%s/inventory/?l=schinese&_=%d" % (quote(steamid), _ts))
    obj = None
    last = "没能从库存页解析到 g_rgAppContextData（库存可能未公开）"
    for attempt in range(3):
        for url in urls:
            try:
                st, text = steam_fetch(url, headers=base_headers(cookie))
                if st != 200:
                    last = "Steam 库存页 HTTP %d" % st
                    continue
                m = re.search(r"g_rgAppContextData\s*=\s*", text)
                if not m:
                    last = "没能从库存页解析到 g_rgAppContextData（库存可能未公开）"
                    continue
                i = m.end()
                while i < len(text) and text[i] in " \t\r\n":
                    i += 1
                try:
                    obj, _ = json.JSONDecoder().raw_decode(text[i:])
                except Exception as e:
                    last = "g_rgAppContextData 解析失败: %s" % e
                    continue
                if isinstance(obj, list) and not obj:
                    if "当前库存中没有物品" in text:
                        # 这是空库存（不是私密）：返回空列表，别当错误
                        obj = {}
                        break
                    # 匿名访问别人的库存页时 Steam 返回 g_rgAppContextData = []（「库存当前为私密状态」）
                    last = "Steam 返回库存为私密状态（需要登录 Cookie 走 /my/inventory）"
                    obj = None
                    continue
                break
            except Exception as e:
                last = str(e)
        if obj is not None:
            break
        if attempt < 2:
            time.sleep(1)
    if obj is None:
        raise ValueError(last)
    if not isinstance(obj, dict):
        raise ValueError("g_rgAppContextData 不是对象")

    games = []
    for appid_s, info in (obj or {}).items():
        if not isinstance(info, dict):
            continue
        name = info.get("name") or ("App %s" % appid_s)
        ctxs = info.get("rgContexts")
        if isinstance(ctxs, dict) and ctxs:
            for cid, c in ctxs.items():
                cnt = _num((c or {}).get("asset_count"), 0) if isinstance(c, dict) else 0
                games.append({"appid": int(_num(appid_s, 0)), "contextid": str(cid), "name": name,
                              "asset_count": int(cnt), "context_name": (c or {}).get("name", "") if isinstance(c, dict) else ""})
        else:
            games.append({"appid": int(_num(appid_s, 0)), "contextid": str(info.get("contextid", "2")),
                          "name": name, "asset_count": int(_num(info.get("asset_count"), 0)), "context_name": ""})
    games = [g for g in games if g["appid"]]
    games.sort(key=lambda x: (-x["asset_count"], x["name"]))
    return {"ok": True, "steamid": steamid, "games": games}


# ---------------------------------------------------------------- 内置 Steam 登录
_login_sessions = {}


def _free_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    p = s.getsockname()[1]
    s.close()
    return p


def _default_chromium_browser():
    """读 Windows 默认浏览器；只有 Chrome/Edge（Chromium，CDP 可用）才返回 exe 路径。"""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER,
                            r"Software\Microsoft\Windows\Shell\Associations\UrlAssociations\http\UserChoice") as k:
            prog = winreg.QueryValueEx(k, "ProgId")[0]
        with winreg.OpenKey(winreg.HKEY_CLASSES_ROOT, str(prog) + r"\shell\open\command") as k:
            cmd = str(winreg.QueryValueEx(k, "")[0])
        cmd = os.path.expandvars(cmd).strip()
        exe = cmd.split('"')[1] if '"' in cmd else cmd.split(" ")[0]
        if os.path.isfile(exe) and ("chrome" in exe.lower() or "msedge" in exe.lower()):
            return exe
    except Exception:
        pass
    return None


class _SteamLoginSession:
    """开一个普通（非 headless）Chrome 窗口让用户自己登录 Steam；登录后 CDP 拿 Cookie。"""

    def __init__(self):
        self.lock = threading.RLock()
        self.proc = None
        self.ws = None
        self.port = 0
        self.msgid = 0
        self.started_at = time.time()
        self.done = False
        self.cookie = ""
        self.nav_done = False
        self.ud = ""
        self.steamid = ""

    def _call(self, method, params=None, timeout=30):
        self.msgid += 1
        i = self.msgid
        self.ws.send(json.dumps({"id": i, "method": method, "params": params or {}}))
        t0 = time.time()
        while time.time() - t0 < timeout:
            try:
                msg = json.loads(self.ws.recv())
            except Exception as e:
                raise TimeoutError("login CDP recv: %s" % e)
            if msg.get("id") == i:
                if "error" in msg:
                    raise RuntimeError("login CDP error: %s" % msg["error"])
                return msg.get("result", {})
        raise TimeoutError("login CDP timeout")

    def _eval(self, expr):
        r = self._call("Runtime.evaluate", {"expression": expr, "returnByValue": True})
        return r.get("result", {}).get("value")

    def start(self):
        chrome = _default_chromium_browser() or _ChromeFetcher._find_chrome()
        if not chrome:
            raise RuntimeError("找不到 Chrome / Edge")
        self.port = _free_port()
        ud = tempfile.mkdtemp(prefix="smb-login-")
        self.ud = ud
        # 预置临时 profile：把「后台继续运行」和「启动增强」先关掉（Edge 新 profile 默认是开的）
        try:
            os.makedirs(os.path.join(ud, "Default"), exist_ok=True)
            with open(os.path.join(ud, "Local State"), "w", encoding="utf-8") as f:
                json.dump({"background_mode": {"enabled": False},
                           "startup_boost": {"enabled": False, "default_last_launch": True}}, f)
        except Exception:
            pass
        url = "https://steamcommunity.com/login/home/?goto=%2Fmarket%2F"
        self.proc = subprocess.Popen(
            [chrome, "--remote-debugging-port=%d" % self.port, "--user-data-dir=" + ud,
             "--no-first-run", "--no-default-browser-check", "--disable-sync",
             "--disable-background-mode", "--disable-background-networking",
             "--disable-features=msEdgeStartupBoost,StartupBoost,msEdgeFirstRunExperience",
             "--remote-allow-origins=*",
             "--window-size=1100,850", url],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        tabs = None
        for _ in range(100):
            try:
                with urlopen("http://127.0.0.1:%d/json" % self.port, timeout=2) as r:
                    tabs = json.loads(r.read().decode("utf-8", "replace"))
                if tabs:
                    break
            except Exception:
                time.sleep(0.25)
        if not tabs:
            raise RuntimeError("登录窗口调试端口未就绪")
        page = next((t for t in tabs if t.get("type") == "page" and "steamcommunity.com" in str(t.get("url", ""))), None)
        if page is None:
            page = next((t for t in tabs if t.get("type") == "page"), tabs[0])
        # Edge 会把上次会话的标签一并恢复出来：只留登录用的那一个页面
        for t in tabs:
            if t.get("type") == "page" and t.get("id") != page.get("id"):
                try:
                    urlopen("http://127.0.0.1:%d/json/close/%s" % (self.port, t.get("id", "")), timeout=2).read()
                except Exception:
                    pass
        import websocket
        self.ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=30, suppress_origin=True)
        self._call("Page.enable")
        self._call("Runtime.enable")
        self._call("Network.enable")
        try:
            self._call("Page.bringToFront")
        except Exception:
            pass

    def _connect_ws(self):
        import websocket
        tabs = None
        for _ in range(30):
            try:
                with urlopen("http://127.0.0.1:%d/json" % self.port, timeout=2) as r:
                    tabs = json.loads(r.read().decode("utf-8", "replace"))
                if tabs:
                    break
            except Exception:
                time.sleep(0.2)
        if not tabs:
            return False
        page = next((t for t in tabs if t.get("type") == "page"), tabs[0])
        try:
            self.ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=30, suppress_origin=True)
            self._call("Page.enable")
            self._call("Runtime.enable")
            self._call("Network.enable")
            return True
        except Exception:
            return False

    def _reconnect(self):
        try:
            if self.ws:
                self.ws.close()
        except Exception:
            pass
        self.ws = None
        return self._connect_ws()

    @staticmethod
    def _cookie_from_cookies(cookies):
        secure = any(x.get("name") == "steamLoginSecure" and len(str(x.get("value", ""))) > 20 for x in cookies)
        sid = any(x.get("name") == "sessionid" and str(x.get("value", "")) for x in cookies)
        if secure and sid:
            return "; ".join("%s=%s" % (c2.get("name"), c2.get("value")) for c2 in cookies
                              if "steamcommunity.com" in str(c2.get("domain", "")))
        return ""

    @staticmethod
    def _steamid_from_cookies(cookies):
        for x in cookies:
            if x.get("name") == "steamLoginSecure":
                try:
                    v = unquote(str(x.get("value", "")))
                    part = v.split("|")[0]
                    if part.isdigit() and len(part) == 17:
                        return part
                except Exception:
                    pass
        return ""

    def poll(self):
        with self.lock:
            if self.done:
                return {"state": "loggedin", "cookie": self.cookie}
            if time.time() - self.started_at > 420:
                return {"state": "timeout", "error": "登录等待超时，请重新点「打开 Steam 登录窗口」"}
            try:
                cookies = self._call("Network.getAllCookies", {}).get("cookies", [])
                ck = self._cookie_from_cookies(cookies)
                if ck:
                    self.cookie = ck
                    self.steamid = self._steamid_from_cookies(cookies)
                    self.done = True
                    threading.Timer(2.0, self.close).start()
                    return {"state": "loggedin", "cookie": self.cookie, "steamid": self.steamid}
                # 已拿到 steamLoginSecure 但还没下发 sessionid：去社区首页晃一下让 Steam 把 sessionid 种上
                if any(x.get("name") == "steamLoginSecure" and len(str(x.get("value", ""))) > 20 for x in cookies) and not self.nav_done:
                    self.nav_done = True
                    try:
                        self._call("Page.navigate", {"url": "https://steamcommunity.com/"})
                    except Exception:
                        pass
                return {"state": "pending", "message": "请在登录窗口里完成 Steam 登录（账号密码 / 手机令牌）…"}
            except Exception as e:
                # Edge/Chrome 的调试连接偶尔会被本机重置：重连一次再继续轮询
                try:
                    if self._reconnect():
                        cookies = self._call("Network.getAllCookies", {}).get("cookies", [])
                        ck = self._cookie_from_cookies(cookies)
                        if ck:
                            self.cookie = ck
                            self.steamid = self._steamid_from_cookies(cookies)
                            self.done = True
                            threading.Timer(2.0, self.close).start()
                            return {"state": "loggedin", "cookie": self.cookie, "steamid": self.steamid}
                        return {"state": "pending", "message": "连接已重连，请继续登录…"}
                except Exception:
                    pass
                return {"state": "error", "message": "登录窗口连接断开：%s。请重新点「打开 Steam 登录窗口」。" % e}

    def close(self):
        try:
            if self.ws:
                self.ws.close()
        except Exception:
            pass
        try:
            if self.proc is not None:
                self.proc.terminate()
        except Exception:
            pass
        try:
            if self.ud:
                shutil.rmtree(self.ud, ignore_errors=True)
                self.ud = ""
        except Exception:
            pass
        self.ws = None
        self.proc = None


def start_steam_login():
    sid = "%d-%s" % (int(time.time() * 1000), os.urandom(3).hex())
    try:
        sess = _SteamLoginSession()
        sess.start()
        _login_sessions[sid] = sess
        return {"ok": True, "session": sid}
    except Exception as e:
        raise ValueError("打开 Steam 登录窗口失败: %s" % e)


def steam_login_status(sid):
    sess = _login_sessions.get(str(sid or ""))
    if not sess:
        return {"state": "notfound", "error": "登录会话已失效，请重新打开登录窗口"}
    return sess.poll()


class Handler(BaseHTTPRequestHandler):
    server_version = "SteamBulkLister/1.0"

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _serve_file(self, path):
        if path == "/":
            path = "/index.html"
        try:
            path = unquote(path)
        except Exception:
            pass
        base = os.path.normcase(os.path.normpath(PUBLIC_DIR))
        target = os.path.normpath(os.path.join(PUBLIC_DIR, path.lstrip("/\\")))
        try:
            inside = os.path.commonpath([base, os.path.normcase(target)]) == base
        except Exception:
            inside = False
        if not inside:
            return self._send_json(403, {"error": "forbidden"})
        if not os.path.isfile(target):
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b"404")
            return
        ext = os.path.splitext(target)[1].lower()
        with open(target, "rb") as f:
            data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", MIME.get(ext, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def _read_json(self):
        n = int(self.headers.get("Content-Length") or 0)
        if n < 0 or n > 2 * 1024 * 1024:
            raise ValueError("请求体过大")
        raw = self.rfile.read(n) if n else b""
        if not raw:
            return {}
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            raise ValueError("请求体不是合法 JSON")

    def _is_local_request(self):
        """只许本页面(127.0.0.1:PORT)调用：挡掉别的网站跨站 POST/quit、DNS rebinding 的 Host。"""
        try:
            h = (urlsplit("//" + (self.headers.get("Host") or "")).hostname or "").lower()
            if h not in ("127.0.0.1", "localhost", "::1"):
                return False
            if (self.headers.get("Sec-Fetch-Site") or "").lower() == "cross-site":
                return False
            o = (self.headers.get("Origin") or "").strip()
            if o and (urlsplit(o).hostname or "").lower() not in ("127.0.0.1", "localhost", "::1"):
                return False
            return True
        except Exception:
            return False

    def _dispatch(self, method):
        u = urlsplit(self.path)
        path = u.path
        try:
            if not self._is_local_request():
                return self._send_json(403, {"error": "forbidden"})
            if method == "GET" and path == "/api/health":
                return self._send_json(200, {"ok": True, "name": "steam-bulk-lister", "version": APP_VERSION,
                                              "pid": os.getpid(),
                                              "now": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())})
            if method == "GET" and path == "/api/inventory":
                q = {k: v[-1] for k, v in parse_qs(u.query).items()}
                return self._send_json(200, api_inventory(q))
            if method == "GET" and path == "/api/localsteam":
                return self._send_json(200, api_localsteam())
            if method == "GET" and path == "/api/games":
                q = {k: v[-1] for k, v in parse_qs(u.query).items()}
                return self._send_json(200, api_games(q))
            if method == "GET" and path == "/api/login/status":
                q = {k: v[-1] for k, v in parse_qs(u.query).items()}
                return self._send_json(200, steam_login_status(q.get("session", "")))
            if method == "GET":
                return self._serve_file(path)
            if method != "POST":
                return self._send_json(405, {"error": "method not allowed"})
            body = self._read_json()
            if path == "/api/wallet":
                return self._send_json(200, api_wallet(body))
            if path == "/api/orderbook":
                return self._send_json(200, api_orderbook(body))
            if path == "/api/sell":
                return self._send_json(200, api_sell(body))
            if path == "/api/buyorder":
                return self._send_json(200, api_buyorder(body))
            if path == "/api/listings":
                return self._send_json(200, api_listings(body))
            if path == "/api/cancel":
                return self._send_json(200, api_cancel(body))
            if path == "/api/reprice":
                return self._send_json(200, api_reprice(body))
            if path == "/api/confirm/list":
                return self._send_json(200, api_confirm_list(body))
            if path == "/api/confirm/auto":
                return self._send_json(200, api_confirm_auto(body))
            if path == "/api/extraaccount":
                return self._send_json(200, api_extra_account(body))
            if path == "/api/check_update":
                return self._send_json(200, api_check_update(body))
            if path == "/api/update_install":
                return self._send_json(200, api_update_install(body))
            if path == "/api/quit":
                self._send_json(200, {"ok": True})
                threading.Timer(0.4, _quit_app).start()
                return
            if path == "/api/login/start":
                return self._send_json(200, start_steam_login())
            return self._send_json(404, {"error": "unknown api: " + path})
        except Exception as e:
            return self._send_json(500, {"error": str(e)})

    def do_GET(self):
        self._dispatch("GET")

    def do_POST(self):
        self._dispatch("POST")


def _msgbox(text):
    try:
        import ctypes
        ctypes.windll.user32.MessageBoxW(0, text, "Steam 库存批量上架工具", 0x40)
    except Exception:
        print(text)


def _quit_app():
    try:
        _chrome_fetcher.shutdown()
    except Exception:
        pass
    try:
        for _sess in list(_login_sessions.values()):
            try:
                _sess.close()
            except Exception:
                pass
    except Exception:
        pass
    os._exit(0)


def _existing_instance(port):
    """端口上已经跑着本工具（/api/health 认得出）就返回 True。"""
    try:
        with urlopen("http://%s:%d/api/health" % (HOST, port), timeout=1) as r:
            return r.status == 200 and b"steam-bulk-lister" in r.read(2000)
    except Exception:
        return False


class _HttpServer(ThreadingHTTPServer):
    # HTTPServer 默认 allow_reuse_address=1；Windows 的 SO_REUSEADDR 允许第二个进程也绑到同一端口，
    # 请求会被旧进程接走（旧代码没有 Chrome 兜底 → WinError 10054）。关掉：端口被占就换端口/提示。
    allow_reuse_address = False


def _app_dir():
    if getattr(sys, "frozen", False):
        return os.path.dirname(os.path.abspath(sys.executable))
    return os.path.dirname(os.path.abspath(__file__))


def _run_gui_window(url):
    """用 pywebview（Windows 上是 WebView2）开一个原生窗口，关窗即返回 True → 调用方退出进程。"""
    try:
        import webview
    except Exception:
        return False
    try:
        storage = os.path.join(_app_dir(), "webview-data")
        try:
            os.makedirs(storage, exist_ok=True)
        except Exception:
            pass
        webview.create_window("Steam 库存管理", url, width=1200, height=900, min_size=(980, 640))
        kw = {"private_mode": False, "storage_path": storage}
        icon = os.path.join(PUBLIC_DIR, "favicon.ico")
        if os.path.isfile(icon):
            kw["icon"] = icon
        webview.start(**kw)
        return True
    except Exception as e:
        print("GUI window failed: %s" % e)
        return False


def main():
    global PORT
    if _existing_instance(PORT):
        _msgbox("Steam 库存管理 已经在运行（http://%s:%d）。\n"
                "直接看已经打开的窗口；如果找不到那个窗口，先在任务管理器结束旧的 Steam批量上架工具.exe 再双击本程序。" % (HOST, PORT))
        return
    httpd = None
    for p in range(PORT, PORT + 20):
        try:
            httpd = _HttpServer((HOST, p), Handler)
            PORT = p
            break
        except OSError:
            continue
    if httpd is None:
        _msgbox("端口被占用，无法启动（3187-3206 都试过了）")
        return

    url = "http://%s:%d" % (HOST, PORT)
    print("Steam 库存批量上架工具已启动: " + url)
    if os.environ.get("SMB_NO_OPEN"):
        # 测试/无头模式：只起 HTTP 服务
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
        return
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    if _run_gui_window(url):
        # 用户点了窗口 X → webview.start 返回 → 关掉服务/无头浏览器并退出（不留后台进程）
        try:
            httpd.shutdown()
        except Exception:
            pass
        _quit_app()
        return
    # pywebview 不可用时回退旧行为：默认浏览器打开
    threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        _msgbox("启动失败：" + str(e))
        raise

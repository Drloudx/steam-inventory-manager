#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Steam 库存管理 —— 本地服务（Python 版，用于打包成 EXE）
静态页面 / Steam API 代理 / 127.0.0.1:3187；窗口用 pywebview(WebView2)
依赖：pywebview、websocket-client（见 requirements.txt）
"""
import atexit
import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import signal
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


def _atomic_write_json(path, obj):
    d = os.path.dirname(os.path.abspath(path))
    os.makedirs(d, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", suffix=".json", dir=d)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(obj, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except Exception:
        try:
            os.remove(tmp)
        except Exception:
            pass
        raise


def _read_json_file(path, default=None):
    try:
        if os.path.isfile(path):
            with open(path, "r", encoding="utf-8") as f:
                return json.load(f)
    except Exception:
        pass
    return default


def _prune_cache(cache, max_age, max_size=500):
    now = time.time()
    dead = [k for k, v in cache.items() if now - v.get("t", 0) >= max_age]
    for k in dead:
        cache.pop(k, None)
    if len(cache) > max_size:
        items = sorted(cache.items(), key=lambda kv: kv[1].get("t", 0))
        for k, _ in items[:len(cache) - max_size]:
            cache.pop(k, None)


def _parse_steam_jwt(cookie):
    """解析 cookie 中 steamLoginSecure 的 SteamID 与过期时间（JWT exp）。"""
    out = {"steamid": "", "exp": 0, "fresh": False, "secondsLeft": 0, "hasToken": False}
    try:
        v = unquote(get_cookie_value(cookie, "steamLoginSecure"))
        if not v:
            return out
        part = v.split("|")[0].strip()
        if part.isdigit() and len(part) == 17:
            out["steamid"] = part
        tok = v.split("||", 1)[1] if "||" in v else v
        parts = tok.split(".")
        if len(parts) < 2:
            return out
        b64 = parts[1] + "=" * (-len(parts[1]) % 4)
        payload = json.loads(base64.urlsafe_b64decode(b64))
        exp = float(payload.get("exp") or 0)
        left = int(exp - time.time())
        out["hasToken"] = True
        out["exp"] = int(exp)
        out["secondsLeft"] = max(0, left)
        out["fresh"] = left > 60
    except Exception:
        pass
    return out


def _cookie_hash(cookie):
    return hashlib.sha1((cookie or "").encode("utf-8", "ignore")).hexdigest()


def _parse_price_minor(price_str):
    """解析 Steam priceoverview 返回的价格文本，兼容 1,234.56 与 1.234,56 格式，返回最小货币单位整数。"""
    m = re.search(r"[\d.,]+", str(price_str or ""))
    if not m:
        return 0
    raw = m.group(0)
    if "," in raw and "." in raw:
        if raw.rfind(",") > raw.rfind("."):
            raw = raw.replace(".", "").replace(",", ".")
        else:
            raw = raw.replace(",", "")
    elif "," in raw:
        # 逗号后恰好 1-2 位通常是小数分隔符（如欧洲格式 1,23）
        tail = raw.split(",")[-1]
        raw = raw.replace(",", ".") if len(tail) <= 2 else raw.replace(",", "")
    return int(round(float(raw) * 100))


_CREATE_NO_WINDOW = 0x08000000 if os.name == "nt" else 0
_shutting_down = threading.Event()
_cleanup_lock = threading.RLock()
_active_procs_lock = threading.RLock()
_active_procs = set()
_proc_jobs = {}  # pid -> Windows Job Object handle (KILL_ON_JOB_CLOSE)
_active_httpd = None

_HEADLESS_BROWSER_FLAGS = [
    "--headless=new", "--disable-gpu", "--no-sandbox", "--no-first-run",
    "--no-default-browser-check", "--disable-extensions",
    "--disable-component-update", "--disable-default-apps",
    "--disable-background-mode", "--disable-background-networking",
    "--disable-sync",
    "--disable-features=msEdgeStartupBoost,StartupBoost,msEdgeFirstRunExperience",
    "--remote-allow-origins=*", "--mute-audio",
]


def _create_kill_job_object():
    """创建一个带 KILL_ON_JOB_CLOSE 的 Windows Job Object（不开启 BREAKAWAY_OK）。
    挂载后的子进程及其全部后代都会归入该 Job：
    - 正常回收时直接调 TerminateJobObject，内核毫秒级原子杀整棵进程树（不依赖易卡顿的 taskkill /T）；
    - 主进程即使崩溃或被强杀，句柄关闭时内核也会自动把所有后代一并回收。
    """
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class _IO_COUNTERS(ctypes.Structure):
            _fields_ = [
                ("ReadOperationCount", ctypes.c_uint64),
                ("WriteOperationCount", ctypes.c_uint64),
                ("OtherOperationCount", ctypes.c_uint64),
                ("ReadTransferCount", ctypes.c_uint64),
                ("WriteTransferCount", ctypes.c_uint64),
                ("OtherTransferCount", ctypes.c_uint64),
            ]

        class _JOBOBJECT_BASIC_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("PerProcessUserTimeLimit", ctypes.c_int64),
                ("PerJobUserTimeLimit", ctypes.c_int64),
                ("LimitFlags", wintypes.DWORD),
                ("MinimumWorkingSetSize", ctypes.c_size_t),
                ("MaximumWorkingSetSize", ctypes.c_size_t),
                ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t),
                ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD),
            ]

        class _JOBOBJECT_EXTENDED_LIMIT_INFORMATION(ctypes.Structure):
            _fields_ = [
                ("BasicLimitInformation", _JOBOBJECT_BASIC_LIMIT_INFORMATION),
                ("IoInfo", _IO_COUNTERS),
                ("ProcessMemoryLimit", ctypes.c_size_t),
                ("JobMemoryLimit", ctypes.c_size_t),
                ("PeakProcessMemoryUsed", ctypes.c_size_t),
                ("PeakJobMemoryUsed", ctypes.c_size_t),
            ]

        k32 = ctypes.windll.kernel32
        k32.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        k32.CreateJobObjectW.restype = wintypes.HANDLE
        k32.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        k32.SetInformationJobObject.restype = wintypes.BOOL
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL

        job = k32.CreateJobObjectW(None, None)
        if not job:
            return None
        info = _JOBOBJECT_EXTENDED_LIMIT_INFORMATION()
        # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
        info.BasicLimitInformation.LimitFlags = 0x2000
        # JobObjectExtendedLimitInformation = 9
        if not k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info)):
            k32.CloseHandle(job)
            return None
        return job
    except Exception:
        return None


def _close_job_handle(job, terminate=False):
    if os.name != "nt" or not job:
        return False
    ok = False
    try:
        import ctypes
        from ctypes import wintypes
        k32 = ctypes.windll.kernel32
        if terminate:
            k32.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
            k32.TerminateJobObject.restype = wintypes.BOOL
            ok = bool(k32.TerminateJobObject(job, 1))
        k32.CloseHandle.argtypes = [wintypes.HANDLE]
        k32.CloseHandle.restype = wintypes.BOOL
        k32.CloseHandle(job)
    except Exception:
        pass
    return ok


def _assign_proc_to_new_job(proc):
    if os.name != "nt" or proc is None:
        return None
    job = _create_kill_job_object()
    if not job:
        return None
    try:
        import ctypes
        from ctypes import wintypes
        hproc = getattr(proc, "_handle", None)
        if not hproc:
            _close_job_handle(job, terminate=False)
            return None
        k32 = ctypes.windll.kernel32
        k32.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        k32.AssignProcessToJobObject.restype = wintypes.BOOL
        if k32.AssignProcessToJobObject(job, wintypes.HANDLE(int(hproc))):
            return job
    except Exception:
        pass
    _close_job_handle(job, terminate=False)
    return None


def _ensure_job_object():
    """保留兼容检测函数：验证当前环境能否创建带 KILL_ON_JOB_CLOSE 的 Job Object。"""
    job = _create_kill_job_object()
    if job:
        _close_job_handle(job, terminate=False)
        return True
    return False


def _spawn_managed(args, no_window=True, **kw):
    """启动受控子进程：登记到全局活动表并挂载独立的 Windows Job Object（原子管理整棵进程树）。"""
    if _CREATE_NO_WINDOW and no_window:
        kw["creationflags"] = kw.get("creationflags", 0) | _CREATE_NO_WINDOW
    proc = subprocess.Popen(args, **kw)
    job = _assign_proc_to_new_job(proc)
    with _active_procs_lock:
        _active_procs.add(proc)
        if job:
            _proc_jobs[proc.pid] = job
    return proc


def _untrack_proc(proc):
    if proc is None:
        return
    job = None
    with _active_procs_lock:
        _active_procs.discard(proc)
        # 仅在进程确实已退出时才释放 job 句柄，避免误杀仍在运行的孙进程
        try:
            if proc.poll() is not None:
                job = _proc_jobs.pop(proc.pid, None)
        except Exception:
            pass
    if job:
        _close_job_handle(job, terminate=True)


def _terminate_proc_tree(proc, timeout=3.0):
    """彻底结束子进程及其全部后代进程：优先使用 Windows TerminateJobObject 原子毫秒级回收。"""
    if proc is None:
        return
    with _active_procs_lock:
        _active_procs.discard(proc)
        job = _proc_jobs.pop(proc.pid, None)
    if job:
        _close_job_handle(job, terminate=True)
        try:
            proc.wait(timeout=timeout)
        except Exception:
            pass
        return
    try:
        if proc.poll() is not None:
            return
    except Exception:
        return
    if os.name == "nt":
        try:
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                creationflags=_CREATE_NO_WINDOW, timeout=5,
            )
        except Exception:
            pass
    try:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=timeout)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass
    try:
        if proc.poll() is None:
            proc.wait(timeout=1.5)
    except Exception:
        pass


def _rmtree_retry(path, attempts=6, delay=0.25):
    """进程刚退出时 Windows 文件锁释放有延迟，重试删除临时目录。"""
    if not path:
        return True
    for i in range(max(1, attempts)):
        if not os.path.exists(path):
            return True
        try:
            shutil.rmtree(path, ignore_errors=False)
            return True
        except Exception:
            if i < attempts - 1:
                time.sleep(delay)
    try:
        shutil.rmtree(path, ignore_errors=True)
    except Exception:
        pass
    return not os.path.exists(path)


def _pid_alive(pid):
    try:
        pid = int(pid)
        if pid <= 0:
            return False
    except Exception:
        return False
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes
            k32 = ctypes.windll.kernel32
            k32.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
            k32.OpenProcess.restype = wintypes.HANDLE
            k32.GetExitCodeProcess.argtypes = [wintypes.HANDLE, ctypes.POINTER(wintypes.DWORD)]
            k32.GetExitCodeProcess.restype = wintypes.BOOL
            k32.CloseHandle.argtypes = [wintypes.HANDLE]
            k32.CloseHandle.restype = wintypes.BOOL
            # PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
            h = k32.OpenProcess(0x1000, False, pid)
            if not h:
                return ctypes.GetLastError() == 5  # ERROR_ACCESS_DENIED 视作存活
            try:
                code = wintypes.DWORD()
                if k32.GetExitCodeProcess(h, ctypes.byref(code)):
                    return code.value == 259  # STILL_ACTIVE
                return True
            finally:
                k32.CloseHandle(h)
        except Exception:
            return True
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def _write_owner_marker(ud):
    try:
        os.makedirs(ud, exist_ok=True)
        with open(os.path.join(ud, ".smb-owner"), "w", encoding="utf-8") as f:
            f.write(str(os.getpid()))
    except Exception:
        pass


def _cleanup_stale_smb_temp_dirs(exclude_dirs=None):
    """启动/退出时顺带清理 %TEMP% 下无主的 smb-chrome-* 残留目录（跳过仍在运行的其他实例）。"""
    exclude = set()
    for p in (exclude_dirs or []):
        if p:
            exclude.add(os.path.normcase(os.path.abspath(p)))
    tmp_root = tempfile.gettempdir()
    now = time.time()
    try:
        names = os.listdir(tmp_root)
    except Exception:
        return 0
    removed = 0
    for name in names:
        if not name.startswith("smb-chrome-"):
            continue
        full = os.path.join(tmp_root, name)
        if os.path.normcase(os.path.abspath(full)) in exclude or not os.path.isdir(full):
            continue
        marker = os.path.join(full, ".smb-owner")
        if os.path.isfile(marker):
            try:
                with open(marker, "r", encoding="utf-8") as f:
                    owner_pid = int((f.read() or "").strip())
                if owner_pid != os.getpid() and _pid_alive(owner_pid):
                    continue
            except Exception:
                continue
        else:
            # 旧版没有标记文件：仅清理超过 10 分钟且没有被浏览器锁住的目录
            try:
                if now - os.path.getmtime(full) < 600:
                    continue
            except Exception:
                continue
        # 若 lockfile 被占用，删除会失败，直接跳过不影响运行中的浏览器
        if _rmtree_retry(full, attempts=1, delay=0):
            removed += 1
    return removed


def steam_fetch(url, method="GET", headers=None, body=None, timeout=10):
    """返回 (status, text)。失败抛异常由上层转 JSON error。"""
    global _chrome_preferred_until
    now = time.time()
    chrome_timeout = max(12, min(int(timeout * 2), 30))
    if now < _chrome_preferred_until:
        try:
            return _steam_fetch_via_chrome(url, method, headers, body, chrome_timeout)
        except Exception:
            # 无头 Chrome 的 CDP 连接断了/进程没了：重启它再试一次
            try:
                _chrome_fetcher.shutdown()
                out = _steam_fetch_via_chrome(url, method, headers, body, chrome_timeout)
                return out
            except Exception as e2:
                raise RuntimeError("无头浏览器兜底失败: %s" % e2)
    data = body.encode("utf-8") if isinstance(body, str) else body
    req = Request(url, data=data, headers=headers or {}, method=method)
    try:
        with urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode("utf-8", "replace")
    except HTTPError as e:
        # Steam 对 Python urllib 的 TLS 指纹经常直接回 429/403，而 Chrome 同源 fetch 能直接拿 200！
        # 所以 429/403/401/3xx 都先切 Chrome 再取一次；若 Chrome 仍 429 再原样返回给上层退避。
        if e.code in (429, 403, 401, 301, 302, 303, 307, 308):
            try:
                out = _steam_fetch_via_chrome(url, method, headers, body, chrome_timeout)
                if e.code in (429, 403, 401) and out[0] != 429:
                    _chrome_preferred_until = time.time() + 1800
                return out
            except Exception:
                pass
        return e.code, e.read().decode("utf-8", "replace")
    except Exception:
        # 本机 Python 直连 steamcommunity 被重置（WinError 10054）或超时时，改走 Chrome 同源 fetch（30分钟后再尝试直连）
        try:
            out = _steam_fetch_via_chrome(url, method, headers, body, chrome_timeout)
            _chrome_preferred_until = time.time() + 1800
            return out
        except Exception:
            try:
                _chrome_fetcher.shutdown()
                out = _steam_fetch_via_chrome(url, method, headers, body, chrome_timeout)
                _chrome_preferred_until = time.time() + 1800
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
        self.ud = None
        self._last_cookie_hash = None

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
            if _shutting_down.is_set():
                raise RuntimeError("程序正在退出")
            if self.ws is not None and self.proc is not None:
                try:
                    if self.proc.poll() is None:
                        return
                except Exception:
                    pass
            # 旧实例已崩溃或状态不一致：先完整回收，再拉起新实例
            if self.ws is not None or self.proc is not None or self.ud is not None:
                self.shutdown()
            chrome = self._find_chrome()
            if not chrome:
                raise RuntimeError("找不到 Chrome/Edge 可执行文件")
            with socket.socket() as s:
                s.bind(("127.0.0.1", 0))
                self.port = s.getsockname()[1]
            ud = tempfile.mkdtemp(prefix="smb-chrome-")
            self.ud = ud
            self._last_cookie_hash = None
            try:
                _prepare_profile_dir(ud)
                _write_owner_marker(ud)
                self.proc = _spawn_managed(
                    [chrome] + _HEADLESS_BROWSER_FLAGS + [
                        "--remote-debugging-port=%d" % self.port,
                        "--user-data-dir=" + ud,
                        "about:blank",
                    ],
                    no_window=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
                tabs = None
                for _ in range(100):
                    if _shutting_down.is_set():
                        raise RuntimeError("程序正在退出")
                    if self.proc.poll() is not None:
                        raise RuntimeError("无头浏览器启动后提前退出（退出码 %s）" % self.proc.returncode)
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
                for _ in range(160):
                    if _shutting_down.is_set():
                        raise RuntimeError("程序正在退出")
                    if self.proc.poll() is not None:
                        raise RuntimeError("无头浏览器初始化时提前退出")
                    try:
                        rs = self._eval("document.readyState")
                        host = self._eval("location.host")
                        if rs == "complete" and host == "steamcommunity.com":
                            break
                    except Exception:
                        pass
                    time.sleep(0.05)
            except Exception:
                # 任何一步失败都要立刻杀进程树并删临时目录，绝不遗留孤儿无头浏览器
                self.shutdown()
                raise

    def set_cookies(self, cookie):
        cookie = cookie or ""
        with self.lock:
            self._ensure()
            h = _cookie_hash(cookie)
            if h == self._last_cookie_hash:
                return
            # 页面自己会种一个匿名 sessionid（host-only）。不清掉的话会同时出现两个同名 sessionid，
            # Steam 读到前一个就会报 "Session mismatch"。所以先用用户给的 Cookie 整包替换。
            try:
                self._call("Network.clearBrowserCookies")
            except Exception:
                pass
            if not cookie:
                self._last_cookie_hash = h
                return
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
            self._last_cookie_hash = h

    def fetch(self, url, method="GET", headers=None, body=None, cookie="", timeout=30):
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
            val = self._eval(js, timeout)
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
            self._last_cookie_hash = None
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
            ws = self.ws
            proc = self.proc
            ud = self.ud
            self.ws = None
            self.proc = None
            self.ud = None
            self.port = None
            self._last_cookie_hash = None
            try:
                if ws:
                    ws.close()
            except Exception:
                pass
            _terminate_proc_tree(proc)
            if ud:
                _rmtree_retry(ud)


_chrome_fetcher = _ChromeFetcher()
_chrome_preferred_until = 0.0


def _steam_fetch_via_chrome(url, method="GET", headers=None, body=None, timeout=30):
    cookie = ""
    for k, v in (headers or {}).items():
        if k.lower() == "cookie":
            cookie = v
            break
    return _chrome_fetcher.fetch(url, method, headers, body, cookie, timeout)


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

    jwt_info = _parse_steam_jwt(cookie)
    return {"ok": True, "steamid": steamid, "wallet": wallet_to_client(wallet_raw), "walletRaw": wallet_raw,
            "token": {"exp": jwt_info["exp"], "secondsLeft": jwt_info["secondsLeft"], "fresh": jwt_info["fresh"]}}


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
        params = {"l": "schinese", "count": "1000"}
        if start_assetid:
            params["start_assetid"] = start_assetid
        url = ("https://steamcommunity.com/inventory/%s/%s/%s?%s" %
               (quote(steamid), quote(appid), quote(contextid), urlencode(params)))
        st, text = steam_fetch(url, headers=base_headers(cookie))
        if st != 200:
            # 仅在未登录/拒绝访问(401/403)时才退回网页抓 g_ActiveInventory，避免 429 时白白卡死几十秒；
            # 429 已由 steam_fetch 内部尝试过 Chrome 兜底，不再无延时重复撞接口。
            if st in (401, 403):
                try:
                    pitems = _chrome_fetcher.inventory_via_page(steamid, appid, contextid)
                    return {"ok": True, "steamid": steamid, "appid": int(appid), "contextid": contextid,
                            "total": len(pitems), "items": pitems}
                except Exception:
                    pass
            raise ValueError("库存接口 HTTP %d%s" % (st, "（库存未公开）" if st == 403 else ("（Steam 限流，请稍后再试）" if st == 429 else "")))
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
    _prune_cache(_priceoverview_cache, 300, 400)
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
                if j.get("success") and (j.get("lowest_price") or j.get("median_price")):
                    _priceoverview_cache[key] = {"t": time.time(), "data": j}
                    return j
            if st == 429 and attempt < 1:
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
    raw_cur = int(_num(body.get("currency"), 0))
    expected_currency = raw_cur if raw_cur > 0 else 23
    expected_country = str(body.get("country") or ("CN" if expected_currency == 23 else "US")).strip()
    if not appid or not name:
        raise ValueError("缺少 appid 或 market_hash_name")

    _prune_cache(_orderbook_cache, 60, 400)
    force = bool(body.get("force"))
    key = "%s|%s|%d|%d|%s" % (appid, name, 1 if cookie else 0, expected_currency, expected_country)
    if not force:
        hit = _orderbook_cache.get(key)
        if hit and time.time() - hit["t"] < 60:
            return hit["data"]

    qp = json.dumps([appid, name], ensure_ascii=False, separators=(",", ":"))
    url = ("https://steamcommunity.com/market/orderbook?q=Load&qp=" + quote(qp) +
           "&cc=%s&l=schinese&currency=%d" % (quote(expected_country), expected_currency))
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
    # 只有 eCurrency 和期望币种对不上时（未登录/出口 IP 偏差），才用 priceoverview 按期望币种重新取价。
    if raw_cur > 0 and data["currency"] != expected_currency:
        try:
            j2 = price_overview(appid, name, expected_currency, expected_country)
            if j2 and j2.get("lowest_price"):
                parsed = _parse_price_minor(j2["lowest_price"])
                if parsed > 0:
                    data["lowestSell"] = parsed
                    data["priceSource"] = "priceoverview-%s" % (CURRENCY_CODE.get(expected_currency, str(expected_currency)))
                    data["originalCurrency"] = data["currency"]
                    data["medianPrice"] = j2.get("median_price")
                    data["medianMinor"] = _parse_price_minor(j2.get("median_price")) if j2.get("median_price") else 0
                    data["volume"] = j2.get("volume")
                    data["currency"] = expected_currency
                    # 该币种下的求购价不可信，先归零避免显示错误数字
                    if data["highestBuy"]:
                        data["highestBuy"] = 0
                        data["highestBuyUnavailable"] = True
        except Exception:
            pass
    elif body.get("withOverview"):
        try:
            j2 = price_overview(appid, name, data["currency"] or expected_currency, expected_country)
            if j2:
                if j2.get("median_price"):
                    data["medianPrice"] = j2.get("median_price")
                    data["medianMinor"] = _parse_price_minor(j2.get("median_price"))
                if j2.get("volume"):
                    data["volume"] = j2.get("volume")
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
        if isinstance(data, dict) and (data.get("success") in (True, 1, "1")):
            _orderbook_cache.clear()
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
    headers = base_headers(cookie, {
        "x-valve-request-type": "queryAction",
        "X-Requested-With": "XMLHttpRequest",
        "Referer": "https://steamcommunity.com/market/",
    })
    st, text = steam_fetch(url, headers=headers)
    if st != 200:
        raise ValueError("QueryMyListings HTTP %d%s" % (st, "（Steam 限流，请稍等几秒重试）" if st == 429 else ""))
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
        data = json.loads(text)
        if data == 1 or (isinstance(data, dict) and (data.get("data") == 1 or data.get("success") is True or data.get("eResult") == 1)):
            _orderbook_cache.clear()
        return {"ok": True, "status": st, "data": data}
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
        data = json.loads(text)
        root = data.get("data") if isinstance(data, dict) and isinstance(data.get("data"), dict) else data
        if data == 1 or (isinstance(root, dict) and (root.get("eResult") in (1, "1") or root.get("success") in (True, 1))):
            _orderbook_cache.clear()
        return {"ok": True, "status": st, "data": data}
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


def _is_market_confirmation(c):
    """判断一条 Steam 手机确认是否属于社区市场挂单/改价类（避免误确认交易报价）。"""
    t = c.get("type")
    if str(t) in ("3", "12"):  # 3=CreateListing / 市场相关
        return True
    tn = str(c.get("type_name") or "").lower()
    hl = str(c.get("headline") or "").lower()
    sm = " ".join(c.get("summary") or []).lower() if isinstance(c.get("summary"), list) else str(c.get("summary") or "").lower()
    blob = tn + " " + hl + " " + sm
    if any(k in blob for k in ("market", "listing", "sell", "市场", "挂单", "上架", "出售", "改价", "价格")):
        return True
    return False


def _steam_guard_totp(shared_secret):
    """用 maFile 里的 shared_secret 本地生成 5 位 Steam Guard 动态码。"""
    try:
        key = base64.b64decode(str(shared_secret or "").strip())
    except Exception:
        raise ValueError("shared_secret 不是合法 base64")
    t = int(time.time()) // 30
    msg = struct.pack(">Q", t)
    h = hmac.new(key, msg, hashlib.sha1).digest()
    off = h[19] & 0x0F
    code_int = struct.unpack(">I", h[off:off + 4])[0] & 0x7FFFFFFF
    chars = "23456789BCDFGHJKMNPQRTVWXY"
    out = []
    for _ in range(5):
        out.append(chars[code_int % len(chars)])
        code_int //= len(chars)
    return "".join(out), 30 - (int(time.time()) % 30)


def api_totp(body):
    sec = str(body.get("shared_secret") or "").strip()
    if not sec:
        raise ValueError("缺少 shared_secret")
    code, rem = _steam_guard_totp(sec)
    return {"ok": True, "code": code, "secondsLeft": rem}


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
    if st in (401, 403):
        return {"ok": True, "success": False, "needauth": True, "conf": [],
                "raw": "登录态已过期（HTTP %d），请先续期登录态或重新登录" % st}
    if st != 200:
        raise ValueError("手机确认 getlist HTTP %d" % st)
    try:
        j = json.loads(text)
    except Exception:
        low = (text or "").lower()
        if "login" in low or "sign in" in low or "needauth" in low:
            return {"ok": True, "success": False, "needauth": True, "conf": [],
                    "raw": "登录态已过期，请先续期登录态或重新登录"}
        raise ValueError("手机确认 getlist 返回不是 JSON: " + text[:200])
    raw_conf = j.get("conf") if isinstance(j.get("conf"), list) else []
    conf = []
    for c in raw_conf:
        item = dict(c) if isinstance(c, dict) else {}
        item["is_market"] = _is_market_confirmation(item)
        conf.append(item)
    is_ok = bool(j.get("success"))
    needauth = bool(j.get("needauth"))
    raw_err = None
    if not is_ok:
        if needauth:
            raw_err = "登录态已过期（needauth），请先续期登录态或重新登录"
        else:
            raw_err = str(j)[:300]
    return {"ok": True, "success": is_ok, "needauth": needauth, "conf": conf, "raw": raw_err}


def api_confirm_auto(body):
    """读取待确认列表并点允许。默认 market_only=True，避免误确认交易报价；也支持传 conf_ids 精确确认。"""
    r = api_confirm_list(body)
    confs = r.get("conf") or []
    if not confs:
        return {"ok": True, "total": 0, "accepted": 0, "skipped": 0, "errors": [],
                "success": r.get("success"), "needauth": bool(r.get("needauth")), "raw": r.get("raw")}
    allow_ids = body.get("conf_ids")
    if isinstance(allow_ids, list):
        allow_set = set(str(x) for x in allow_ids)
        targets = [c for c in confs if str(c.get("id") or "") in allow_set]
    else:
        market_only = body.get("market_only", True)
        targets = [c for c in confs if c.get("is_market")] if market_only else list(confs)
    skipped = len(confs) - len(targets)
    if not targets:
        return {"ok": True, "total": len(confs), "accepted": 0, "skipped": skipped,
                "errors": [], "success": r.get("success"), "raw": r.get("raw")}
    cookie = str(body.get("cookie") or "").strip()
    steamid = str(body.get("steamid") or "").strip()
    sec = str(body.get("identity_secret") or "").strip()
    dev = unquote(str(body.get("device_id") or "").strip())
    dev_id = dev or _confirmation_device_id(steamid)
    accepted = 0
    errors = []
    for c in targets:
        ts = int(time.time())
        qs = {
            "p": dev_id, "a": str(steamid),
            "k": _confirmation_key(sec, "accept", ts), "t": ts, "m": "react",
            "tag": "accept", "op": "allow",
            "cid": str(c.get("id") or ""),
            "ck": str(c.get("nonce") or ""),
        }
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
    return {"ok": True, "total": len(confs), "targeted": len(targets), "accepted": accepted,
            "skipped": skipped, "errors": errors[:5]}


def _reg_str(root, path, name):
    try:
        import winreg
        with winreg.OpenKey(root, path) as k:
            v, _ = winreg.QueryValueEx(k, name)
            return v
    except Exception:
        return None


def _profile_has_login(steamid):
    """该账号的隔离 login-profile 里是否真的有 Steam 登录 cookie（不是只看目录在不在）。"""
    pdir = os.path.join(_app_dir(), "login-profile", str(steamid))
    ck = os.path.join(pdir, "Default", "Network", "Cookies")
    if not os.path.isfile(ck):
        return False
    try:
        import sqlite3
        con = sqlite3.connect("file:" + ck.replace("\\", "/") + "?mode=ro", uri=True)
        row = con.execute(
            "select 1 from cookies where (host_key like '%steamcommunity.com' and name='steamLoginSecure')"
            " or (host_key like '%login.steampowered.com' and name='steamRefresh_steam') limit 1").fetchone()
        con.close()
        return bool(row)
    except Exception:
        return os.path.isdir(os.path.join(pdir, "Default"))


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
                with open(c, "r", encoding="utf-8-sig", errors="ignore") as f:
                    text = f.read()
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
        exj = _read_json_file(ef, {})
        if isinstance(exj, dict):
            have = set(a["steamid"] for a in accounts)
            for sid2, ex in exj.items():
                if sid2 not in have and isinstance(ex, dict):
                    accounts.append({"steamid": str(sid2), "accountName": ex.get("accountName", ""),
                                     "personaName": ex.get("personaName", ""), "rememberPassword": "",
                                     "autoLogin": "", "timestamp": 0, "isActive": False, "extra": True})
    except Exception:
        pass
    # 合并账号别名/备注/隐藏状态 + 是否存在独立 login-profile
    meta = _read_json_file(os.path.join(_app_dir(), "account_meta.json"), {}) or {}
    for a in accounts:
        sid = a["steamid"]
        m = meta.get(sid) if isinstance(meta.get(sid), dict) else {}
        a["alias"] = str(m.get("alias") or "")
        a["hidden"] = bool(m.get("hidden"))
        a["hasProfile"] = _profile_has_login(sid)
    info["accounts"] = accounts
    info["meta"] = meta
    return info


def api_extra_account(body):
    """软件内登录/粘贴 Cookie 成功后，把这个号记进 extra_accounts.json（下次下拉里能看到）。"""
    sid = str(body.get("steamid") or "").strip()
    if not re.fullmatch(r"\d{17}", sid):
        raise ValueError("SteamID 应为 17 位数字")
    ef = os.path.join(_app_dir(), "extra_accounts.json")
    ex = _read_json_file(ef, {})
    if not isinstance(ex, dict):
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
            _atomic_write_json(ef, ex)
        except Exception:
            pass
    return {"ok": True, "steamid": sid}


def api_extra_account_remove(body):
    """移除 extra_accounts.json 里的手动/登录账号。"""
    sid = str(body.get("steamid") or "").strip()
    if not re.fullmatch(r"\d{17}", sid):
        raise ValueError("SteamID 应为 17 位数字")
    ef = os.path.join(_app_dir(), "extra_accounts.json")
    ex = _read_json_file(ef, {})
    if isinstance(ex, dict) and sid in ex:
        ex.pop(sid, None)
        _atomic_write_json(ef, ex)
    return {"ok": True, "steamid": sid}


def api_account_meta(body):
    """保存账号备注/别名或隐藏状态。"""
    sid = str(body.get("steamid") or "").strip()
    if not re.fullmatch(r"\d{17}", sid):
        raise ValueError("SteamID 应为 17 位数字")
    mf = os.path.join(_app_dir(), "account_meta.json")
    meta = _read_json_file(mf, {})
    if not isinstance(meta, dict):
        meta = {}
    cur = dict(meta.get(sid) or {})
    if "alias" in body:
        cur["alias"] = str(body.get("alias") or "").strip()[:40]
    if "hidden" in body:
        cur["hidden"] = bool(body.get("hidden"))
    meta[sid] = cur
    _atomic_write_json(mf, meta)
    return {"ok": True, "steamid": sid, "meta": cur}


def api_history_append(body):
    """把上架/改价/下架记录追加到 history.jsonl。"""
    rec = {
        "ts": int(time.time()),
        "steamid": str(body.get("steamid") or ""),
        "appid": str(body.get("appid") or ""),
        "action": str(body.get("action") or ""),
        "name": str(body.get("name") or ""),
        "market_hash_name": str(body.get("market_hash_name") or ""),
        "amount": int(_num(body.get("amount"), 1)),
        "buyerCents": int(_num(body.get("buyerCents"), 0)),
        "sellerCents": int(_num(body.get("sellerCents"), 0)),
        "symbol": str(body.get("symbol") or ""),
        "status": str(body.get("status") or ""),
        "detail": str(body.get("detail") or "")[:200],
    }
    hf = os.path.join(_app_dir(), "history.jsonl")
    try:
        with open(hf, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception:
        pass
    return {"ok": True}


def _dpapi_protect(plaintext):
    """使用 Windows DPAPI（当前登录用户作用域）加密字节串，返回 base64 字符串。"""
    if os.name != "nt":
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class DATA_BLOB(ctypes.Structure):
            _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

        raw = plaintext.encode("utf-8") if isinstance(plaintext, str) else bytes(plaintext)
        buf = ctypes.create_string_buffer(raw, len(raw))
        in_blob = DATA_BLOB(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
        out_blob = DATA_BLOB()
        if not ctypes.windll.crypt32.CryptProtectData(ctypes.byref(in_blob), "SteamInvMgr", None, None, None, 0, ctypes.byref(out_blob)):
            return None
        try:
            enc = ctypes.string_at(out_blob.pbData, out_blob.cbData)
            return base64.b64encode(enc).decode("ascii")
        finally:
            ctypes.windll.kernel32.LocalFree(out_blob.pbData)
    except Exception:
        return None


def _dpapi_unprotect(b64text):
    if os.name != "nt" or not b64text:
        return None
    try:
        import ctypes
        from ctypes import wintypes

        class DATA_BLOB(ctypes.Structure):
            _fields_ = [("cbData", wintypes.DWORD), ("pbData", ctypes.POINTER(ctypes.c_char))]

        raw = base64.b64decode(b64text)
        buf = ctypes.create_string_buffer(raw, len(raw))
        in_blob = DATA_BLOB(len(raw), ctypes.cast(buf, ctypes.POINTER(ctypes.c_char)))
        out_blob = DATA_BLOB()
        if not ctypes.windll.crypt32.CryptUnprotectData(ctypes.byref(in_blob), None, None, None, None, 0, ctypes.byref(out_blob)):
            return None
        try:
            return ctypes.string_at(out_blob.pbData, out_blob.cbData).decode("utf-8")
        finally:
            ctypes.windll.kernel32.LocalFree(out_blob.pbData)
    except Exception:
        return None


def api_secrets_save(body):
    """用 Windows DPAPI 加密保存手机令牌密钥到本地 secrets.dpapi（仅当前 Windows 用户可解）。"""
    data = body.get("data") if isinstance(body.get("data"), dict) else {}
    enc = _dpapi_protect(json.dumps(data, ensure_ascii=False))
    if not enc:
        return {"ok": True, "encrypted": False}
    sf = os.path.join(_app_dir(), "secrets.dpapi")
    _atomic_write_json(sf, {"v": 1, "payload": enc, "updatedAt": int(time.time())})
    return {"ok": True, "encrypted": True}


def api_secrets_load(_body=None):
    sf = os.path.join(_app_dir(), "secrets.dpapi")
    obj = _read_json_file(sf, None)
    if not isinstance(obj, dict) or not obj.get("payload"):
        return {"ok": True, "encrypted": False, "data": {}}
    dec = _dpapi_unprotect(obj.get("payload"))
    if not dec:
        return {"ok": True, "encrypted": False, "data": {}}
    try:
        return {"ok": True, "encrypted": True, "data": json.loads(dec)}
    except Exception:
        return {"ok": True, "encrypted": False, "data": {}}


def api_history_clear(_body=None):
    hf = os.path.join(_app_dir(), "history.jsonl")
    try:
        if os.path.isfile(hf):
            os.remove(hf)
    except Exception as e:
        raise ValueError("清空历史失败: %s" % e)
    return {"ok": True}


def api_history_list(q):
    hf = os.path.join(_app_dir(), "history.jsonl")
    limit = min(500, max(10, int(_num(q.get("limit"), 200))))
    rows = []
    if os.path.isfile(hf):
        try:
            with open(hf, "r", encoding="utf-8") as f:
                lines = f.readlines()[-limit:]
            for line in reversed(lines):
                line = line.strip()
                if line:
                    try:
                        rows.append(json.loads(line))
                    except Exception:
                        pass
        except Exception:
            pass
    return {"ok": True, "items": rows}


_market_history_cache = {}
_market_history_lock = threading.Lock()


def _mh_cache_path(steamid):
    return os.path.join(_app_dir(), "market_history_%s.json" % str(steamid))


def _mh_normalize(raw):
    out = []
    for it in raw:
        et = int(_num(it.get("event_type"), 0))
        if et not in (3, 4):
            continue
        d = it.get("description") or {}
        p = it.get("purchase") or {}
        if et == 3:
            typ, cents = "sale", int(_num(p.get("received_amount"), 0))
            cur = int(_num(p.get("received_currencyid"), 0))
        else:
            typ = "buy"
            cents = int(_num(p.get("paid_amount"), 0)) + int(_num(p.get("paid_fee"), 0))
            cur = int(_num(p.get("currencyid"), 0))
        lid = str((it.get("listing") or {}).get("listingid") or "")
        out.append({
            "id": lid + "|" + str(et) + "|" + str(it.get("time_event") or ""),
            "type": typ, "ts": int(_num(it.get("time_event"), 0) / 1000),
            "name": d.get("name") or d.get("market_name") or "",
            "market_hash_name": d.get("market_hash_name") or "",
            "appid": int(_num(d.get("appid"), 0)), "cents": cents, "currencyid": cur,
        })
    return out


def _mh_page(cookie, offset, count=50):
    """取一页 QueryMyHistory；429 时等几秒重试（上限 3 次）。"""
    last_err = None
    for attempt in range(4):
        qp = json.dumps([offset, count], ensure_ascii=False, separators=(",", ":"))
        url = "https://steamcommunity.com/market/actions?q=QueryMyHistory&qp=" + quote(qp)
        st, text = steam_fetch(url, headers=base_headers(cookie, {
            "x-valve-request-type": "queryAction",
            "X-Requested-With": "XMLHttpRequest",
            "Accept": "application/json, text/plain, */*",
        }))
        if st == 429:
            last_err = "Steam 限流 429，请稍后重试"
            time.sleep(5 * (attempt + 1))
            continue
        if st != 200:
            raise ValueError("QueryMyHistory HTTP %d" % st)
        try:
            j = json.loads(text)
        except Exception:
            raise ValueError("QueryMyHistory 返回非 JSON")
        root = j.get("data") if isinstance(j.get("data"), dict) else j
        return (root.get("rgItems") or []), int(_num(root.get("cTotal"), 0))
    raise ValueError(last_err or "Steam 限流 429，请稍后重试")


def _mh_load_cache(steamid):
    if steamid in _market_history_cache:
        return _market_history_cache[steamid]
    try:
        j = _read_json_file(_mh_cache_path(steamid), None)
        if isinstance(j, dict) and isinstance(j.get("items"), list):
            _market_history_cache[steamid] = j
            return j
    except Exception:
        pass
    return None


def _mh_save_cache(steamid, items, total, partial, next_offset=None):
    if next_offset is None:
        next_offset = len(items)
    obj = {"items": items, "total": int(total or len(items)), "partial": bool(partial),
           "nextOffset": int(next_offset), "fetchedAt": int(time.time())}
    _market_history_cache[steamid] = obj
    try:
        _atomic_write_json(_mh_cache_path(steamid), obj)
    except Exception:
        pass
    return obj


def api_market_history(body):
    """Steam 社区市场历史（QueryMyHistory）→ 概览用：sale 收款 / buy 支出。

    通常只做「增量」：先读缓存，点刷新只拉最新一页/几页，碰到上次看过的记录就停；
    没有缓存时先拉最新 50 条（partial=true），点「拉全部历史」才分页补齐（每页 sleep 防 429）。
    """
    steamid = str(body.get("steamid") or "").strip()
    cookie = str(body.get("cookie") or "").strip()
    if not re.fullmatch(r"\d{17}", steamid):
        raise ValueError("SteamID 应为 17 位数字")
    if not cookie:
        raise ValueError("需要 Cookie（先登录/续期）")
    want_full = bool(body.get("full"))
    force = bool(body.get("force"))
    cached = _mh_load_cache(steamid)

    # 只点开概览、没有要求刷新：有缓存直接返回
    if cached is not None and not force and not want_full:
        return dict(cached, ok=True, newCount=0)

    if want_full:
        out = list((cached or {}).get("items") or [])
        total = int((cached or {}).get("total") or 0)
        if cached and not cached.get("partial") and out:
            return dict(cached, ok=True, newCount=0)  # 已全量
        start = int((cached or {}).get("nextOffset") or len(out)) if (cached and cached.get("partial")) else 0
        start = min(start, len(out))
        off = start
        try:
            while True:
                items, total = _mh_page(cookie, off, 50)
                out.extend(_mh_normalize(items))
                off += len(items)
                _mh_save_cache(steamid, out, total or len(out), True, off)  # 每页落盘，429 后接着拉
                if not items or len(items) < 50 or (total and off >= total):
                    break
                time.sleep(0.6)  # 防 429
        except Exception:
            _mh_save_cache(steamid, out, total or len(out), True, off)
            raise
        return dict(_mh_save_cache(steamid, out, total or len(out), False, len(out)),
                    ok=True, newCount=len(out) - start)

    old = (cached or {}).get("items") or []
    if not old:
        # 第一次：只先拿最新一页，避免一次 26 页被 Steam 限流
        first, total = _mh_page(cookie, 0, 50)
        return dict(_mh_save_cache(steamid, _mh_normalize(first), total, len(first) < total), ok=True,
                    newCount=len(first))
    old_ids = set(x.get("id") for x in old)
    new = []
    total = (cached or {}).get("total") or 0
    page = 0
    while page < 30:
        raw, total = _mh_page(cookie, page * 50, 50)
        norm = _mh_normalize(raw)
        hit_old = False
        for x in norm:
            if x.get("id") in old_ids:
                hit_old = True
            else:
                new.append(x)
        if not raw or len(raw) < 50 or hit_old:
            break
        page += 1
        if page < 30:
            time.sleep(0.6)

    merged = new + old
    return dict(_mh_save_cache(steamid, merged, total or (cached or {}).get("total") or len(merged),
                               bool((cached or {}).get("partial"))),
                ok=True, newCount=len(new))


_app_name_cache = {}


def api_app_names(body):
    """把 appid 批量换成 Steam 商店游戏名（概览的「按游戏筛选」用）。"""
    ids = body.get("appids") if isinstance(body.get("appids"), list) else []
    out = {}
    for raw in ids:
        try:
            appid = int(raw)
        except Exception:
            continue
        if appid <= 0:
            continue
        if str(appid) in _app_name_cache:
            out[str(appid)] = _app_name_cache[str(appid)]
            continue
        name = ""
        try:
            # 商店 appdetails 不走 steamcommunity 的 Chrome 兜底（跨域会被 CORS 挡）；直接 URL 可用
            req = Request("https://store.steampowered.com/api/appdetails?appids=%d&l=schinese&cc=CN" % appid,
                          headers={"User-Agent": UA, "Accept-Language": "zh-CN,zh;q=0.9"})
            with urlopen(req, timeout=12) as r:
                j = json.loads(r.read().decode("utf-8", "replace"))
            name = ((j.get(str(appid)) or {}).get("data") or {}).get("name") or ""
        except Exception:
            try:
                st, text = steam_fetch("https://store.steampowered.com/api/appdetails?appids=%d&l=schinese&cc=CN" % appid)
                name = ((json.loads(text).get(str(appid)) or {}).get("data") or {}).get("name") or ""
            except Exception:
                pass
        if not name:
            name = "AppID %d" % appid
        _app_name_cache[str(appid)] = name
        out[str(appid)] = name
    return {"ok": True, "names": out}


def api_open_url(body):
    """安全地用默认浏览器打开 Steam 社区市场页面。"""
    url = str(body.get("url") or "").strip()
    u = urlsplit(url)
    if u.scheme != "https" or u.netloc.lower() not in ("steamcommunity.com", "store.steampowered.com"):
        raise ValueError("只允许打开 steamcommunity.com 链接")
    webbrowser.open(url)
    return {"ok": True}


def api_notify(body):
    """发送 Windows 右下角系统通知（优先 WinForms 托盘气泡，兼容未注册 EXE，失败静默不阻断）。"""
    if os.name != "nt" or _shutting_down.is_set():
        return {"ok": True, "sent": False}
    title = re.sub(r"[\r\n]+", " ", str(body.get("title") or "Steam 库存管理"))[:80].replace("'", "''")
    msg = re.sub(r"[\r\n]+", " ", str(body.get("message") or ""))[:240].replace("'", "''")
    if not msg:
        return {"ok": True, "sent": False}
    ps_script = (
        "$ErrorActionPreference='SilentlyContinue';"
        "Add-Type -AssemblyName System.Windows.Forms;"
        "Add-Type -AssemblyName System.Drawing;"
        "$n=New-Object System.Windows.Forms.NotifyIcon;"
        "$n.Icon=[System.Drawing.SystemIcons]::Information;"
        "$n.BalloonTipIcon='Warning';"
        "$n.BalloonTipTitle='%s';"
        "$n.BalloonTipText='%s';"
        "$n.Visible=$true;"
        "$n.ShowBalloonTip(7000);"
        "Start-Sleep -Seconds 8;"
        "$n.Dispose();"
        % (title, msg)
    )
    def _send():
        proc = None
        try:
            proc = _spawn_managed(
                ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", ps_script],
                no_window=True,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            proc.wait(timeout=20)
        except Exception:
            if proc is not None:
                _terminate_proc_tree(proc)
        finally:
            if proc is not None:
                _untrack_proc(proc)
    threading.Thread(target=_send, daemon=True).start()
    return {"ok": True, "sent": True}


def api_token_check(body):
    """批量检查多个账号 Cookie 的 JWT 过期状态（纯本地解析，秒出）。"""
    cookies = body.get("cookies") if isinstance(body.get("cookies"), dict) else {}
    res = {}
    for sid, ck in cookies.items():
        if not ck:
            res[str(sid)] = {"status": "missing", "secondsLeft": 0, "exp": 0}
            continue
        info = _parse_steam_jwt(str(ck))
        if not info["hasToken"]:
            res[str(sid)] = {"status": "unknown", "secondsLeft": 0, "exp": 0}
        elif info["secondsLeft"] <= 60:
            res[str(sid)] = {"status": "expired", "secondsLeft": 0, "exp": info["exp"]}
        elif info["secondsLeft"] < 7200:
            res[str(sid)] = {"status": "expiring", "secondsLeft": info["secondsLeft"], "exp": info["exp"]}
        else:
            res[str(sid)] = {"status": "valid", "secondsLeft": info["secondsLeft"], "exp": info["exp"]}
    return {"ok": True, "statuses": res}


_games_cache = {}


def api_games(q):
    """从 Steam 库存页的 g_rgAppContextData 里解析该账号有库存的游戏列表。"""
    steamid = str(q.get("steamid") or "").strip()
    if not re.fullmatch(r"\d{17}", steamid):
        raise ValueError("SteamID 应为 17 位数字")
    cookie = str(q.get("cookie") or "").strip()
    force = bool(q.get("force"))
    ck_key = "%s|%s" % (steamid, _cookie_hash(cookie)[:12])
    if not force:
        hit = _games_cache.get(ck_key)
        if hit and time.time() - hit["t"] < 90:
            return hit["data"]

    urls = []
    _ts = int(time.time() * 1000)
    # 优先直连 /profiles/{steamid}/inventory/（少一次 302 跳转），失败或空再试 /my/inventory/
    urls.append("https://steamcommunity.com/profiles/%s/inventory/?l=schinese&_=%d" % (quote(steamid), _ts))
    if cookie:
        urls.append("https://steamcommunity.com/my/inventory/?l=schinese&_=%d" % _ts)
    obj = None
    last = "没能从库存页解析到 g_rgAppContextData（库存可能未公开）"
    for attempt in range(2):
        for url in urls:
            try:
                st, text = steam_fetch(url, headers=base_headers(cookie), timeout=6)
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
                    # 匿名或未命中 /my 时可能返回空数组：继续尝试下一个 URL
                    last = "Steam 返回库存为私密状态（需要登录 Cookie 走 /my/inventory）"
                    obj = None
                    continue
                break
            except Exception as e:
                last = str(e)
        if obj is not None:
            break
        if attempt < 1:
            time.sleep(0.5)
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
    out = {"ok": True, "steamid": steamid, "games": games}
    _prune_cache(_games_cache, 90, 50)
    _games_cache[ck_key] = {"t": time.time(), "data": out}
    return out


# ---------------------------------------------------------------- 内置 Steam 登录
_login_sessions = {}
_login_refresh_lock = threading.Lock()


def _free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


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


def _profile_dir_for(steamid=""):
    root = os.path.join(_app_dir(), "login-profile")
    sid = str(steamid or "").strip()
    if re.fullmatch(r"\d{17}", sid):
        return os.path.join(root, sid)
    return os.path.join(root, "_new")


def _copy_profile_dir(src, dst):
    """将登录成功的临时浏览器 profile 复制为按账号隔离的 profile（忽略锁文件）。"""
    try:
        if not src or not dst or os.path.normcase(os.path.abspath(src)) == os.path.normcase(os.path.abspath(dst)):
            return False
        if not os.path.isdir(src):
            return False
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.isdir(dst):
            shutil.rmtree(dst, ignore_errors=True)
        def _ignore(_d, names):
            bad = {"lockfile", "Lockfile", "SingletonLock", "SingletonCookie", "SingletonSocket"}
            return [n for n in names if n in bad or n.endswith(".tmp")]
        shutil.copytree(src, dst, ignore=_ignore, dirs_exist_ok=True)
        return True
    except Exception:
        return False


def _prepare_profile_dir(ud):
    try:
        os.makedirs(os.path.join(ud, "Default"), exist_ok=True)
        ls_path = os.path.join(ud, "Local State")
        if not os.path.exists(ls_path):
            with open(ls_path, "w", encoding="utf-8") as f:
                json.dump({"background_mode": {"enabled": False},
                           "startup_boost": {"enabled": False, "default_last_launch": True}}, f)
    except Exception:
        pass


class _SteamLoginSession:
    """开一个普通（非 headless）Chrome 窗口让用户自己登录 Steam；登录后 CDP 拿 Cookie。"""

    def __init__(self, target_steamid=""):
        self.lock = threading.RLock()
        self.proc = None
        self.ws = None
        self.port = 0
        self.msgid = 0
        self.started_at = time.time()
        self.done = False
        self.cookie = ""
        self.nav_done = False
        self.refresh_tried = False
        self.remember_checked = False
        self.ud = ""
        self.steamid = ""
        self.target_steamid = str(target_steamid or "").strip() if re.fullmatch(r"\d{17}", str(target_steamid or "").strip()) else ""
        self.used_new_profile = not bool(self.target_steamid)
        self._archive_timer = None
        self.copy_error = ""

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
        with self.lock:
            if _shutting_down.is_set():
                raise RuntimeError("程序正在退出")
            chrome = _default_chromium_browser() or _ChromeFetcher._find_chrome()
            if not chrome:
                raise RuntimeError("找不到 Chrome / Edge")
            self.port = _free_port()
            # 按账号隔离登录 profile：避免多账号互相顶掉 steamRefresh_steam（长期刷新凭证）
            ud = _profile_dir_for(self.target_steamid)
            if not self.target_steamid:
                # 新增/未知目标账号时先用干净的 _new 目录，登录成功后按 SteamID 归档
                try:
                    if os.path.isdir(ud):
                        _rmtree_retry(ud, attempts=3, delay=0.2)
                except Exception:
                    pass
            elif not os.path.isdir(ud):
                legacy = os.path.join(_app_dir(), "login-profile")
                # 若旧版根目录有 Default 且尚未迁移，不破坏旧目录，新建独立目录
                if os.path.isdir(os.path.join(legacy, "Default")):
                    pass
            self.ud = ud
            _prepare_profile_dir(ud)
            url = "https://steamcommunity.com/login/home/?goto=%2Fmarket%2F"
            try:
                self.proc = _spawn_managed(
                    [chrome, "--remote-debugging-port=%d" % self.port, "--user-data-dir=" + ud,
                     "--no-first-run", "--no-default-browser-check", "--disable-sync",
                     "--disable-background-mode", "--disable-background-networking",
                     "--disable-features=msEdgeStartupBoost,StartupBoost,msEdgeFirstRunExperience",
                     "--remote-allow-origins=*",
                     "--window-size=1100,850", url],
                    no_window=False,
                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                tabs = None
                for _ in range(100):
                    if _shutting_down.is_set():
                        raise RuntimeError("程序正在退出")
                    if self.proc.poll() is not None:
                        raise RuntimeError("登录窗口提前退出（退出码 %s）" % self.proc.returncode)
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
                            with urlopen("http://127.0.0.1:%d/json/close/%s" % (self.port, t.get("id", "")), timeout=2) as r2:
                                r2.read()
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
            except Exception:
                self.close()
                raise

    def _connect_ws(self):
        import websocket
        tabs = None
        for _ in range(30):
            if _shutting_down.is_set():
                return False
            if self.proc is not None and self.proc.poll() is not None:
                return False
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
        ws = None
        old_ws = self.ws
        try:
            ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=30, suppress_origin=True)
            self.ws = ws
            self._call("Page.enable")
            self._call("Runtime.enable")
            self._call("Network.enable")
            return True
        except Exception:
            self.ws = old_ws
            if ws is not None:
                try:
                    ws.close()
                except Exception:
                    pass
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
        secure = any(x.get("name") == "steamLoginSecure" and len(str(x.get("value", ""))) > 20 for x in cookies) \
                 and _SteamLoginSession._steam_token_fresh(cookies)
        sid = any(x.get("name") == "sessionid" and str(x.get("value", "")) for x in cookies)
        if secure and sid:
            return "; ".join("%s=%s" % (c2.get("name"), c2.get("value")) for c2 in cookies
                              if "steamcommunity.com" in str(c2.get("domain", "")))
        return ""

    @staticmethod
    def _steam_token_fresh(cookies):
        """steamLoginSecure 的 JWT 里 exp 是 24h；过期了的不算登录成功（等 Steam 用 refresh cookie 续期）。"""
        for x in cookies:
            if x.get("name") == "steamLoginSecure":
                try:
                    v = unquote(str(x.get("value", "")))
                    tok = v.split("||", 1)[1] if "||" in v else v
                    b64 = tok.split(".")[1]
                    b64 += "=" * (-len(b64) % 4)
                    payload = json.loads(base64.urlsafe_b64decode(b64))
                    exp = float(payload.get("exp") or 0)
                    if exp > time.time() + 60:
                        return True
                except Exception:
                    pass
        return False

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

    def _finish_login(self, ck, cookies):
        self.cookie = ck
        self.steamid = self._steamid_from_cookies(cookies)
        self.done = True
        def _cleanup_and_archive():
            with self.lock:
                self._archive_timer = None
            if _shutting_down.is_set():
                self.close()
                return
            self.close()
            if re.fullmatch(r"\d{17}", self.steamid or ""):
                dst = _profile_dir_for(self.steamid)
                # 新增空白目录登录、或用户在 A 号窗口里实际登了 B 号时，归档到实际 SteamID 目录，避免串号
                if self.used_new_profile or (self.target_steamid and self.target_steamid != self.steamid):
                    time.sleep(0.6)
                    if not _shutting_down.is_set():
                        if not _copy_profile_dir(self.ud, dst):
                            self.copy_error = "登录成功但 profile 归档失败，长期登录态可能没保存"
        t = threading.Timer(1.2, _cleanup_and_archive)
        t.daemon = True
        with self.lock:
            self._archive_timer = t
        t.start()
        return {"state": "loggedin", "cookie": self.cookie, "steamid": self.steamid}

    def poll(self):
        with self.lock:
            if self.done:
                return {"state": "loggedin", "cookie": self.cookie, "steamid": self.steamid,
                        "profileCopyError": self.copy_error or None}
            if time.time() - self.started_at > 420:
                self.close()
                return {"state": "timeout", "error": "登录等待超时，请重新点「打开 Steam 登录窗口」"}
            try:
                cookies = self._call("Network.getAllCookies", {}).get("cookies", [])
                ck = self._cookie_from_cookies(cookies)
                if ck:
                    return self._finish_login(ck, cookies)
                # DOM 加载完后再尝试自动勾选「记住我」，避免刚启动时节点还不存在
                if not self.remember_checked:
                    try:
                        chk = self._eval(
                            "(()=>{if(document.readyState!=='complete')return 'wait';"
                            "var c=document.getElementById('remember_login')||document.querySelector('input[name=remember_login]');"
                            "if(c){if(!c.checked)c.click();return 'ok';}"
                            "return 'none';})()"
                        )
                        if chk in ("ok", "none"):
                            self.remember_checked = True
                    except Exception:
                        pass
                secure_present = any(x.get("name") == "steamLoginSecure" and len(str(x.get("value", ""))) > 20 for x in cookies)
                refresh_present = any(x.get("name") == "steamRefresh_steam" and len(str(x.get("value", ""))) > 10 for x in cookies)
                if (secure_present or refresh_present) and not self.nav_done:
                    self.nav_done = True
                    try:
                        if not self._steam_token_fresh(cookies) and refresh_present:
                            # 已过期但有长期 refresh cookie → 自动跳刷新登录接口
                            self.refresh_tried = True
                            self._call("Page.navigate", {"url": "https://login.steampowered.com/jwt/refresh?redir=https%3A%2F%2Fsteamcommunity.com%2Fmarket%2F"})
                        elif secure_present and self._steam_token_fresh(cookies):
                            # 已拿到新鲜 steamLoginSecure 但还没下发 sessionid：去社区首页补种
                            self._call("Page.navigate", {"url": "https://steamcommunity.com/"})
                    except Exception:
                        pass
                if self.refresh_tried:
                    return {"state": "pending", "message": "正在尝试自动续期；如无反应请在窗口里手动登录…"}
                return {"state": "pending", "message": "请在登录窗口里完成 Steam 登录（账号密码 / 手机令牌）…"}
            except Exception as e:
                # Edge/Chrome 的调试连接偶尔会被本机重置：重连一次再继续轮询
                try:
                    if self._reconnect():
                        cookies = self._call("Network.getAllCookies", {}).get("cookies", [])
                        ck = self._cookie_from_cookies(cookies)
                        if ck:
                            return self._finish_login(ck, cookies)
                        return {"state": "pending", "message": "连接已重连，请继续登录…"}
                except Exception:
                    pass
                self.close()
                return {"state": "error", "message": "登录窗口连接断开：%s。请重新点「打开 Steam 登录窗口」。" % e}

    def close(self):
        with self.lock:
            t = self._archive_timer
            self._archive_timer = None
            if t is not None and threading.current_thread() is not t:
                try:
                    t.cancel()
                except Exception:
                    pass
            ws = self.ws
            proc = self.proc
            self.ws = None
            self.proc = None
            try:
                if ws:
                    ws.close()
            except Exception:
                pass
            _terminate_proc_tree(proc)


def _close_all_login_sessions():
    for k in list(_login_sessions.keys()):
        sess = _login_sessions.pop(k, None)
        if sess:
            try:
                sess.close()
            except Exception:
                pass


def start_steam_login(body=None):
    # 先关闭旧的登录窗口，避免两个 Chrome 争用同一个 login-profile 目录导致锁冲突
    _close_all_login_sessions()
    body = body or {}
    target_sid = str(body.get("steamid") or "").strip()
    sid = "%d-%s" % (int(time.time() * 1000), os.urandom(3).hex())
    try:
        sess = _SteamLoginSession(target_steamid=target_sid)
        sess.start()
        _login_sessions[sid] = sess
        return {"ok": True, "session": sid, "profileIsolated": bool(sess.target_steamid)}
    except Exception as e:
        raise ValueError("打开 Steam 登录窗口失败: %s" % e)


def cancel_steam_login(body=None):
    sid = str((body or {}).get("session") or "").strip()
    if sid:
        sess = _login_sessions.pop(sid, None)
        if sess:
            sess.close()
    else:
        _close_all_login_sessions()
    return {"ok": True}


def steam_login_status(sid):
    sess = _login_sessions.get(str(sid or ""))
    if not sess:
        return {"state": "notfound", "error": "登录会话已失效，请重新打开登录窗口"}
    return sess.poll()


def _api_login_refresh(body):
    """用该账号隔离的 login-profile（无头浏览器）尝试静默续期 steamLoginSecure。"""
    steamid = str((body or {}).get("steamid") or "").strip()
    if not re.fullmatch(r"\d{17}", steamid):
        raise ValueError("SteamID 应为 17 位数字")
    # 检查是否有可见登录窗口正在占用同一目录，避免 Profile 锁冲突
    target_ud = os.path.normcase(os.path.abspath(_profile_dir_for(steamid)))
    for sess in list(_login_sessions.values()):
        try:
            if sess and sess.proc is not None and sess.proc.poll() is None:
                if os.path.normcase(os.path.abspath(sess.ud or "")) == target_ud:
                    return {"ok": True, "refreshed": False, "reason": "busy", "message": "该账号的登录窗口正在打开中，请先完成或取消登录"}
        except Exception:
            pass
    cands = [_profile_dir_for(steamid)]
    legacy = os.path.join(_app_dir(), "login-profile")
    if os.path.isdir(os.path.join(legacy, "Default")):
        cands.append(legacy)
    ud = next((p for p in cands if os.path.isdir(os.path.join(p, "Default"))), "")
    from_legacy = (ud == legacy)
    if not ud:
        return {"ok": True, "refreshed": False, "reason": "no_profile", "message": "该账号还没有保存的浏览器登录态，请先打开一次登录窗口"}
    chrome = _default_chromium_browser() or _ChromeFetcher._find_chrome()
    if not chrome:
        return {"ok": True, "refreshed": False, "reason": "no_chrome", "message": "找不到 Chrome / Edge"}
    port = _free_port()
    proc = None
    ws = None
    refreshed_ok = False
    try:
        proc = _spawn_managed(
            [chrome] + _HEADLESS_BROWSER_FLAGS + [
                "--remote-debugging-port=%d" % port,
                "--user-data-dir=" + ud,
                "https://login.steampowered.com/jwt/refresh?redir=https%3A%2F%2Fsteamcommunity.com%2Fmarket%2F",
            ],
            no_window=True,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        tabs = None
        for _ in range(50):
            if _shutting_down.is_set():
                return {"ok": True, "refreshed": False, "reason": "shutdown", "message": "程序正在退出"}
            if proc.poll() is not None:
                return {"ok": True, "refreshed": False, "reason": "exited", "message": "无头浏览器提前退出"}
            try:
                with urlopen("http://127.0.0.1:%d/json" % port, timeout=2) as r:
                    tabs = json.loads(r.read().decode("utf-8", "replace"))
                if tabs:
                    break
            except Exception:
                time.sleep(0.2)
        if not tabs:
            return {"ok": True, "refreshed": False, "reason": "debug_port", "message": "无头浏览器调试端口未就绪"}
        page = next((t for t in tabs if t.get("type") == "page"), tabs[0])
        import websocket
        ws = websocket.create_connection(page["webSocketDebuggerUrl"], timeout=15, suppress_origin=True)
        msgid = [0]
        def _c(method, params=None, timeout=15):
            msgid[0] += 1
            i = msgid[0]
            ws.send(json.dumps({"id": i, "method": method, "params": params or {}}))
            t0 = time.time()
            while time.time() - t0 < timeout:
                if _shutting_down.is_set():
                    raise RuntimeError("程序正在退出")
                msg = json.loads(ws.recv())
                if msg.get("id") == i:
                    return msg.get("result", {})
            raise TimeoutError("refresh CDP timeout")
        _c("Network.enable")
        _c("Page.enable")
        t_start = time.time()
        nav_home = False
        while time.time() - t_start < 18:
            if _shutting_down.is_set() or proc.poll() is not None:
                return {"ok": True, "refreshed": False, "reason": "exited", "message": "续期被中断"}
            cookies = _c("Network.getAllCookies").get("cookies", [])
            got_sid = _SteamLoginSession._steamid_from_cookies(cookies)
            fresh = _SteamLoginSession._steam_token_fresh(cookies)
            ck = _SteamLoginSession._cookie_from_cookies(cookies)
            if ck and got_sid == steamid:
                info = _parse_steam_jwt(ck)
                refreshed_ok = True
                return {"ok": True, "refreshed": True, "steamid": got_sid, "cookie": ck,
                        "exp": info["exp"], "secondsLeft": info["secondsLeft"]}
            if fresh and got_sid == steamid and not nav_home:
                nav_home = True
                try:
                    _c("Page.navigate", {"url": "https://steamcommunity.com/"})
                except Exception:
                    pass
            time.sleep(0.8)
        return {"ok": True, "refreshed": False, "reason": "expired",
                "message": "自动续期未拿到该账号的新凭证（可能刷新令牌已失效或 profile 属于其他号）"}
    except Exception as e:
        return {"ok": True, "refreshed": False, "reason": "error", "message": "自动续期失败: %s" % e}
    finally:
        try:
            if ws:
                ws.close()
        except Exception:
            pass
        _terminate_proc_tree(proc)
        if refreshed_ok and from_legacy and not _shutting_down.is_set():
            try:
                _copy_profile_dir(legacy, _profile_dir_for(steamid))
            except Exception:
                pass


def api_login_refresh(body):
    # 同一时间只让一个（自动续期 / 手动按钮）用 login-profile，否则两个无头浏览器争同一目录会互相顶掉
    with _login_refresh_lock:
        return _api_login_refresh(body)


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
                return self._send_json(200, {"ok": True, "name": "steam-bulk-lister", "version": "1.0.0",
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
            if method == "GET" and path == "/api/history":
                q = {k: v[-1] for k, v in parse_qs(u.query).items()}
                return self._send_json(200, api_history_list(q))
            if method == "GET":
                return self._serve_file(path)
            if method != "POST":
                return self._send_json(405, {"error": "method not allowed"})
            body = self._read_json()
            if path == "/api/inventory":
                return self._send_json(200, api_inventory(body))
            if path == "/api/games":
                return self._send_json(200, api_games(body))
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
            if path == "/api/totp":
                return self._send_json(200, api_totp(body))
            if path == "/api/token/check":
                return self._send_json(200, api_token_check(body))
            if path == "/api/extraaccount":
                return self._send_json(200, api_extra_account(body))
            if path == "/api/extraaccount/remove":
                return self._send_json(200, api_extra_account_remove(body))
            if path == "/api/account/meta":
                return self._send_json(200, api_account_meta(body))
            if path == "/api/history/append":
                return self._send_json(200, api_history_append(body))
            if path == "/api/history/clear":
                return self._send_json(200, api_history_clear(body))
            if path == "/api/market-history":
                with _market_history_lock:
                    return self._send_json(200, api_market_history(body))
            if path == "/api/app-names":
                return self._send_json(200, api_app_names(body))
            if path == "/api/secrets/save":
                return self._send_json(200, api_secrets_save(body))
            if path == "/api/secrets/load":
                return self._send_json(200, api_secrets_load(body))
            if path == "/api/open_url":
                return self._send_json(200, api_open_url(body))
            if path == "/api/notify":
                return self._send_json(200, api_notify(body))
            if path == "/api/quit":
                self._send_json(200, {"ok": True})
                threading.Timer(0.4, _quit_app).start()
                return
            if path == "/api/login/start":
                return self._send_json(200, start_steam_login(body))
            if path == "/api/login/cancel":
                return self._send_json(200, cancel_steam_login(body))
            if path == "/api/login/refresh":
                return self._send_json(200, api_login_refresh(body))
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


def _cleanup_all_resources():
    """退出时统一全回收：登录会话、无头兜底浏览器、所有受控子进程（续期/通知等）和残留临时目录。"""
    with _cleanup_lock:
        _shutting_down.set()
        try:
            _close_all_login_sessions()
        except Exception:
            pass
        try:
            _chrome_fetcher.shutdown()
        except Exception:
            pass
        with _active_procs_lock:
            leftovers = list(_active_procs)
        for p in leftovers:
            try:
                _terminate_proc_tree(p)
            except Exception:
                pass
        with _active_procs_lock:
            leftover_jobs = list(_proc_jobs.values())
            _proc_jobs.clear()
        for j in leftover_jobs:
            _close_job_handle(j, terminate=True)
        try:
            _cleanup_stale_smb_temp_dirs()
        except Exception:
            pass


def _shutdown_httpd():
    global _active_httpd
    httpd = _active_httpd
    _active_httpd = None
    if httpd is not None:
        try:
            httpd.shutdown()
        except Exception:
            pass
        try:
            httpd.server_close()
        except Exception:
            pass


def _quit_app():
    _shutdown_httpd()
    _cleanup_all_resources()
    os._exit(0)


def _install_exit_hooks():
    atexit.register(_cleanup_all_resources)
    def _on_signal(_signum, _frame):
        _cleanup_all_resources()
        _shutdown_httpd()
        os._exit(0)
    for name in ("SIGINT", "SIGTERM", "SIGBREAK"):
        sig = getattr(signal, name, None)
        if sig is not None:
            try:
                signal.signal(sig, _on_signal)
            except Exception:
                pass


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
    global PORT, _active_httpd
    _ensure_job_object()
    _install_exit_hooks()
    threading.Thread(target=_cleanup_stale_smb_temp_dirs, daemon=True).start()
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
    _active_httpd = httpd

    url = "http://%s:%d" % (HOST, PORT)
    print("Steam 库存批量上架工具已启动: " + url)
    if os.environ.get("SMB_NO_OPEN"):
        # 测试/无头模式：只起 HTTP 服务
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            _cleanup_all_resources()
            _shutdown_httpd()
        return
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    if _run_gui_window(url):
        # 用户点了窗口 X → webview.start 返回 → 关掉服务/无头浏览器并退出（不留后台进程）
        _quit_app()
        return
    # pywebview 不可用时回退旧行为：默认浏览器打开
    threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        _cleanup_all_resources()
        _shutdown_httpd()


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        _msgbox("启动失败：" + str(e))
        raise

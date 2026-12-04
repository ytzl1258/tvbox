# -*- coding: utf-8 -*-
"""
极客影视 —— TVBox 蜘蛛（Python · 直连版）
包装 MacCMS 资源站 API：https://jkunzyapi.com/api.php/provide/vod/

【核心修复】搜索强制携带 ac=detail 参数：
  该 API 在裸 ?wd= 请求时不返回 vod_pic 封面字段（导致搜索结果灰图），
  ?ac=detail&wd= 才返回完整字段。本蜘蛛统一走 ac=detail，封面正常显示。
封面图床无防盗链（实测无 Referer 也可 200 加载），vod_pic 直接透传直连。
所有网络请求强制直连，不经过任何网络代理（requests trust_env=False /
urllib ProxyHandler({})，忽略系统与环境代理）。
仅依赖标准库（requests 可选）。
"""

from __future__ import annotations

import json
import re
import sys
import urllib.error
import urllib.parse
import urllib.request

try:
    import requests as _requests
except Exception:
    _requests = None

# ================= 强制直连网络层（不走任何代理） =================
def _build_direct_session():
    if _requests is None:
        return None
    s = _requests.Session()
    s.trust_env = False          # 忽略 HTTP_PROXY/HTTPS_PROXY/ALL_PROXY 等环境代理
    s.proxies.clear()            # 清空会话级代理
    return s

_DIRECT_SESSION = _build_direct_session()
# ProxyHandler({}) 覆盖 urllib 默认的环境代理探测，实现纯直连
_DIRECT_OPENER = urllib.request.build_opener(urllib.request.ProxyHandler({}))

API = "https://jkunzyapi.com/api.php/provide/vod/"
UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")

# 分类映射（探测自站点 ac=list 返回的 type_id/type_name；"home" 为最新上架，不带 t 参数）
CLASSES = [
    ("home", "最新上架"),
    ("1", "中文字幕"),
    ("2", "日本有码"),
    ("3", "日本无码"),
    ("4", "AV解说"),
    ("5", "cosplay"),
    ("27", "黑丝诱惑"),
    ("28", "SWAG"),
    ("29", "自拍偷拍"),
    ("30", "激情动漫"),
    ("31", "网红主播"),
    ("32", "探花系列"),
    ("33", "三级伦理"),
    ("34", "VR视角"),
    ("35", "国产传媒"),
    ("36", "素人搭讪"),
    ("37", "门事件"),
    ("38", "抖阴视频"),
]

# 播放线路名映射（vod_play_from 的 flag → 展示名）
FLAG_NAMES = {
    "jkm3u8": "JK高清",
    "jm3u8":  "极速线路",
    "mp4":    "直连MP4",
}


# ================= HTTP（直连） =================

def _http_get(url, timeout=20):
    """直连请求，返回 (text, status)；失败返回 ("", 0)。
    注：该 API 会拒绝 requests 的 TLS 握手（指纹识别），
    因此 requests 失败时自动落到 urllib 兜底（两者均已配置为强制直连）。"""
    h = {"User-Agent": UA, "Accept": "application/json,text/html,*/*"}
    if _requests is not None:
        try:
            r = _DIRECT_SESSION.get(url, headers=h, timeout=timeout)
            if r.status_code == 200 and r.text:
                return r.text, r.status_code
        except Exception:
            pass
        # requests 失败/被拒 -> 继续 urllib 兜底
    try:
        req = urllib.request.Request(url, headers=h)
        with _DIRECT_OPENER.open(req, timeout=timeout) as resp:
            return resp.read().decode("utf-8", "replace"), resp.status
    except urllib.error.HTTPError as e:
        try:
            return e.read().decode("utf-8", "replace"), e.code
        except Exception:
            return "", e.code
    except Exception:
        return "", 0


def _api(params):
    """拼接并请求 API，返回 dict；失败返回空 dict。"""
    qs = urllib.parse.urlencode(params, safe=":")
    text, status = _http_get("%s?%s" % (API, qs))
    if status != 200 or not text:
        return {}
    try:
        data = json.loads(text)
    except Exception:
        return {}
    return data if isinstance(data, dict) else {}


# ================= 数据整理 =================

def _page_num(pg):
    try:
        return max(1, int(str(pg)))
    except Exception:
        return 1


def _cards(data):
    """API list -> TVBox 卡片；vod_pic 直连透传（无防盗链）。"""
    items = []
    for it in data.get("list") or []:
        if not isinstance(it, dict):
            continue
        vid = str(it.get("vod_id") or "").strip()
        name = re.sub(r"\s+", " ", str(it.get("vod_name") or "")).strip()
        if not vid or not name:
            continue
        items.append({
            "vod_id": vid,
            "vod_name": name[:240],
            "vod_pic": str(it.get("vod_pic") or "").strip(),
            "vod_remarks": str(it.get("vod_remarks") or "").strip()[:60],
        })
    return items


def _list_result(items, page, data):
    pagecount = data.get("pagecount") or page
    try:
        pagecount = max(page, int(pagecount))
    except Exception:
        pagecount = page
    return {
        "page": page,
        "pagecount": pagecount,
        "limit": len(items),
        "total": data.get("total") if isinstance(data.get("total"), int) else len(items),
        "list": items,
    }


def _parse_play(play_from, play_url):
    """解析 vod_play_from / vod_play_url -> (线路名列表, 各线路选集串)。"""
    flags = [f.strip() for f in str(play_from or "").split("$$$") if f.strip()]
    groups = [g for g in str(play_url or "").split("$$$")]
    names, out = [], []
    for i, flag in enumerate(flags):
        eps = [e for e in (groups[i] if i < len(groups) else "").split("#") if "$" in e]
        if not eps:
            continue
        name = FLAG_NAMES.get(flag, flag or "线路%s" % (i + 1))
        names.append(name)
        out.append("#".join(e.strip() for e in eps if e.strip()))
    return names, out


# ================= 蜘蛛 =================

class Spider:

    def getName(self):
        return "极客影视"

    def getDependence(self):
        return []

    def init(self, extend=""):
        return None

    def destroy(self):
        return None

    def manualVideoCheck(self):
        return False

    def isVideoFormat(self, url):
        u = (url or "").split("?")[0].lower()
        return u.endswith((".m3u8", ".mp4", ".flv", ".ts"))

    def action(self, action):
        return {}

    # ---- 接口 ----

    def homeContent(self, filter=False):
        return {"class": [{"type_id": tid, "type_name": name} for tid, name in CLASSES],
                "filters": {}}

    def homeVideoContent(self):
        data = _api({"ac": "detail", "pg": 1})
        return {"list": _cards(data)}

    def categoryContent(self, tid, pg="1", filter=True, extend=""):
        tid = str(tid or "home")
        page = _page_num(pg)
        params = {"ac": "detail", "pg": page}
        if tid != "home" and tid.isdigit():
            params["t"] = tid
        data = _api(params)
        items = _cards(data)
        if not items:
            return self._empty(page)
        return _list_result(items, page, data)

    def _empty(self, page):
        return {"page": page, "pagecount": page, "limit": 0, "total": 0, "list": []}

    def searchContent(self, key, quick=False, pg="1"):
        key = str(key or "").strip()
        if not key:
            return self._empty(1)
        page = _page_num(pg)
        # 关键修复：强制 ac=detail，确保 API 返回 vod_pic 封面字段
        data = _api({"ac": "detail", "wd": key, "pg": page})
        items = _cards(data)
        if not items:
            return self._empty(page)
        return _list_result(items, page, data)

    def searchContentPage(self, key, quick, pg):
        return self.searchContent(key, quick, pg)

    def detailContent(self, ids, flags=None):
        aid = str(ids[0] if isinstance(ids, (list, tuple)) else ids or "").strip()
        if not aid.isdigit():
            return {"list": []}
        data = _api({"ac": "detail", "ids": aid})
        it = (data.get("list") or [{}])[0]
        if not isinstance(it, dict) or not it.get("vod_id"):
            return {"list": []}
        names, groups = _parse_play(it.get("vod_play_from"), it.get("vod_play_url"))
        vod = {
            "vod_id": aid,
            "vod_name": str(it.get("vod_name") or "").strip()[:240],
            "vod_pic": str(it.get("vod_pic") or "").strip(),
            "vod_remarks": str(it.get("vod_remarks") or "").strip()[:60],
            "vod_year": str(it.get("vod_year") or "").strip()[:10],
            "vod_area": str(it.get("vod_area") or "").strip()[:20],
            "vod_actor": str(it.get("vod_actor") or "").strip()[:300],
            "vod_director": str(it.get("vod_director") or "").strip()[:100],
            "vod_content": re.sub(r"\s+", " ", str(it.get("vod_content") or it.get("vod_blurb") or "")).strip()[:2000],
            "vod_play_from": "$$$".join(names) if names else "",
            "vod_play_url": "$$$".join(groups) if groups else "",
        }
        return {"list": [vod]}

    def playerContent(self, flag, ids, vipFlags=None):
        url = str(ids[0] if isinstance(ids, (list, tuple)) and ids else ids or "").strip()
        header = {"User-Agent": UA}
        # 直连播放：m3u8/mp4 直链，parse=0 不经解析代理
        return {"parse": 0, "url": url, "header": json.dumps(header)}

    def localProxy(self, param):
        # 本源封面无防盗链，无需本地代理；保留接口占位
        return [404, "text/plain", b"", None]


# ============ 模块级双入口（drpy site 模式 / 旧内核兼容） ============

_SINGLETON = None


def _get_singleton():
    global _SINGLETON
    if _SINGLETON is None:
        _SINGLETON = Spider()
    return _SINGLETON


def homeContent(filter=False):
    return _get_singleton().homeContent(filter)


def homeVideoContent():
    return _get_singleton().homeVideoContent()


def categoryContent(tid, pg="1", filter=True, extend=""):
    return _get_singleton().categoryContent(tid, pg, filter, extend)


def detailContent(ids, flags=None):
    return _get_singleton().detailContent(ids, flags)


def searchContent(key, quick=False, pg="1"):
    return _get_singleton().searchContent(key, quick, pg)


def searchContentPage(key, quick, pg):
    return _get_singleton().searchContentPage(key, quick, pg)


def playerContent(flag, ids, vipFlags=None):
    return _get_singleton().playerContent(flag, ids, vipFlags)


def localProxy(param):
    return _get_singleton().localProxy(param)


if __name__ == "__main__":
    sp = Spider()
    print(json.dumps(sp.homeContent(), ensure_ascii=False)[:200])
    r = sp.searchContent("爱", pg="1")
    print("搜索:", len(r["list"]), "条 | 首条封面:", r["list"][0]["vod_pic"][:60] if r["list"] else "无")
    if r["list"]:
        d = sp.detailContent([r["list"][0]["vod_id"]])
        vod = d["list"][0]
        print("详情:", vod["vod_name"][:30], "| 线路:", vod["vod_play_from"], "| 封面:", bool(vod["vod_pic"]))
        ep = vod["vod_play_url"].split("#")[0].split("$", 1)[1]
        p = sp.playerContent("", ep)
        print("播放:", p["parse"], p["url"][:70])

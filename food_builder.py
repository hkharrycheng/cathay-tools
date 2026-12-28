#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
J09 旅遊評級 JSON 共用建構器（v1.10）
- 本地 gen_food_json.py 與 GitHub Actions regen_json.py 共用，確保兩邊產出格式一致
- 資料源：Cathay Base 餐廳主檔 / 美食詳細 / 餐廳到訪 / 景點主檔 / 景點詳細
- 計劃行程、旅程總表關聯可為空（本地／深圳單點不強制關聯），前端不因無關聯而不顯示
"""
import re
from datetime import datetime, timedelta, timezone

HKT = timezone(timedelta(hours=8))


def txt(v):
    if v is None:
        return ""
    if isinstance(v, list):
        return " ".join(txt(x) for x in v).strip()
    if isinstance(v, dict):
        return txt(v.get("text") or v.get("name") or v.get("full_address") or "")
    return str(v).strip()


def opt(v):
    if isinstance(v, list):
        return v[0] if v else None
    return v


def num(v):
    if v is None or v == "":
        return None
    try:
        return float(v)
    except Exception:
        return None


def date_of(v):
    if v is None or v == "":
        return None
    if isinstance(v, (int, float)):
        return datetime.fromtimestamp(v / 1000, HKT).strftime("%Y-%m-%d")
    s = str(v)
    return s[:10] if re.match(r"^\d{4}-\d{2}-\d{2}", s) else None


def md_url(v):
    s = txt(v)
    m = re.match(r"^\[(.*?)\]\((.*?)\)$", s)
    return m.group(2).strip() if m else s


def link_ids(v):
    out = []
    if isinstance(v, list):
        for x in v:
            if isinstance(x, str):
                out.append(x)
            elif isinstance(x, dict):
                if x.get("id"):
                    out.append(x["id"])
                elif x.get("record_ids"):
                    out.extend(x["record_ids"])
    elif isinstance(v, dict):
        if v.get("id"):
            out.append(v["id"])
        elif v.get("record_ids"):
            out.extend(v["record_ids"])
    return [x for x in out if x]


def images_of(v):
    out = []
    if isinstance(v, list):
        for a in v:
            if isinstance(a, dict) and a.get("file_token"):
                out.append({
                    "token": a.get("file_token"),
                    "name": a.get("name") or "",
                    "size": a.get("size"),
                })
    return out


def adapt(row):
    if isinstance(row.get("fields"), dict):
        f = dict(row["fields"])
        f["_rid"] = row.get("record_id")
        return f
    return row


def place_of(v):
    if not isinstance(v, dict):
        return None
    lat, lng = v.get("lat"), v.get("lng")
    if lat is None or lng is None:
        return None
    return {"address": v.get("full_address") or v.get("address") or "",
            "lat": float(lat), "lng": float(lng)}


def _plan_map(plan_rows):
    m = {}
    for row in (plan_rows or []):
        f = adapt(row)
        rid = f.get("_rid") or f.get("record_id")
        if not rid:
            continue
        m[rid] = txt(f.get("活動")) or txt(f.get("行程"))
    return m


def _trip_map(trip_rows):
    m = {}
    for row in (trip_rows or []):
        f = adapt(row)
        rid = f.get("_rid") or f.get("record_id")
        if not rid:
            continue
        m[rid] = txt(f.get("文本")) or txt(f.get("城市"))
    return m


def _resolve(ids, mp):
    if not ids:
        return None
    return mp.get(ids[0])


def build_food(rest_rows, detail_rows, visit_rows, sight_rows=None, sight_detail_rows=None,
               base_token="", version="1.00", plan_rows=None, trip_rows=None,
               rest_table="tblA0KtM62Dv3SmF", detail_table="tbl31S5BiBRJW4oO",
               visit_table="tblg73ausDXuyg2V", sight_table="tbluzdjU7KLl0ddY",
               sight_detail_table="tblfWS5BYexjXFdF"):
    pmap = _plan_map(plan_rows)
    tmap = _trip_map(trip_rows)

    visits = {}
    for row in visit_rows or []:
        f = adapt(row)
        rid = f.get("_rid") or f.get("record_id")
        visits[rid] = f

    # ===== 美食詳細 → 對應到訪；整理成一條用餐記錄（行程／旅程可為空）=====
    occasions = []
    for row in detail_rows or []:
        f = adapt(row)
        rid = f.get("_rid") or f.get("record_id")
        rest_ids = link_ids(f.get("關聯餐廳"))
        visit_ids = link_ids(f.get("到訪"))
        v = visits.get(visit_ids[0]) if visit_ids else None
        vf = v or {}
        plan_ids = link_ids(vf.get("計劃行程"))
        trip_ids = link_ids(vf.get("旅程總表"))
        occasions.append({
            "kind": "restaurant",
            "detailId": rid,
            "visitId": (visit_ids[0] if visit_ids else None),
            "restId": (rest_ids[0] if rest_ids else None),
            "record": txt(f.get("記錄")),
            "date": date_of(f.get("到訪日期")) or date_of(vf.get("到訪日期")),
            "amount": num(f.get("消費金額")) if f.get("消費金額") is not None else num(vf.get("總金額")),
            "review": txt(f.get("文字評語")),
            "dishes": txt(f.get("菜品")),
            "score": num(f.get("本次評分")),
            "summary": txt(vf.get("DisplayField") or vf.get("文字")),
            "note": txt(vf.get("備註")),
            "photos": images_of(f.get("相片評語")),
            "receipts": images_of(vf.get("帳單詳細")),
            "planLabel": _resolve(plan_ids, pmap),
            "tripLabel": _resolve(trip_ids, tmap),
        })

    by_rest = {}
    for oc in occasions:
        if oc["restId"]:
            by_rest.setdefault(oc["restId"], []).append(oc)

    restaurants = []
    unmatched = []
    for row in rest_rows or []:
        f = adapt(row)
        rid = f.get("_rid") or f.get("record_id")
        occ = sorted(by_rest.get(rid, []), key=lambda x: x["date"] or "", reverse=True)
        place = place_of(f.get("地址"))
        rest_addr = txt(f.get("地址(繁體)")) or (place or {}).get("address", "")
        rest_score = num(f.get("平均評分")) if f.get("平均評分") not in (None, "") else num(f.get("我的評分"))
        restaurants.append({
            "kind": "restaurant",
            "id": rid,
            "name": txt(f.get("餐廳名")),
            "city": txt(opt(f.get("城市"))),
            "region": txt(opt(f.get("省份/國家"))) or txt(opt(f.get("城市"))),
            "cuisine": txt(opt(f.get("菜系"))),
            "district": txt(opt(f.get("行政區"))),
            "currency": txt(opt(f.get("幣種"))),
            "avg": num(f.get("人均")),
            "score": rest_score,
            "tags": f.get("標籤") or [],
            "signature": txt(f.get("招牌菜")),
            "note": txt(f.get("備註")),
            "address": rest_addr,
            "lat": (place or {}).get("lat"),
            "lng": (place or {}).get("lng"),
            "amapLink": md_url(f.get("高德連結")),
            "meituanLink": md_url(f.get("美團Link")),
            "addedDate": date_of(f.get("加入日期")),
            "visitCount": len(occ),
            "lastVisit": occ[0]["date"] if occ else None,
            "visits": occ,
        })

    for oc in occasions:
        if not oc["restId"]:
            unmatched.append(oc)

    # ===== 景點詳細 → 對應景點主檔；行程／旅程可為空 =====
    sight_occs = []
    for row in sight_detail_rows or []:
        f = adapt(row)
        rid = f.get("_rid") or f.get("record_id")
        sight_ids = link_ids(f.get("關聯景區") or f.get("關聯景點"))
        plan_ids = link_ids(f.get("計劃行程"))
        trip_ids = link_ids(f.get("旅程總表"))
        sight_occs.append({
            "kind": "sight",
            "detailId": rid,
            "sightId": (sight_ids[0] if sight_ids else None),
            "record": txt(f.get("DisplayName")) or txt(f.get("景點")),
            "date": date_of(f.get("到訪日期")),
            "review": txt(f.get("文字評語")),
            "highlights": txt(f.get("亮點")),
            "score": num(f.get("本次評分")),
            "photos": images_of(f.get("照片評語")),
            "planLabel": _resolve(plan_ids, pmap),
            "tripLabel": _resolve(trip_ids, tmap),
        })

    by_sight = {}
    for oc in sight_occs:
        if oc["sightId"]:
            by_sight.setdefault(oc["sightId"], []).append(oc)

    sights = []
    for row in sight_rows or []:
        f = adapt(row)
        rid = f.get("_rid") or f.get("record_id")
        occ = sorted(by_sight.get(rid, []), key=lambda x: x["date"] or "", reverse=True)
        place = place_of(f.get("地址"))
        sight_addr = txt(f.get("地址(繁體)")) or (place or {}).get("address", "")
        sights.append({
            "kind": "sight",
            "id": rid,
            "name": txt(f.get("DisplayName")) or txt(f.get("名稱")) or txt(f.get("景區名")),
            "city": txt(opt(f.get("城市"))),
            "region": txt(opt(f.get("省份/國家"))) or txt(opt(f.get("城市"))),
            "type": txt(opt(f.get("類型"))),
            "district": txt(opt(f.get("行政區"))),
            "score": num(f.get("平均評分")) if f.get("平均評分") not in (None, "") else num(f.get("我的評分")),
            "tags": f.get("標籤") or [],
            "note": txt(f.get("備註")),
            "address": sight_addr,
            "lat": (place or {}).get("lat"),
            "lng": (place or {}).get("lng"),
            "amapLink": md_url(f.get("高德連結")),
            "xhsLink": md_url(f.get("小紅書Link")),
            "addedDate": date_of(f.get("加入日期")),
            "visitCount": len(occ),
            "lastVisit": occ[0]["date"] if occ else None,
            "visits": occ,
        })

    visited = [r for r in restaurants if r["visitCount"] > 0]
    visited.sort(key=lambda r: (r["lastVisit"] or ""), reverse=True)
    saved = [r for r in restaurants if r["visitCount"] == 0]
    saved.sort(key=lambda r: r["name"])
    sights.sort(key=lambda s: (s["lastVisit"] or s["addedDate"] or ""), reverse=True)

    result = {
        "version": version,
        "lastUpdate": datetime.now(HKT).strftime("%Y-%m-%d %H:%M"),
        "source": {"baseToken": base_token, "restTable": rest_table,
                   "detailTable": detail_table, "visitTable": visit_table,
                   "sightTable": sight_table, "sightDetailTable": sight_detail_table},
        "stats": {
            "restaurants": len(restaurants),
            "sights": len(sights),
            "visited": len(visited),
            "occasions": len(occasions) + len(sight_occs),
        },
        "restaurants": restaurants,
        "sights": sights,
        "visited": visited,
        "saved": saved,
        "unmatched": unmatched,
    }
    return result

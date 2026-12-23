# J09 GitHub Actions Bridge: 讀取 data/pending-bridge.json -> 寫飛書 -> 刷新 raw 快照 -> 寫 push-status.json + 清空 pending
# 取代 Cloudflare Worker 寫入通道（內地網絡無法直連 *.workers.dev）。
# 前端把待送改動 commit 成 repo JSON；本 runner 逐類寫入多維表格，重生交由 regen_json.py 喺同一 workflow 後續步驟做。
import base64
import json
import os
import re
import urllib.request
from datetime import datetime, timezone, timedelta

BASE_TOKEN = os.environ.get("BASE_TOKEN", "C2x4byTkEaN3Ths9FXwcagDSn5e")
TICKETS_TABLE = os.environ.get("TICKETS_TABLE", "tbl97F6lmemjat8V")
PASSENGERS_TABLE = os.environ.get("PASSENGERS_TABLE", "tbleF9mFy3Kfyo77")
TRIPS_TABLE = os.environ.get("TRIPS_TABLE", "tblW8jSdaVe6uF31")
PLAN_TABLE = os.environ.get("PLAN_TABLE", "tblCISrHCFswpWjv")
REQ_TABLE = os.environ.get("REQ_TABLE", "tblsRYPi1RrCfokq")
Y_HK_FIELD = "Y HK$"
STATUS_FIELD = "Final Status"
PLAN_STATUS_FIELD = "狀態"
PLAN_DAY_FIELD = "天數"
PLAN_TIME_FIELD = "時間"
TRIP_LINK_FIELD = "計劃行程"

UA = "HIS-Tools-Agent"
HK_TZ = timezone(timedelta(hours=8))

TICKET_STATUS_ALLOWED = ["Accepted", "Rejected", "No Show", ""]
PLAN_STATUS_ALLOWED = ["Completed", "Pending", "InProgress", "Skipped", "Spare"]
PLAN_STATUS_MAP = {
    "Completed": "已完成",
    "Pending": "等待中",
    "InProgress": "進行中",
    "Skipped": "跳過",
    "Spare": "備用",
}
PLAN_FIELD_MAP = {"activity": "活動", "plan": "行程", "note": "備註", "xhs": "小紅書參考連結"}

DAY_RE = re.compile(r"^第[1-9]天$")
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def lark_call(url, payload, token=None, method="POST"):
    headers = {"Content-Type": "application/json", "User-Agent": UA}
    if token:
        headers["Authorization"] = "Bearer " + token
    if method == "GET":
        req = urllib.request.Request(url, method="GET", headers=headers)
    else:
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(url, data=body, method=method, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


def record_url(rid, table=PLAN_TABLE):
    return "https://open.feishu.cn/open-apis/bitable/v1/apps/%s/tables/%s/records/%s" % (
        BASE_TOKEN, table, rid or "")


def list_all(token, table_id):
    out = []
    page_token = ""
    for _ in range(40):
        url = "https://open.feishu.cn/open-apis/bitable/v1/apps/%s/tables/%s/records?page_size=100" % (BASE_TOKEN, table_id)
        if page_token:
            url += "&page_token=" + page_token
        r = lark_call(url, {}, token=token, method="GET")
        if r.get("code") != 0:
            raise Exception("list %s: %s %s" % (table_id, r.get("code"), r.get("msg")))
        data = r.get("data", {})
        out.extend(data.get("items", []))
        if data.get("has_more"):
            page_token = data.get("page_token", "")
        else:
            break
    return out


def xhs_value(v):
    if not v:
        return None
    return {"link": str(v), "text": str(v)}


def trip_link_ids(token, trip_id):
    j = lark_call(record_url(trip_id, TRIPS_TABLE), {}, token=token, method="GET")
    if j.get("code") != 0:
        return []
    link = j.get("data", {}).get("record", {}).get("fields", {}).get(TRIP_LINK_FIELD)
    if isinstance(link, list) and link and isinstance(link[0].get("record_ids") if isinstance(link[0], dict) else None, list):
        return list(link[0]["record_ids"])
    if isinstance(link, list):
        return [x.get("id") if isinstance(x, dict) else x for x in link if x]
    return []


def main():
    pending_path = "data/pending-bridge.json"
    status_path = "data/push-status.json"
    raw_path = "data/feishu_raw.json"

    with open(pending_path, encoding="utf-8") as fp:
        data = json.load(fp)

    paid = data.get("paid", {}) or {}
    statuses = data.get("statuses", {}) or {}
    plan_status = data.get("planStatus", {}) or {}
    plan_fields = data.get("planFields", {}) or {}
    plan_edit = data.get("planEdit", {}) or {}
    plan_creates = data.get("planCreates", []) or []
    plan_deletes = data.get("planDeletes", []) or []
    refresh_only = bool(data.get("refreshOnly", False))

    total = (len(paid) + len(statuses) + len(plan_status) + len(plan_fields)
             + len(plan_edit) + len(plan_creates) + len(plan_deletes))
    if total == 0 and not refresh_only:
        print("pending empty; exit (avoid loop)")
        return

    app_id = os.environ.get("FEISHU_APP_ID", "")
    app_secret = os.environ.get("FEISHU_APP_SECRET", "")
    if not app_id or not app_secret:
        write_status(status_path, 0, total, ["repo secrets FEISHU_APP_ID / FEISHU_APP_SECRET not set"], data)
        clear_pending(pending_path, data)
        return

    try:
        tr = lark_call("https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal",
                       {"app_id": app_id, "app_secret": app_secret})
    except Exception as e:
        write_status(status_path, 0, total, ["tenant token fetch fail: %s" % e], data)
        clear_pending(pending_path, data)
        return
    if tr.get("code") != 0:
        write_status(status_path, 0, total, ["tenant token fail: %s %s" % (tr.get("code"), tr.get("msg"))], data)
        clear_pending(pending_path, data)
        return
    token = tr["tenant_access_token"]

    ok = 0
    fail = 0
    errors = []

    # 1) 航班實付金額
    for rid, amt in paid.items():
        try:
            v = float(amt)
            if v < 0:
                raise ValueError("negative amount")
            r = lark_call(record_url(rid, TICKETS_TABLE), {"fields": {Y_HK_FIELD: v}},
                          token=token, method="PUT")
            if r.get("code") == 0:
                ok += 1
            else:
                fail += 1
                errors.append("%s: %s %s" % (rid, r.get("code"), r.get("msg")))
        except Exception as e:
            fail += 1
            errors.append("%s paid: %s" % (rid, e))

    # 2) 航班 Final Status
    for rid, code in statuses.items():
        try:
            s = str(code)
            if s not in TICKET_STATUS_ALLOWED:
                raise ValueError("bad status " + s)
            fields = {STATUS_FIELD: (None if s == "" else s)}
            r = lark_call(record_url(rid, TICKETS_TABLE), {"fields": fields},
                          token=token, method="PUT")
            if r.get("code") == 0:
                ok += 1
            else:
                fail += 1
                errors.append("%s: %s %s" % (rid, r.get("code"), r.get("msg")))
        except Exception as e:
            fail += 1
            errors.append("%s status: %s" % (rid, e))

    # 3) 行程狀態
    for rid, code in plan_status.items():
        try:
            v = str(code)
            if v not in PLAN_STATUS_ALLOWED:
                raise ValueError("bad status " + v)
            r = lark_call(record_url(rid), {"fields": {PLAN_STATUS_FIELD: PLAN_STATUS_MAP[v]}},
                          token=token, method="PUT")
            if r.get("code") == 0:
                ok += 1
            else:
                fail += 1
                errors.append("%s: %s %s" % (rid, r.get("code"), r.get("msg")))
        except Exception as e:
            fail += 1
            errors.append("%s planStatus: %s" % (rid, e))

    # 4) 行程文字欄位
    for rid, src in plan_fields.items():
        try:
            fields = {}
            for k, cn in PLAN_FIELD_MAP.items():
                v = src.get(k)
                if v is None:
                    continue
                if k == "xhs":
                    fields[cn] = xhs_value(v)
                else:
                    fields[cn] = ("" if v is None or v == "" else str(v))
            r = lark_call(record_url(rid), {"fields": fields}, token=token, method="PUT")
            if r.get("code") == 0:
                ok += 1
            else:
                fail += 1
                errors.append("%s: %s %s" % (rid, r.get("code"), r.get("msg")))
        except Exception as e:
            fail += 1
            errors.append("%s planFields: %s" % (rid, e))

    # 5) 行程天數 / 時間（可只改天數、只改時間，或兩者齊；各自獨立驗證）
    for rid, rec in plan_edit.items():
        try:
            day = str(rec.get("day", "") or "")
            time = str(rec.get("time", "") or "")
            fields = {}
            if day:
                if not DAY_RE.match(day):
                    raise ValueError("bad day " + day)
                fields[PLAN_DAY_FIELD] = day
            # 備用項嘅時間係「備用」狀態文字（或空），唔係 HH:MM；保留 Base 現狀，唔寫時間欄
            if time and time != "備用":
                if not TIME_RE.match(time):
                    raise ValueError("bad time " + time)
                fields[PLAN_TIME_FIELD] = time
            if not fields:
                continue
            r = lark_call(record_url(rid), {"fields": fields},
                          token=token, method="PUT")
            if r.get("code") == 0:
                ok += 1
            else:
                fail += 1
                errors.append("%s: %s %s" % (rid, r.get("code"), r.get("msg")))
        except Exception as e:
            fail += 1
            errors.append("%s planEdit: %s" % (rid, e))

    # 6) 新增行程活動
    for item in plan_creates:
        try:
            trip_id = item.get("tripId", "")
            activity = str(item.get("activity", ""))
            nature = str(item.get("nature", "") or "")
            day = str(item.get("day", ""))
            time = str(item.get("time", ""))
            plan = str(item.get("plan", "") or "")
            note = str(item.get("note", "") or "")
            xhs = item.get("xhs", "")
            if not activity:
                raise ValueError("empty activity")
            if not DAY_RE.match(day):
                raise ValueError("bad day " + day)
            if not TIME_RE.match(time):
                raise ValueError("bad time " + time)
            fields = {
                "活動": activity,
                "活動性質": nature,
                PLAN_DAY_FIELD: day,
                PLAN_TIME_FIELD: time,
                "行程": plan,
                "備註": note,
                "小紅書參考連結": xhs_value(xhs),
                PLAN_STATUS_FIELD: "等待中",
            }
            r = lark_call(record_url(None), {"fields": fields}, token=token, method="POST")
            if r.get("code") != 0:
                fail += 1
                errors.append("create: %s %s" % (r.get("code"), r.get("msg")))
                continue
            new_rid = r["data"]["record"]["record_id"]
            if trip_id:
                try:
                    cur = trip_link_ids(token, trip_id)
                    if new_rid not in cur:
                        lark_call(record_url(trip_id, TRIPS_TABLE),
                                  {"fields": {TRIP_LINK_FIELD: cur + [new_rid]}},
                                  token=token, method="PUT")
                except Exception as le:
                    errors.append("create %s link: %s" % (new_rid, le))
            ok += 1
        except Exception as e:
            fail += 1
            errors.append("create: %s" % e)

    # 7) 刪除行程活動
    for item in plan_deletes:
        rid = item.get("record_id", "")
        trip_id = item.get("tripId", "")
        if not rid:
            fail += 1
            errors.append("delete: missing record_id")
            continue
        try:
            if trip_id:
                try:
                    cur = trip_link_ids(token, trip_id)
                    nxt = [x for x in cur if x != rid]
                    if len(nxt) != len(cur):
                        lark_call(record_url(trip_id, TRIPS_TABLE),
                                  {"fields": {TRIP_LINK_FIELD: nxt}},
                                  token=token, method="PUT")
                except Exception as le:
                    errors.append("delete %s link: %s" % (rid, le))
            r = lark_call(record_url(rid), {}, token=token, method="DELETE")
            if r.get("code") == 0:
                ok += 1
            else:
                fail += 1
                errors.append("%s: %s %s" % (rid, r.get("code"), r.get("msg")))
        except Exception as e:
            fail += 1
            errors.append("%s delete: %s" % (rid, e))

    # 刷新 raw 快照（regen_json.py 依快照重生 .json）
    try:
        tables = [TICKETS_TABLE, PASSENGERS_TABLE, TRIPS_TABLE, PLAN_TABLE, REQ_TABLE]
        snap = {"generatedAt": datetime.now(tz=timezone.utc).isoformat(),
                "baseToken": BASE_TOKEN, "tables": {}}
        for tid in tables:
            snap["tables"][tid] = list_all(token, tid)
        with open(raw_path, "w", encoding="utf-8") as fp:
            json.dump(snap, fp, ensure_ascii=False, indent=2)
        print("raw snapshot refreshed: " + ", ".join("%s=%d" % (k, len(v)) for k, v in snap["tables"].items()))
    except Exception as e:
        errors.append("refresh raw: %s" % e)
        print("refresh raw FAIL:", e)

    write_status(status_path, ok, fail, errors[:10], data)
    clear_pending(pending_path, data)
    print("done ok=%s fail=%s" % (ok, fail))


def write_status(path, ok, fail, errors, data):
    status = {
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "client": data.get("client", ""),
        "ok": ok,
        "fail": fail,
        "errors": errors,
    }
    with open(path, "w", encoding="utf-8") as fp:
        json.dump(status, fp, ensure_ascii=False, indent=2)


def clear_pending(path, data):
    empty = {
        "client": data.get("client", ""),
        "updatedAt": datetime.now(timezone.utc).isoformat(),
        "paid": {},
        "statuses": {},
        "planStatus": {},
        "planFields": {},
        "planEdit": {},
        "planCreates": [],
        "planDeletes": [],
    }
    with open(path, "w", encoding="utf-8") as fp:
        json.dump(empty, fp, ensure_ascii=False, indent=2)


if __name__ == "__main__":
    main()

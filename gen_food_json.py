#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
J09 旅遊評級 JSON 本地生成器（v1.10）
用法: python gen_food_json.py
資料源: 飛書 Cathay Base 餐廳 / 美食詳細 / 餐廳到訪 / 景點 / 景點詳細（＋計劃行程、旅程總表解析關聯名稱）
產出: foodplaces.json
"""
import subprocess
import json
import os
from datetime import datetime

from food_builder import build_food

BASE_TOKEN = "C2x4byTkEaN3Ths9FXwcagDSn5e"
REST_TABLE = "tblA0KtM62Dv3SmF"
DETAIL_TABLE = "tbl31S5BiBRJW4oO"
VISIT_TABLE = "tblg73ausDXuyg2V"
SIGHT_TABLE = "tbluzdjU7KLl0ddY"
SIGHT_DETAIL_TABLE = "tblfWS5BYexjXFdF"
PLAN_TABLE = "tblCISrHCFswpWjv"
TRIPS_TABLE = "tblW8jSdaVe6uF31"
VERSION = "1.00"


def run_lark_cli(args):
    cmd = ["lark-cli"] + args + ["--as", "user"]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8")
    if r.returncode != 0:
        raise RuntimeError("lark-cli failed: " + (r.stderr or "")[:300])
    return r.stdout


def fetch_ndjson(table_id, tag):
    stamp = datetime.now().strftime("%H%M%S%f")
    out_file = f"_gen_food_{tag}_{stamp}.ndjson"
    stdout = run_lark_cli([
        "base", "+record-list",
        "--base-token", BASE_TOKEN,
        "--table-id", table_id,
        "--format", "ndjson",
        "--output", "./" + out_file,
    ])
    manifest = json.loads(stdout)
    rec_file = manifest.get("record_file") or out_file
    rows = []
    with open(rec_file, "r", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                rows.append(json.loads(line))
    try:
        os.remove(rec_file)
        mf = manifest.get("manifest_file")
        if mf and os.path.exists(mf):
            os.remove(mf)
    except OSError:
        pass
    return rows


def main():
    rest_rows = fetch_ndjson(REST_TABLE, "rest")
    detail_rows = fetch_ndjson(DETAIL_TABLE, "detail")
    visit_rows = fetch_ndjson(VISIT_TABLE, "visit")
    sight_rows = fetch_ndjson(SIGHT_TABLE, "sight")
    sight_detail_rows = fetch_ndjson(SIGHT_DETAIL_TABLE, "sightdetail")
    plan_rows = fetch_ndjson(PLAN_TABLE, "plan")
    trip_rows = fetch_ndjson(TRIPS_TABLE, "trips")

    out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "foodplaces.json")
    try:
        with open(out_path, encoding="utf-8") as fp:
            prev_v = float(json.load(fp).get("version") or VERSION)
    except Exception:
        prev_v = float(VERSION)
    version_str = f"{prev_v + 0.01:.2f}"

    result = build_food(rest_rows, detail_rows, visit_rows, sight_rows, sight_detail_rows,
                        BASE_TOKEN, version_str, plan_rows=plan_rows, trip_rows=trip_rows,
                        rest_table=REST_TABLE, detail_table=DETAIL_TABLE, visit_table=VISIT_TABLE,
                        sight_table=SIGHT_TABLE, sight_detail_table=SIGHT_DETAIL_TABLE)
    with open(out_path, "w", encoding="utf-8", newline="\n") as f:
        json.dump(result, f, ensure_ascii=False, indent=2)

    print(f"✅ foodplaces.json 已生成: {out_path}")
    print(f"   餐廳 {result['stats']['restaurants']} | 景點 {result['stats']['sights']} | "
          f"已到访 {result['stats']['visited']} | 用餐/景點記錄 {result['stats']['occasions']} | "
          f"未歸類 {len(result['unmatched'])}")


if __name__ == "__main__":
    main()

# 國泰機票助手 (Cathay Staff Tickets)

國泰員工機票記錄、統計、乘客航線世界地圖分析工具。

---

## 📋 目錄

1. [ADMIN 使用說明](#admin-使用說明)
2. [Logic Flow](#logic-flow)
3. [JSON Structure](#json-structure)
4. [Version Control](#version-control)

---

## ADMIN 使用說明

### 前置條件

- GitHub Account（存放程式同 GitHub Pages 託管）
- 本地 OneDrive 目錄：`C:\Users\Harry\OneDrive\Harry Information System\豆包Agents Program Backup\Cathay\`
- 數據源飛書多維表格：Cathay Tickets Dashboard（base_token: `C2x4byTkEaN3Ths9FXwcagDSn5e`）

### 日常操作

1. 在本地 OneDrive 目錄修改 `index.html` / 重新生成 `cathay.json`
2. localhost 測試：`python3 -m http.server 8773`（注意用 python3，唔係 python）
3. 用戶確認 OK 後先上傳 GitHub
4. 每次上傳版本號 +0.01，HTML version + README Version Control 同步

### 數據更新

1. 修改飛書多維表格（Cathay Tickets / Passengers 表）
2. 重跑 `gen_cathay_json.py` 重新生成 `cathay.json`
3. 上傳 `cathay.json` 到 GitHub

---

## Logic Flow

### 頁面載入流程

```
用戶打開 index.html
        │
        ▼
  載入 cathay.json
        │
        ▼
  renderAll()
        │
        ├─ renderTickets() → 航班列表（3 Tab 中嘅航班 Tab）
        ├─ renderStats() → 統計指標 + Pie + Line
        └─ renderMap() → 世界地圖（ECharts）
        │
        ▼
  頁面就緒
        │
        ├─ 航班 Tab：Filter chips / Search / Sort dropdown
        ├─ 統計 Tab：6 指標格 + Pie Chart + Line Chart
        └─ 地圖 Tab：乘客 / 機場 / 月份 Slider / 區域 Filter
```

### 地圖 Filter 邏輯

```
用戶選擇 Filter
        │
        ▼
  refreshMapAll()
        │
        ├─ 乘客：無 / 全部乘客 / 個別乘客 → 過濾航線
        ├─ 機場：全部 / 單一機場 A → 顯示涉及 A 嘅航班（去 A 或由 A 返）
        ├─ 月份：Slider 拉動 → 只顯示該月份航班
        └─ 區域：SEA / NEA / EU / MEA / AM → 機場 visible/invisible
        │
        ▼
  更新 ECharts option
```

### 寫入推送流程（GitHub Actions Bridge，v1.35 直連 GitHub REST）

前端唔直接呼叫飛書 API（瀏覽器 CORS 唔支援 open.feishu.cn），亦唔經 Cloudflare Worker（`*.workers.dev` 內地被 DNS 污染／SNI 重置，瀏覽器會 `failed to fetch`）。改為**瀏覽器直連 GitHub REST** 提交 pending 檔，由 GitHub Actions runner 寫飛書：

```
用戶喺航班卡改實付 / Final Status，或喺設計行程改狀態 / 欄位 / 增刪活動
        │
        ▼
  修改先入本地 localStorage 待送佇列（實付 / Final Status / 行程狀態 / 欄位 / 增刪）
  行程類改動：30 秒防抖（ITIN_DEBOUNCE_MS=30000），30 秒內再有改動就重新計時，
             集合幾次改動一次性提交，減少 Actions runner 負荷
        │
        ▼
  提交（航班按「📤 推送」／行程防抖到期自動 flushTripWrites）
        │
        ├─ 1. 讀取 localStorage 嘅 GitHub PAT（XOR+Base64 加密，key='cathay-2026-his-tools'）；
        │      PAT 唔寫死 HTML，只存自己瀏覽器；無 token 先彈 🔑 Token 彈窗，唔循環重試
        ├─ 2. GET data/pending-bridge.json 攞最新 sha（撞 409 重新取 sha 重試一次）
        ├─ 3. PUT data/pending-bridge.json
        │      （client / updatedAt / paid / statuses / planStatus / planFields / planEdit
        │        / planCreates / planDeletes；refreshOnly 為只重生快照）
        ▼
  GitHub Actions（.github/workflows/push-bridge.yml，監控 data/pending-bridge.json）
        │
        ├─ 1. 讀 repo secrets：FEISHU_APP_ID / FEISHU_APP_SECRET
        ├─ 2. POST /open-apis/auth/v3/tenant_access_token/internal 換 tenant token
        ├─ 3. 逐類寫入飛書對應表（實付→Tickets、Final Status→Tickets、行程狀態／欄位／增刪→Plan）
        ├─ 4. 抓五表寫 data/feishu_raw.json，重生 cathay.json / itinerary.json 並上傳
        ├─ 5. 寫 data/push-status.json（updatedAt / ok / fail / errors）
        └─ 6. 清空 data/pending-bridge.json（防循環觸發；commit message 不可含 [skip ci]）
        │
        ▼
  前端 polling data/push-status.json（每 5 秒，最多 4 分鐘）
        │
        ├─ updatedAt 毫秒 ≥ 提交時間 → 顯示成功/失敗（等待期間常駐狀態提示，成功後先自隱藏）
        └─ 成功 → 清空本地待送佇列 + 重新 fetch itinerary.json（Actions 已重生新數據）→ render 最新畫面
```

**權限要求（飛書）**：App 需開 `base:record:read` + `base:record:write` 並發布版本；App 必須加入目標 Base 做協作者（可編輯）。GitHub PAT 需 `repo`（+ `workflow`）權限。

**自動 sync 機制**：每次推送後，Actions 用 tenant token 直接讀飛書五張表，重新生成 cathay.json / itinerary.json 並上傳；以後修改多維表格後**唔需要人手重跑 gen_cathay_json.py**。

**已知限制**：行程圖 multipart 上傳（`/api/plan-image`）同讀圖代理（`/api/media`）仍走 Cloudflare Worker，內地瀏覽器受限；bridge 通道只覆蓋資料寫入。

**v1.05 更新**：
1. **所有航班可改實付**：唔止 NULL，已填實付嘅航班都有「✏️ 改實付」按鈕（prompt 預填現值，方便修改）
2. **推送成功自動 reload**：polling 到成功後自動重新 fetch cathay.json（cache-busting）再 render，唔使手動 refresh
3. **BASE_PATH 路徑邏輯**：GitHub Pages 用絕對路徑 `/cathay-tools/cathay.json`（dev/ 子目錄都能讀到根目錄最新 json），localhost 自動用相對路徑 —— 解決 dev/ GitHub Pages 下 cathay.json 404 問題
4. **Dev 測試流程教訓**：dev/ 目錄冇 cathay.json（自動 sync 只更新根目錄嗰個），所以 dev 版必須用絕對路徑指向根目錄 json，唔可以靠相對路徑

**v1.22 更新（2026-11-11）**：
1. **行程圖 popup 暗淡色系**：`.leaflet-popup-content-wrapper`／`.leaflet-popup-tip` 改深色底 `#161c28`、字 `#d7deea`、邊 `#2c3648`
2. **移除地圖下方詳細清單**：刪除 `tripPlaceList`，地圖只保留標記與 popup
3. **即時同步**：前端每 8 秒 fetch `itinerary.json` 比對 `lastUpdate`（最多 180 秒），只有真正變更才 reload，避免上傳圖片後被固定 105 秒 reload 清掉；Worker 每個 mutation 完成後預設 snapshot 五表＋dispatch `regen-cathay.yml`
4. **活動性質 FILTER**：Timeline 與地圖共用 `tripNature`，兩個 Tab 的下拉即時聯動
5. **刪除／新增活動**：Timeline 每項加「🗑 刪除」（`/api/plan-delete`，同步移除行程總表 link）；Filter Bar 加「➕ 新增活動」（`/api/plan-create`，自動計計劃日期、寫入活動性質／狀態＝等待中、append link）
6. **移除「點擊日子可過濾 Timeline 與地圖」提示**（日柱點擊功能保留）

**v1.23 更新（2026-11-12）**：
1. **修復行程圖片大量破圖**：Timeline 圖片改分批載入（同時最多 3 張，IntersectionObserver 按可視範圍排隊），失敗自動重試 2 次；解決一次渲染 169 張圖時 Worker／飛書被瞬時併發打到 403 的問題
2. **航班卡票價面板重設計**：原本三條窄直柱改成「原價／實付／AM」橫向比例條＋右側金額，不再出現大片空白錯覺
3. **統計圖表穩定渲染**：移除 tab-panel fadeIn 動畫（背景分頁會令 panel 停在 opacity 0），圖表只在 panel 可見且有寬度時初始化，切 Tab 時自動 resize／補畫
4. **版本／時間**：首頁右上角 `v1.23`，時間跟隨最新重生 JSON 的 `lastUpdate`（2026-11-12 12:40 HKT）
5. **修復 CI 重生資料遺失**：飛書單條 link 回傳 dict 令 `topFlyers`／乘客名變空；已修 `regen_json.py`／`push_paid.py`／`gen_cathay_json.py`，重生後 `topFlyers` 8 人、19 張航班有乘客名
6. **修復行程下拉只剩 2 個**：production `itinerary.json` 由 2026-11-11 舊 Worker snapshot（2 行程／71 項）重建，並非前端 select 問題；已 full sync `/api/plan-sync`（10 行程／264 項）再 regen，下拉恢復 10 個行程，預設最新「北京 2026 七天遊」

**v1.24 更新（2026-11-12）**：
1. **手機天數進度改 4 欄卡片格**：`max-width:760px` 下 `.prog-days` 由橫向 flex 改 `grid` + `repeat(auto-fit,minmax(60px,1fr))`；8 天＝4×2、14 天＝4×4，每格保留「第N天」、完成／總數與完成率柱高，只須上下滾動，不再橫向溢出
2. **版本／時間**：首頁右上角 `v1.24`，時間跟隨最新重生 JSON 的 `lastUpdate`

**v1.25 更新（2026-12-14）**：
1. **行程標題列顯示總表截圖**：行程 header 新增「行程截圖」縮圖列（表格＋地圖，經 Worker `/api/media` 載入，點擊放大 lightbox）；無附件截圖時退回「地圖截圖」CDN 直連
2. **OneDrive 行程資料夾路徑**：標題列底部顯示所屬 OneDrive 主資料夾路徑（`OneDrive\Operation Family\08B External Trip`）
3. **版本／時間**：首頁右上角 `v1.25`，時間跟隨最新重生 JSON 的 `lastUpdate`

**v1.26 更新（2026-12-15）**：
1. **表格截圖／地圖截圖分開**：行程 header 分別渲染「行程截圖」（表格）與「地圖截圖」（mapShots 附件），不再混用 CDN 直連欄位
2. **OneDrive 雲端連結**：資料夾連結改由 Microsoft Graph API 解析的 `webUrl`，標題列顯示為可點擊連結（另保留本地資料夾名稱作文字）
3. **修復行程時間軸破圖**：行程項目縮圖改為直接 `src`（native `loading="lazy"`），移除失效的 IntersectionObserver 分批載入路徑；離屏圖片隨滾動載入，失敗加 `img-fail` 樣式
4. **版本／時間**：首頁右上角 `v1.26`，時間跟隨最新重生 JSON 的 `lastUpdate`

**v1.28 更新（2026-12-20）**：
1. **Timeline 顯示全部專欄**：每張行程卡新增「📖 文字詳細」可展開區塊（`<details>`，顯示字數，保留換行），文字詳細由 Base 直接帶入 `itinerary.json` 的 `detail` 欄
2. **狀態徽章**：新增 `tlStatusChip`，五種狀態各有顏色 —— 等待中／進行中／已完成／跳過（加刪除線）／備用（紫色＋「候補 · 第N天」）
3. **建議停留時長改膠囊顯示**：`⏱ 建議停留時長` 由 meta 文字改為 chip，同狀態徽章同一行，避免重複
4. **Builder 補 `detail` 欄**：`itinerary_builder.py` 讀 `文字詳細`；`regen_local.py` 加 `record_id` 去重與缺檔容錯
5. **版本／時間**：首頁右上角 `v1.28`，時間跟隨最新重生 JSON 的 `lastUpdate`（2026-12-20 17:37 HKT）

**v1.29 更新（2026-12-20）**：
1. **備用行程排到當天最後**：`時間=備用` 的行不再被當成 09:00（原本缺時間會落回 `SLOT_START` 的 9 點），改為 `minutes=23:59`／`slot=備用`，永遠排在該天時間軸最尾
2. **時間顯示「備用」**：`timeOf()` 遇到 `spare` 直接回 `備用`，時間軸顯示 `🧩 備用` 而非 `🕘 09:00`
3. **備用不干擾進度**：「下一個行程」卡與每天「完成／總數」都剔走備用行（備用仍照樣顯示在時間軸）
4. **小紅書連結防護**：`parse_xhs` 抽不到 `http(s)` 網址就留空，前端亦只渲染真連結（不再出現沒有 href 的紅色空連結）

**v1.30 更新（2026-12-22）**：
1. **Final Status 改下拉選單**：航班卡狀態由純靜態徽章改為 `<select>`，選項：即將起飛（清空）／Accepted／Rejected／No Show，配色沿用原四態徽章
2. **同實付待推送模式**：改狀態先存 localStorage（`cathayStatusEdits`），卡片顯示「待推送」標籤；與實付修改合併在同一「📤 推送（n）」按鈕送出，「🗑 清除未推送」一併清兩類
3. **Worker 擴充**：`/api/paid` 新增 `statuses` map，校驗 allowed 值後寫入 Tickets 表「Final Status」欄（空值＝清空），成功後照舊觸發 regen
4. **篩選跟隨未推送狀態**：即將起飛／Accepted／Rejected／No Show 篩選按未推送的有效狀態計算，推送成功後即時寫入內存 DATA

**v1.35 更新（2026-12-23）**：
1. **寫入通道改 GitHub Actions Bridge（方案 A）**：前端由被內地封鎖的 `*.workers.dev` Worker 轉發，改為瀏覽器直連 `api.github.com` 提交 `data/pending-bridge.json`；Actions runner（`push-bridge.yml` / `push_bridge.py`）逐類寫飛書、重生 JSON、回寫 `push-status.json`
2. **30 秒防抖批量推送**：行程類改動先入本地佇列，30 秒無新改動先一次性提交；集合幾次改動減少 runner 負荷，不再需要「同步推送」按鈕
3. **Token 只存瀏覽器**：PAT 經 XOR+Base64 加密存 localStorage（`cathayGhTokenEnc`），唔寫死 HTML；無 token 先彈窗一次提示、不循環重試
4. **等待期常駐狀態提示**：提交後到 Actions 回寫前，狀態訊息常駐不隱藏，成功／失敗後先覆寫並自動隱藏
5. **已實測**：planStatus（行程狀態）真實記錄端到端往返通過（Base 空 → 進行中 → 還原空，快照重生還原 Pending）；其餘寫入類型（實付、Final Status、欄位、增刪活動）待首個真實批次監控

**v1.36 更新（2026-12-23）**：
1. **行程卡「🧭 高德」按鈕**：直連高德 URI API；有座標走 `marker?position=lon,lat&name=...`（gcj02 高德座標），無座標走 `search?keyword=...&view=map`（多城混合行程不帶 city，避免誤過濾）；手機端 `callnative=1` 可調起高德 App
2. **行程卡「📋 複製地址」按鈕**：複製 `第N天 時間 活動 — 地址/名稱` 到剪貼簿（Clipboard API，`execCommand('copy')` 兜底），toast 提示已複製內容

**v1.37 更新（2026-12-23）**：
1. **修復備用項 planEdit `bad time 備用` 推送失敗**：備用項改天數時佇列只送 `{day}`，不再帶「備用」狀態文字當時間；runner planEdit 天數／時間各自獨立驗證，可只改天數或只改時間，「備用」/空時間跳過時間欄保留 Base 現狀
2. **開頁清理舊佇列殘留**：非 HH:MM 時間從待送 planEdit 剝走、無 day 嘅整筆移除並落回 localStorage；重載後 pendingEdit／pendingFields 殘留亦恢復防抖推送

**v1.38 更新（2026-12-23）**：
1. **修復行程快照座標遺失**：飛書 location 欄位 raw 回傳 `location: "lng,lat"` 字串（無 lat/lng 鍵），builder 舊邏輯只認 lat/lng 鍵，導致有座標記錄 `place` 全 null、App 內地圖 marker 與高德 marker 連結失效；`place_of` 加解析 location 字串並保留 lat/lng 鍵向後相容
2. **J03 Day2 平潭行程重排**：鏡沙（小冰島）→ Sea U 雲頂海景午餐 → 龍王頭 70 海里小火車；三條滴滴 leg 起訖點、車程與座標同步更新（高德駕車距離核對）

**v1.39 更新（2026-12-23）**：
1. **行程進度口徑修正**：跳過（Skipped）計作完成、計入分子；備用（Spare）不入分母亦不入分子。前端摘要標題、總進度卡、每日進度條與 builder 每日／總計 completedCount 統一同一口徑（`is_eligible=!spare`、`is_done=Completed|Skipped`），避免跳過與備用項把第 1、2 天完成率不合理壓低


---

## JSON Structure

### cathay.json

```json
{
  "version": "1.02",
  "lastUpdate": "2026-10-13 07:27",
  "source": { "baseToken": "...", "ticketsTable": "...", "passengersTable": "...", "dashboardId": "..." },
  "stats": { "noOfFlights": 17, "successful": 12, "successRate": 70.6, "...": "..." },
  "rollingProb": [ { "time": "...", "prob": 0.7 } ],
  "staffTrend": [ { "time": "...", "staff": 5 } ],
  "upcoming": [],
  "tickets": [],
  "passengers": [ { "id": "...", "name": "Alice", "appName": "CHENG / KA YING ALICE MS" } ]
}
```

由 `gen_cathay_json.py` 生成（讀取飛書多維表格）。

---

## Version Control

| 版本 | 日期 | 更新內容 |
|------|------|----------|
| v1.39 | 2026-12-23 | 行程進度口徑修正：跳過（Skipped）計入完成分子，備用（Spare）移出分母；前端標題/總進度/每日條與 builder 計數統一 `is_eligible`/`is_done`；首頁版本升 v1.39 |
| v1.38 | 2026-12-23 | 修復 builder 未解析飛書 location `"lng,lat"` 字串導致座標 place 全 null（App 內地圖 marker／高德 marker 連結恢復）；J03 Day2 平潭重排：鏡沙→Sea U 雲頂午餐→龍王頭小火車，三條 leg 起訖點/車程/座標更新；首頁版本升 v1.38 |
| v1.37 | 2026-12-23 | 修復備用項 planEdit `bad time 備用` 失敗：備用項改天數只送 day、不帶「備用」時間；runner 天數/時間獨立驗證，備用/空時間跳過時間欄；開頁清理舊佇列殘留非 HH:MM 時間；重載後恢復防抖推送；首頁版本升 v1.37 |
| v1.36 | 2026-12-23 | 行程卡新增「🧭 高德」直連按鈕（有座標 marker 標點、無座標關鍵字搜尋，gcj02）＋「📋 複製地址」按鈕（剪貼簿＋execCommand 兜底）；首頁版本升 v1.36 |
| v1.35 | 2026-12-23 | 寫入通道改 GitHub Actions Bridge（瀏覽器直連 api.github.com commit pending-bridge.json，Actions 寫飛書＋重生 JSON）；30 秒防抖批量推送、移除同步推送按鈕；PAT 加密存 localStorage；等待期常駐狀態提示；planStatus 端到端實測通過 |
| v1.30 | 2026-12-22 | 航班卡 Final Status 改下拉選單（即將起飛/Accepted/Rejected/No Show），同實付模式先存 localStorage 待推送、合併同一推送按鈕；Worker /api/paid 加 statuses 寫入 Final Status；篩選跟隨未推送狀態；首頁版本升 v1.30 |
| v1.29 | 2026-12-20 | 備用行程改排當天最後（23:59）並顯示「備用」而非 09:00；下一個行程與日進度剔除備用；小紅書只渲染真連結；首頁版本升 v1.29 |
| v1.28 | 2026-12-20 | Timeline 反映全部專欄：新增「文字詳細」可展開區塊、五態狀態徽章（含備用／跳過）、建議停留時長改 chip；builder 加 detail 欄；首頁版本升 v1.28 |
| v1.26 | 2026-12-14 | 表格截圖與地圖截圖分開渲染（mapShots 附件）；OneDrive 改 Graph API 解析 webUrl，標題列可點擊；首頁版本升 v1.26 |
| v1.24 | 2026-11-12 | 手機天數進度改 4 欄卡片格（8 天 4×2、14 天 4×4），只須上下滾動、不再橫向溢出；首頁版本升 v1.24 |
| v1.23 | 2026-11-12 | 修復行程圖片大量破圖（分批載入＋自動重試）、航班卡票價面板改橫向比例條、統計圖表移除 fadeIn 並只在可見時初始化、首頁版本時間更新、行程下拉恢復 10 個行程（full snapshot sync） |
| v1.22 | 2026-11-11 | 設計行程六項優化：行程圖 popup 改暗淡色系、移除地圖下方詳細清單、新增「活動性質」FILTER（Timeline 與地圖聯動）、Timeline 可整條刪除／新增活動並即時寫回飛書＋重生 JSON、圖片上傳後改 8 秒輪詢 lastUpdate（不再固定 105 秒 reload 清掉本地預覽）、移除「點擊日子可過濾」提示；修正重複 panel-tripmap；Worker 新增 plan-create／plan-delete／plan-sync，所有 mutation 自動 snapshot＋dispatch；首頁版本時間顯示最新數據時間 |
| v1.21 | 2026-11-06 | 新增「設計行程」及「行程圖」Tab：行程總表下拉、下一個行程卡（距離＋活動性質＋備註）、時間 popup、Timeline 機場／酒店起訖、每項活動五欄修改＋圖片上傳、即時同步與預設最新行程；修正 renderAll 函數重名導致頁面空白 |
| v1.18 | 2026-10-28 | 國泰員工機票使用統計（龍虎榜）：只計有 Flight Load App Name 嘅成員；圓形頭像對齊 bar 底部 + 名稱；頭像直接從飛書成員表 Profile Pict 下載（唔再 hardcode mapping）；修復 hidden tab chart resize；航班卡片恢復乘客頭像 |
| v1.17 | 2026-10-28 | Cloudflare Worker `/api/refresh` endpoint：push 實付後自動 dispatch GitHub Actions regen-cathay.yml；HTML 加 🔄 Refresh 按鈕；Reset 按鈕清空未推送數據；推送按鈕縮細放航班列表行右邊 |
| v1.05 | 2026-10-13 | 所有航班可改實付（有值「改實付」/冇值「補實付」）+ 推送成功後自動 reload cathay.json + BASE_PATH 絕對路徑（修 dev/ GitHub Pages 404） |
| v1.04 | 2026-10-13 | Actions 自動重生 cathay.json：推送實付後用 tenant token 讀飛書全部數據重算並上傳（version 自動 +0.01），HTML refresh 即時見最新，唔使再跑 J00 |
| v1.03 | 2026-10-13 | 實付推送功能：航班可編輯「Y HK$」實付價（IF NULL）+ 儲存加密 GitHub Token（XOR+Base64 存 localStorage）+ 推送實付經 GitHub Actions Bridge 寫入飛書多維表格 |
| v1.02 | 2026-10-13 | 數據更新：沖舅父由八月東京 NRT 行程移至五月大阪 KIX 行程（CX596/CX506 加入沖舅父；CX526/CX509 移除沖舅父） |
| v1.01 | 2026-10-12 | 首個 GitHub 部署。3 Tab 結構 + 航班排序 dropdown + 地圖 filter（combobox/slider/dropdown）+ 新 LOGO + 刪機場方格 + 乘客「全部乘客」選項 + 機場「涉及 A 航班」邏輯 |
| v1.00 | 2026-10-12 | 本地 Prototype（localhost:8773 測試版） |

### 版本規則

- 初始版本：v1.00
- 每次更新 +0.01
- HTML 頂部顯示 `v{版本號}`
- README.md 必須記錄每次更新日期同改動內容

---

## 外部連結

- **GitHub Pages**: https://hkharrycheng.github.io/cathay-tools/
- **數據源**: [Cathay Tickets Dashboard](https://feishu.doubao.com/base/C2x4byTkEaN3Ths9FXwcagDSn5e)

---

## License

MIT License

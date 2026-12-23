# 復原者手機維修 — 內部系統總目錄

> 給 Claude 的地圖：先讀這份，再只打開跟任務有關的檔案，不要整包翻。
> 細節在 `docs/`：資料表欄位看 `docs/firestore.md`、LINE 機器人看 `docs/line-webhook.md`、業務規則看 `docs/business-rules.md`。

## 這是什麼
老闆 Mark 自己的兩間店（**楠梓店**、**德賢店**）的內部系統。全部是純前端靜態網頁，放在 GitHub Pages：
`https://a0900038552-coder.github.io/-warranty/`
沒有建置流程、沒有 npm：直接改 HTML/JS，push 到 `main` 就上線。

## 技術
- 前端：單一 HTML 檔（樣式、程式都寫在同一個檔案裡）＋ `care/` 底下幾個共用的 ES module
- 資料庫：Firebase Firestore ＋ Firebase Auth（Email 密碼登入），**只用免費 Spark 方案**（每天 5 萬次讀取上限 → 能省讀取就省，見 `care/cache.js`）
- 後端：Google Apps Script（`care/line-webhook.gs`，要手動貼到 GAS 再部署，不會因為 push 而更新）
- 外部：LINE Messaging API（兩店官方帳號＋復原者Ai機器人；**兩店 webhook 先進 Cloudflare Worker 的 Gemini 小幫手再轉給 GAS**，見 `docs/line-webhook.md`）、LINE LIFF（預約表單）、SheetJS（Excel 匯入匯出）、html2canvas（報表存成圖）

## 三個 Firebase 專案（不要搞混）
| 專案 ID | 給誰用 | 用到的頁面 |
|---|---|---|
| `care-warranty` | **主力**：新保固 CARE+、每日登打、報價、庫存、退貨待辦、LINE 機器人 | `care/*`、`line-webhook.gs` |
| `warranty-system-4d18d` | 舊保固系統（1 萬多筆舊紀錄）＋員工系統＋打卡 | `warranty-system.html`、`staff-system.html` |
| `warranty-branch-65608` | 其他分店（小港・瑞隆・屏東）的保固系統 | `warranty-branch.html` |

## 檔案地圖
### `care/` — 主力系統（`care-warranty`）
| 檔案 | 功能 | 寫入的資料表 |
|---|---|---|
| `index.html` | 保固管理（Repair CARE+）：查保固、手動新增、Excel 匯入、預約管理（含 📞 新增電話預約，經 GAS 寫入）、預約時段管理、LINE 綁定狀態 | `records`、`slot_blocks` |
| `ledger.html` | 每日登打（銷售報表）：輸入時自動存檔，並**自動連動**保固、調貨、購物金 | `ledger`、`ledger_meta`、`ledger_cash`、`ledger_bak*`、`settings/staff`、`records`、`transfers`、`credit` |
| `quotes.html` | 報價查詢（報價小幫手／復原者Ai機器人記下的群組報價） | `quotes` |
| `stock.html` | 中古機庫存；自動整理 LINE「中古機現貨」清單（官網中古機頁 `used-phones` repo 也讀同一份，含照片與公開驗機表）；LINE 訂金對帳（收到訂金／取消保留） | `used_stock`、`settings/used_showcase`、`reservations` |
| `acc.html` | 配件管理：新增配件、勾適用機型／通用／充電線接頭、上傳照片；自動整理官網配件清單 | `accessories`、`settings/acc_showcase` |
| `models.js` | **手機機型清單唯一來源**＋配件相容判斷（`findModel`、`fits`）；配件管理和官網（used-phones）共用，新機上市在這裡加 | — |
| `photos.html` | 公開的中古機照片頁（LINE 卡片「看全部照片」開這頁；只顯示網址帶的雲端硬碟照片，不讀資料庫） | — |
| `watch.html` | ⚠️ 注意客人：經常預約不來、保留逾期未取等紀錄（手動記＋預約「未到」自動記）；別的頁面輸入電話會跳 ⚠️ | `watchlist` |
| `notes.html` | 退貨／待辦：廠商購物金、兩店調貨欠條、待辦 | `credit`、`todos`、`transfers` |
| `line-webhook.gs` | GAS 後端：LINE webhook、CARE+ 綁定、預約、官網維修查價（`?action=prices`，讀 Google 試算表「復原者維修價目表」）＋客人傳「【線上估價】」回報價卡（客人在 LINE 只打「電池／螢幕」也會問型號再回卡；店員私訊機器人「報價 編號 金額」存師傅報價，客人打「預約」就跳已填好型號價格的預約表單）、自動回覆（讀 Google 試算表；店員私訊機器人「停用回覆 名字」可讓機器人暫停回某位客人 20 分鐘；「選單 名字」推預約／看中古機現貨按鈕給客人）、報價機器人、比價爬蟲、每週備份（週日凌晨） | 見 `docs/line-webhook.md` |
| `rules.js` | **保固規則唯一來源**（分類、天數、退修）— 保固系統和每日登打共用 | — |
| `transfer.js` | 解析「楠梓店調貨：xx」「還貨」並配對銷帳 | — |
| `credit.js` | 購物金入帳：決定「支出:廠商購物金入帳 X」要歸檔哪些退貨／使用紀錄（湊剛好 X，沒用完的留著） | — |
| `watch.js` | 注意客人共用：`checkPhone`（1 支電話只讀 1 筆、30 分鐘快取）、`fillWatch`、`addWatch`；保固系統、每日登打、中古機庫存都有用 | — |
| `cache.js` | 省讀取：舊資料一天只讀一次 | — |
| `guard.js` | 登入回報給 GAS；新裝置登入會通知老闆 LINE；名單外帳號踢出 | — |
| `pin.js` | 分店密碼（防手滑改到別間店，**不是**資安） | — |
| `ask.js` | 取代 `confirm()` 的頁內確認視窗（內嵌瀏覽器會擋 confirm） | — |
| `firestore.rules` | 資料庫權限：只有白名單 Email 可讀寫；例外：`settings/used_showcase`、`settings/acc_showcase` 公開可讀（官網中古機／配件頁用）（要到 Firebase 主控台手動發布） | — |
| `terms/` | 兩店保固條款圖（LINE 機器人會傳），換圖要改 GAS 的 `TERMS_VER` | — |
| `cards/`、`richmenu*.jpg` | LINE 配件卡片、圖文選單圖 | — |

### 根目錄與其他資料夾
| 檔案 | 功能 |
|---|---|
| `warranty-system.html` | 舊保固系統（`warranty_records`），計畫之後匯入 `care/` |
| `warranty-branch.html` | 小港・瑞隆・屏東分店保固系統 |
| `staff-system.html` | 內部系統 V2（員工、請假、公告、薪資…）。公告只記已讀（不簽名），可設重要置頂；主管可直接幫員工排假；內部信件只有寄件人／收件人／主管看得到，員工寄給管理層會經 GAS `staffMail` 即時 LINE 通知老闆；GAS `staffDigest` 每天 12:00、22:30 傳彙整（含本月每人加班分鐘數：打卡超過下班時間，正職看指令碼屬性 `STAFF_OFF_TIME` 預設 21:00、PT 看排班）；庫存管理、調料申請、Google 帳號連結／日曆同步／雲端硬碟上傳、申請項目「薪資條」「生日禮金」、待辦頁缺卡總覽已於 2026-12-23 刪除（舊資料還在資料庫）；不常用的區塊（卡片加 `data-fold`）預設收起，點標題展開，展開狀態記在該手機；特休（週年制）／補休帳戶（加班申請選換補休，主管核准自動入帳）；PT 週班表（PT 未打卡只看有班的日子、薪資工時早到從排班時間算；PT 可選時薪或約定日薪）；假表有「人員表」（共用假表一律顯示「休假」，假別和事由只有本人和主管看得到）；「請假」分頁有「🕒 補休紀錄」（個人補休帳本：本人看自己、主管選人看）；手機行事曆訂閱（GAS `staffIcs_`）；員工管理有輔導紀錄與職級表（等級帶出薪資）；薪資管理有「每月結算」（績效評分 8 項與績效獎金已刪，獎金用「其他加項」）（檢查待處理事項 → 試算自動帶加班費與 12 月補休折現 → 結算鎖定）；員工在「🧾 我的薪資單」看自己已結算的薪資單；離職：員工在「申請」填離職申請表（選填、送出前要勾確認＋倒數），只有區經理能核准，核准後產生離職 PDF（申請表＋基本資料＋打卡／請假／薪資等紀錄），帳號封存、不能恢復在職 |
| （打卡） | 打卡在 `staff-system.html` 的「打卡」分頁（`attendance`；獨立打卡機頁 `checkin.html` 已於 2026-12-23 刪除）；主管在員工月曆點某天可直接補登上下班，記下誰補的；區經理免打卡：不提醒、不列入缺卡／彙整。店內 WiFi（可登記多個 IP）或定位在店附近其中一個符合就能打；都不符合仍可打，但要填原因、標「異常打卡」 |
| `firestore-staff.rules` | 舊專案 `warranty-system-4d18d`（員工系統、打卡機、舊保固）的資料庫規則：權限在資料庫擋（自行註冊只能是待審核一般員工、員工資料與薪資只給主管、打卡用伺服器時間）。要到 Firebase 主控台手動發布 |
| `booking/index.html` | LINE LIFF 預約表單（圖文選單「立即預約」），送出後由 GAS 建立 `bookings`；在 LINE 以外打開（FB 粉專給的連結 `?src=fb&store=nanzi\|dexian`）會變網頁模式：可選門市、直接送 GAS `webBooking_`，門市打電話確認 |
| `sell/index.html` | 舊手機收購估價（含 iPhone，**只從 LINE 給連結，不放官網**）：`?store=nanzi\|dexian`，選機型／容量／外觀等看參考收購價 → 一鍵傳「【中古機估價】」到該店 LINE → GAS `buyQuote_` 回估價卡。價格在維修價目表試算表的「中古機收購」「收購扣款」分頁 |
| `booking/order.html` | 中古機線上訂單：`?t=` 填單（檢測報告、IMEI 只顯示末 4 碼、流程、注意事項、禮包、付款方式、同意）→ GAS 建 `reservations`；`?k=` 查看訂單／下載 PDF |
| `dm/` | 2026 秋冬配件 DM 網頁＋圖 |

## 專案規則（改程式時一定要遵守）
1. **改了資料結構（新增／改名資料表或欄位）→ 同一次 commit 更新 `docs/firestore.md`**；新增資料表還要加進 GAS 的 `BACKUP_COLLECTIONS`。
2. **新增檔案或功能 → 更新本檔的檔案地圖。**
3. **保固規則只改 `care/rules.js`**，不要在頁面裡另寫一套。
4. **改了 `care/*.js` 共用模組 → 把所有 import 它的頁面的 `?v=日期` 一起改掉**（不然手機會讀到舊快取）。目前用法：`./rules.js?v=20261115b`。
5. **省讀取額度**：不要每次開頁就整批 `getDocs`；很少變動的資料用 `cachedDocs()`，即時資料用條件查詢（例如只查當月 `bm`）。
6. **確認視窗一律用 `ask()`**，不要用 `confirm()` / `alert()`。
7. **CARE+ 新系統和舊保固系統分開**，不要為了新功能去改 `warranty-system.html`。
8. `line-webhook.gs` 改完要提醒老闆：**貼到 Apps Script → 部署新版本**；`firestore.rules`、`firestore-staff.rules` 改完要提醒**到 Firebase 主控台發布**（兩個是不同專案）。
9. 機密（LINE token、機器人密碼）放 GAS 指令碼屬性，**不要寫進程式碼**（這個 repo 是公開的）。
10. 介面文字一律繁體中文、台灣用語；給老闆看的提示要白話。
11. 新增員工帳號：Email 要加進 `firestore.rules` 白名單才進得去，並在 `care/pin.js` 的 `HOME` 設定他的預設分店（GAS 的 `ALLOWED_EMAILS` 也要加）。

## 常見任務 → 該看哪裡
- 保固天數／品項分類不對 → `care/rules.js` ＋ `docs/business-rules.md`
- 每日登打欄位、毛利、分潤 → `care/ledger.html`（`FIELDS`、`SPLIT`、`save()`、`syncWarranty()`）
- LINE 回覆、預約、CARE+ 綁定 → `care/line-webhook.gs`（`handleEvent_`、`bindCare_`、`handleBooking_`）
- 電話預約（網頁新增／私訊機器人）解析錯 → `line-webhook.gs` 的 `parsePhoneBooking_`、`createPhoneBooking_`；網頁表單在 `care/index.html` 的 `pbAdd`
- 師傅報價／客人打「預約」沒帶價格 → `line-webhook.gs` 的 `staffQuoteCmd_`、`bookWordReply_`；表單在 `booking/index.html` 的 `applyPrefill`
- 按了手動聊天機器人還在回 → `line-webhook.gs` 的 `manualCmd_`、`isManual_`（LINE 後台的手動聊天 webhook 收不到，要私訊機器人「停用回覆 名字」，「開啟回覆 名字」恢復）
- 報價機器人解析錯 → `line-webhook.gs` 的 `parseQuoteLines_`、`lookupQuotes_`（`quotes.html` 也有一份 `parseQuoteLines_`，兩邊要一起改）
- 官網查價／LINE 線上估價卡價格不對 → Google 試算表「復原者維修價目表」；程式在 `line-webhook.gs` 的 `priceBook_`、`estimate_`、`onlineQuote_`
- 收購估價價格／扣款不對 → 試算表「中古機收購」「收購扣款」分頁；程式 `line-webhook.gs` 的 `buyBook_`、`buyEstimate_`、`buyQuote_`（`sell/index.html` 的 `calc()` 同一套，兩邊一起改）
- 比價網站爬不到 → `line-webhook.gs` 的 `WEB_SOURCES`、`refreshWebPrices`

# 資料表（Firestore）

> 改了資料結構一定要同步更新這份。日期欄位一律 `YYYY-MM-DD` 字串；時間戳一律 ISO 字串；金額多半存成字串（使用者打什麼就存什麼，計算時才轉數字）。
> 「誰寫」：網頁 = 員工登入後在瀏覽器寫入；GAS = `care/line-webhook.gs` 用機器人帳號（GAS 指令碼屬性 `BOT_EMAIL`，2026-12 起改用自己網域 `linebot@gmfix.com.tw`；舊的 `linebot@grandmasterfix.com.tw` 網域不是自己的，2026-12-21 已在 Firebase 停用並移出白名單）經 REST API 寫入。

## 專案 `care-warranty`（主力）

### `records` — 保固紀錄
誰寫：`care/index.html`（手動／Excel 匯入）、`care/ledger.html`（每日登打自動建立，doc id = `L` + ledger id）
| 欄位 | 說明 |
|---|---|
| `branch` | `楠梓店` / `德賢店` |
| `repairDate` | 保固起算日（交機日；品項開頭有寫日期就用那天，見 `dateFromType`） |
| `bookedDate` | 登打（入帳）日 |
| `name`, `phone` | 客人；`phone` 正規化成 `09xxxxxxxx` |
| `type` | 原始品項文字，例 `11/1 13 電池/雄1028` |
| `category`, `baseDays`, `careDays` | 主項目（保固最長那項）的分類與天數 |
| `items[]`, `itemsCode` | 每個項目 `{category, baseDays, careDays}`；`itemsCode` 例 `battery:90:90\|screen:30:60` |
| `kind` | `repair` 或 `refund`（退修，另多 `origDate`、`origItem`，天數皆 0）。有對應退修的維修＝保固（含 CARE+）作廢（保固系統 `refundsOf()`、GAS `refundedBy_()`，兩邊比對規則要一致） |
| `notifiedAt/By` | 退修紀錄：已用 LINE 通知客人保固終止的時間／員工（GAS `refundNotice_`） |
| `price`, `note`, `followup` | |
| `careManual` | 人工啟用 CARE+ |
| `source` | `manual` / `ledger` / 匯入 |
| `ledgerId` | 來自每日登打時對應的 `ledger` id |
| `createdAt/By`, `updatedAt/By` | |

### `care_bindings` — CARE+ 綁定（GAS 寫）
`phone`, `branch`, `lineUserId`, `boundAt`, `source: 'line'`。客人在 LINE 傳電話，維修日後 `CARE_BIND_WINDOW_DAYS`（14）天內可綁。

### `line_users/{lineUserId}` — LINE 好友狀態（GAS 寫）
`status`: `friend` / `blocked`、`branch`, `phone`, `updatedAt`。封鎖時 CARE+ 延長部分暫停，重新加好友自動恢復。

### `bookings` — 預約（GAS 寫、保固系統頁面處理）
`branch`（可轉店，轉過會有 `transferredFrom`、`transferredAt`）, `store`(`nanzi`/`dexian`，客人當初用哪個官方帳號預約，LINE 通知一律從這個帳號傳), `lineUserId`, `name`, `phone`, `model`, `issues`, `wish`(希望時間), `note`,
`status`: `pending` → `proposed`（店家提議改時間，`proposedTime`）→ `confirmed`（`confirmedTime`；`price` 確認時填的預估金額，可為區間文字，會寫進給客人的確認訊息；客人從「師傅報價」預約表單送出時建立就帶 `price`，`note` 多一行「師傅報價：…」）；或 `declined`（`declineReason`）；到店後 `done` / `noshow` / `cancelled`（這三種不通知客人）；`createdAt`, `updatedAt/By`。
同時寫一份到 Google 試算表（指令碼屬性 `BOOKING_SHEET_ID`）。
**📞 電話預約**：`source: 'phone'`、`lineUserId: ''`、`via`（`web`＝保固系統「📞 新增電話預約」／`bot`＝私訊復原者Ai機器人）、`createdBy`（員工 Email 或 `LINE:老闆`／`LINE:店員xxxx`）；建立時直接 `status: 'confirmed'`、`confirmedTime`＝`wish`，可帶 `price`。沒有 LINE → 任何操作都不傳訊息；改時間用 `reschedule`（直接改 `confirmedTime`）。

**🌐 網頁預約**（預約表單在 LINE 以外打開，例如 FB 粉專 Muse AI 給的連結；GAS `webBooking_`）：`source: 'web'`、`lineUserId: ''`、`via`（網址 `src` 參數，`fb`＝FB 粉專，其他＝`web`）、`status: 'pending'`，可帶 `price`。門市打電話確認後按「✅ 已電話確認」（`confirm`，不傳 LINE）；建立時用復原者Ai通知老闆。

### `slot_blocks` — 不開放預約的時段
`branch`, `date`, `slot`, `by`, `at`。LIFF 表單經 GAS `?action=blocks&store=` 讀取。

### `ledger` — 每日登打（銷售報表）每一列
| 欄位 | 說明 |
|---|---|
| `bm` | `分店_YYYY-MM`，例 `楠梓店_2026-11`（查詢都用它篩當月） |
| `branch`, `date`, `order` | |
| `used` | 品項有「中古機」＝true（收購、售出列）。中古機庫存頁只查 `used==true`，不讀整月報表。`ledger.html` 存檔／Excel 匯入時自動標；庫存頁每天一次補標這個月和上個月漏掉的 |
| `item` | 品項（特殊寫法見 `docs/business-rules.md`：退修、調貨、支出、購物金入帳） |
| `amount`, `cost` | 金額、成本（退修：金額負、成本正） |
| `recv`, `handler` | 接待人、經手人（員工編號） |
| `note`, `phone`, `ticket` | 備註、電話、單號（`ticket` 去掉結尾 R/S 當作保固的客人名稱） |
| `imported`, `importFile` | 從舊 Excel 匯入的列（不再自動建保固） |
| `createdAt/By`, `updatedAt/By` | |

### `ledger_meta/{bm}` — 每月設定
`carry`（承上月金額）、`printedTo`（已列印到哪天）、`updatedAt/By`。

### `ledger_cash/{分店}_{日期}` — 每日點錢（不出現在傳出去的報表圖）
`bm`, `branch`, `date`, `safe`, `drawer`, `extra`, `credit`。

### `ledger_bak/{bm}`、`ledger_bak_rows` — Excel 匯入前的備份（可一鍵還原）
`ledger_bak_rows` id = `{bakId}__{kind}__{原 id}`，`json` 存原資料。

### `settings/staff` — 員工名單（編號↔姓名）
`list`, `updatedAt/By`。

### `transfers/{ledger id}` — 兩店調貨欠條（由 ledger 自動產生）
`kind`(`borrow`/`return`), `debtor`, `creditor`, `part`, `qty`, `date`, `ledgerId`, `ledgerBranch`, `note`, `cost`, `settled`, `settledAt/By`。

### `credit` — 廠商退貨／換貨（購物金、月結）
`kind`(`return` 退貨 / `use` 使用購物金 / `exchange` 換貨，不算錢), `branch`, `supplier`, `item`, `amount`, `note`, `date`,
`checked`/`checkedAt`/`checkedBy`（核銷＝處理好了，畫面上畫刪除線但不歸檔）, `settledOn`（按「結算」選的結算日；已核銷的一起歸檔）,
`done`/`doneAt`/`doneBy`（已歸檔）, `postId`（被哪一列 ledger「購物金入帳」歸檔）。入帳金額＝已使用的購物金；歸檔全部 `use`＋加總剛好等於入帳金額的 `return`（`care/credit.js` 的 `pickPost`），沒用完的退貨保留。

### `settings/suppliers` — 廠商類型
`monthly`: 月結廠商名稱陣列（預設 `謝廣雄`、`上湛`）；不在名單的是購物金廠商。月結廠商的退貨從月結帳款扣，不影響點錢。

### `todos` — 待辦
`text`, `branch`, `done`, `doneAt/By`, `createdAt`, `by`。

### `quotes` — 報價紀錄（GAS 機器人從 LINE 群組記、或 quotes.html 手動加）
`ts`, `date`, `who`(`me`/`peer`), `speaker`, `group`, `groupId`, `model`, `modelKey`, `part`, `price`, `raw`(原文), `review`, `kind`, `target`(報給誰), `asker`, `msgId`。

### `web_prices` — 同業網站價格（GAS 每天 06:00 爬）
id = `{來源key}_{hash}`；`src`, `site`, `model`, `modelKey`, `item`, `part`, `price`, `run`, `updated`。來源見 GAS `WEB_SOURCES`。

### `used_stock` — 中古機庫存
`date`, `branch`, `model`, `cost`(收購成本), `imei`, `cond`, `price`, `minPrice`, `note`, `manual`, `color`, `battery`, `acc`, `waterproof`, `box`, `cable`, `status`, `check`(驗機表：ver, carrier, account, orig, look, screen, touch, grade, bio, cell, wifi, bt, fcam, rcam, btn, spk, mic, port, qi, nfc, prox, light, battery, days 本店保固天數（預設 30）, memo, date, by), `lineHide`(不在 LINE 上架), `photos`(照片的 Google 雲端硬碟檔案 ID 陣列，第一張是封面), `createdAt/By`, `updatedAt/By`。

### `accessories` — 配件商品（`acc.html` 配件管理）
`name`, `cat`（手機殼／保護貼／鏡頭貼／充電線／充電器／行動電源／耳機／掛繩・其他）, `price`, `avail`（現貨／可調貨）, `order`（排序）, `desc`（客人看得到的說明）, `all`（通用＝所有手機）, `conn`（充電線接頭 USB-C／Lightning，同接頭手機自動配對）, `models`（適用機型，名稱來自 `care/models.js` 的 `MODELS`）, `photos`（雲端硬碟檔案 ID，或 https 開頭的圖片網址，例如廠商商品圖；第一張封面）, `note`（內部備註，不公開）, `cost`（進貨成本，不公開）, `vendor`／`vendorCodes`（廠商與廠商商品代號，批次匯入時寫入，不公開）, `hide`（先不上架）, `createdAt/By`, `updatedAt/By`。

### `settings/acc_showcase` — 官網配件清單
`json`（沒勾 `hide`、有售價的配件：id, name, cat, price, avail, all, conn, models, photos, desc；**不含** note）、`count`、`updatedAt/By`。`acc.html` 資料有變就自動重寫；官網（repo `used-phones`）用 Firestore REST 讀這 1 筆（`firestore.rules` 開放公開讀取）。

### `watchlist` — 注意客人（經常預約不來、保留逾期未取、付款／糾紛等）
文件 ID＝09 開頭 10 碼電話；只有 LINE、沒有電話的用 `L_<LINE userId>`（查詢只要 getDoc 1 筆）。
`phone`, `name`, `entries`[陣列：`date`, `branch`, `type`（預約未到／保留逾期未取／付款問題／退換貨糾紛／其他）, `note`, `by`, `at`, `ref`（booking:<id>／resv:<id>）], `count`, `lastAt`, `updatedAt/By`。
來源：`watch.html` 手動記；保固系統預約按「未到」自動記；庫存頁取消保留時可選擇記「保留逾期未取」。共用模組 `care/watch.js`（`checkPhone` 每支電話 30 分鐘內只讀 1 次）。只寫客觀事實（個資，只給店內同事看）。

### `reservations` — LINE 中古機訂金保留
`usedId`(庫存那台的 id), `model`, `branch`, `price`, `deposit`(5000 以下 1000，每 5000 加 1000), `method`(bank／linepay), `last5`(客人匯款帳號末五碼), `userId`(LINE), `store`(nanzi／dexian，哪個官方帳號), `name`(LINE 名稱), `bundle`, `bundleDesc`, `bundleAdd`(禮包加價), `bundleValue`(禮包原價，客人個人因素取消／逾期時從訂金扣), `refund`(取消時應退金額), `cancelReason`, `reminded`(到期前一天已提醒；延長時改回 false), `status`(pending 待對帳 → paid 保留中 → done 已取機／cancelled／expired 逾期未對帳自動取消), `confirmBy`(待對帳期限：下一個營業日 15:00，週日順延週一), `orderNo`(訂單編號 U+月日+3 碼), `viewKey`(訂單查看連結的鑰匙), `reported`(線上訂單：客人是否已回報付款；false＝等付款), `lineName`, `imeiMasked`, `agreedAt`(勾同意條款的時間), `holdUntil`(YYYY-MM-DD), `source`(store＝店員現場保留，沒有 userId；沒有這欄＝LINE), `phone`, `note`, `holdDays`(3/7/14/21/30，可延長累加), `method` 現場另有 cash／pxpay／none, `createdAt`, `paidAt/By`, `cancelledAt/By`, `doneAt/By`, `updatedAt/By`。
LINE 的由 GAS 建立、現場的由 `stock.html`「🔒 現場保留」直接建立（status 直接是 paid）；店員在 `stock.html` 按「收到訂金／取消保留」（經 GAS `?action=resv` 通知客人）；每日登打賣出後庫存頁自動改 done。有 pending／paid 的機子不會出現在 LINE 現貨。

### `settings/used_showcase` — LINE 中古機現貨清單
`json`（在庫＋有建議售價＋沒勾 `lineHide` 的機子：id, model（機型前的 `*` 會拿掉）, peer（機型前打 `*`＝跟同行調來賣的）, branch, price, color, cond, battery, waterproof, box, cable, acc, photos, check（公開驗機表：battery, days, date 與各檢測項目；**不含** IMEI、memo、by）；**不含**成本、IMEI、最低價）、`count`、`updatedAt/By`。由 `stock.html` 開頁時自動整理，清單有變才寫；GAS `usedShowcase_` 讀這 1 筆組成 LINE 卡片；官網中古機頁（repo `used-phones`）也用 Firestore REST 直接讀這 1 筆（`firestore.rules` 對這筆開放公開讀取）。

### 備份
GAS `backupFirestore()` 每月 1 號 03:00 把資料表備份到 Google Drive。清單在 GAS 的 `BACKUP_COLLECTIONS`。

## 專案 `warranty-system-4d18d`（舊）
- `warranty_records` — 舊保固系統（`warranty-system.html`），1 萬多筆，之後要匯入 `care-warranty/records`
- `employees`, `attendance`, `store_settings` — 打卡與員工系統（`staff-system.html`）
  - `employees.weeklyOff`：固定休假日，數字陣列（0=週日…6=週六），這些日子不算沒打卡
  - `attendance.viaWifi`（是否連店內 WiFi）、`abnormal`／`abnormalReason`（不在店內 WiFi 也不在店附近仍打卡，原因最多 200 字）
  - `attendance.manual`（補打卡／主管補登）、`manualBy`／`manualByUid`（誰補的）、`manualAt`（補登時間）、`manualReason`（原因）；店長不能補登自己的卡，只有區經理可以
  - `store_settings.authorizedIPs`：店內 WiFi 對外 IP，可多個（舊欄位 `authorizedIP` 仍會一起看）
  - `announcements.important`：重要公告（置頂、員工登入先跳出）；只記 `reads`，2026-12 起不再用 `confirms`（簽名）
  - `leave_requests.type` 可用：排休調整（畫面顯示「休假」）、特休、補休、事假、病假、生理假、公假、婚假、喪假、其他；主管幫員工排的假直接 `approved`，並記 `scheduledBy`（主管名字）
  - `internal_mails`：只有寄件人、收件人（`receiverUid`）、主管讀得到；員工寄的 `direction: to_management` 不能帶 `receiverUid`
  - `inventory_items`、`inventory_transactions`、`material_transfers`：2026-12 停用（改用正航），只剩主管能讀
  - `leave_requests.hours`（選填）：特休／補休請半天或幾小時（只限單日）；沒填＝每天 8 小時
  - `staff_requests` 加班：`category: '加班'`、`otDate`、`otHours`（0.5～12）、`otChoice`（`comp` 換補休／`pay` 領加班費）；主管核准換補休時自動建 `comp_leave/ot_<申請單ID>`
  - `comp_leave` — 補休帳戶異動：`uid`、`name`、`store`、`hours`（正＝加、負＝扣）、`date`、`reason`、`source`（`overtime`／`adjust`）、`requestId`、`by`、`createdAt`。餘額＝當年 `hours` 合計 − 當年核准的補休假單時數；年底沒休完要折成加班費。員工讀自己的、主管寫
  - `shifts/{uid}_{日期}` — PT 班表（一人一天一班）：`uid`、`name`、`store`、`date`、`start`、`end`（HH:MM）、`by`、`updatedAt`。員工讀自己的、主管排。PT 的未打卡提醒、每日彙整、薪資工時都看這張
  - `store_settings/shift_templates` — 常用班別 `list: [{name,start,end}]`
  - `coaching_records` — 輔導紀錄：`uid`、`name`、`store`、`date`、`kind`（輔導／口頭提醒／書面警告／表揚／其他）、`title`、`content`（≤3000 字）、`deadline`、`shared`（給員工看）、`staffReadAt`、`by`、`byUid`、`createdAt`。主管看全部；`shared: true` 的本人看得到、只能按已讀
  - `resignation_requests` — 離職申請：`uid`、`name`、`store`、`requestedDate`（最後上班日）、`status`（pending／approved／rejected）、`type`（`self` 自請／`dismissed` 區經理直接設離職）、`form`（離職申請表，全部選填：`reason`、`detail`、`handover`、`returnItems`、`phone`、`email`、`docs`、`suggest`）、`processedBy`、`processedAt`。員工送出後不能改、不能撤回；只有區經理能核准／駁回
  - `employees.ptPayMode`（PT 計薪方式：`hourly` 時薪＝打卡時數 × `hourlyRate`；`daily` 約定日薪＝有上下班打卡的天數 × `dailyRate`）、`dailyHours`（約定每天工時，檢查最低工資與算加班時薪用）。`salary_records` 會記 `ptPayMode`、`ptWorkDays`
  - `employees.departedAt`（最後上班日）、`departReqId`（離職申請單 ID）、`departPdfAt`（最後一次產生離職 PDF）。`status: '離職'` 只能由區經理設定，設了就不能改回（封存），離職員工只剩「下載離職檔案 PDF」
  - `private_settings/ics` — 手機行事曆訂閱網址的亂碼 `key`（只有主管讀寫；GAS `staffIcs_` 用它驗證）
  - `private_settings/grade_table` — 職級表 `levels: { 等級名: { base, allowance, tech, rule } }`（只有主管）；員工資料選等級會把合計＋`employees.payAdjust` 填進 `baseSalary`
  - `employees.payAdjust`（個人加減）、`certs`（證照／技術認證文字）、`levelHistory`（陣列 `{from,to,date,by}`，改等級時自動加）
  - `salary_records/{uid}_{YYYY-MM}` — 每月薪資單（2026-12 起固定文件 ID；更早的是 add() 產生的試算紀錄）：試算欄位＋`status`（`draft` 草稿／`final` 已結算）、`finalizedBy`、`finalizedAt`、`unlockLog`（解鎖紀錄）、`compPayoutHours`（12 月到期補休折現時數，結算時同步建 `comp_leave/payout_{uid}_{年}` 扣掉）、`staffReadAt`。員工只讀得到自己 `final` 的，只能寫 `staffReadAt`
- `announcements`, `internal_mails`, `leave_requests`, `resignation_requests`, `staff_requests`, `salary_records`, `typhoon_days`, `comp_leave`, `shifts`, `coaching_records`, `private_settings`, `inventory_items`, `inventory_transactions`, `material_transfers` — 內部系統 V2（`staff-system.html`）

## 專案 `warranty-branch-65608`
- `warranty_records` — 小港・瑞隆・屏東分店保固（`warranty-branch.html`）

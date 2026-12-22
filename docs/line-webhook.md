# LINE 機器人後端（`care/line-webhook.gs`）

Google Apps Script，一支程式處理所有 LINE 事件。**改完要手動貼到 Apps Script 並「部署 → 管理部署 → 新版本」**，push 到 GitHub 不會更新它。

## 入口與路由
| 呼叫 | 處理函式 | 用途 |
|---|---|---|
| `POST ?store=nanzi` / `?store=dexian` | `handleEvent_` | 兩店官方帳號 webhook |
| `POST ?store=quote` | `handleQuoteWebhook_` → `quoteEvent_` | 復原者Ai機器人（報價小幫手）群組訊息 |
| `POST ?action=staff` | `staffAction_` | 員工在保固系統按預約「確認／改時間／婉拒」→ Push 給客人 |
| `POST ?action=phoneBooking` | `phoneBookingWeb_` | 保固系統「📞 新增電話預約」→ 建 `bookings`（source=phone，已確認，不傳 LINE） |
| `POST ?action=login` | `loginAlert_` | `guard.js` 登入回報，新裝置通知老闆 |
| `POST ?action=refundNotice` | `refundNotice_` | 保固系統退修卡片按「LINE 通知客人」→ 用該店官方帳號 Push 保固終止通知給有綁定的客人；寫 `records.notifiedAt` |
| `POST ?action=usedPhoto` | `usedPhoto_` | 庫存頁／配件頁上傳、刪除照片（雲端硬碟） |
| `POST ?action=resv` | `resvAction_` | 庫存頁處理保留（收到訂金／取消／已取機）→ 通知客人 |
| `POST ?action=orderSubmit` | `orderSubmit_` | `booking/order.html` 送出預約看機 → 建 `reservations`（加鎖，同一台不會被兩人同時訂走） |
| `GET ?action=blocks&store=` | `blocksFor_` | LIFF 預約表單讀不開放時段 |
| `GET ?action=manualCheck&u=` | `isManual_` | Cloudflare 小幫手在問 Gemini／關鍵字表前先問：這位客人是不是「停用回覆」中 |
| `GET ?action=orderGet&t=` | `orderGet_` | 訂單頁資料（商品、驗機表、IMEI 只顯示末 4 碼） |
| `GET ?action=orderView&k=` | `orderView_` | 查看訂單／PDF |
| `GET ?action=ics&k=` | `visitIcs_` | 預約看機的行事曆檔 |
| `GET ?action=showcase` | `showcasePublic_` | 官網公開清單（中古機＋配件，5 分鐘快取） |
| `GET ?action=prices&store=楠梓店` | `pricesPublic_` | 官網維修查價：門市清單＋該店價格（只給「官網顯示」不是「否」的機型，10 分鐘快取） |
| `GET ?action=buyback` | `buybackPublic_` | 收購估價頁 `sell/`：有填價格的機型＋扣款規則（試算表「中古機收購」「收購扣款」分頁，第一次讀自動建立；10 分鐘快取） |
| `GET ?action=basicIds` | `basicId_` | 兩店 LINE 基本 ID |
| `GET ?action=autoReplyTest&store=&q=` | — | 測試某句話會不會觸發自動回覆（不傳訊息） |

員工用的 POST 都帶 Firebase `idToken`，GAS 驗證後要在 `ALLOWED_EMAILS` 名單上才放行。
兩店 webhook 若設了指令碼屬性 `STORE_KEY`，網址要帶 `&k=<STORE_KEY>`（`setupStoreKey` 產生；先改 LINE 後台網址，再設屬性）。
一次性設定 `setupAutoReply`、`setupDeposit`、`setupResvReminder`、`setupVisitReminder`、`addTransferReply` **不開放網址呼叫**，要在 Apps Script 編輯器選函式 →「執行」。

## 主要功能 → 函式
- **CARE+ 綁定**：客人傳電話／「CARE+ 09…」→ `bindCare_`（寫 `care_bindings`、`line_users`）
  - 客人按「CARE+延保」後 15 分鐘內（快取 `care_wait_<userId>`），訊息裡只要有一支手機號碼（0912-345-678、我的電話0912…、+886…、全形數字都可）就直接登錄；只打數字但不是手機號碼 → 提醒輸入 10 碼手機。
  - ⚠️ 兩店 LINE webhook 其實先進 **Cloudflare Worker**（`grandmasterfix-line-bot`、`-dexian`，Gemini 小幫手），由它轉給這支 GAS。LINE 每則訊息只能回一次，Worker 的 Gemini 先回的話，這裡的 CARE+ 回覆會失敗、也不會寫資料庫。Worker 的程式不在 repo，要在 Cloudflare 主控台改。
- **封鎖／加回好友**：`handleEvent_` 的 unfollow/follow → `line_users.status`
- **預約**：LIFF 送出的文字 → `isBookingIntent_` / `handleBooking_`（寫 `bookings` ＋試算表）；客人接受改時間 → `acceptProposal_`
- **📞 電話預約**：老闆／店員私訊復原者Ai機器人「電話預約 德賢 王先生 0912345678 iPhone 15 換電池 11/28 15:00 備註:先報價」→ `parsePhoneBooking_` 解析（也吃 LIFF 那種「姓名：」分行格式；只打「電話預約」回格式說明）→ `createPhoneBooking_`（寫 `bookings`＋試算表、查注意客人）→ 回確認＋「取消這筆」（`取消電話預約 #id` → `cancelPhoneBookingBot_`）。缺分店會給「楠梓店／德賢店」按鈕重送。員工按確認／婉拒／轉店時 `staffAction_` 看到沒有 `lineUserId` 就不推播；改時間用 `type: 'reschedule'`
- **🙋 手動聊天（店員接手）**：LINE 後台的「手動聊天」webhook 收不到，所以改用指令：老闆／店員私訊復原者Ai機器人「手動」（列最近傳訊的客人）、「手動 王小明」或「手動 編號」→ 這位客人 `MANUAL_MIN`（20）分鐘內（時間到自動恢復），`handleEvent_` 不回關鍵字自動回覆、預約判讀、中古機現貨、保固說明；客人按的按鈕、LIFF 預約、訂單、綁定電話照常。「自動 王小明」／「自動 全部」恢復，「手動名單」查看。代號：「停用回覆」＝手動、「開啟回覆」＝自動、「停單」＝手動名單（例：停用回覆 王小明、開啟回覆 全部）。暫停中客人傳完整一句「看中古機現貨／中古機現貨／二手機現貨」仍會跳中古機卡片，一次暫停最多一次（`manualUsedOnce_`，記在 `MANUAL_CHAT[userId].used`）。
- **📋 選單按鈕**：老闆／店員私訊機器人「選單」（列最近客人）、「選單 王小明」或「選單 編號」→ 用客人那間店的官方帳號 Push 一則訊息，附 Quick Reply：📅 立即預約（LIFF）、📱 看中古機現貨、📞 打電話（`menuCmd_`）。每次用 1 則 LINE 每月訊息額度→ `manualCmd_`、`isManual_`、`rememberChat_`（最近客人存快取 `recent_chat` 6 小時）
- **中古機收購估價**：客人在 `sell/?store=` 選好傳「【中古機估價】機型：…／外觀：…」→ `buyQuote_` 依試算表重新計算（`buyEstimate_`：良品價 ×(1−%) − 元，無條件捨去到百位；任一選項填「到店評估」就不給價）→ 回 Flex 估價卡＋📅 預約到店估價。客人說「收購／想賣／舊機折抵」等而自動回覆分頁沒對到 → `isSellIntent_` → `sellLink_` 回估價頁連結（圖文選單送的「中古機」「二手機」仍交給 LINE 後台關鍵字）。編輯器執行 `testBuyback` 可建立／檢查分頁。
- **報價機器人**：`parseQuoteLines_`（解析「機型 零件 價格」）、`lookupQuotes_`（查價）、`contextQuotes_`（上下文記憶，CacheService）
- **同業價格**：`WEB_SOURCES`、`refreshWebPrices`（每天 06:00）；傻傻修價目是圖片，價格手動登打在 `SASA_DATA`
- **圖文選單**：`setupRichMenu`、`createMenu_`
- **備份／還原**：`backupFirestore`（每月 1 號 03:00）、`restoreBackup_`
- **員工系統（另一個專案 `warranty-system-4d18d`）**：`staffDigest`（每天 12:00、22:30 推給老闆：沒打卡（PT 只看今天有排班、而且班已經開始的）、異常打卡、待審假單／申請、員工反映未讀、本月每人加班與補休〔`staffOvertimeLines_`：當天最晚的下班卡超過下班時間的分鐘，正職用指令碼屬性 `STAFF_OFF_TIME`（預設 21:00）、PT 用排班下班時間，早到不算；另列本月核准加班分「換補休／領加班費」、補休帳戶今年剩餘（comp_leave 合計－核准補休假時數）〕；`staffDigestPreview` 只看內容不傳）、`staffMailNotify_`（`?action=staffMail`，員工寄「向上反映」→ 立刻通知老闆＋有設 `HR_EMAIL` 就寄副本；核對員工系統登入身分、每封只通知一次、每人每天最多 10 次）。`staffIcs_`（`?action=staffIcs&k=亂碼`，手機行事曆訂閱：核准的假（一律寫「休假」，不顯示假別）、公休日、PT 班表；亂碼存在 `private_settings/ics`，網頁可換新；內容 15 分鐘快取）。讀資料用 GAS 擁有者的 Google 權限（`ScriptApp.getOAuthToken`），`appsscript.json` 要有 `https://www.googleapis.com/auth/datastore` 權限

## 指令碼屬性（機密，不寫進程式碼）
`BOT_EMAIL`（機器人登入 Firebase 的帳號，2026-12-21 起設為 linebot@gmfix.com.tw；舊的 linebot@grandmasterfix.com.tw 已停用並移出白名單，所以這個屬性不能刪；換帳號時 `care/firestore.rules` 白名單要先加新的）、`BOT_PASSWORD`、`NANZI_TOKEN`、`DEXIAN_TOKEN`、`QUOTE_TOKEN`、`QUOTE_KEY`、`STORE_KEY`（兩店 webhook 暗號）、`TEAM_CODE`（店員加入暗號「我是店員XXXX」，老闆私訊機器人「店員暗號」可查）、`QUOTE_OWNER`、`QUOTE_TEAM`、`BOOKING_SHEET_ID`、`PRICE_SHEET_ID`（維修價目表，沒設用程式裡的預設 ID）、`HR_EMAIL`（員工反映副本信箱，例如 hr@gmfix.com.tw，沒設就不寄）；`STAFFMAIL_*`（已通知過的員工信件，程式自己記）；`MANUAL_CHAT`（手動聊天名單，程式自己記）；`WEB_HASH_*` / `WEB_RUN_*` / `WEB_CHECK_*` / `WEB_STALE_*` 是程式自己記的狀態。

## 額度原則
自動回覆一律用 Reply（不扣 LINE 訊息額度）；只有員工主動操作才用 Push。

## 一次性設定函式（在 GAS 編輯器手動執行）
`testSetup`、`setupRichMenu`、`setupBookingSheet`、`setupQuoteHelper`、`setupWebPrices`、`setupBackup`、`setupStaffDigest`（員工系統每日彙整）。


## 自動回覆（Google 試算表）
- 試算表：「復原者 LINE 預約紀錄」（`BOOKING_SHEET_ID`）的「自動回覆」分頁；第一個分頁仍是預約紀錄。
- 欄位：啟用｜關鍵字（「、」隔開，任一出現就回）｜分店（全部／楠梓店／德賢店）｜回覆內容｜預約項目（選填）。由上往下第一個對到的列回覆。
- 每則自動回覆下方附 Quick Reply 按鈕：「📅 立即預約」（LIFF，預填 store／issue／model；issue 取 E 欄，沒填就用 `ISSUE_RULES` 判斷客人訊息）、「📞 打電話給○○店」（`STORE_PHONE`）。按鈕被 LINE 拒收時改傳純文字（`bookingQuick_`）。
- 「自動回覆紀錄」分頁：每則私訊的比對結果與 LINE 回應碼，只留最近 30 筆（`autoLog_`），用來找「沒對到」的講法補關鍵字。
- 只在客人訊息不是 CARE+ 登錄、預約、配件等指令時才查；沒對到就不回（留給店員）。快取 5 分鐘（`auto_reply_rows`）。
- 第一次建立：GAS 執行 `setupAutoReply`。

## 中古機現貨（`isUsedShopIntent_`、`usedShowcase_`、`usedInterest_`）
- 客人問「有賣二手機嗎／有什麼中古機／看中古機現貨」→ 回左右滑動卡片（最多 12 台，這間店的排前面），每張有「💬 我有興趣」。
- 「我要賣／收購／估價／收嗎」不觸發（那是客人要賣給我們）。圖文選單按鈕送出的單獨「中古機」（楠梓）「二手機」（德賢）會跳現貨卡片（後台「二手機」關鍵字回應也會同時回一則文字）。
- 按「我有興趣」送出 `我有興趣：機型（分店）$價格` → 回覆門市地址、電話；店員在官方帳號聊天室接手。
- 清單來源：`settings/used_showcase`（見 firestore.md），賣掉後要有人打開「中古機庫存」頁才會更新。
- 照片：庫存頁「詳細」→「📷 加照片」→ 手機端先縮到長邊 1280 → POST `?action=usedPhoto`（員工 idToken）→ GAS 存到老闆雲端硬碟「復原者中古機照片」資料夾、設成知道連結可看，回傳檔案 ID。卡片封面用 `https://lh3.googleusercontent.com/d/<ID>=w1000`；兩張以上有「看全部照片」→ `care/photos.html?t=標題&p=ID,ID`（公開頁，只顯示網址帶的照片）。

## 中古機訂金（`depositPostback_`、`depositFinish_`、`resvAction_`）
- 現貨卡片「💰 付訂金保留」（postback `act=dep`）→ 顯示訂金（`depositOf_`）＋匯款／LINE Pay 按鈕（哪個有填才顯示）。
- 匯款：顯示試算表「付款設定」的帳號 → 客人回 5 碼數字（暫存 `dep_<userId>` 6 小時）→ 建立 `reservations`（pending）。LINE Pay：傳收款碼圖 → 客人按「我已付款」→ 建立 pending。
- 建立後通知老闆（報價機器人私訊），並跳出試算表「訂金禮包」的選項（postback `act=bdl`）。
- 店員在庫存頁按「✅ 收到訂金」→ `?action=resv` op=paid → 保留 `HOLD_DAYS`(3) 天並 Push 通知客人（用客人原本那間官方帳號，會用到每月訊息額度）。
- 試算表分頁第一次建立：在 Apps Script 編輯器執行 `setupDeposit`。帳號、收款碼都放試算表，不寫進程式（repo 公開）。
- 訂金規則（`DEP_RULES`，付款前顯示）：驗機不符全退；對帳前取消全退；對帳後客人個人因素或逾期 → 扣禮包原價（試算表「訂金禮包」第 5 欄）後退餘額。店員在庫存頁取消時選原因，系統算應退金額並可 LINE 通知。
- 到期前一天提醒：`resvReminder`（每天 12:00，觸發條件在編輯器執行 `setupResvReminder` 建立），只推給 LINE 客人，推過標 `reminded`。

## 線上訂單（`orderStart_`、`orderGet_`、`orderSubmit_`、`orderView_`、`orderPayInfo_`、`orderReport_`）
- 現貨卡片「💰 我要保留」（`act=dep`）→ 有填付款設定時回「📝 填寫訂單」連結：`booking/order.html?t=<token>`（token 暫存 6 小時，綁 LINE 帳號）。
- 訂單頁 `?action=orderGet&t=`：商品、檢測報告（`used_stock.check`）、IMEI 只顯示末 4 碼、禮包、付款方式、對帳期限。送出 `?action=orderSubmit`（姓名、手機、禮包、付款方式、同意）→ 建立 `reservations`（pending、reported=false、orderNo、viewKey）並通知老闆。
- 完成頁顯示付款資訊＋「回到 LINE 回報付款」（`line.me/R/oaMessage/<basicId>/?訂單 Uxxxxxxx`；basicId 由 `/v2/bot/info` 取得並存指令碼屬性）。
- 客人在 LINE 傳「訂單 Uxxxxxxx」→ 回付款資訊（免費回覆）→ 匯款回 5 碼／LINE Pay 按「我已付款」（`act=opaid`）→ reported=true、通知老闆。
- 查看／下載 PDF：`booking/order.html?k=<viewKey>`（`?action=orderView`，電話、末五碼部分遮蔽），用瀏覽器列印存 PDF。

## 訂金禮包分頁格式（`bundles_`）
A 啟用｜B 名稱｜C 內容說明｜D 加購價（留空＝品項原價合計 ×0.9 無條件捨去到十位；0＝免費）｜E 品項明細（「硬博士保護貼 990、防摔殼 790」，合計＝原價＝取消時扣除金額）｜F 圖片網址（雲端硬碟分享連結自動轉 lh3）。訂單頁顯示「A ＋ B ＝ 原價，加購 9 折優惠 ＝ 價格」。
- `setupDeposit`（編輯器執行）：重寫禮包表頭、付款設定空白的 LINE Pay 欄填 `care/pay/linepay-qr.jpg`。
- `addTransferReply`（編輯器執行）：自動回覆加「資料轉移（換新機）」列（插在資料救援前，並從資料救援拿掉轉移類關鍵字）。
- `?action=basicIds`：兩店官方帳號基本 ID（IG／FB 用的 `line.me/R/oaMessage/<id>/?看中古機現貨` 連結）。

## 報價機器人群組開關（`quoteGroups_`、`quoteGroupCmd_`）
- 指令碼屬性 `QUOTE_GROUPS`＝{ groupId: { name, on } }。群組有人說話或機器人加入時自動登記。
- 老闆私訊機器人「記價群組」看清單；「記價開 N」「記價關 N」切換。設定過一次後（`QUOTE_GROUP_DEFAULT=off`），新加入的群組預設不記錄。
- 關閉的群組完全不處理（不記價、不記問題）。

## 線上估價（官網查價 → LINE 報價卡）（`priceBook_`、`pricesPublic_`、`estimate_`、`onlineQuote_`）
- 價格來源：Google 試算表「復原者維修價目表（官網＋LINE 報價用）」（`PRICE_SHEET_ID`，預設 `PRICE_SHEET_ID_DEFAULT`；檔案在 i0935349954 帳號，已共用給 a0900038552 帳號）。每間店一個分頁：A 品牌｜B 型號｜C 官網顯示（是／否）｜後面每個項目兩欄「原廠／副廠」或一欄「價格」（第 1 列項目、第 2 列種類）。「門市資料」分頁給地址電話；「OPPO・realme原廠參考」C3＝預估工資。改完 10 分鐘內生效（快取 `pb_v1`）。
- 顯示規則（`estimate_`，官網的 `est()` 是同一套）：原廠＋副廠都有 → 副廠～原廠；只有副廠 → 「副廠 ○○ 起」；只有原廠 → 原廠價（OPPO、realme 為零件費～零件費＋工資）；都沒有 → LINE 詢價。
- 官網查價頁：選門市 → 品牌 → 型號 → 項目 → 「傳到 LINE 估價」開 `line.me/R/oaMessage/@ID/?【線上估價】…`，客人自己按送出。沒有 LINE 官方帳號的門市改成打電話。
- 機器人：訊息開頭是「【線上估價】」→ `onlineQuote_` 讀「機型：」「項目：」，用**這個官方帳號那間店**的價格回 Flex 報價卡（原廠＋副廠都有時只顯示一個區間「副廠～原廠」，同官網；只有一種就照列、保固天數讀 `care/rules.js` 的 `CATS`）＋「📅 預約維修」（LIFF 預填分店／項目／機型）＋「📞 打電話」。查不到機型 → 回「師傅會直接回覆」。同一位客人 6 小時內超過 `PRICE_LIMIT`（10）次就不再回卡。每次都記在「自動回覆紀錄」。
- ⚠️ Cloudflare Worker 的 `gasHandles()` 要包含「【線上估價】」，不然 Gemini 會搶先回。

### LINE 內直接估價（不用開官網）（`quoteAskItem_`、`quoteAsk_`、`findPriceModels_`、`quoteWaitReply_`）
- 也接受口語問法：「有更換電池嗎」「換螢幕多少」「可以修螢幕嗎」（`quoteIntent_` 拿掉問句字）；帶型號的「A55換電池多少錢」對得到就直接回報價卡。
- 客人在楠梓／德賢 LINE 只打「電池」「換電池多少錢」「螢幕」「螢幕破了」「充電孔」「尾插」「鏡頭」，或原本後台關鍵字的說法（綠線、摔破、玻璃破裂、看不到畫面、電池膨脹、耗電、充不飽…）→ 機器人問型號，記住項目 15 分鐘（快取 `qa_<userId>`）。
- 客人打型號（A55、三星 A55、S24 Ultra、Reno12、紅米 Note 13…）→ 找到一款就直接回上面那張報價卡；只打數字（「15」）或有好幾款 → 最多 4 個按鈕讓客人點（按鈕送出的就是「【線上估價】」訊息）；找不到 → 請他再打一次，第二次還找不到就說師傅會回覆。打「謝謝」這種沒有英文數字的訊息不會被當成型號。
- 記住型號、項目 1 天（快取只能 6 小時，所以存指令碼屬性 `MEM_qam_<userId>`、`MEM_qai_<userId>`，`memPut_`／`memGet_`，過期的偶爾自動清）：報過 A55 電池後，客人再問「螢幕多少呢」直接回 A55 螢幕報價卡；被問型號時回「一樣」「同一支」也用這支。型號可以夾在句子裡（「一樣是a55」「我手機是 Reno 12 F 的」「是三星A55喔」）。
- 沒講品牌的代號（「A55」「S24」）先問「請問是 Samsung Galaxy A55 嗎？」＋「其他品牌」按鈕（OPPO 也有 A55）；有講品牌（OPPO A55）就只找那個牌子，價目表沒有就交給師傅。剛估過價 30 分鐘內直接丟型號（「一樣是A55」）會用上次問的項目（快取 `qr_<userId>` 判斷「剛估過」）。報價卡加一行「👨‍🔧 稍後請師傅回覆您確切價格」；問型號時請客人打「品牌＋型號」。
- 店員「停用回覆」中的客人不會觸發。
- ⚠️ LINE 後台（OA Manager）兩店的「電池」「螢幕」關鍵字自動回應要關掉，不然客人會同時收到兩則。Cloudflare Worker 的 `gasHandles()` 也要讓這些關鍵字＋之後 15 分鐘內的短訊息給 GAS（KV `line:quote:<userId>`）。
- 檢查：Apps Script 編輯器執行 `testPrices`（看執行紀錄）。

### 師傅報價 → 客人打「預約」跳填好的表單（`staffQuoteCmd_`、`isBookWord_`、`bookWordReply_`）
- 師傅在聊天室跟客人談好價格後，老闆／店員私訊復原者Ai機器人：
  - 「報價」→ 列最近 6 小時傳訊的客人（附編號、剛問過的型號／已存的報價；編號 10 分鐘內有效，和「停用回覆」共用同一份編號）。名字怪、打不出來就用編號。
  - 「報價 2 1200」「報價 小明 1200」（名字打一部分）「報價 2 三星A55 原裝電池 1200」「報價 2 1000-1600」；型號、項目沒寫就用客人剛問過的（1 天內）。型號對得到價目表就換成正式名稱。「報價 2 取消」刪掉。別名：「傳送預約」「預約報價」。
  - 只存起來（指令碼屬性 `MEM_bq_<userId>` = `{m 型號, i 項目, p 價格, s 分店}`，1 天），**不傳訊息給客人**。
- 客人只打「預約」「我要預約」「好 預約」「ok預約」這類短句（`isBookWord_`）→ **停用回覆中也會回**（店員叫客人打的）：有存報價 → Flex「已幫您填好」＋「📅 立即預約」（LIFF 帶 `store`、`model`、`issue`、`price`、`item`）；沒有 → 一般預約連結（`bookingIntent_`，型號／項目用剛估過價的）。
- LIFF 表單（`booking/index.html`）看到 `price` 會顯示「💰 師傅報價」並在送出文字加「報價：1200（原裝電池）」；`handleBooking_` 寫進 `bookings.price`（保固系統預約管理按確認時預估金額已填好）與 `note`，用掉就刪 `MEM_bq_`。
- LINE 後台兩店的「預約」關鍵字自動回應已關（2026-12-03），改由這裡回。Cloudflare Worker 的 `gasHandles()` 要讓這些短句給 GAS（不然 Gemini 會搶回）。

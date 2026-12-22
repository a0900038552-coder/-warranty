/**
 * 復原者 Repair CARE+ — LINE Webhook（Google Apps Script）
 *
 * 功能：
 *  1. 客人在 LINE 傳「CARE+ 0912345678」或直接傳電話 → 登錄 CARE+，回覆已啟用的保固到期日
 *  2. 客人封鎖官方帳號 → 標記為「已封鎖」（CARE+ 暫停）；重新加入好友 → 自動恢復
 *
 * 自動回覆都用 Reply（不扣額度）；只有員工在保固系統按「確認／改時間／婉拒」才用 Push（扣額度）。
 *
 * 需要在「專案設定 → 指令碼屬性」填入以下 3 項（機密資料，不寫在程式碼裡）：
 *   BOT_PASSWORD            Firebase 機器人帳號（linebot@grandmasterfix.com.tw）的密碼
 *   NANZI_TOKEN             楠梓店 LINE Messaging API 的 Channel access token
 *   DEXIAN_TOKEN            德賢店 LINE Messaging API 的 Channel access token
 *
 * LINE 後台 Webhook 網址填：
 *   楠梓店：<部署網址>?store=nanzi
 *   德賢店：<部署網址>?store=dexian
 *
 * 安全性：所有寫入都會先向 LINE 驗證（回覆成功才登錄、查無個人資料才標記封鎖），
 * 偽造的請求無法寫入資料。
 */

var STORES = {
  nanzi:  { branch: '楠梓店', tokenProp: 'NANZI_TOKEN',  terms: 'nanzi',  quoteText: '請告訴我您的狀況', usedText: '中古機' },
  dexian: { branch: '德賢店', tokenProp: 'DEXIAN_TOKEN', terms: 'dexian', quoteText: '我想索取報價',     usedText: '二手機' }
};
// 保固條款圖片（放在 GitHub Pages，更新保固單時換圖並修改版本號）
var TERMS_BASE = 'https://a0900038552-coder.github.io/-warranty/care/terms/';
var TERMS_VER = '20261114';
function termsImage_(store) {
  return { type: 'image',
    originalContentUrl: TERMS_BASE + store.terms + '.jpg?v=' + TERMS_VER,
    previewImageUrl: TERMS_BASE + store.terms + '_preview.jpg?v=' + TERMS_VER };
}
var BIND_WINDOW_DAYS = 14;
var CARE_INTRO = '🛡 Repair CARE+ 延長保固\n\n' +
  '在本店維修後 14 天內，直接回傳您維修時留的手機號碼（例：0912345678），即可免費啟用延長保固：\n' +
  '・液晶／螢幕、尾插排：＋60 天\n' +
  '・電池：＋90 天\n' +
  '・前後鏡頭、主機板、排線類、中古機：＋30 天\n\n' +
  '申請保固時須為本帳號好友。完整條款請見下圖 👇';
// 公開設定（與保固系統網頁相同，非機密）
var FIREBASE_API_KEY = 'AIzaSyD04ZMXIt8Oo3hjm5qsMaKiLXYzp_9YKwA';
var FIREBASE_PROJECT_ID = 'care-warranty';
// 機器人帳號：指令碼屬性 BOT_EMAIL（沒設就用舊的）。舊網域 grandmasterfix.com.tw 不是自己的，忘記密碼信會寄到別人那裡 → 改用自己網域的信箱
var BOT_EMAIL = (PropertiesService.getScriptProperties().getProperty('BOT_EMAIL') || 'linebot@grandmasterfix.com.tw').toLowerCase();
var CAT_LABEL = { screen: '液晶／螢幕', battery: '電池', port: '尾插排／板', camera: '前後鏡頭', board: '主機板 IC', flex: '排線類', used: '中古機' };

function prop_(k) {
  var v = PropertiesService.getScriptProperties().getProperty(k);
  if (!v) throw new Error('缺少指令碼屬性：' + k);
  return v;
}

/* ───────── 入口 ───────── */
function doPost(e) {
  try {
    var p = (e && e.parameter) || {};
    if (p.action === 'staff') return json_(staffAction_(JSON.parse(e.postData.contents || '{}')));
    if (p.action === 'phoneBooking') {   // 出錯要回訊息給網頁，不能只回 ok（網頁會以為成功）
      try { return json_(phoneBookingWeb_(JSON.parse(e.postData.contents || '{}'))); }
      catch (err) { console.error(err); var em = String(err.message || err); return json_({ ok: false, error: em.indexOf('429') >= 0 || /RESOURCE_EXHAUSTED|quota/i.test(em) ? '資料庫今天的免費額度用完了，明天再試，或先用紙本記' : '後端錯誤：' + em.slice(0, 120) }); }
    }
    if (p.action === 'login') return json_(loginAlert_(JSON.parse(e.postData.contents || '{}')));
    if (p.action === 'staffMail') return json_(staffMailNotify_(JSON.parse(e.postData.contents || '{}')));   // 員工系統：員工反映即時通知老闆
    if (p.action === 'refundNotice') return json_(refundNotice_(JSON.parse(e.postData.contents || '{}')));
    if (p.action === 'usedPhoto') return json_(usedPhoto_(JSON.parse(e.postData.contents || '{}')));
    if (p.action === 'resv') return json_(resvAction_(JSON.parse(e.postData.contents || '{}')));
    if (p.action === 'orderSubmit') return json_(orderSubmit_(JSON.parse(e.postData.contents || '{}')));
    if (p.action === 'webBooking') {   // 預約表單在 LINE 以外打開（FB 粉專、官網）送出
      try { return json_(webBooking_(JSON.parse(e.postData.contents || '{}'))); }
      catch (err) { console.error(err); return json_({ ok: false, error: '系統忙碌，請稍後再試，或直接打電話給門市' }); }
    }
    if (p.store === 'quote') { handleQuoteWebhook_(p, JSON.parse(e.postData.contents || '{}')); return ok_(); }
    var store = STORES[p.store];
    if (!store) return ok_();
    var skey = PropertiesService.getScriptProperties().getProperty('STORE_KEY');   // 兩店 webhook 網址暗號（見 setupStoreKey）；設了就一定要對
    if (skey && p.k !== skey) return ok_();
    var token = prop_(store.tokenProp);
    var body = JSON.parse(e.postData.contents || '{}');
    (body.events || []).forEach(function (ev) {
      try { handleEvent_(ev, store, token); } catch (err) { console.error(err); }
    });
  } catch (err) {
    console.error(err);
  }
  return ok_();
}

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'blocks' && STORES[p.store]) return json_({ blocks: blocksFor_(STORES[p.store].branch) });
  if (p.action === 'manualCheck') return json_({ manual: isManual_(String(p.u || '')) });   // Cloudflare 小幫手問：這位客人是不是「停用回覆」中（是就不讓 Gemini 回）
  // 一次性設定（setupAutoReply、setupDeposit、setupResvReminder、setupVisitReminder、addTransferReply）
  // 不開放網址呼叫（任何人都打得到）：請在 Apps Script 編輯器選函式 → 執行
  if (p.action === 'orderGet') return json_(orderGet_(String(p.t || '')));
  if (p.action === 'basicIds') return json_({ nanzi: basicId_('nanzi'), dexian: basicId_('dexian') });
  if (p.action === 'orderView') return json_(orderView_(String(p.k || '')));
  if (p.action === 'ics') return visitIcs_(String(p.k || ''));
  if (p.action === 'staffIcs') return staffIcs_(String(p.k || ''));   // 員工系統：手機行事曆訂閱（假表、公休、PT 班表）
  if (p.action === 'prices') return json_(pricesPublic_(String(p.store || '')));   // 官網維修查價（10 分鐘快取）
  if (p.action === 'buyback') return json_(buybackPublic_());   // 中古機收購估價頁 sell/（10 分鐘快取）
  if (p.action === 'showcase') return ContentService.createTextOutput(showcasePublic_()).setMimeType(ContentService.MimeType.JSON);
  if (p.action === 'autoReplyTest' && p.k && p.k === PropertiesService.getScriptProperties().getProperty('QUOTE_KEY')) {   // 測試：這句話在某間店會不會觸發自動回覆（不會真的傳訊息）；要帶 &k=QUOTE_KEY，不然別人能列出全部關鍵字
    var st = STORES[p.store] || STORES.nanzi, rows = autoReplyRows_(), q = String(p.q || '').replace(/\s+/g, '').toLowerCase(), hit = -1;
    for (var i = 0; i < rows.length; i++) { var r = rows[i]; if ((r.branch === '全部' || r.branch === st.branch) && r.keys.some(function (k) { return q.indexOf(k) >= 0; })) { hit = i; break; } }
    return json_({ store: st.branch, rows: rows.length, keys: rows.map(function (r) { return r.keys.join('、') + '｜' + r.branch; }), hit: hit, reply: hit >= 0 ? rows[hit].text.slice(0, 60) : '' });
  }   // 建立／找到「自動回覆」分頁，回傳試算表網址（試算表本身仍只有老闆能開）
  return ContentService.createTextOutput('Repair CARE+ webhook OK');
}
/* 官網（used-phones）公開清單的快取：中古機＋配件兩份清單，每 5 分鐘最多讀一次資料庫。
 * 不管多少客人或爬蟲來看，Firestore 一天最多約 600 次讀取；資料庫額度用完時，繼續提供最後一份（6 小時內）。 */
var SHOWCASE_TTL = 300;
function cachePutBig_(c, key, str, ttl) {   // CacheService 單筆上限 100KB，中文一字 3 bytes → 每段 30,000 字
  var parts = {}, n = Math.ceil(str.length / 30000) || 1;
  for (var i = 0; i < n; i++) parts[key + '_' + i] = str.slice(i * 30000, (i + 1) * 30000);
  parts[key + '_n'] = String(n);
  c.putAll(parts, ttl);
}
function cacheGetBig_(c, key) {
  var n = Number(c.get(key + '_n') || 0); if (!n) return null;
  var keys = []; for (var i = 0; i < n; i++) keys.push(key + '_' + i);
  var got = c.getAll(keys), out = '';
  for (var j = 0; j < n; j++) { if (got[keys[j]] == null) return null; out += got[keys[j]]; }
  return out;
}
function showcasePublic_() {
  var c = CacheService.getScriptCache(), hit = cacheGetBig_(c, 'sc_v1');
  if (hit) return hit;
  var lock = LockService.getScriptLock();
  try { lock.waitLock(8000); hit = cacheGetBig_(c, 'sc_v1'); if (hit) return hit; } catch (e) {}   // 同時很多人進來時只讀一次資料庫
  try {
    var u = getDoc_('settings/used_showcase'), a = getDoc_('settings/acc_showcase');
    if (!u || !a) throw new Error('資料庫讀取失敗');
    var out = JSON.stringify({ ok: true, at: new Date().toISOString(), used: u.json || '[]', acc: a.json || '[]' });
    cachePutBig_(c, 'sc_v1', out, SHOWCASE_TTL);
    cachePutBig_(c, 'sc_last', out, 21600);
    return out;
  } catch (e) {
    return cacheGetBig_(c, 'sc_last') || JSON.stringify({ ok: false, error: String(e.message || e) });
  } finally { try { lock.releaseLock(); } catch (e) {} }
}
function json_(o) { return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON); }
function ok_() { return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON); }

/* ───────── 事件處理 ───────── */
function handleEvent_(ev, store, token) {
  var userId = ev.source && ev.source.userId;
  if (!userId || (ev.source.type && ev.source.type !== 'user')) return;

  if (ev.type === 'unfollow') {
    // 再次向 LINE 確認：已封鎖的使用者查不到個人資料（404）
    if (lineProfileExists_(userId, token)) return;
    patchDoc_('line_users/' + userId, { status: 'blocked', branch: store.branch, updatedAt: new Date().toISOString() });
    return;
  }

  if (ev.type === 'follow') {
    var existing = getDoc_('line_users/' + userId);
    if (existing && lineProfileExists_(userId, token)) {
      patchDoc_('line_users/' + userId, { status: 'friend', updatedAt: new Date().toISOString() });
      reply_(ev.replyToken, token, '歡迎回來！您的 Repair CARE+ 延長保固已恢復 ✅');
    }
    // 第一次加入：歡迎訊息由 LINE 官方帳號後台的「加入好友的歡迎訊息」負責
    return;
  }

  if (ev.type === 'postback') { depositPostback_(ev, store, token, userId); return; }

  if (ev.type === 'message' && ev.message.type === 'text') {
    var raw = String(ev.message.text || '');
    if (/^\s*\d{5}\s*$/.test(raw) && depositLast5_(ev, store, token, userId, raw.trim())) return;   // 匯款末五碼
    var onum = raw.match(/訂單\s*[#＃]?\s*(U\d{7,8})/i);
    if (onum) { orderPayInfo_(ev, store, token, userId, onum[1].toUpperCase()); return; }
    if (/^📅\s*預約申請/.test(raw)) { handleBooking_(ev, store, token, userId, raw); return; }
    var acc = raw.match(/^接受改約\s*#?([A-Za-z0-9]+)$/);
    if (acc) { acceptProposal_(ev, store, token, userId, acc[1]); return; }
    if (/^(配件|配件好康|看配件|配件型錄|配件優惠|配件專區)$/.test(raw.trim())) { reply_(ev.replyToken, token, accessoryCarousel_(storeKey_(store))); return; }
    if (/^我有興趣[:：]/.test(raw.trim())) { usedInterest_(ev, store, token, raw.trim()); return; }
    if (/^\s*【中古機估價】/.test(raw)) { buyQuote_(ev, store, token, userId, raw); return; }   // 收購估價頁 sell/ 傳來的（見 buyQuote_）
    if (/^\s*【線上估價】/.test(raw)) { onlineQuote_(ev, store, token, userId, raw); return; }   // 官網查價頁傳來的估價（見 onlineQuote_）
    try { rememberChat_(userId, store, token); } catch (e) { console.error(e); }   // 記下最近傳訊的客人（給「手動 名字」用）
    var manual = isManual_(userId);   // 店員已接手（私訊機器人「手動 名字」）→ 下面猜意思的自動回覆都不回
    if (isBookWord_(raw)) { bookWordReply_(ev, store, token, userId, raw); return; }   // 客人打「預約」：停用回覆中也回（店員叫客人打的）→ 預約按鈕，有師傅報價就帶型號＋價格
    if (!manual) {   // LINE 內直接估價：「電池」→ 問型號 → 報價卡（見 quoteAsk_）
      var qi = quoteIntent_(raw);
      if (qi) {
        if (qi.rest) {   // 「A55換電池多少」→ 型號對得到就直接回報價卡
          var qb = null; try { qb = priceBook_(); } catch (e) { console.error(e); }
          if (qb && findPriceModels_(qb.data[store.branch] || {}, qi.rest).length && quoteWaitReply_(ev, store, token, userId, qi.rest, { item: qi.item, n: 0 })) return;
        }
        var lm = lastModel_(userId);   // 剛報過價（例：A55 電池）→ 接著問「螢幕多少呢」直接用同一支
        if (lm && !qi.rest) { onlineQuote_(ev, store, token, userId, '【線上估價】\n機型：' + lm + '\n項目：' + qi.item); return; }
        quoteAsk_(ev, store, token, userId, qi.item); return;
      }
      var qaw = raw.trim().length <= 30 && !/09\d{8}/.test(raw.replace(/\D/g, '')) && !careWaiting_(userId) && quoteWaiting_(userId);
      if (qaw && /^\s*其他品牌\s*$/.test(raw)) {   // 確認品牌時按「其他品牌」
        CacheService.getScriptCache().put('qa_' + userId, JSON.stringify({ item: qaw.item, n: 1 }), QA_WAIT_SEC);
        reply_(ev.replyToken, token, '好的～請打品牌＋型號，例：OPPO A55、vivo Y36、紅米 Note 13 👇'); return;
      }
      if (qaw && quoteWaitReply_(ev, store, token, userId, raw, qaw)) return;
      if (!qaw && raw.trim().length <= 30 && /[a-z0-9]/i.test(raw) && !/09\d{8}/.test(raw.replace(/\D/g, '')) && !careWaiting_(userId) && recentQuote_(userId)) {
        // 剛估過價、沒在等型號時直接丟型號（「一樣是A55」「那 S24 呢」）→ 用上次問的項目報價
        var qb2 = null; try { qb2 = priceBook_(); } catch (e) { console.error(e); }
        if (qb2 && findPriceModels_(qb2.data[store.branch] || {}, raw).length && quoteWaitReply_(ev, store, token, userId, raw, { item: lastItem_(userId), n: 1 })) return;
      }
    }
    if (manual ? manualUsedOnce_(userId, raw) : isUsedShopIntent_(raw)) { reply_(ev.replyToken, token, usedShowcase_(store)); autoLog_(store.branch, raw.replace(/\s+/g, ''), '中古機現貨', ''); return; }
    var text = careNorm_(raw);
    // 只有「單獨一支手機號碼」或「CARE+ 手機號碼」才登錄；
    // 預約、詢問等夾帶電話的訊息（例：王先生0912345678明天換電池）不觸發
    var m = text.match(/^(?:CARE\+?|保固登錄|登錄)?(09\d{8})$/i);
    var isCare = /CARE/i.test(text) || /^(保固|延保|保固條款|延長保固)$/.test(text);
    // 剛按過 CARE+ 按鈕（15 分鐘內）→ 這次傳的電話一律當 CARE+ 登錄，不交給關鍵字／預約判讀亂回
    if (!m && !isCare && careWaiting_(userId)) {
      var cm = careWaitPhone_(text);
      if (cm) { m = [cm, cm]; }
      else if (/^[\d+()]{6,}$/.test(text)) { reply_(ev.replyToken, token, '請輸入維修時留的 10 碼手機號碼（例：0912345678），就能啟用 CARE+ 延長保固 🙏'); return; }
    }
    if (m) careWait_(userId, false);
    if (!m && manual) { console.log('手動聊天中，不自動回覆 ' + store.branch + '：' + text.slice(0, 40)); return; }
    if (!m && !isCare && isBookingIntent_(text)) { autoLog_(store.branch, text, '預約判讀', ''); bookingIntent_(ev, store, token, raw, userId); return; }
    if (!m) {
      if (isCare) { careWait_(userId, true); reply_(ev.replyToken, token, [{ type: 'text', text: CARE_INTRO }, termsImage_(store)]); }
      else if (!autoReply_(ev, store, token, raw) && isSellIntent_(raw)) sellLink_(ev, store, token, raw);   // 試算表「自動回覆」有對到就回；沒對到但客人想賣手機 → 給收購估價頁；其他不回（留給店員／後台關鍵字）
      return;
    }
    bindCare_(ev, store, token, userId, m[1]);
  }
}

/* ───────── CARE+ 登錄：等客人輸入電話 ─────────
 * 客人按圖文選單「CARE+延保」→ 機器人回說明，並記住「這位客人正在登錄」15 分鐘（快取 care_wait_<userId>，不讀資料庫）。
 * 這段時間客人傳的訊息裡只要有一支手機號碼（例：0912-345-678、我的電話0912345678、+886912345678、全形數字）
 * → 直接登錄 CARE+，不會再被關鍵字自動回覆或預約判讀接走。
 */
var CARE_WAIT_SEC = 900;
function careWait_(userId, on) {
  var c = CacheService.getScriptCache(), k = 'care_wait_' + userId;
  if (on) c.put(k, '1', CARE_WAIT_SEC); else c.remove(k);
}
function careWaiting_(userId) { return CacheService.getScriptCache().get('care_wait_' + userId) === '1'; }
// 全形數字轉半形、+886 改 0、拿掉空白與 - ( )
function careNorm_(raw) {
  return String(raw || '').replace(/[０-９]/g, function (d) { return String.fromCharCode(d.charCodeAt(0) - 0xFEE0); })
    .replace(/[\s\-－()（）]/g, '').replace(/\+?886(?=9\d{8})/, '0');
}
// 訊息裡剛好有一支手機號碼才算（兩支以上不猜）
function careWaitPhone_(text) {
  var all = String(text).match(/09\d{8}(?!\d)/g) || [];
  return all.length === 1 && !/\d09\d{8}/.test(text) ? all[0] : '';
}

/* ───────── 手動聊天（店員接手，機器人先不回）─────────
 * LINE 官方帳號後台按「手動聊天」只會關掉 LINE 自己的自動回應，webhook 收不到這個狀態，所以這支程式還是照樣回。
 * 做法：老闆／店員私訊復原者Ai機器人：
 *   「手動」          → 列出最近傳訊的客人（附編號）
 *   「手動 王小明」／「手動 3」 → 這位客人 MANUAL_MIN（20）分鐘內，機器人不回關鍵字、預約判讀、中古機現貨、保固說明
 *   「自動 王小明」／「自動 全部」 → 恢復自動回覆；「手動名單」→ 看目前誰是手動
 *   代號：「停用回覆」＝手動、「開啟回覆」＝自動、「停單」＝手動名單（例：停用回覆 王小明、停用回覆 3、開啟回覆 全部）
 * 客人自己按的按鈕（LIFF 預約、訂單、我有興趣、配件、綁定電話）照常處理。
 * 狀態存指令碼屬性 MANUAL_CHAT = { userId: { n: 名字, s: 分店, until: 毫秒 } }（不讀資料庫）；
 * 最近傳訊的客人存快取 recent_chat（6 小時、最多 80 人），客人名字快取 nm_<userId>（6 小時）。
 */
var MANUAL_MIN = 20;   // 暫停幾分鐘後自動恢復回覆
function manualMap_() { try { return JSON.parse(PropertiesService.getScriptProperties().getProperty('MANUAL_CHAT') || '{}'); } catch (e) { return {}; } }
function saveManual_(m) {
  var now = Date.now();
  Object.keys(m).forEach(function (k) { if (!(m[k].until > now)) delete m[k]; });   // 過期的順手清掉
  PropertiesService.getScriptProperties().setProperty('MANUAL_CHAT', JSON.stringify(m));
}
function isManual_(userId) { var o = manualMap_()[userId]; return !!o && o.until > Date.now(); }
// 暫停中只認完整一句「看中古機現貨／中古機現貨／二手機現貨」（「選單」按鈕送的字），一次暫停最多跳一次卡片
function manualUsedOnce_(userId, raw) {
  if (!/^(看)?(中古機|二手機)現貨$/.test(String(raw || '').replace(/\s+/g, ''))) return false;
  var m = manualMap_(), o = m[userId];
  if (!o || o.used) return false;
  o.used = 1; saveManual_(m);
  return true;
}
function rememberChat_(userId, store, token) {
  var c = CacheService.getScriptCache(), nk = 'nm_' + userId, name = c.get(nk);
  if (name === null) { name = lineName_(userId, token) || '（沒有名字）'; c.put(nk, name, 21600); }
  var lock = LockService.getScriptLock();
  try { lock.waitLock(3000); } catch (e) {}
  try {
    var list = []; try { list = JSON.parse(c.get('recent_chat') || '[]'); } catch (e) {}
    list = list.filter(function (x) { return x.u !== userId; });
    list.unshift({ u: userId, n: name, s: store.branch, t: Date.now() });
    c.put('recent_chat', JSON.stringify(list.slice(0, 80)), 21600);
  } finally { try { lock.releaseLock(); } catch (e) {} }
}
function hhmm_(ms) { return Utilities.formatDate(new Date(ms), 'Asia/Taipei', 'M/d HH:mm'); }
// 私訊機器人的指令；不是這類指令回傳 null
function manualCmd_(uid, text) {
  var t = String(text || '').replace(/\s+/g, ' ').trim(), mm = t.match(/^(停用回覆|開啟回覆)\s*(.*)$/) || t.match(/^(手動|自動)(?:\s+(.+))?$/);   // 停用回覆王小明（不空格）也可以
  if (/^(手動名單|停單)$/.test(t.replace(/\s+/g, ''))) mm = ['', '名單', ''];
  if (!mm) return null;
  mm[1] = { '停用回覆': '手動', '開啟回覆': '自動' }[mm[1]] || mm[1];   // 代號：停用回覆＝手動、開啟回覆＝自動、停單＝手動名單
  var c = CacheService.getScriptCache(), m = manualMap_(), now = Date.now(), arg = (mm[2] || '').trim();
  var recent = []; try { recent = JSON.parse(c.get('recent_chat') || '[]'); } catch (e) {}
  var line = function (x, i) { return (i + 1) + '. ' + x.n + '（' + x.s + '）' + (m[x.u] && m[x.u].until > now ? '　🙋 手動到 ' + hhmm_(m[x.u].until) : ''); };
  var pickKey = 'mc_pick_' + uid;
  var show = function (title, list) {
    c.put(pickKey, JSON.stringify(list.map(function (x) { return { u: x.u, n: x.n, s: x.s }; })), 600);   // 10 分鐘內可以用編號選
    return title + '\n' + list.map(line).join('\n');
  };
  var manualList = Object.keys(m).filter(function (k) { return m[k].until > now; }).map(function (k) { return { u: k, n: m[k].n, s: m[k].s }; });
  if (mm[1] === '名單') return manualList.length ? show('🙋 目前手動聊天（機器人不回）：', manualList) + '\n\n恢復：傳「開啟回覆 編號」或「開啟回覆 全部」' : '目前沒有客人是手動聊天，機器人都會自動回覆。';
  if (mm[1] === '自動' && arg === '全部') {
    var n0 = manualList.length; saveManual_({});
    return '✅ 已恢復全部客人的自動回覆' + (n0 ? '（' + n0 + ' 位）' : '') + '。';
  }
  if (!arg) {
    if (mm[1] === '自動') return manualList.length ? show('要恢復哪一位？傳「開啟回覆 編號」：', manualList) : '目前沒有客人是手動聊天。';
    if (!recent.length) return '最近 6 小時還沒有客人傳訊息 🤔\n客人傳過訊息之後，再傳「停用回覆 客人名字」。';
    return show('最近傳訊的客人（新的在上面）：', recent.slice(0, 10)) + '\n\n要接手：傳「停用回覆 編號」或「停用回覆 客人名字」\n機器人會 ' + MANUAL_MIN + ' 分鐘不回這位客人，時間到自動恢復。';
  }
  var cands;
  if (/^\d{1,2}$/.test(arg)) {
    var picks = []; try { picks = JSON.parse(c.get(pickKey) || '[]'); } catch (e) {}
    var p = picks[Number(arg) - 1];
    if (!p) return '編號 ' + arg + ' 找不到（編號 10 分鐘內有效），請先傳「' + (mm[1] === '手動' ? '停用回覆' : '開啟回覆') + '」看名單。';
    cands = [p];
  } else {
    var key = arg.replace(/\s+/g, '').toLowerCase(), pool = mm[1] === '手動' ? recent : manualList;
    cands = pool.filter(function (x) { return String(x.n).replace(/\s+/g, '').toLowerCase().indexOf(key) >= 0; });
    if (!cands.length) return mm[1] === '手動' ? '最近 6 小時傳訊的客人裡找不到「' + arg + '」🤔\n傳「停用回覆」看名單。' : '手動名單裡沒有「' + arg + '」。傳「停單」看看。';
    if (cands.length > 1) return show('有 ' + cands.length + ' 位符合，請傳「' + (mm[1] === '手動' ? '停用回覆' : '開啟回覆') + ' 編號」：', cands.slice(0, 10));
  }
  var x = cands[0];
  if (mm[1] === '手動') {
    m[x.u] = { n: x.n, s: x.s, until: now + MANUAL_MIN * 60000 }; saveManual_(m);
    return '🙋 已改成手動聊天：' + x.n + '（' + x.s + '）\n到 ' + hhmm_(m[x.u].until) + ' 前機器人不會自動回這位客人。\n提早恢復：傳「開啟回覆 ' + x.n + '」';
  }
  delete m[x.u]; saveManual_(m);
  return '✅ 已恢復自動回覆：' + x.n + '（' + x.s + '）';
}

// 「選單 王小明」／「選單 3」→ 用客人那間店的官方帳號 Push 一則訊息，附 📅 立即預約、📱 看中古機現貨、📞 打電話 按鈕
// Push 會用掉 1 則 LINE 每月訊息額度；客人按按鈕之後的回覆是 Reply，不扣額度
function menuCmd_(uid, text) {
  var mm = String(text || '').replace(/\s+/g, ' ').trim().match(/^選單\s*(.*)$/);
  if (!mm) return null;
  var c = CacheService.getScriptCache(), arg = mm[1].trim(), pickKey = 'mc_pick_' + uid;
  var recent = []; try { recent = JSON.parse(c.get('recent_chat') || '[]'); } catch (e) {}
  var show = function (title, list) {
    c.put(pickKey, JSON.stringify(list.map(function (x) { return { u: x.u, n: x.n, s: x.s }; })), 600);
    return title + '\n' + list.map(function (x, i) { return (i + 1) + '. ' + x.n + '（' + x.s + '）'; }).join('\n');
  };
  if (!arg) return recent.length ? show('要傳按鈕給哪一位？傳「選單 編號」：', recent.slice(0, 10)) +
    '\n\n客人會收到：📅 立即預約、📱 看中古機現貨、📞 打電話 三個按鈕（每傳一次用 1 則 LINE 訊息額度）' : '最近 6 小時還沒有客人傳訊息 🤔';
  var x;
  if (/^\d{1,2}$/.test(arg)) {
    var picks = []; try { picks = JSON.parse(c.get(pickKey) || '[]'); } catch (e) {}
    x = picks[Number(arg) - 1];
    if (!x) return '編號 ' + arg + ' 找不到（編號 10 分鐘內有效），請先傳「選單」看名單。';
  } else {
    var key = arg.replace(/\s+/g, '').toLowerCase();
    var cands = recent.filter(function (r) { return String(r.n).replace(/\s+/g, '').toLowerCase().indexOf(key) >= 0; });
    if (!cands.length) return '最近 6 小時傳訊的客人裡找不到「' + arg + '」🤔\n傳「選單」看名單。';
    if (cands.length > 1) return show('有 ' + cands.length + ' 位符合，請傳「選單 編號」：', cands.slice(0, 10));
    x = cands[0];
  }
  var k = ''; for (var sk in STORES) if (STORES[sk].branch === x.s) k = sk;
  var store = STORES[k], token = store && prop_(store.tokenProp);
  if (!token) return '找不到「' + x.s + '」的 LINE 設定，沒有傳出去。';
  var items = [{ type: 'action', action: { type: 'uri', label: '📅 立即預約', uri: 'https://liff.line.me/' + BOOKING_LIFF_ID + '?store=' + k } },
               { type: 'action', action: { type: 'message', label: '📱 看中古機現貨', text: '看中古機現貨' } }];
  var phone = String(STORE_PHONE[k] || '').replace(/[^\d+]/g, '');
  if (phone) items.push({ type: 'action', action: { type: 'uri', label: '📞 打電話給' + store.branch, uri: 'tel:' + phone } });
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({ to: x.u, messages: [{ type: 'text', text: '需要的話可以直接點下面的按鈕 👇', quickReply: { items: items } }] }) });
  if (res.getResponseCode() !== 200) return '❌ 沒有傳出去（LINE 回應 ' + res.getResponseCode() + '）：' + res.getContentText().slice(0, 120);
  return '✅ 已傳按鈕給 ' + x.n + '（' + x.s + '）\n客人按「看中古機現貨」會跳出中古機卡片（暫停中也會，一次暫停最多一次）。';
}

/* ───────── 自動回覆（Google 試算表「復原者 LINE 預約紀錄」的「自動回覆」分頁）─────────
 * 欄位：啟用(Ｖ) ｜ 關鍵字（用「、」或「,」隔開，客人訊息有出現任一個就回）｜ 分店（全部／楠梓店／德賢店）｜ 回覆內容
 * 老闆直接在試算表改，5 分鐘內生效。第一次：在編輯器選 setupAutoReply → 執行（會建立分頁＋範例）。
 * Reply 回覆不扣訊息額度。
 */
var AUTO_SHEET = '自動回覆';
function autoReplyRows_() {
  var c = CacheService.getScriptCache(), hit = c.get('auto_reply_rows');
  if (hit) return JSON.parse(hit);
  var id = PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID'), rows = [];
  try {
    var sh = id && SpreadsheetApp.openById(id).getSheetByName(AUTO_SHEET);
    if (sh && sh.getLastRow() > 1) rows = sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues()
      .filter(function (r) { return String(r[0]).trim() && String(r[1]).trim() && String(r[3]).trim(); })
      .map(function (r) {
        return { keys: String(r[1]).split(/[、,，\n]/).map(function (k) { return k.replace(/\s+/g, '').toLowerCase(); }).filter(String),
                 branch: String(r[2] || '全部').trim() || '全部', text: String(r[3]).trim().slice(0, 4900), issue: String(r[4] || '').trim() };
      });
  } catch (err) { console.error('自動回覆讀取失敗：' + err); }
  c.put('auto_reply_rows', JSON.stringify(rows), 300);
  return rows;
}
function autoReply_(ev, store, token, raw) {
  var t = String(raw || '').replace(/\s+/g, '').toLowerCase();
  if (!t || t.length > 300) return false;
  var rows = autoReplyRows_();
  console.log('自動回覆檢查 ' + store.branch + '：' + rows.length + ' 則規則，訊息「' + t.slice(0, 40) + '」');
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (r.branch !== '全部' && r.branch !== store.branch) continue;
    if (r.keys.some(function (k) { return t.indexOf(k) >= 0; })) {
      var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
        method: 'post', contentType: 'application/json', muteHttpExceptions: true,
        headers: { Authorization: 'Bearer ' + token },
        payload: JSON.stringify({ replyToken: ev.replyToken, messages: [{ type: 'text', text: r.text + '\n\n👇 想預約或直接問門市，點下方按鈕', quickReply: bookingQuick_(store, raw, r.issue) }] })
      });
      var code = res.getResponseCode(), body = res.getContentText().slice(0, 200);
      if (code !== 200) { var ok2 = reply_(ev.replyToken, token, r.text); body += ' → 改傳純文字' + (ok2 ? '成功' : '失敗'); }   // 按鈕被 LINE 拒收時至少回文字
      autoLog_(store.branch, t, '第' + (i + 2) + '列', code + ' ' + body);
      return true;
    }
  }
  autoLog_(store.branch, t, '沒對到', '');
  return false;
}
// 自動回覆下方的快速按鈕：📅 立即預約（預先填好分店／項目／機型）、📞 打電話
// 項目：試算表 E 欄「預約項目」（螢幕維修／換電池／尾插／充電／泡水／不開機／主機板／鏡頭），沒填就從客人訊息判斷
function bookingQuick_(store, raw, issueLabel) {
  var t = String(raw || '').replace(/\s+/g, ''), codes = [];
  var LABEL = { '螢幕維修': 'screen', '螢幕': 'screen', '換電池': 'battery', '電池': 'battery', '尾插／充電': 'port', '尾插': 'port', '充電': 'port',
                '泡水': 'water', '進水': 'water', '不開機／主機板': 'board', '主機板': 'board', '不開機': 'board', '鏡頭': 'camera' };
  String(issueLabel || '').split(/[、,，\/]/).forEach(function (x) { var c = LABEL[x.trim()]; if (c && codes.indexOf(c) < 0) codes.push(c); });
  if (!codes.length) ISSUE_RULES.forEach(function (r) { if (r[2].test(t)) codes.push(r[0]); });
  var q = ['store=' + storeKey_(store)];
  if (codes.length) q.push('issue=' + codes.join(','));
  var model = raw.match(/(?:iphone|i(?=\d))\s?(\d{1,2})\s*(pro\s*max|promax|pro|plus|mini|max|e)?/i);
  if (model) q.push('model=' + encodeURIComponent('iPhone ' + model[1] + (model[2] ? ' ' + model[2].replace(/\s+/g, ' ').replace(/promax/i, 'Pro Max').replace(/\b\w/g, function (c) { return c.toUpperCase(); }) : '')));
  var items = [{ type: 'action', action: { type: 'uri', label: '📅 立即預約', uri: 'https://liff.line.me/' + BOOKING_LIFF_ID + '?' + q.join('&') } }];
  var phone = String(STORE_PHONE[storeKey_(store)] || '').replace(/[^\d+]/g, '');
  if (phone) items.push({ type: 'action', action: { type: 'uri', label: '📞 打電話給' + store.branch, uri: 'tel:' + phone } });
  return { items: items };
}
// 除錯用：記在試算表「自動回覆紀錄」分頁（只有老闆看得到），只留最近 30 筆
function autoLog_(branch, text, hit, result) {
  try {
    var ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID'));
    var sh = ss.getSheetByName('自動回覆紀錄') || ss.insertSheet('自動回覆紀錄');
    sh.insertRowBefore(1);
    sh.getRange(1, 1, 1, 5).setValues([[Utilities.formatDate(new Date(), 'Asia/Taipei', 'MM/dd HH:mm:ss'), branch, text.slice(0, 40), hit, result]]);
    if (sh.getLastRow() > 30) sh.deleteRows(31, sh.getLastRow() - 30);
  } catch (e) { console.error(e); }
}
function setupAutoReply() {
  var id = PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID');
  if (!id) throw new Error('找不到預約試算表，請先執行 setupBookingSheet');
  var ss = SpreadsheetApp.openById(id), sh = ss.getSheetByName(AUTO_SHEET);
  if (!sh) {
    sh = ss.insertSheet(AUTO_SHEET);   // 加在最後面，不影響第一個分頁（預約紀錄）
    sh.getRange(1, 1, 1, 5).setValues([['啟用（Ｖ＝開）', '關鍵字（用「、」隔開，客人訊息有出現任一個就回）', '分店（全部／楠梓店／德賢店）', '回覆內容（可換行）', '預約項目（選填：螢幕維修／換電池／尾插／充電／泡水／不開機／主機板／鏡頭）']])
      .setFontWeight('bold').setBackground('#1e2027').setFontColor('#ffffff');
    sh.getRange(2, 1, AUTO_SAMPLES_.length, 4).setValues(AUTO_SAMPLES_);
    sh.setFrozenRows(1); sh.setColumnWidth(1, 90); sh.setColumnWidth(2, 260); sh.setColumnWidth(3, 120); sh.setColumnWidth(4, 520);
    sh.getRange(1, 1, 60, 4).setWrap(true).setVerticalAlignment('top');
  }
  CacheService.getScriptCache().remove('auto_reply_rows');
  return ss.getUrl() + '#gid=' + sh.getSheetId();
}
// 新增「資料轉移（換新機）」自動回覆：插在「資料救援」那列前面，並把轉移類關鍵字從資料救援拿掉（重複執行不會多加）
var TRANSFER_KEYS_ = '資料轉移、轉移資料、轉資料、資料對傳、對傳、資料移轉、移轉資料、資料搬、搬資料、轉到新手機、傳到新手機、換新機、新機資料、舊機資料、新手機資料、舊手機資料、line轉移、line移轉、聊天紀錄轉';
var TRANSFER_TEXT_ = '您好～換新手機想把舊手機的資料搬過去，我們可以幫您處理 👍\n\n' +
  '🔸 可以轉移：照片、影片、聯絡人、LINE 聊天紀錄、App 和設定等。\n' +
  '🔸 iPhone → iPhone、Android → Android 都可以；Android ↔ iPhone 跨系統，部分資料（例如 LINE 聊天紀錄）會有限制，到店我們先幫您確認。\n' +
  '🔸 請兩支手機都帶來，並記得兩支手機的解鎖密碼，以及 Apple ID／Google 帳號密碼。\n' +
  '🔸 轉移時間依資料量而定，資料多的話會需要比較久。\n\n' +
  '如果舊手機已經壞了、不開機，處理方式不一樣，請改問「資料救援」喔。\n\n' +
  '歡迎告訴我們兩支手機的型號，我們幫您安排時間 😊';
function addTransferReply() { return addTransferReply_(); }   // 編輯器執行用
function addTransferReply_() {
  var sh = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID')).getSheetByName(AUTO_SHEET);
  var vals = sh.getRange(2, 1, Math.max(1, sh.getLastRow() - 1), 5).getValues();
  if (vals.some(function (r) { return /資料對傳/.test(String(r[1])); })) return { ok: true, note: '已經有了' };
  var rescue = -1;
  vals.forEach(function (r, i) { if (rescue < 0 && /救資料/.test(String(r[1]))) rescue = i; });
  if (rescue >= 0) {   // 資料救援那列：拿掉轉移類關鍵字
    var keep = String(vals[rescue][1]).split('、').filter(function (k) { return ['轉移資料', '資料轉移', '轉資料'].indexOf(k.trim()) < 0; }).join('、');
    sh.getRange(rescue + 2, 2).setValue(keep);
  }
  var at = rescue >= 0 ? rescue + 2 : sh.getLastRow() + 1;
  sh.insertRowBefore(at);
  sh.getRange(at, 1, 1, 5).setValues([['Ｖ', TRANSFER_KEYS_, '全部', TRANSFER_TEXT_, '']]).setWrap(true).setVerticalAlignment('top');
  CacheService.getScriptCache().remove('auto_reply_rows');
  return { ok: true, row: at };
}
var AUTO_SAMPLES_ = [
  ['Ｖ', '單換玻璃、只換玻璃、換玻璃、單換螢幕玻璃、外玻璃、玻璃破', '全部',
   '您好～關於「單換玻璃」（只換螢幕最外層的玻璃）跟您說明一下：\n\n' +
   '🔸 單換玻璃要先把破掉的玻璃從螢幕上分離、再重新貼合，工序多、耗時長，過程中螢幕很容易受損漏液。\n' +
   '🔸 就算當下看起來修好了，用一段時間後也常出現線條、黑點、觸控失靈或不顯示等狀況。\n' +
   '🔸 因為風險高，單換玻璃無法提供保固。\n\n' +
   '✅ 建議直接更換整片螢幕：品質穩定、維修時間短，而且有提供保固，之後用起來比較安心。\n\n' +
   '歡迎告訴我們手機型號，我們幫您報價 😊'],
  ['Ｖ', '黑點、黑斑、墨點、黑影、黑塊、漏液', '全部',
   '您好～螢幕上出現黑點、而且越來越大，通常是「螢幕漏液」：\n\n' +
   '🔸 多半是手機曾經受到外力擠壓或撞擊，例如摔到、放在後口袋被坐到、包包裡被壓到，讓螢幕內部的顯示層受損。\n' +
   '🔸 漏液會慢慢擴散：黑點變大、出現線條，最後可能整片不顯示或無法觸控。\n' +
   '🔸 漏液沒辦法只修局部，需要更換整片螢幕。\n\n' +
   '建議盡早處理，並先把重要資料備份。歡迎告訴我們手機型號，我們幫您報價 😊'],
  ['Ｖ', '線條、彩色線、直線、橫線、單換排線、只換排線、螢幕排線', '全部',
   '您好～螢幕出現線條，大多是螢幕本身（顯示層或螢幕內部排線）受損造成的：\n\n' +
   '🔸 「單換螢幕排線」需要把螢幕拆開重新接合，跟單換玻璃一樣工序精細、風險高，修完一段時間後容易再出現線條、閃爍或不顯示。\n' +
   '🔸 因此單換排線無法提供保固。\n\n' +
   '✅ 建議更換整片螢幕：品質穩定，而且有提供保固，比較安心。\n\n' +
   '歡迎告訴我們手機型號，我們幫您報價 😊']
];

/* ───────── 客人用文字說要預約 → 判讀日期／項目，回覆預填好的預約表單連結（Reply，不扣額度） ───────── */
// 只打這些字 → isBookWord_／bookWordReply_ 先處理了（LINE 後台「預約」關鍵字回應已關，2026-12-03）
var BOOKING_OA_KEYWORDS = ['立即預約', '預約', '我要預約', '想預約', '預約時間', '要預約'];
function isBookingIntent_(text) {
  if (BOOKING_OA_KEYWORDS.indexOf(text) >= 0) return false;
  if (!/預約|約時間|約個時間|預定時間/.test(text)) return false;
  if (/取消|改期|改時間|延後|提前|已預約|有預約/.test(text)) return false;   // 已有預約的異動交給真人
  return true;
}

var ISSUE_RULES = [
  ['battery', '換電池', /電池|耗電|掉電|膨脹|充不飽|蓄電/],
  ['screen', '螢幕維修', /螢幕|液晶|面板|玻璃|屏|綠線|黑屏|觸控|摔破|破裂/],
  ['port', '尾插／充電', /尾插|充電孔|充不了電|不能充電|無法充電|充電(?!頭|器|線)/],
  ['water', '泡水', /泡水|進水|掉水|濕掉|淋到/],
  ['board', '不開機／主機板', /不開機|開不了機|無法開機|主機板|主板|當機|一直重開|重開機/],
  ['camera', '鏡頭', /鏡頭|相機|拍照/]
];
var WD_ZH = '日一二三四五六';

function bookingIntent_(ev, store, token, raw, userId) {
  var t = raw.replace(/\s+/g, '');
  var issues = ISSUE_RULES.filter(function (r) { return r[2].test(t); });
  var model = (raw.match(/(?:iphone|i(?=\d))\s?(\d{1,2})\s*(pro\s*max|promax|pro|plus|mini|max|e)?/i) || null);
  var modelStr = model ? 'iPhone ' + model[1] + (model[2] ? ' ' + model[2].replace(/\s+/g, ' ').replace(/promax/i, 'Pro Max').replace(/\b\w/g, function (c) { return c.toUpperCase(); }) : '') : '';
  var bq = userId ? memGet_('bq_' + userId) : null;   // 師傅報過價（私訊機器人「報價 名字 金額」）
  if (userId && !modelStr) modelStr = (bq && bq.m) || lastModel_(userId);   // 剛估過價的型號（1 天內）
  if (userId && !issues.length) { var li = (bq && bq.i) || lastItem_(userId); if (li) issues = ISSUE_RULES.filter(function (r) { return r[2].test(li); }); }
  var d = parseWantDate_(t);

  var lines = [], note = '', q = ['store=' + storeKey_(store)];
  if (d && d.past) {
    note = '⚠️ ' + d.label + ' 已經過了，請在表單中重新選擇日期 🙏';
  } else if (d && d.sunday) {
    note = '⚠️ ' + d.label + '（週日）公休，請在表單中改選其他日期 🙏';
  } else if (d) {
    lines.push('📅 日期：' + d.label + '（' + WD_ZH[d.wd] + '）');
    q.push('date=' + d.ymd);
    if (d.far) note = '（線上可預約 14 天內，較遠的日期我們會再跟您確認）';
  }
  if (issues.length) {
    lines.push('🔧 項目：' + issues.map(function (r) { return r[1]; }).join('、'));
    q.push('issue=' + issues.map(function (r) { return r[0]; }).join(','));
  }
  if (modelStr) { lines.push('📱 機型：' + modelStr); q.push('model=' + encodeURIComponent(modelStr)); }
  if (bq && bq.p) { lines.push('💰 師傅報價：' + bqMoney_(bq.p) + (bq.i ? '（' + bq.i + '）' : '')); q.push('price=' + encodeURIComponent(bq.p)); if (bq.i) q.push('item=' + encodeURIComponent(bq.i)); }

  var url = 'https://liff.line.me/' + BOOKING_LIFF_ID + '?' + q.join('&');
  var msg = (lines.length ? '收到！已幫您預先填好 👇\n' + lines.join('\n') + '\n\n' : '收到！請點下方連結填寫預約 👇\n\n') +
    (note ? note + '\n\n' : '') +
    '點這裡選時段、填姓名電話就完成了：\n' + url + '\n\n' +
    '送出後 ' + store.branch + ' 會在此回覆確認 ✅\n（週一～週六 11:00–21:00，週日公休）';
  reply_(ev.replyToken, token, msg);
}

/* ───────── 師傅報價 → 客人打「預約」跳填好的預約表單 ─────────
 * 1. 客人問價、機器人回參考價；師傅在聊天室跟客人談好價格
 * 2. 店員私訊復原者Ai：「報價」→ 列出最近傳訊的客人（附編號、剛問過的型號）
 *    「報價 2 1200」／「報價 王 1200」（名字打一部分就好）／「報價 2 三星A55 原裝電池 1200」
 *    型號、項目沒寫 → 用客人剛問過的（1 天內）。只存起來，不會傳訊息給客人。存 1 天（指令碼屬性 MEM_bq_<userId>）
 *    「報價 2 取消」→ 刪掉
 * 3. 客人打「預約」（停用回覆中也會回）→ 立即預約按鈕，表單已填好型號、項目、價格，客人只要選時間、填姓名電話
 */
var BQ_SEC = 86400;
var BQ_ITEM_RE = /(原裝|原廠|副廠|品牌|高容量|一般)?\s*(電池|螢幕|液晶|面板|充電孔|尾插|充電口|後鏡頭|前鏡頭|鏡頭玻璃|鏡頭|背蓋|後蓋|主機板|泡水|喇叭|聽筒|麥克風|按鍵|排線)(更換|維修)?/;
function bqMoney_(p) { return /^\d+$/.test(String(p)) ? 'NT$ ' + Number(p).toLocaleString('en-US') : String(p) + ' 元'; }
function staffQuoteCmd_(uid, text) {
  var t = String(text || '').replace(/\s+/g, ' ').trim(), mm = t.match(/^(報價|傳送預約|預約報價)\s*(.*)$/);
  if (!mm) return null;
  var c = CacheService.getScriptCache(), pickKey = 'mc_pick_' + uid, now = Date.now(), arg = mm[2].trim();
  var recent = []; try { recent = JSON.parse(c.get('recent_chat') || '[]'); } catch (e) {}
  var desc = function (x) {
    var bq = memGet_('bq_' + x.u), lm = lastModel_(x.u), li = lastItem_(x.u);
    if (bq) return '　💰 已存 ' + [bq.m, bq.i, bqMoney_(bq.p)].filter(String).join(' ');
    return lm || li ? '　問過：' + [lm, li].filter(String).join(' ') : '';
  };
  var show = function (title, list) {
    c.put(pickKey, JSON.stringify(list.map(function (x) { return { u: x.u, n: x.n, s: x.s }; })), 600);   // 10 分鐘內可以用編號選（跟「停用回覆」同一份編號）
    return title + '\n' + list.map(function (x, i) { return (i + 1) + '. ' + x.n + '（' + x.s + '）' + desc(x); }).join('\n');
  };
  var usage = '用法：「報價 編號 金額」\n例：報價 2 1200\n　　報價 2 三星A55 原裝電池 1200\n（名字打一部分也可以：報價 小明 1200；型號、項目沒寫就用客人剛問過的）';
  if (!arg) {
    if (!recent.length) return '最近 6 小時還沒有客人傳訊息 🤔\n客人傳過訊息之後，再傳「報價」看名單。';
    return show('💰 要存哪位客人的報價？（新的在上面）', recent.slice(0, 10)) + '\n\n' + usage;
  }
  var who = arg.split(' ')[0], rest = arg.slice(who.length).trim(), x;
  if (/^\d{1,2}$/.test(who)) {
    var picks = []; try { picks = JSON.parse(c.get(pickKey) || '[]'); } catch (e) {}
    x = picks[Number(who) - 1];
    if (!x) return '編號 ' + who + ' 找不到（編號 10 分鐘內有效），請先傳「報價」看名單。';
  } else {
    var key = who.toLowerCase();
    var cands = recent.filter(function (r) { return String(r.n).replace(/\s+/g, '').toLowerCase().indexOf(key) >= 0; });
    if (!cands.length) return '最近 6 小時傳訊的客人裡找不到「' + who + '」🤔\n名字打不出來的話：先傳「報價」看名單，再用編號（例：報價 2 1200）。';
    if (cands.length > 1) return show('有 ' + cands.length + ' 位符合，請用編號：', cands.slice(0, 10)) + '\n\n例：報價 1 ' + (rest || '1200');
    x = cands[0];
  }
  if (/^(取消|刪除|清除)$/.test(rest)) { memDel_('bq_' + x.u); return '🗑 已刪掉 ' + x.n + '（' + x.s + '）存的報價。'; }
  var pm = rest.match(/(?:^|\s|[^\d,a-z])\$?\s*(\d[\d,]{2,6})(?:\s*[-~～到]\s*\$?\s*(\d[\d,]{2,6}))?\s*元?\s*$/i);   // 最後面的金額（3 位數以上；A155 這種型號不算）
  if (!pm) return '要寫金額喔 🙏\n' + usage;
  var price = pm[1].replace(/,/g, '') + (pm[2] ? '～' + pm[2].replace(/,/g, '') : '');
  var body = rest.slice(0, rest.length - pm[0].length + (pm[0].match(/^[^\d$\s]/) ? 1 : 0)).trim(), item = '', model = '';
  var im = body.match(BQ_ITEM_RE);
  if (im) { item = im[0].replace(/\s+/g, ''); body = body.replace(im[0], ' '); }
  model = body.replace(/\s+/g, ' ').trim();
  if (model) {   // 對得到價目表就用正式名稱（三星A55 → Samsung Galaxy A55）
    try {
      var book = priceBook_(), hits = findPriceModels_(book.data[x.s] || {}, model);
      if (hits.length === 1) model = hits[0].brand.split(/[／\/]/)[0] + ' ' + hits[0].model;
    } catch (e) { console.error(e); }
  }
  model = model || lastModel_(x.u); item = item || lastItem_(x.u);
  memPut_('bq_' + x.u, { m: model, i: item, p: price, s: x.s, by: uid.slice(-4), t: now }, BQ_SEC);
  return '✅ 已存 ' + x.n + '（' + x.s + '）的報價\n📱 ' + (model || '（沒有型號，客人自己填）') + '\n🔧 ' + (item || '（沒有項目，客人自己選）') + '\n💰 ' + bqMoney_(price) +
    '\n\n請客人在聊天室打「預約」，就會跳出已填好的預約表單（1 天內有效）。\n這則不會傳給客人。寫錯直接再傳一次就會蓋掉。';
}
// 客人只打「預約」這類短句（「好 我要預約」「ok預約」也算）
function isBookWord_(raw) {
  var t = String(raw || '').replace(/[\s!！~～。.，,、😊🙏]/g, '').toLowerCase();
  return t.length <= 10 && /^(好|好的|好喔|ok|那|那我|麻煩)?(我)?(要|想|想要|來)?(立即)?預約(時間|一下|吧|喔)?$/.test(t);
}
function bookWordReply_(ev, store, token, userId, raw) {
  var bq = memGet_('bq_' + userId);
  if (!bq) { bookingIntent_(ev, store, token, raw, userId); autoLog_(store.branch, raw.slice(0, 40), '預約（沒有師傅報價）', lastModel_(userId)); return; }
  var issues = bq.i ? ISSUE_RULES.filter(function (r) { return r[2].test(bq.i); }).map(function (r) { return r[0]; }) : [];
  if (bq.i && !issues.length) issues = ['other'];   // 背蓋、喇叭這類表單沒有的項目 → 勾「其他」
  var q = ['store=' + storeKey_(store)];
  if (bq.m) q.push('model=' + encodeURIComponent(bq.m));
  if (issues.length) q.push('issue=' + issues.join(','));
  q.push('price=' + encodeURIComponent(bq.p));
  if (bq.i) q.push('item=' + encodeURIComponent(bq.i));
  var url = 'https://liff.line.me/' + BOOKING_LIFF_ID + '?' + q.join('&');
  var row = function (k, v) { return { type: 'box', layout: 'baseline', contents: [{ type: 'text', text: k, size: 'sm', color: '#888888', flex: 2 }, { type: 'text', text: v, size: 'sm', weight: 'bold', wrap: true, flex: 6 }] }; };
  var rows = [];
  if (bq.m) rows.push(row('機型', bq.m));
  if (bq.i) rows.push(row('項目', bq.i));
  rows.push(row('價格', bqMoney_(bq.p)));
  var bubble = { type: 'bubble',
    header: { type: 'box', layout: 'vertical', backgroundColor: '#16181d', paddingAll: '16px', contents: [
      { type: 'text', text: '📅 預約維修｜' + store.branch, color: '#ffc928', size: 'sm', weight: 'bold' },
      { type: 'text', text: '已幫您填好 👇', color: '#ffffff', size: 'lg', weight: 'bold' }] },
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: rows.concat([
      { type: 'text', text: '點「立即預約」選時間、填姓名電話就完成了 ✅', size: 'sm', wrap: true, margin: 'lg' },
      { type: 'text', text: '週一～週六 11:00–21:00，週日公休', size: 'xs', color: '#888888', wrap: true }]) },
    footer: { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', color: '#d7261e', action: { type: 'uri', label: '📅 立即預約', uri: url } }] } };
  var ok = reply_(ev.replyToken, token, [{ type: 'flex', altText: '立即預約：' + [bq.m, bq.i, bqMoney_(bq.p)].filter(String).join(' '), contents: bubble }]);
  if (!ok) ok = reply_(ev.replyToken, token, '已幫您填好 👇\n' + [bq.m && '📱 ' + bq.m, bq.i && '🔧 ' + bq.i, '💰 ' + bqMoney_(bq.p)].filter(Boolean).join('\n') + '\n\n點這裡選時間、填姓名電話：\n' + url);
  autoLog_(store.branch, raw.slice(0, 40), '預約（師傅報價）', [bq.m, bq.i, bq.p].join(' ') + (ok ? '' : ' 回覆失敗'));
}

// 解析「10/13、10月13日、13號、明天、後天、下週三、星期五」等；以台灣時間為準
function parseWantDate_(t) {
  var p = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-M-d').split('-').map(Number);
  var today = Date.UTC(p[0], p[1] - 1, p[2]);
  var DAY = 86400000, target = null, explicitMD = false;
  var m;
  if ((m = t.match(/(\d{1,2})\s*[\/月\.\-]\s*(\d{1,2})\s*[日號号]?/))) {
    var mo = +m[1], da = +m[2];
    if (mo >= 1 && mo <= 12 && da >= 1 && da <= 31) { target = Date.UTC(p[0], mo - 1, da); explicitMD = true; }
  } else if ((m = t.match(/(?:^|[^\d])(\d{1,2})\s*[日號号]/))) {
    var dd = +m[1];
    if (dd >= 1 && dd <= 31) { target = Date.UTC(p[0], p[1] - 1, dd); if (target < today) target = Date.UTC(p[0], p[1], dd); }
  } else if (/大後天/.test(t)) target = today + 3 * DAY;
  else if (/後天/.test(t)) target = today + 2 * DAY;
  else if (/明天|明日/.test(t)) target = today + DAY;
  else if (/今天|今日/.test(t)) target = today;
  else if ((m = t.match(/(下下|下個?|這個?|本)?(?:週|周|星期|禮拜)([一二三四五六日天])/))) {
    var want = '日一二三四五六'.indexOf(m[2] === '天' ? '日' : m[2]);
    var cur = new Date(today).getUTCDay();
    var monday = today - ((cur + 6) % 7) * DAY;            // 以週一為一週開始
    var off = ((want + 6) % 7) * DAY;
    if (m[1] && /^下下/.test(m[1])) target = monday + 14 * DAY + off;
    else if (m[1] && /^下/.test(m[1])) target = monday + 7 * DAY + off;
    else if (m[1]) target = monday + off;                   // 這週／本週
    else target = today + ((want - cur + 7) % 7) * DAY;     // 只說「週三」→ 最近的那天
  }
  if (target === null) return null;
  var dt = new Date(target);
  var r = { ymd: Utilities.formatDate(dt, 'UTC', 'yyyy-MM-dd'), label: (dt.getUTCMonth() + 1) + '/' + dt.getUTCDate(), wd: dt.getUTCDay() };
  if (target < today) { r.past = true; return r; }
  if (r.wd === 0) r.sunday = true;
  if (target - today > 14 * DAY) r.far = true;
  return r;
}

// 退修比對（跟保固系統一樣）：同電話同分店，對到原維修日；沒寫日期就對品項
function coreItem_(t) { return String(t || '').replace(/^\d{1,2}[\/.]\d{1,2}\s*/, '').replace(/\s+/g, ''); }
function refundedBy_(r, all) {
  return all.filter(function (x) {
    return x.kind === 'refund' && x.phone === r.phone && x.branch === r.branch &&
      (x.origDate ? x.origDate === r.repairDate : (coreItem_(x.origItem) && coreItem_(r.type).indexOf(coreItem_(x.origItem)) >= 0));
  });
}
function bindCare_(ev, store, token, userId, phone) {
  var now = new Date();
  var all = queryByPhone_(phone);
  var recs = all.filter(function (r) {
    if (r.kind === 'refund' || refundedBy_(r, all).length) return false;   // 已退修的維修沒有保固
    if (r.branch !== store.branch) return false;
    if (!(Number(r.careDays) > 0)) return false;
    var k = daysBetween_(parseYmd_(r.repairDate), now);
    return k >= -1 && k <= BIND_WINDOW_DAYS;
  });

  // 先回覆；回覆成功才寫入資料庫（確認是真的 LINE 事件）
  var msg;
  if (recs.length) {
    var lines = [];
    recs.forEach(function (r) {
      // itemsCode 例："battery:90:90|port:30:60"（一筆維修含多個零件時各自計算）
      var parts = String(r.itemsCode || (r.category + ':' + r.baseDays + ':' + r.careDays)).split('|');
      parts.forEach(function (p) {
        var a = p.split(':'), base = Number(a[1]) || 0, care = Number(a[2]) || 0;
        if (!(care > 0)) return;
        lines.push('・' + (CAT_LABEL[a[0]] || r.type) + '：保固至 ' + fmtYmd_(addDays_(parseYmd_(r.repairDate), base + care)) +
                   '（原 ' + base + ' 天＋CARE+ ' + care + ' 天）');
      });
    });
    msg = '✅ Repair CARE+ 已啟用！\n' + store.branch + ' 維修紀錄：\n' + lines.join('\n') +
          '\n\n提醒：申請保固時須為本帳號好友，封鎖期間延長保固不適用。\n保固條款請見下圖 👇';
  } else {
    msg = '已收到您的 CARE+ 登錄 ✅\n門市建檔後會自動生效（維修日起 ' + BIND_WINDOW_DAYS + ' 天內有效）。\n保固條款請見下圖 👇 如有疑問請洽 ' + store.branch + ' 門市人員。';
  }
  if (!reply_(ev.replyToken, token, [{ type: 'text', text: msg }, termsImage_(store)])) return;

  createDoc_('care_bindings', { phone: phone, branch: store.branch, lineUserId: userId, boundAt: now.toISOString(), source: 'line' });
  patchDoc_('line_users/' + userId, { status: 'friend', branch: store.branch, phone: phone, updatedAt: now.toISOString() });
}

/* ───────── LINE API ───────── */
function reply_(replyToken, token, msgs) {
  if (!replyToken) return false;
  var messages = typeof msgs === 'string' ? [{ type: 'text', text: msgs }] : msgs;
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/reply', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({ replyToken: replyToken, messages: messages })
  });
  return res.getResponseCode() === 200;
}

function lineProfileExists_(userId, token) {
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/profile/' + encodeURIComponent(userId), {
    headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true
  });
  return res.getResponseCode() === 200;
}

/* ───────── Firebase（用機器人帳號登入後操作 Firestore）───────── */
function idToken_() {
  var cache = CacheService.getScriptCache();
  var t = cache.get('fb_id_token');
  if (t) return t;
  var res = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ email: BOT_EMAIL, password: prop_('BOT_PASSWORD'), returnSecureToken: true })
  });
  if (res.getResponseCode() !== 200) throw new Error('Firebase 登入失敗：' + res.getContentText());
  t = JSON.parse(res.getContentText()).idToken;
  cache.put('fb_id_token', t, 3000); // 50 分鐘
  return t;
}

function fsBase_() { return 'https://firestore.googleapis.com/v1/projects/' + FIREBASE_PROJECT_ID + '/databases/(default)/documents'; }

function fsFetch_(url, opt) {
  opt = opt || {};
  opt.muteHttpExceptions = true;
  opt.headers = { Authorization: 'Bearer ' + idToken_() };
  if (opt.payload) opt.contentType = 'application/json';
  return UrlFetchApp.fetch(url, opt);
}

function toFields_(obj) {
  var f = {};
  Object.keys(obj).forEach(function (k) {
    var v = obj[k];
    if (typeof v === 'number') f[k] = { doubleValue: v };
    else if (typeof v === 'boolean') f[k] = { booleanValue: v };
    else f[k] = { stringValue: String(v) };
  });
  return f;
}

function fromVal_(v) {
  if ('stringValue' in v) return v.stringValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('mapValue' in v) return fromFields_(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(fromVal_);
  return null;
}
function fromFields_(fields) {
  var o = {};
  Object.keys(fields || {}).forEach(function (k) { o[k] = fromVal_(fields[k]); });
  return o;
}

function getDoc_(path) {
  var res = fsFetch_(fsBase_() + '/' + path);
  if (res.getResponseCode() !== 200) return null;
  return fromFields_(JSON.parse(res.getContentText()).fields);
}

function patchDoc_(path, obj) {
  var mask = Object.keys(obj).map(function (k) { return 'updateMask.fieldPaths=' + encodeURIComponent(k); }).join('&');
  var res = fsFetch_(fsBase_() + '/' + path + '?' + mask, { method: 'patch', payload: JSON.stringify({ fields: toFields_(obj) }) });
  if (res.getResponseCode() !== 200) throw new Error('寫入失敗：' + res.getContentText());
}

function createDoc_(col, obj) {
  var res = fsFetch_(fsBase_() + '/' + col, { method: 'post', payload: JSON.stringify({ fields: toFields_(obj) }) });
  if (res.getResponseCode() !== 200) throw new Error('新增失敗：' + res.getContentText());
  return JSON.parse(res.getContentText()).name.split('/').pop();
}

// 一次寫入多筆（一個請求就好，比一筆一筆快）
function createDocs_(col, objs) {
  if (!objs.length) return;
  var base = 'projects/' + FIREBASE_PROJECT_ID + '/databases/(default)/documents/' + col + '/';
  var writes = objs.map(function (o) {
    return { update: { name: base + Utilities.getUuid().replace(/-/g, '').slice(0, 20), fields: toFields_(o) }, currentDocument: { exists: false } };
  });
  var res = fsFetch_(fsBase_() + ':commit', { method: 'post', payload: JSON.stringify({ writes: writes }) });
  if (res.getResponseCode() !== 200) throw new Error('新增失敗：' + res.getContentText().slice(0, 300));
}

function queryByPhone_(phone) {
  var res = fsFetch_(fsBase_() + ':runQuery', {
    method: 'post',
    payload: JSON.stringify({ structuredQuery: {
      from: [{ collectionId: 'records' }],
      where: { fieldFilter: { field: { fieldPath: 'phone' }, op: 'EQUAL', value: { stringValue: phone } } },
      limit: 50
    } })
  });
  if (res.getResponseCode() !== 200) throw new Error('查詢失敗：' + res.getContentText());
  return JSON.parse(res.getContentText())
    .filter(function (x) { return x.document; })
    .map(function (x) { return fromFields_(x.document.fields); });
}

/* ───────── 日期 ───────── */
function parseYmd_(s) { var a = String(s).slice(0, 10).split('-'); return new Date(Number(a[0]), Number(a[1]) - 1, Number(a[2])); }
function addDays_(d, n) { var x = new Date(d); x.setDate(x.getDate() + n); return x; }
function daysBetween_(a, b) { return Math.floor((b - a) / 86400000); }
function fmtYmd_(d) { return Utilities.formatDate(d, 'Asia/Taipei', 'yyyy/MM/dd'); }

/* ───────── 測試用：在編輯器按「執行」可檢查設定是否正確 ───────── */
function testSetup() {
  idToken_();
  console.log('Firebase 機器人登入成功');
  console.log('查詢測試筆數：' + queryByPhone_('0900000000').length);
}


/* ───────── 圖文選單：在編輯器選 setupRichMenu 按「執行」即可為兩間店建立並設為預設 ───────── */
var BOOKING_LIFF_ID = '2012612889-aZuwwjgj';
var SHOP_URL = 'https://a0900038552-coder.github.io/used-phones/';  // 官網線上逛逛（中古機詳細頁＋配件選購）
/* ───────── 圖文選單（兩頁分頁：維修服務／配件好康） ─────────
 * 在編輯器選 setupRichMenu 按「執行」即可兩店一起更新。
 * 換配件 DM 時：更新 GitHub 上的 care/richmenu_tab2.jpg 與 dm/ 圖片後重跑本函式。
 */
var RICHMENU_TAB1 = 'https://a0900038552-coder.github.io/-warranty/care/richmenu_tab1.jpg';
var RICHMENU_TAB2 = 'https://a0900038552-coder.github.io/-warranty/care/richmenu_tab2.jpg';
var DM_URL = 'https://a0900038552-coder.github.io/-warranty/dm/';
var STORE_PHONE = { nanzi: '0900038552', dexian: '0971626883' };   // 兩店電話（例：07-1234567），填好才能上架

function setupRichMenu() {
  var v = '?v=' + Date.now();
  var img1 = UrlFetchApp.fetch(RICHMENU_TAB1 + v).getBlob().getBytes();
  var img2 = UrlFetchApp.fetch(RICHMENU_TAB2 + v).getBlob().getBytes();
  Object.keys(STORES).forEach(function (k) {
    var s = STORES[k], token = prop_(s.tokenProp);
    var phone = String(STORE_PHONE[k] || '').replace(/[^\d+]/g, '');
    if (!phone) throw new Error(s.branch + ' 尚未填電話（STORE_PHONE）');
    var A1 = 'care-tab1', A2 = 'care-tab2';
    var TABH = 195, TOP = 200, TW = 1250;
    var tabs = function (cur) {
      return [
        { bounds: { x: 0, y: 0, width: TW, height: TABH }, action: { type: 'richmenuswitch', richMenuAliasId: A1, data: 'tab=1' } },
        { bounds: { x: TW, y: 0, width: 2500 - TW, height: TABH }, action: { type: 'richmenuswitch', richMenuAliasId: A2, data: 'tab=2' } }
      ];
    };
    // 第 1 頁：維修服務（上排 預約大格＋報價，下排 4 格）
    var rowH = 743, cw = 625;
    var m1 = tabs(1).concat([
      { bounds: { x: 0, y: TOP, width: 1875, height: rowH }, action: { type: 'uri', label: '立即預約', uri: 'https://liff.line.me/' + BOOKING_LIFF_ID + '?store=' + k } },
      { bounds: { x: 1875, y: TOP, width: 625, height: rowH }, action: { type: 'message', label: '維修報價', text: s.quoteText } },
      { bounds: { x: 0, y: TOP + rowH, width: cw, height: 1686 - TOP - rowH }, action: { type: 'message', label: 'CARE+延保', text: 'CARE+' } },
      { bounds: { x: cw, y: TOP + rowH, width: cw, height: 1686 - TOP - rowH }, action: { type: 'uri', label: '撥打電話', uri: 'tel:' + phone } },
      { bounds: { x: cw * 2, y: TOP + rowH, width: cw, height: 1686 - TOP - rowH }, action: { type: 'message', label: '門市導航', text: '地址' } },
      { bounds: { x: cw * 3, y: TOP + rowH, width: 2500 - cw * 3, height: 1686 - TOP - rowH }, action: { type: 'message', label: '二手收購', text: s.usedText } }
    ]);
    // 第 2 頁：配件好康
    var m2 = tabs(2).concat([
      { bounds: { x: 0, y: TOP, width: 1565, height: 1686 - TOP }, action: { type: 'message', label: '配件好康', text: '配件好康' } },
      { bounds: { x: 1565, y: TOP, width: 935, height: rowH }, action: { type: 'uri', label: '維修加價購', uri: DM_URL + '?p=addon&store=' + k } },
      { bounds: { x: 1565, y: TOP + rowH, width: 935, height: 1686 - TOP - rowH }, action: { type: 'message', label: '預訂配件', text: '我想預訂配件' } }
    ]);
    var id1 = createMenu_(token, s.branch, '復原者 分頁選單 維修服務', m1, img1);
    var id2 = createMenu_(token, s.branch, '復原者 分頁選單 配件好康', m2, img2);
    setAlias_(token, A1, id1); setAlias_(token, A2, id2);
    var def = UrlFetchApp.fetch('https://api.line.me/v2/bot/user/all/richmenu/' + id1, {
      method: 'post', muteHttpExceptions: true, headers: { Authorization: 'Bearer ' + token } });
    if (def.getResponseCode() !== 200) throw new Error(s.branch + ' 設為預設失敗：' + def.getContentText());
    console.log(s.branch + ' 分頁選單已上架：' + id1 + ' / ' + id2);
    // 清掉舊版（由本程式建立、已不再使用的）選單
    var list = JSON.parse(UrlFetchApp.fetch('https://api.line.me/v2/bot/richmenu/list', {
      headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true }).getContentText()).richmenus || [];
    list.forEach(function (m) {
      if (m.richMenuId !== id1 && m.richMenuId !== id2 && /^復原者 (6格選單|分頁選單)/.test(m.name)) {
        UrlFetchApp.fetch('https://api.line.me/v2/bot/richmenu/' + m.richMenuId, {
          method: 'delete', headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
        console.log(s.branch + ' 已移除舊選單：' + m.richMenuId);
      }
    });
  });
}

function createMenu_(token, branch, name, areas, img) {
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/richmenu', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token },
    payload: JSON.stringify({ size: { width: 2500, height: 1686 }, selected: true, name: name, chatBarText: '選單', areas: areas }) });
  if (res.getResponseCode() !== 200) throw new Error(branch + ' 建立「' + name + '」失敗：' + res.getContentText());
  var id = JSON.parse(res.getContentText()).richMenuId;
  var up = UrlFetchApp.fetch('https://api-data.line.me/v2/bot/richmenu/' + id + '/content', {
    method: 'post', contentType: 'image/jpeg', payload: img, muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token } });
  if (up.getResponseCode() !== 200) throw new Error(branch + ' 圖片上傳失敗：' + up.getContentText());
  return id;
}

function setAlias_(token, alias, id) {
  var h = { Authorization: 'Bearer ' + token };
  var upd = UrlFetchApp.fetch('https://api.line.me/v2/bot/richmenu/alias/' + alias, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: h,
    payload: JSON.stringify({ richMenuId: id }) });
  if (upd.getResponseCode() === 200) return;
  var cr = UrlFetchApp.fetch('https://api.line.me/v2/bot/richmenu/alias', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, headers: h,
    payload: JSON.stringify({ richMenuAliasId: alias, richMenuId: id }) });
  if (cr.getResponseCode() !== 200) throw new Error('建立選單切換失敗：' + cr.getContentText());
}


/* ───────── LINE 預約表單（LIFF）送出的預約 ───────── */
function handleBooking_(ev, store, token, userId, raw) {
  var f = {};
  raw.split('\n').forEach(function (line) {
    var m = line.match(/^(姓名|電話|機型|問題|希望時間|備註|報價)：(.*)$/);
    if (m) f[m[1]] = m[2].trim();
  });
  var price = (f['報價'] || '').replace(/[（(].*$/, '').replace(/[^\d～~\-]/g, '').replace(/[~\-]/g, '～');   // 師傅報價（「報價：1200（原裝電池）」）
  var pnote = f['報價'] ? '師傅報價：' + f['報價'] : '';
  var msg = '✅ 已收到您的預約！\n\n' +
    '👤 ' + (f['姓名'] || '') + '\n📱 ' + (f['機型'] || '') + '｜' + (f['問題'] || '') + (price ? '\n💰 ' + bqMoney_(price) : '') + '\n🕐 ' + (f['希望時間'] || '') + '\n\n' +
    store.branch + ' 門市人員確認時段後，會在此聊天室回覆您。\n' +
    '（週一～週六 11:00–21:00，週日公休）';
  if (!reply_(ev.replyToken, token, msg)) return;
  var bid = '';
  try {
    bid = createDoc_('bookings', { branch: store.branch, store: storeKey_(store), lineUserId: userId,
      name: f['姓名'] || '', phone: f['電話'] || '', model: f['機型'] || '', issues: f['問題'] || '',
      wish: f['希望時間'] || '', note: [f['備註'], pnote].filter(Boolean).join('\n'), price: price, status: 'pending', createdAt: new Date().toISOString() });
    if (price) memDel_('bq_' + userId);
  } catch (err) { console.error('預約寫入資料庫失敗：' + err); }
  var id = PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID');
  if (!id) return;
  try {
    var sh = SpreadsheetApp.openById(id).getSheets()[0];
    if (!sh.getRange(1, 10).getValue()) sh.getRange(1, 10).setValue('ID').setFontWeight('bold').setBackground('#16181d').setFontColor('#ffffff');
    sh.appendRow([
      Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm'), store.branch,
      sheetText_(f['姓名']), "'" + (f['電話'] || ''), sheetText_(f['機型']), sheetText_(f['問題']), sheetText_(f['希望時間']), sheetText_([f['備註'], pnote].filter(Boolean).join('／')), '待確認', bid
    ]);
  } catch (err) { console.error('預約寫入試算表失敗：' + err); }
}

// 寫進試算表的客人文字：開頭是 = + - @ 會被當成公式執行 → 前面加 ' 當純文字
function sheetText_(v) { v = String(v == null ? '' : v); return /^[=+\-@]/.test(v) ? "'" + v : v; }
function storeKey_(store) { for (var k in STORES) if (STORES[k] === store) return k; return ''; }
function storeByBranch_(branch) { for (var k in STORES) if (STORES[k].branch === branch) return STORES[k]; return null; }
var ADDON_TEXT_ = { type: 'text', text: '🎁 維修客人專屬加價購\n修好當天順便貼，滿版保護貼加購只要 $250！\n想加購的話到店時跟我們說，或直接在這裡留言 👇' };
var ADDON_IMG_ = { type: 'image',
  originalContentUrl: 'https://a0900038552-coder.github.io/-warranty/dm/addon.jpg',
  previewImageUrl: 'https://a0900038552-coder.github.io/-warranty/dm/addon_preview.jpg' };
/* 配件輪播卡片（客人打「配件」或點選單「配件好康」時回覆，不扣額度）
 * 換檔期：更新 GitHub 的 care/cards/acc1~6.jpg，並把 ACC_VER 改新日期 */
var ACC_VER = '20261115';
var ACC_CARDS = [
  { img: 'acc1', page: 2, alt: '保護貼 預訂 $531 起' },
  { img: 'acc2', page: 3, alt: '保護殼 惡魔盾 2S 預訂 $1,152 起' },
  { img: 'acc3', page: 4, alt: '鏡頭貼 預訂 $261 起' },
  { img: 'acc4', page: 5, alt: '充電・掛繩 預訂 $162 起' },
  { img: 'acc5', page: 6, alt: '行動電源 預訂 $891 起' },
  { img: 'acc6', page: 8, alt: '組合方案 第 2 片最低 8 折' }
];
function accessoryCarousel_(k) {
  var base = 'https://a0900038552-coder.github.io/-warranty/';
  var bubbles = ACC_CARDS.map(function (c) {
    var url = base + 'dm/?p=catalog&store=' + k + '#p' + c.page;
    return { type: 'bubble', size: 'mega',
      hero: { type: 'image', url: base + 'care/cards/' + c.img + '.jpg?v=' + ACC_VER, size: 'full', aspectRatio: '4:5', aspectMode: 'cover',
        action: { type: 'uri', label: '看型錄', uri: url } },
      footer: { type: 'box', layout: 'horizontal', spacing: 'sm', paddingAll: '10px', contents: [
        { type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '看型錄', uri: url } },
        { type: 'button', style: 'primary', color: '#d71920', height: 'sm', action: { type: 'message', label: 'LINE 預訂', text: '我想預訂配件' } }
      ] } };
  });
  return [
    { type: 'text', text: '🎁 2026 秋冬配件好康\n左右滑動看更多 👉　全系列預訂 9 折、現場施工' },
    { type: 'flex', altText: '配件好康：' + ACC_CARDS.map(function (c) { return c.alt; }).join('、'), contents: { type: 'carousel', contents: bubbles } }
  ];
}

/* ───────── 中古機現貨（客人在 LINE 問「有什麼二手機」→ 左右滑動的卡片） ─────────
 * 清單由「中古機庫存」頁（care/stock.html）自動整理寫到 settings/used_showcase（在庫＋有建議售價＋沒勾不上架）。
 * 只放客人看得到的欄位，不含成本、IMEI、最低價。每次查詢只讀 1 筆資料。
 */
function isUsedShopIntent_(raw) {
  var t = String(raw || '').replace(/\s+/g, '');
  if (/^(中古機|二手機|二手)$/.test(t)) return true;   // 圖文選單「中古機／二手機」按鈕送出的字 → 跳中古機現貨卡片（老闆 2026-12-03 指定）
  if (/收購|回收|估價|折抵|舊機換|我要賣|想賣|賣給|賣掉|收嗎|收不收|收二手|收中古/.test(t)) return false;   // 客人要賣給我們，不是要買
  if (/^(看)?(中古機|二手機)(現貨|庫存|有哪些)$/.test(t)) return true;
  return /中古|二手|福利機|整新機/.test(t) && /買|賣|有|看|挑|推薦|庫存|現貨|哪些|什麼|價|款|機型|預算/.test(t);
}
function usedShowcase_(store) {
  var doc = getDoc_('settings/used_showcase'), items = [];
  try { items = JSON.parse((doc && doc.json) || '[]'); } catch (e) {}
  var held = {}; activeResv_().forEach(function (r) { held[r.usedId] = 1; });
  items = items.filter(function (it) { return !held[it.id]; });   // 已經有人預約看機／保留的不顯示
  var k = storeKey_(store), phone = String(STORE_PHONE[k] || '').replace(/[^\d+]/g, '');
  var quick = { items: [{ type: 'action', action: { type: 'uri', label: '📞 打電話給' + store.branch, uri: 'tel:' + phone } }] };
  if (!items.length) return [{ type: 'text', quickReply: quick,
    text: '您好～目前中古機現貨剛好都賣完了 🙏\n\n可以告訴我們想找的機型、容量和預算，有適合的貨會優先通知您 😊' }];
  items.sort(function (a, b) { return (a.branch === store.branch ? 0 : 1) - (b.branch === store.branch ? 0 : 1); });   // 這間店的排前面
  var more = items.length > 12 ? items.length - 12 : 0;
  var bubbles = items.slice(0, 12).map(function (it) {
    var extra = [it.waterproof ? '氣密正常' : '', it.box ? '盒裝' : '', it.cable ? '原廠線' : '', it.acc].filter(String).join('・');
    var lines = [];
    if (it.cond) lines.push('機況：' + it.cond);
    if (it.battery) lines.push('電池健康度：' + String(it.battery).replace(/%$/, '') + '%');
    if (extra) lines.push('附：' + extra);
    var body = [
      { type: 'text', text: it.branch || '門市', size: 'xs', color: '#d71920', weight: 'bold' },
      { type: 'text', text: it.model || '中古機', size: 'lg', weight: 'bold', wrap: true },
    ];
    if (it.color) body.push({ type: 'text', text: it.color, size: 'sm', color: '#6b7280', wrap: true });
    body.push({ type: 'text', text: '$' + Number(it.price).toLocaleString('en-US'), size: 'xxl', weight: 'bold', color: '#d71920', margin: 'md' });
    lines.forEach(function (l) { body.push({ type: 'text', text: l, size: 'sm', color: '#374151', wrap: true }); });
    var label = (it.model + (it.color ? ' ' + it.color : '')).slice(0, 40);
    var photos = (it.photos || []).filter(String), gallery = 'https://a0900038552-coder.github.io/-warranty/care/photos.html?t=' +
      encodeURIComponent(label + '（' + it.branch + '）$' + it.price) + '&p=' + photos.join(',');
    var foot = [{ type: 'button', style: 'primary', color: '#d71920', height: 'sm',
      action: { type: 'postback', label: '📅 預約看機', data: 'act=dep&id=' + it.id, displayText: '我要預約看機：' + label } },
      { type: 'button', style: 'link', height: 'sm',
      action: { type: 'message', label: '💬 先問問題', text: '我有興趣：' + label + '（' + it.branch + '）$' + it.price } }];
    // 官網詳細頁：照片＋檢測報告＋推薦配件（含滿額折），按「LINE 詢問」會帶著配件清單回到聊天室
    var shop = SHOP_URL + '?src=line#item=' + encodeURIComponent(it.id);
    foot.unshift({ type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '📷 照片・檢測・加購配件', uri: shop } });
    var bubble = { type: 'bubble', size: 'kilo',
      body: { type: 'box', layout: 'vertical', spacing: 'xs', contents: body },
      footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: foot } };
    if (photos.length) bubble.hero = { type: 'image', url: photoUrl_(photos[0]), size: 'full', aspectRatio: '1:1', aspectMode: 'cover',
      action: { type: 'uri', label: '看照片', uri: shop } };
    return bubble;
  });
  return [
    { type: 'text', text: '📱 目前中古機現貨 ' + items.length + ' 台（' + store.branch + '的排前面）\n左右滑動看更多 👉\n\n有興趣就按「📅 預約看機」選到店時間（不用付訂金）；想先問問題按「💬 先問問題」，店員會盡快回覆您。也歡迎直接到店看機 😊' +
      (more ? '\n\n（還有 ' + more + ' 台沒列出，告訴我們想找的機型幫您查）' : '') },
    { type: 'flex', altText: '中古機現貨 ' + items.length + ' 台', quickReply: quick, contents: { type: 'carousel', contents: bubbles } }
  ];
}
/* 中古機照片：庫存頁上傳 → 存到老闆 Google 雲端硬碟「復原者中古機照片」資料夾（知道連結的人可看），回傳檔案 ID
 * LINE 卡片用 https://lh3.googleusercontent.com/d/<ID>=w1000 顯示。只有員工帳號能上傳／刪除。
 */
var PHOTO_FOLDER = '復原者中古機照片';
function usedPhoto_(req) {
  var who = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: req.idToken || '' }) });
  if (who.getResponseCode() !== 200) return { ok: false, error: '登入已失效，請重新整理頁面' };
  var staff = String((JSON.parse(who.getContentText()).users || [{}])[0].email || '').toLowerCase();
  if (ALLOWED_EMAILS.indexOf(staff) < 0 || staff === BOT_EMAIL) return { ok: false, error: '沒有權限' };
  var it = DriveApp.getFoldersByName(PHOTO_FOLDER), folder = it.hasNext() ? it.next() : DriveApp.createFolder(PHOTO_FOLDER);
  if (req.del) {   // 刪除：只刪這個資料夾裡的檔案
    try { var f = DriveApp.getFileById(String(req.del)); if (f.getParents().hasNext() && f.getParents().next().getId() === folder.getId()) f.setTrashed(true); } catch (e) {}
    return { ok: true };
  }
  var data = String(req.data || '').replace(/^data:image\/\w+;base64,/, '');
  if (!data || data.length > 4000000) return { ok: false, error: '照片太大或是空的' };
  var file = folder.createFile(Utilities.newBlob(Utilities.base64Decode(data), 'image/jpeg', String(req.name || 'photo').slice(0, 80) + '.jpg'));
  file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
  file.setDescription('上傳：' + staff);
  return { ok: true, id: file.getId() };
}
function photoUrl_(id, w) { return 'https://lh3.googleusercontent.com/d/' + id + '=w' + (w || 1000); }

/* ───────── 中古機訂金：付訂金保留 → 選匯款／LINE Pay → 回報 → 禮包 → 店員確認 ─────────
 * 試算表「付款設定」：分店｜銀行｜帳號｜戶名｜LINE Pay 收款碼圖片網址（老闆自己填，不寫在程式裡）
 * 試算表「訂金禮包」：啟用｜名稱｜內容｜加價（0＝免費）
 * 資料表 reservations：status pending（客人回報已付，待店員對帳）→ paid（店員確認，開始保留 3 天）→ done／cancelled
 */
var HOLD_DAYS = 3;
var DEP_RULES = '・到店驗機，機況與說明不符或不滿意：訂金全額退還\n・付款後、店員確認入帳之前取消：訂金全額退還（尚未為您備貨）\n・店員確認入帳後（已開始為您備貨），因個人因素取消或超過保留期限未取機：扣除所選禮包原價後，退還其餘訂金';
function depositOf_(price) { return Math.max(1, Math.ceil(Number(price || 0) / 5000)) * 1000; }   // 5000 以下 1000，每 5000 加 1000
function setupDeposit() {
  var ss = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID'));
  if (!ss.getSheetByName('付款設定')) {
    var a = ss.insertSheet('付款設定');
    a.getRange(1, 1, 3, 5).setValues([['分店', '銀行（含代碼）', '帳號', '戶名', 'LINE Pay 收款碼圖片網址（選填）'],
      ['楠梓店', '（例：012 台北富邦）', '', '', ''], ['德賢店', '', '', '', '']]);
    a.getRange(1, 1, 1, 5).setFontWeight('bold').setBackground('#1e2027').setFontColor('#ffffff'); a.setFrozenRows(1); a.setColumnWidths(1, 5, 180);
  }
  if (!ss.getSheetByName('訂金禮包')) {
    var b = ss.insertSheet('訂金禮包');
    b.getRange(1, 1, 3, 5).setValues([['啟用（Ｖ＝開）', '名稱（按鈕上的字，20 字內）', '內容（給客人看的說明）', '加價（0＝免費）', '禮包原價（取消時從訂金扣除）'],
      ['Ｖ', '0元加購 基本禮包', '（暫定）基本款玻璃保護貼＋透明保護殼', 0, 0], ['Ｖ', '升級套餐', '（暫定）進階保護貼＋防摔保護殼', 500, 0]]);
    b.getRange(1, 1, 1, 5).setFontWeight('bold').setBackground('#1e2027').setFontColor('#ffffff'); b.setFrozenRows(1); b.setColumnWidths(1, 4, 220);
  }
  var bs = ss.getSheetByName('訂金禮包');
  bs.getRange(1, 1, 1, 6).setValues([['啟用（Ｖ＝開）', '名稱（按鈕上的字，20 字內）', '內容（給客人看的說明）', '加購價（留空＝原價打 9 折；0＝免費）',
    '品項明細（例：硬博士保護貼 990、防摔殼 790；加起來就是原價，取消時扣這個）', '圖片網址（雲端硬碟分享連結也可以）']])
    .setFontWeight('bold').setBackground('#1e2027').setFontColor('#ffffff').setWrap(true);
  bs.setColumnWidth(4, 200); bs.setColumnWidth(5, 320); bs.setColumnWidth(6, 240);
  var ps = ss.getSheetByName('付款設定');   // LINE Pay 收款碼：兩間店同一張（care/pay/linepay-qr.jpg）
  if (ps && ps.getLastRow() > 1) ps.getRange(2, 5, ps.getLastRow() - 1, 1).getValues().forEach(function (v, i) {
    if (!String(v[0]).trim()) ps.getRange(i + 2, 5).setValue('https://a0900038552-coder.github.io/-warranty/care/pay/linepay-qr.jpg');
  });
  CacheService.getScriptCache().removeAll(['pay_settings', 'dep_bundles']);
  return ss.getUrl();
}
function sheetRows_(name, key) {
  var c = CacheService.getScriptCache(), hit = c.get(key);
  if (hit) return JSON.parse(hit);
  var rows = [];
  try {
    var sh = SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID')).getSheetByName(name);
    if (sh && sh.getLastRow() > 1) rows = sh.getRange(2, 1, sh.getLastRow() - 1, sh.getLastColumn()).getDisplayValues();
  } catch (e) { console.error(e); }
  c.put(key, JSON.stringify(rows), 300);
  return rows;
}
function paySetting_(branch) {
  var r = sheetRows_('付款設定', 'pay_settings').filter(function (x) { return String(x[0]).trim() === branch; })[0] || [];
  var img = String(r[4] || '').trim(), m = img.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?id=)([\w-]{10,})/);
  if (m) img = photoUrl_(m[1], 1000);   // 貼雲端硬碟分享連結也可以（要設成知道連結的人可看）
  return { bank: String(r[1] || '').trim(), acct: String(r[2] || '').trim(), holder: String(r[3] || '').trim(), lpImg: /^https:\/\//.test(img) ? img : '' };
}
// 訂金禮包分頁：A 啟用｜B 名稱｜C 內容說明｜D 加購價（留空＝品項原價合計打 9 折，0＝免費）｜E 品項明細（「保護貼 990、防摔殼 790」）｜F 圖片網址
function bundleItems_(txt) {
  return String(txt || '').split(/[、,，;；\n]+/).map(function (x) {
    var m = x.trim().match(/^(.*?)[\s:：$＄]*([\d,]+)\s*元?$/); return m && m[1].trim() ? { name: m[1].trim(), price: Number(m[2].replace(/,/g, '')) } : null;
  }).filter(Boolean);
}
function imgUrl_(u) {
  u = String(u || '').trim(); var m = u.match(/drive\.google\.com\/(?:file\/d\/|open\?id=|uc\?id=)([\w-]{10,})/);
  if (m) return photoUrl_(m[1], 800);
  return /^https:\/\//.test(u) ? u : '';
}
var BUNDLES_ON = false;  // 訂金禮包：關閉（2026/11 起改用官網加購配件＋LINE@ 優惠券）。要恢復改 true，試算表「訂金禮包」內容都還在
function bundles_() {
  if (!BUNDLES_ON) return [];
  return sheetRows_('訂金禮包', 'dep_bundles').filter(function (x) { return String(x[0]).trim() && String(x[1]).trim(); })
    .map(function (x) {
      var items = bundleItems_(x[4]), total = items.reduce(function (a, b) { return a + b.price; }, 0);
      if (!items.length) total = Number(String(x[4] || '0').replace(/[^\d]/g, '')) || 0;   // 舊格式：直接填原價
      var d = String(x[3] == null ? '' : x[3]).trim(), add = d === '' ? Math.floor(total * 0.9 / 10) * 10 : (Number(d.replace(/[^\d]/g, '')) || 0);
      return { name: String(x[1]).trim().slice(0, 20), desc: String(x[2] || '').trim(), add: add, value: total, items: items, img: imgUrl_(x[5]) };
    });
}
function fsQuery_(col, where, max) {
  var res = fsFetch_(fsBase_() + ':runQuery', { method: 'post', payload: JSON.stringify({ structuredQuery: { from: [{ collectionId: col }], where: where, limit: max || 100 } }) });
  if (res.getResponseCode() !== 200) { console.error(res.getContentText()); return []; }
  return JSON.parse(res.getContentText()).filter(function (x) { return x.document; })
    .map(function (x) { var o = fromFields_(x.document.fields); o._id = x.document.name.split('/').pop(); return o; });
}
// 待對帳的期限：下一個營業日下午 3 點（星期日公休 → 順延到星期一）。過了還沒按「收到訂金」就自動取消、機子重新上架
function confirmBy_(from) {
  var d = new Date((from || new Date()).getTime() + 864e5);
  if (Utilities.formatDate(d, 'Asia/Taipei', 'u') === '7') d = new Date(d.getTime() + 864e5);
  return Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd') + 'T15:00:00+08:00';
}
function activeResv_() {
  var now = Date.now();
  return fsQuery_('reservations', { fieldFilter: { field: { fieldPath: 'status' }, op: 'IN',
    value: { arrayValue: { values: [{ stringValue: 'pending' }, { stringValue: 'paid' }] } } } })
    .filter(function (r) {
      if (r.method === 'visit' && r.status === 'paid' && r.holdUntil && r.holdUntil < Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd')) {   // 預約看機過了日期沒來 → 自動釋出
        patchDoc_('reservations/' + r._id, { status: 'expired', updatedAt: new Date().toISOString() });
        return false;
      }
      if (r.status === 'pending' && r.confirmBy && Date.parse(r.confirmBy) < now) {   // 逾期沒對帳 → 自動取消
        patchDoc_('reservations/' + r._id, { status: 'expired', updatedAt: new Date().toISOString() });
        return false;
      }
      return true;
    });
}
function deadlineLabel_(iso) { var d = new Date(iso); return Utilities.formatDate(d, 'Asia/Taipei', 'M/d') + '（' + WD_ZH[Number(Utilities.formatDate(d, 'Asia/Taipei', 'u')) % 7] + '）下午 3 點'; }
function showcaseItem_(id) {
  var doc = getDoc_('settings/used_showcase'), items = [];
  try { items = JSON.parse((doc && doc.json) || '[]'); } catch (e) {}
  return items.filter(function (it) { return it.id === id; })[0] || null;
}
function lineName_(userId, token) {
  var j = lineGet_('https://api.line.me/v2/bot/profile/' + userId, token);
  return (j && j.displayName) || '';
}
function money_(n) { return '$' + Number(n || 0).toLocaleString('en-US'); }
function itemTitle_(it) { return it.model + (it.color ? ' ' + it.color : ''); }

function depositPostback_(ev, store, token, userId) {
  var q = {}; String((ev.postback && ev.postback.data) || '').split('&').forEach(function (kv) { var p = kv.split('='); q[p[0]] = decodeURIComponent(p[1] || ''); });
  var c = CacheService.getScriptCache();
  if (q.act === 'dep' || q.act === 'pay') {
    var it = showcaseItem_(q.id);
    if (!it) return reply_(ev.replyToken, token, '不好意思，這台剛剛已經賣出或下架了 🙏\n可以再傳「有什麼二手機」看看目前的現貨。');
    var mine = null, taken = activeResv_().filter(function (r) { if (r.usedId === q.id && r.userId === userId) mine = r; return r.usedId === q.id; });
    if (mine) return reply_(ev.replyToken, token, '這台已經幫您預約看機了 👍\n' + (mine.method === 'visit' ? '預約 ' + visitLabel_(mine.holdUntil, mine.visitTime) + '，到「' + mine.branch + '」找店員就可以。' : mine.status === 'paid' ? '保留到 ' + mine.holdUntil + '。' : '店員確認收到訂金後會通知您。'));
    if (taken.length) return reply_(ev.replyToken, token, '不好意思，這台剛剛已經有其他客人預約看機了 🙏\n可以再傳「有什麼二手機」看看其他現貨。');
    if (q.act === 'dep') return orderStart_(ev, store, token, userId, it, 0);
    var myPending = activeResv_().filter(function (r) { return r.userId === userId && r.status === 'pending'; });
    if (myPending.length) return reply_(ev.replyToken, token, '您目前有一筆訂金（' + myPending[0].model + '）還在等店員對帳，確認後才能再保留其他機子 🙏\n有問題可以直接回覆訊息。');
    var dep = depositOf_(it.price), ps = paySetting_(it.branch);
    if (q.act === 'dep' && (ps.acct || ps.lpImg)) return orderStart_(ev, store, token, userId, it, dep);
    if (q.act === 'dep') {
      var btns = [];
      if (ps.acct) btns.push({ type: 'button', style: 'primary', color: '#d71920', height: 'sm', action: { type: 'postback', label: '🏦 銀行匯款', data: 'act=pay&m=bank&id=' + it.id, displayText: '我用匯款付訂金' } });
      if (ps.lpImg) btns.push({ type: 'button', style: 'primary', color: '#06c755', height: 'sm', action: { type: 'postback', label: '💚 LINE Pay', data: 'act=pay&m=lp&id=' + it.id, displayText: '我用 LINE Pay 付訂金' } });
      if (!btns.length) return reply_(ev.replyToken, token, '收到！這台在「' + it.branch + '」，訂金 ' + money_(dep) + '。\n線上付訂金還在準備中，店員看到訊息會盡快跟您聯繫 🙏');
      return reply_(ev.replyToken, token, [{ type: 'flex', altText: '付訂金保留：' + itemTitle_(it), contents: { type: 'bubble', size: 'kilo',
        body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
          { type: 'text', text: '💰 付訂金保留', weight: 'bold', size: 'lg' },
          { type: 'text', text: itemTitle_(it), wrap: true, weight: 'bold' },
          { type: 'text', text: it.branch + '・售價 ' + money_(it.price), size: 'sm', color: '#6b7280' },
          { type: 'separator', margin: 'md' },
          { type: 'text', text: '訂金 ' + money_(dep), size: 'xl', weight: 'bold', color: '#d71920', margin: 'md' },
          { type: 'text', text: '店員確認收到訂金後，幫您保留 ' + HOLD_DAYS + ' 天；訂金會折抵售價。' + (BUNDLES_ON ? '\n付完還有 🎁 禮包可以選！' : ''), size: 'sm', wrap: true, color: '#374151' },
          { type: 'separator', margin: 'md' },
          { type: 'text', text: '📋 訂金規則', size: 'sm', weight: 'bold', margin: 'md' },
          { type: 'text', text: DEP_RULES, size: 'xs', wrap: true, color: '#6b7280' }
        ] }, footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: btns } } }]);
    }
    // q.act === 'pay'：先記在暫存，客人回報付款後才建立保留
    c.put('dep_' + userId, JSON.stringify({ id: it.id, m: q.m, store: storeKey_(store) }), 21600);
    if (q.m === 'bank') return reply_(ev.replyToken, token, '請匯訂金 ' + money_(dep) + ' 到：\n\n🏦 ' + ps.bank + '\n帳號：' + ps.acct + (ps.holder ? '\n戶名：' + ps.holder : '') +
      '\n\n匯好後，請直接在這裡回覆您的「帳號末五碼」（5 個數字，例：12345），我們就幫您登記 👍');
    return reply_(ev.replyToken, token, [
      { type: 'text', text: '請用 LINE Pay 掃下面的收款碼，付訂金 ' + money_(dep) + '。\n付好後按下方「✅ 我已付款」。' },
      { type: 'image', originalContentUrl: ps.lpImg, previewImageUrl: ps.lpImg,
        quickReply: { items: [{ type: 'action', action: { type: 'postback', label: '✅ 我已付款', data: 'act=paid', displayText: '我已用 LINE Pay 付訂金' } }] } }]);
  }
  if (q.act === 'paid') return depositFinish_(ev, store, token, userId, '');
  if (q.act === 'opaid') return orderReport_(ev, store, token, userId, String(q.r || '').replace(/[^\w-]/g, ''), '');
  if (q.act === 'bdl') {
    var r = getDoc_('reservations/' + String(q.r || '').replace(/[^\w-]/g, ''));
    if (!r || r.userId !== userId) return;
    if (r.bundle) return reply_(ev.replyToken, token, '您已經選好禮包囉：' + r.bundle + ' 👍');
    var b = bundles_()[Number(q.b)]; if (!b) return;
    patchDoc_('reservations/' + q.r, { bundle: b.name, bundleDesc: b.desc, bundleAdd: b.add, bundleValue: b.value, updatedAt: new Date().toISOString() });
    return reply_(ev.replyToken, token, '🎁 已幫您登記：' + b.name + (b.add ? '（取機時加 ' + money_(b.add) + '）' : '（免費）') +
      '\n\n店員對完帳會再通知您，保留 ' + HOLD_DAYS + ' 天，取機時禮包一起幫您準備好 😊');
  }
}
// 這位 LINE 客人在「注意客人」有紀錄嗎？（讀 1 筆）
function watchNote_(userId) {
  var w = userId ? getDoc_('watchlist/L_' + userId) : null;
  return w ? '\n⚠️ 注意客人：之前有紀錄（例如保留逾期未取），請到「注意客人」頁查看' : '';
}
function depositLast5_(ev, store, token, userId, five) {
  var d = CacheService.getScriptCache().get('dep_' + userId);
  if (d && JSON.parse(d).rid) { orderReport_(ev, store, token, userId, JSON.parse(d).rid, five); return true; }
  if (!d || JSON.parse(d).m !== 'bank') return false;
  depositFinish_(ev, store, token, userId, five);
  return true;
}
function depositFinish_(ev, store, token, userId, last5) {
  var c = CacheService.getScriptCache(), d = c.get('dep_' + userId);
  if (!d) return reply_(ev.replyToken, token, '找不到剛剛的訂金資料，請從現貨卡片再按一次「付訂金保留」🙏');
  d = JSON.parse(d);
  var it = showcaseItem_(d.id);
  if (!it) return reply_(ev.replyToken, token, '不好意思，這台剛剛已經賣出或下架了 🙏 已付的訂金店員會跟您聯繫處理。');
  var taken = activeResv_().filter(function (r) { return r.usedId === d.id; });
  if (taken.length && taken[0].userId !== userId) {
    notifyOwner_('⚠️ 訂金撞單：' + itemTitle_(it) + '（' + it.branch + '）已被保留，但另一位客人也回報付款了（' + (d.m === 'bank' ? '末五碼 ' + last5 : 'LINE Pay') + '），請聯繫退款。');
    return reply_(ev.replyToken, token, '不好意思，這台剛剛已經被其他客人保留了 🙏 您的訂金店員會盡快跟您聯繫退還。');
  }
  if (taken.length) { c.remove('dep_' + userId); return reply_(ev.replyToken, token, '這台已經幫您登記保留了 👍 店員確認收到訂金後會通知您。'); }
  var now = new Date().toISOString(), name = lineName_(userId, token), dep = depositOf_(it.price);
  var rid = createDoc_('reservations', { usedId: it.id, model: itemTitle_(it), branch: it.branch, price: Number(it.price), deposit: dep,
    method: d.m === 'bank' ? 'bank' : 'linepay', last5: last5 || '', userId: userId, store: d.store || storeKey_(store), name: name,
    bundle: '', bundleDesc: '', bundleAdd: 0, bundleValue: 0, status: 'pending', holdUntil: '', confirmBy: confirmBy_(), createdAt: now, updatedAt: now });
  c.remove('dep_' + userId);
  notifyOwner_('💰 新的中古機訂金（待對帳）\n請在 ' + deadlineLabel_(confirmBy_()) + '前對帳，逾時自動取消\n⚠️ 對帳請看網銀實際入帳，並確認匯款人姓名跟客人一致\n' + itemTitle_(it) + '（' + it.branch + '）售價 ' + money_(it.price) + '\n訂金 ' + money_(dep) + '・' +
    (d.m === 'bank' ? '匯款 末五碼 ' + last5 : 'LINE Pay') + '\n客人：' + (name || '（LINE 名稱讀不到）') + watchNote_(userId) + '\n對完帳請到「中古機庫存」按「✅ 收到訂金」。');
  var bs = bundles_();
  var msgs = [{ type: 'text', text: '收到！已幫您登記「' + itemTitle_(it) + '」。\n店員會在 ' + deadlineLabel_(confirmBy_()) + '前完成對帳並通知您 🙏\n（若到時查不到款項，這次保留會自動取消）' }];
  if (bs.length) msgs.push({ type: 'flex', altText: '🎁 選擇您的禮包', contents: { type: 'bubble', size: 'mega',
    body: { type: 'box', layout: 'vertical', spacing: 'md', contents: [{ type: 'text', text: '🎁 感謝訂購！選一個禮包', weight: 'bold', size: 'lg' }]
      .concat(bs.map(function (b) { return { type: 'box', layout: 'vertical', spacing: 'xs', contents: [
        { type: 'text', text: b.name + '　' + (b.add ? '+' + money_(b.add) : '免費'), weight: 'bold', color: b.add ? '#d71920' : '#16181d', wrap: true },
        { type: 'text', text: b.desc || ' ', size: 'sm', color: '#6b7280', wrap: true }].concat(b.value ? [{ type: 'text', text: '禮包原價 ' + money_(b.value) + '（取消時從訂金扣除）', size: 'xs', color: '#9ca3af', wrap: true }] : []) }; }))
      .concat([{ type: 'text', text: '選好後我們會為您備貨。若對帳後因個人因素取消或逾期未取，會扣除禮包原價後退還其餘訂金。', size: 'xs', color: '#9ca3af', wrap: true }]) },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: bs.map(function (b, i) {
      return { type: 'button', style: i ? 'primary' : 'secondary', color: i ? '#d71920' : undefined, height: 'sm',
        action: { type: 'postback', label: (b.name + (b.add ? ' +' + b.add : '')).slice(0, 20), data: 'act=bdl&r=' + rid + '&b=' + i, displayText: '我選：' + b.name } }; }) } } });
  return reply_(ev.replyToken, token, msgs);
}
/* ───────── 線上訂單（booking/order.html）─────────
 * 現貨卡片「💰 我要保留」→ 回一個訂單連結（ord_<token> 暫存 6 小時，綁 LINE 帳號）
 * → 訂單頁讀 orderGet（商品、檢測報告、IMEI 遮一半、禮包、付款方式）→ 客人填姓名電話、選禮包付款、勾同意 → orderSubmit 建立 reservations（pending、reported=false）
 * → 完成頁顯示付款資訊＋「回 LINE 回報」（傳「訂單 Uxxxxxxx」）→ 機器人回付款資訊 → 客人回末五碼／按「我已付款」→ reported=true、通知老闆 → 店員對帳按「收到訂金」
 */
var ORDER_URL = 'https://a0900038552-coder.github.io/-warranty/booking/order.html';
var SHOP_INFO = { '楠梓店': { addr: '高雄市楠梓區楠梓路10號', tel: '0900-038-552' }, '德賢店': { addr: '高雄市楠梓區德賢路258號', tel: '0971-626-883' } };
function maskImei_(s) { return String(s || '').replace(/\D/g, '').replace(/\d(?=\d{4})/g, '*'); }   // 只顯示末 4 碼（隔位遮會被推回整支 IMEI）
function basicId_(k) {
  var props = PropertiesService.getScriptProperties(), v = props.getProperty('BASIC_ID_' + k);
  if (v) return v;
  var st = STORES[k]; if (!st) return '';
  var j = lineGet_('https://api.line.me/v2/bot/info', prop_(st.tokenProp));
  v = (j && j.basicId) || '';
  if (v) props.setProperty('BASIC_ID_' + k, v);
  return v;
}
/* 官網加購配件：客人在官網勾配件 → 「我有興趣：…加購配件：・名稱 $價」→ 機器人記下（addon_<userId>，6 小時）
 * → 按「📅 預約看機」時帶進預約。價格一律用 settings/acc_showcase 重新對價（客人改訊息也改不了價格），滿額折跟官網一樣每滿 $1,000 折 $100 */
var ACC_PROMO = { min: 1000, off: 100 };
function accTotals_(items) {
  var sum = items.reduce(function (s, a) { return s + Number(a.price || 0); }, 0), off = Math.floor(sum / ACC_PROMO.min) * ACC_PROMO.off;
  return { items: items, sum: sum, off: off, pay: sum - off };
}
function parseAddons_(raw) {
  var i = raw.indexOf('加購配件'); if (i < 0) return null;
  var list = []; try { list = JSON.parse((getDoc_('settings/acc_showcase') || {}).json || '[]'); } catch (e) {}
  var byName = {}; list.forEach(function (a) { if (a && a.name) byName[String(a.name).trim()] = a; });
  var items = [];
  raw.slice(i).split('\n').forEach(function (l) {
    var mm = l.match(/^\s*[・•·]\s*(.+?)\s+\$[\d,]+\s*$/); if (!mm) return;
    var a = byName[mm[1].trim()]; if (a && Number(a.price) > 0) items.push({ id: a.id || '', name: String(a.name), price: Number(a.price) });
  });
  return items.length ? accTotals_(items.slice(0, 30)) : null;
}
function showcaseByLabel_(label, branch, price) {
  var doc = getDoc_('settings/used_showcase'), items = [];
  try { items = JSON.parse((doc && doc.json) || '[]'); } catch (e) {}
  return items.filter(function (it) { return (it.model + (it.color ? ' ' + it.color : '')).slice(0, 40) === label && (!branch || it.branch === branch) && (!price || Number(it.price) === price); })[0] || null;
}
function orderStart_(ev, store, token, userId, it, dep) {
  var t = Utilities.getUuid().replace(/-/g, ''), cc = CacheService.getScriptCache(), ad = null;
  try { var a0 = JSON.parse(cc.get('addon_' + userId) || 'null'); if (a0 && a0.id === it.id) ad = a0.acc; } catch (e) {}
  cc.put('ord_' + t, JSON.stringify({ id: it.id, userId: userId, store: storeKey_(store), acc: ad }), 21600);
  return reply_(ev.replyToken, token, [{ type: 'flex', altText: '預約看機：' + itemTitle_(it), contents: { type: 'bubble', size: 'kilo',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      { type: 'text', text: '📅 預約到店看機', weight: 'bold', size: 'lg' },
      { type: 'text', text: itemTitle_(it), wrap: true, weight: 'bold' },
      { type: 'text', text: it.branch + '・售價 ' + money_(it.price) + '・不用付訂金', size: 'sm', color: '#6b7280', wrap: true }].concat(ad ? [
      { type: 'text', text: '＋ 加購配件 ' + ad.items.length + ' 件 ' + money_(ad.pay) + (ad.off ? '（已折 ' + money_(ad.off) + '）' : ''), size: 'sm', color: '#d71920', weight: 'bold', wrap: true }] : []).concat([
      { type: 'text', text: '選好到店日期和時間，店員會把機子留到那天，到店驗機滿意再購買 👍\n（連結 6 小時內有效）', size: 'xs', color: '#6b7280', wrap: true, margin: 'md' }]) },
    footer: { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', color: '#d71920', height: 'sm',
      action: { type: 'uri', label: '📅 選看機時間', uri: ORDER_URL + '?t=' + t } }] } } }]);
}
/* 預約看機（2026/11 起取代線上訂金）：不收訂金、不放匯款資訊；客人選到店日期＋時間，機子保留到那天營業結束，過了沒來自動釋出。
 * 買賣在門市驗機、簽商品確認書後才成立（實體交易）。加購配件交機時確認：有現貨當場給，要調貨的到貨後寄送或到店取件（地址交機後再填）。 */
var VISIT_DAYS = 7, VISIT_HOURS = [11, 12, 13, 14, 15, 16, 17, 18, 19, 20], MAX_VISITS = 2;
function twWd_(d) { return new Date(d.getTime() + 8 * 3600000).getUTCDay(); }   // 台灣時間星期幾（0＝日），不靠 formatDate 的 'u'
function visitSlots_() {
  var out = [], now = new Date(), hourNow = Number(Utilities.formatDate(now, 'Asia/Taipei', 'H'));
  for (var i = 0; i < VISIT_DAYS; i++) {
    var d = new Date(now.getTime() + i * 864e5), wd = twWd_(d);
    if (wd === 0) continue;   // 週日公休
    var hours = VISIT_HOURS.filter(function (h) { return i > 0 || h > hourNow; });
    if (!hours.length) continue;
    out.push({ date: Utilities.formatDate(d, 'Asia/Taipei', 'yyyy-MM-dd'), label: (i === 0 ? '今天 ' : i === 1 ? '明天 ' : '') + Utilities.formatDate(d, 'Asia/Taipei', 'M/d') + '（' + WD_ZH[wd] + '）', hours: hours });
  }
  return out;
}
function visitLabel_(date, time) {
  if (!date) return '';
  var d = new Date(date + 'T12:00:00+08:00');
  return Utilities.formatDate(d, 'Asia/Taipei', 'M/d') + '（' + WD_ZH[twWd_(d)] + '）' + (time ? ' ' + time : '');
}
// 行事曆：iPhone 用 .ics（內建行事曆，到店前 2 小時提醒）、Android 用 Google 日曆連結
function visitWhen_(r) {   // 回傳 UTC 開始／結束（yyyyMMddTHHmmssZ），看機 30 分鐘
  var st = new Date(r.holdUntil + 'T' + (r.visitTime || '11:00') + ':00+08:00'), en = new Date(st.getTime() + 30 * 60000);
  var f = function (d) { return Utilities.formatDate(d, 'UTC', "yyyyMMdd'T'HHmmss'Z'"); };
  return { start: f(st), end: f(en) };
}
function visitCalText_(r) {
  var shop = SHOP_INFO[r.branch] || {};
  return { title: '復原者看機：' + r.model, loc: '復原者手機維修 ' + r.branch + ' ' + (shop.addr || ''),
    desc: '預約編號 ' + r.orderNo + '\n' + r.branch + ' ' + (shop.tel || '') + '\n到店跟店員說預約編號或姓名就可以，不用付訂金。\n要改時間請直接回覆 LINE。' };
}
function visitGcal_(r) {
  var w = visitWhen_(r), t = visitCalText_(r);
  return 'https://calendar.google.com/calendar/render?action=TEMPLATE&text=' + encodeURIComponent(t.title) + '&dates=' + w.start + '/' + w.end +
    '&details=' + encodeURIComponent(t.desc) + '&location=' + encodeURIComponent(t.loc) + '&ctz=Asia/Taipei';
}
function visitIcs_(k) {
  k = k.replace(/\W/g, '');
  var r = k.length >= 16 ? fsQuery_('reservations', { fieldFilter: { field: { fieldPath: 'viewKey' }, op: 'EQUAL', value: { stringValue: k } } }, 1)[0] : null;
  if (!r || r.method !== 'visit') return ContentService.createTextOutput('找不到預約').setMimeType(ContentService.MimeType.TEXT);
  var w = visitWhen_(r), t = visitCalText_(r), esc = function (x) { return String(x).replace(/\\/g, '\\\\').replace(/[,;]/g, '\\$&').replace(/\n/g, '\\n'); };
  var ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//grandmasterfix//visit//ZH', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', 'BEGIN:VEVENT',
    'UID:' + r.orderNo + '-' + k.slice(0, 8) + '@grandmasterfix.com.tw', 'DTSTAMP:' + Utilities.formatDate(new Date(), 'UTC', "yyyyMMdd'T'HHmmss'Z'"),
    'DTSTART:' + w.start, 'DTEND:' + w.end, 'SUMMARY:' + esc(t.title), 'LOCATION:' + esc(t.loc), 'DESCRIPTION:' + esc(t.desc),
    'BEGIN:VALARM', 'ACTION:DISPLAY', 'DESCRIPTION:' + esc(t.title), 'TRIGGER:-PT2H', 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
  return ContentService.createTextOutput(ics).setMimeType(ContentService.MimeType.ICAL);
}
// 預約成功 → 在客人的 LINE 聊天室推一張確認卡（時間、門市、導航、電話、加入行事曆、查看預約）
function visitConfirmPush_(r, store) {
  if (!r.userId) return false;
  var st = STORES[store] || storeByBranch_(r.branch), shop = SHOP_INFO[r.branch] || {}, tel = String(shop.tel || '').replace(/[^\d]/g, '');
  var map = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent('復原者手機維修 ' + (shop.addr || ''));
  var cal = ORDER_URL + '?k=' + r.viewKey + '&cal=1&openExternalBrowser=1';
  var bubble = { type: 'bubble', size: 'kilo',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      { type: 'text', text: '✅ 預約看機成功', weight: 'bold', size: 'lg', color: '#15803d' },
      { type: 'text', text: r.model, weight: 'bold', wrap: true },
      { type: 'text', text: '📅 ' + visitLabel_(r.holdUntil, r.visitTime), size: 'md', weight: 'bold', color: '#d71920', margin: 'md' },
      { type: 'text', text: '📍 ' + r.branch + '：' + (shop.addr || ''), size: 'sm', wrap: true },
      { type: 'text', text: '預約編號 ' + r.orderNo + '・免訂金\n到店跟店員說編號或姓名就可以，驗機滿意再購買 😊', size: 'xs', color: '#6b7280', wrap: true, margin: 'md' }] },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      { type: 'button', style: 'primary', color: '#d71920', height: 'sm', action: { type: 'uri', label: '📅 加入手機行事曆', uri: cal } },
      { type: 'box', layout: 'horizontal', spacing: 'sm', contents: [
        { type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '🗺️ 導航', uri: map } },
        { type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '📞 電話', uri: 'tel:' + tel } }] },
      { type: 'button', style: 'link', height: 'sm', action: { type: 'uri', label: '查看預約內容', uri: ORDER_URL + '?k=' + r.viewKey } }] } };
  var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + prop_(st.tokenProp) }, payload: JSON.stringify({ to: r.userId, messages: [{ type: 'flex', altText: '預約看機成功：' + visitLabel_(r.holdUntil, r.visitTime), contents: bubble }] }) });
  return res.getResponseCode() === 200;
}
// 當天到店前 2 小時提醒（每小時跑一次）。執行一次 setupVisitReminder 建立觸發器
function setupVisitReminder() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'visitReminder') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('visitReminder').timeBased().everyHours(1).create();
  return { ok: true, at: '每小時檢查一次，到店前 2 小時提醒' };
}
function visitReminder() {
  var now = new Date(), today = Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd'), sent = 0;
  activeResv_().forEach(function (r) {
    if (r.method !== 'visit' || r.status !== 'paid' || r.holdUntil !== today || r.remindedToday || !r.userId) return;
    var at = new Date(today + 'T' + (r.visitTime || '11:00') + ':00+08:00').getTime(), left = (at - now.getTime()) / 60000;
    if (left > 150 || left < 0) return;   // 到店前 2.5 小時內才提醒（每小時跑一次，避免漏掉）
    if (r.createdAt && at - Date.parse(r.createdAt) < 3 * 3600000) { patchDoc_('reservations/' + r._id, { remindedToday: true }); return; }   // 剛約不久的不用再提醒
    var st = STORES[r.store] || storeByBranch_(r.branch), shop = SHOP_INFO[r.branch] || {};
    var map = 'https://www.google.com/maps/search/?api=1&query=' + encodeURIComponent('復原者手機維修 ' + (shop.addr || ''));
    var text = '⏰ 提醒您：今天 ' + r.visitTime + ' 預約到「' + r.branch + '」看「' + r.model + '」\n📍 ' + (shop.addr || '') + '\n🗺️ 導航：' + map +
      '\n\n會晚到或不來了，直接回覆訊息跟我們說就好 🙏';
    var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + prop_(st.tokenProp) }, payload: JSON.stringify({ to: r.userId, messages: [{ type: 'text', text: text }] }) });
    if (res.getResponseCode() === 200) { patchDoc_('reservations/' + r._id, { remindedToday: true }); sent++; }
  });
  return sent;
}
function orderItem_(id) {
  var it = showcaseItem_(id); if (!it) return null;
  var u = getDoc_('used_stock/' + id) || {}, c = u.check || {};
  var chk = {}; Object.keys(c).forEach(function (k) { if (k !== 'by' && k !== 'seal') chk[k] = c[k]; });
  return { it: it, check: chk, imei: maskImei_(u.imei), inspector: String(c.by || '').split('@')[0] ? '已驗機' : '' };
}
function orderGet_(t) {
  var d = CacheService.getScriptCache().get('ord_' + t.replace(/\W/g, ''));
  if (!d) return { ok: false, error: '這個訂單連結已過期，請回 LINE 再按一次「📅 預約看機」' };
  d = JSON.parse(d);
  var o = orderItem_(d.id);
  if (!o) return { ok: false, error: '不好意思，這台剛剛已經賣出或下架了' };
  if (activeResv_().some(function (r) { return r.usedId === d.id; })) return { ok: false, error: '不好意思，這台剛剛已經被其他客人保留了' };
  return { ok: true, item: o.it, check: o.check, imei: o.imei, deposit: 0, holdDays: HOLD_DAYS,
    visit: true, slots: visitSlots_(), acc: d.acc || null, shop: SHOP_INFO[o.it.branch] || {} };
}
function orderSubmit_(req) {
  var c = CacheService.getScriptCache(), t = String(req.t || '').replace(/\W/g, ''), d = c.get('ord_' + t);
  if (!d) return { ok: false, error: '這個訂單連結已過期，請回 LINE 再按一次「📅 預約看機」' };
  d = JSON.parse(d);
  var name = String(req.name || '').trim().slice(0, 30), phone = String(req.phone || '').replace(/\D/g, '');
  if (!req.agree) return { ok: false, error: '請勾選「我已閱讀並同意」' };
  if (!name) return { ok: false, error: '請填寫姓名' };
  if (!/^09\d{8}$/.test(phone)) return { ok: false, error: '請填寫正確的手機號碼（09 開頭 10 碼）' };
  var o = orderItem_(d.id); if (!o) return { ok: false, error: '不好意思，這台剛剛已經賣出或下架了' };
  var lock = LockService.getScriptLock();   // 兩位客人同時送出同一台：一次只處理一筆，避免都成功
  try { lock.waitLock(15000); } catch (e) { return { ok: false, error: '現在送出的人比較多，請再按一次送出' }; }
  try { return orderSubmitLocked_(req, c, t, d, name, phone, o); } finally { try { lock.releaseLock(); } catch (e) {} }
}
function orderSubmitLocked_(req, c, t, d, name, phone, o) {
  if (!c.get('ord_' + t)) return { ok: false, error: '這個訂單已經送出過了，請到 LINE 查看預約通知' };
  var act = activeResv_();
  if (act.some(function (r) { return r.usedId === d.id; })) return { ok: false, error: '不好意思，這台剛剛已經被其他客人保留了' };
  if (act.filter(function (r) { return r.userId === d.userId; }).length >= MAX_VISITS) return { ok: false, error: '您已經預約了 ' + MAX_VISITS + ' 台，看完機再預約其他的喔 🙏' };
  var slot = visitSlots_().filter(function (x) { return x.date === String(req.visitDate || ''); })[0];
  var hour = Number(String(req.visitTime || '').split(':')[0]);
  if (!slot) return { ok: false, error: '請選擇到店日期' };
  if (slot.hours.indexOf(hour) < 0) return { ok: false, error: '請選擇到店時間' };
  var visitTime = ('0' + hour).slice(-2) + ':00', method = 'visit', b = null;
  var ac = null;
  if (d.acc && d.acc.items) {
    var keep = Array.isArray(req.acc) ? req.acc.map(Number) : d.acc.items.map(function (x, i) { return i; });
    var picked = d.acc.items.filter(function (x, i) { return keep.indexOf(i) >= 0; });
    if (picked.length) ac = accTotals_(picked);
  }
  var now = new Date(), dep = 0, orderNo = 'U' + Utilities.formatDate(now, 'Asia/Taipei', 'MMdd') + ('000' + Math.floor(Math.random() * 10000)).slice(-4);
  var viewKey = Utilities.getUuid().replace(/-/g, '').slice(0, 24), st = STORES[d.store] || storeByBranch_(o.it.branch);
  var rid = createDoc_('reservations', { usedId: o.it.id, model: itemTitle_(o.it), branch: o.it.branch, price: Number(o.it.price), deposit: dep,
    method: method, last5: '', reported: false, userId: d.userId, store: d.store, name: name, phone: phone, lineName: lineName_(d.userId, prop_(st.tokenProp)),
    bundle: b ? b.name : '', bundleDesc: b ? b.desc : '', bundleAdd: b ? b.add : 0, bundleValue: b ? b.value : 0,
    accItems: ac ? ac.items.map(function (x) { return x.name + ' $' + x.price; }).join('\n') : '', accSum: ac ? ac.sum : 0, accOff: ac ? ac.off : 0, accPay: ac ? ac.pay : 0,
    orderNo: orderNo, viewKey: viewKey, imeiMasked: o.imei, agreedAt: now.toISOString(), status: 'paid', holdUntil: slot.date, visitTime: visitTime, confirmBy: '',
    createdAt: now.toISOString(), updatedAt: now.toISOString() });
  c.remove('ord_' + t); if (d.userId) c.remove('addon_' + d.userId);
  try { visitConfirmPush_({ userId: d.userId, model: itemTitle_(o.it), branch: o.it.branch, holdUntil: slot.date, visitTime: visitTime, orderNo: orderNo, viewKey: viewKey }, d.store); } catch (e) { console.error(e); }
  var w = getDoc_('watchlist/' + phone) || (d.userId ? getDoc_('watchlist/L_' + d.userId) : null);
  notifyOwner_('📅 新預約看機 ' + orderNo + '\n' + itemTitle_(o.it) + '（' + o.it.branch + '）售價 ' + money_(o.it.price) +
    '\n到店：' + visitLabel_(slot.date, visitTime) + '\n客人：' + name + ' ' + phone +
    (ac ? '\n🎧 想加購配件 ' + ac.items.length + ' 件（' + money_(ac.pay) + (ac.off ? '，已折 ' + money_(ac.off) : '') + '，交機時確認）：\n' + ac.items.map(function (x) { return '・' + x.name + ' ' + money_(x.price); }).join('\n') : '') +
    (w ? '\n⚠️ 這位客人在「注意客人」有紀錄' : '') + '\n機子已自動保留到 ' + visitLabel_(slot.date) + ' 營業結束，沒來會自動釋出。');
  var calR = { model: itemTitle_(o.it), branch: o.it.branch, holdUntil: slot.date, visitTime: visitTime, orderNo: orderNo };
  return { ok: true, orderNo: orderNo, viewKey: viewKey, id: rid, visit: visitLabel_(slot.date, visitTime), gcal: visitGcal_(calR), ics: WEBHOOK_EXEC + '?action=ics&k=' + viewKey, shop: SHOP_INFO[o.it.branch] || {}, branch: o.it.branch, basicId: basicId_(d.store) };
}
function orderView_(k) {
  k = k.replace(/\W/g, ''); if (k.length < 16) return { ok: false, error: '找不到訂單' };
  var r = fsQuery_('reservations', { fieldFilter: { field: { fieldPath: 'viewKey' }, op: 'EQUAL', value: { stringValue: k } } }, 1)[0];
  if (!r) return { ok: false, error: '找不到訂單' };
  var u = getDoc_('used_stock/' + r.usedId) || {}, c = u.check || {}, chk = {};
  Object.keys(c).forEach(function (x) { if (x !== 'by' && x !== 'seal') chk[x] = c[x]; });
  var ST = r.method === 'visit' ? { paid: '已預約，保留到看機日', done: '已成交', cancelled: '已取消', expired: '預約已過期' }
    : { pending: r.reported ? '已回報付款，等待對帳' : '等待付款', paid: '已確認訂金，保留中', done: '已取機', cancelled: '已取消', expired: '逾期未對帳，已取消' };
  return { ok: true, order: { orderNo: r.orderNo, model: r.model, branch: r.branch, price: r.price, deposit: r.deposit, method: r.method, last5: r.last5 ? '*' + String(r.last5).slice(-3) : '',
    name: r.name, phone: String(r.phone || '').replace(/^(\d{4})\d{3}/, '$1***'), bundle: r.bundle, bundleDesc: r.bundleDesc, bundleAdd: r.bundleAdd, bundleValue: r.bundleValue,
    visit: r.method === 'visit' ? visitLabel_(r.holdUntil, r.visitTime) : '', gcal: r.method === 'visit' ? visitGcal_(r) : '', ics: r.method === 'visit' ? WEBHOOK_EXEC + '?action=ics&k=' + k : '',
    accItems: r.accItems || '', accSum: r.accSum || 0, accOff: r.accOff || 0, accPay: r.accPay || 0,
    imei: String(r.imeiMasked || '').replace(/.(?=.{4})/g, '*'), status: ST[r.status] || r.status, holdUntil: r.holdUntil || '', confirmBy: r.confirmBy ? deadlineLabel_(r.confirmBy) : '', agreedAt: r.agreedAt || r.createdAt },
    check: chk, holdDays: HOLD_DAYS, shop: SHOP_INFO[r.branch] || {} };
}
function orderPayInfo_(ev, store, token, userId, orderNo) {
  var r = fsQuery_('reservations', { fieldFilter: { field: { fieldPath: 'orderNo' }, op: 'EQUAL', value: { stringValue: orderNo } } }, 3)
    .filter(function (x) { return x.userId === userId; })[0];
  if (!r) return reply_(ev.replyToken, token, '找不到這張訂單，請確認訂單編號，或直接回覆訊息讓店員協助 🙏');
  var view = ORDER_URL + '?k=' + r.viewKey;
  if (r.status !== 'pending') return reply_(ev.replyToken, token, '訂單 ' + orderNo + '：' + ({ paid: '已確認訂金，保留到 ' + r.holdUntil, done: '已取機', cancelled: '已取消', expired: '逾期未對帳，已取消' }[r.status] || r.status) + '\n訂單內容：' + view);
  if (r.reported) return reply_(ev.replyToken, token, '訂單 ' + orderNo + ' 已收到您的付款回報，店員會在 ' + deadlineLabel_(r.confirmBy) + '前完成對帳 🙏\n訂單內容：' + view);
  CacheService.getScriptCache().put('dep_' + userId, JSON.stringify({ rid: r._id }), 21600);
  var ps = paySetting_(r.branch), head = '訂單 ' + orderNo + '｜' + r.model + '\n訂金 ' + money_(r.deposit) + '，請在 ' + deadlineLabel_(r.confirmBy) + '前付款。\n';
  if (r.method === 'bank') return reply_(ev.replyToken, token, head + '\n🏦 ' + ps.bank + '\n帳號：' + ps.acct + (ps.holder ? '\n戶名：' + ps.holder : '') +
    '\n\n⚠️ 請用「訂購人本人」的帳戶匯款。\n匯好後，直接在這裡回覆您的「帳號末五碼」（5 個數字），會有專人確認 👍\n\n訂單內容／下載 PDF：' + view);
  return reply_(ev.replyToken, token, [{ type: 'text', text: head + '\n請用 LINE Pay 掃下面的收款碼，付好後按「✅ 我已付款」，會有專人確認 👍\n\n訂單內容／下載 PDF：' + view },
    { type: 'image', originalContentUrl: ps.lpImg, previewImageUrl: ps.lpImg,
      quickReply: { items: [{ type: 'action', action: { type: 'postback', label: '✅ 我已付款', data: 'act=opaid&r=' + r._id, displayText: '我已用 LINE Pay 付訂金' } }] } }]);
}
function orderReport_(ev, store, token, userId, rid, last5) {
  var r = getDoc_('reservations/' + rid);
  if (!r || r.userId !== userId) return reply_(ev.replyToken, token, '找不到您的訂單，請直接回覆訊息讓店員協助 🙏');
  if (r.status !== 'pending') return reply_(ev.replyToken, token, '這張訂單目前狀態：' + r.status + '，有問題請直接回覆訊息 🙏');
  patchDoc_('reservations/' + rid, { reported: true, last5: last5 || r.last5 || '', reportedAt: new Date().toISOString(), updatedAt: new Date().toISOString() });
  CacheService.getScriptCache().remove('dep_' + userId);
  notifyOwner_('💰 客人回報已付款（待對帳）\n訂單 ' + r.orderNo + '｜' + r.model + '（' + r.branch + '）\n訂金 ' + money_(r.deposit) + '・' + (r.method === 'bank' ? '匯款 末五碼 ' + last5 : 'LINE Pay') +
    '\n訂購人：' + r.name + ' ' + r.phone + '\n⚠️ 請看網銀／LINE Pay 實際入帳，匯款人姓名要是「' + r.name + '」\n期限：' + deadlineLabel_(r.confirmBy));
  return reply_(ev.replyToken, token, '收到！訂單 ' + r.orderNo + ' 已登記您的付款' + (last5 ? '（末五碼 ' + last5 + '）' : '') + '。\n店員會在 ' + deadlineLabel_(r.confirmBy) + '前完成對帳並通知您 🙏\n（查不到款項的話，保留會自動取消）');
}

// 員工在庫存頁按：paid（收到訂金，開始保留）／cancel（取消保留，可選擇通知客人）／done（已取機）
function resvAction_(req) {
  var who = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: req.idToken || '' }) });
  if (who.getResponseCode() !== 200) return { ok: false, error: '登入已失效，請重新整理頁面' };
  var staff = String((JSON.parse(who.getContentText()).users || [{}])[0].email || '').toLowerCase();
  if (ALLOWED_EMAILS.indexOf(staff) < 0 || staff === BOT_EMAIL) return { ok: false, error: '沒有權限' };
  var id = String(req.id || '').replace(/[^\w-]/g, ''), r = getDoc_('reservations/' + id);
  if (!r) return { ok: false, error: '找不到這筆訂金' };
  var now = new Date(), upd = { updatedAt: now.toISOString(), updatedBy: staff }, text = '';
  if (req.op === 'paid') {
    var until = new Date(now.getTime() + HOLD_DAYS * 864e5), lbl = Utilities.formatDate(until, 'Asia/Taipei', 'M/d') + '（' + WD_ZH[Number(Utilities.formatDate(until, 'Asia/Taipei', 'u')) % 7] + '）';
    upd.status = 'paid'; upd.paidAt = now.toISOString(); upd.paidBy = staff; upd.holdUntil = Utilities.formatDate(until, 'Asia/Taipei', 'yyyy-MM-dd');
    text = '✅ 已收到您的訂金 ' + money_(r.deposit) + '\n\n「' + r.model + '」幫您保留到 ' + lbl + ' 營業結束，請到「' + r.branch + '」取機（' + (STORE_ADDR[r.branch] || '') + '）。\n' +
      '尾款 ' + money_(Number(r.price) - Number(r.deposit) + Number(r.bundleAdd || 0) + Number(r.accPay || 0)) + (r.bundle ? '（含禮包「' + r.bundle + '」' + (Number(r.bundleAdd) ? ' +' + money_(r.bundleAdd) : '') + '）' : '') +
      (Number(r.accPay) ? '\n（含加購配件 ' + money_(r.accPay) + '，配件會一起幫您備好）' : '') +
      '\n營業時間：週一～週六 11:00–21:00（週日公休）' +
      (Number(r.bundleValue) ? '\n\n※ 禮包已為您備貨；若因個人因素取消或逾期未取，會扣除禮包原價 ' + money_(r.bundleValue) + ' 後退還其餘訂金。' : '');
  } else if (req.op === 'cancel') {
    upd.status = 'cancelled'; upd.cancelledAt = now.toISOString(); upd.cancelledBy = staff;
    var refund = req.refund != null && req.refund !== '' ? Number(req.refund) : Number(r.deposit || 0);
    upd.refund = refund; upd.cancelReason = String(req.reason || '').slice(0, 40);
    if (req.notify && r.method === 'visit') text = '您好，「' + r.model + '」的看機預約已取消。\n有任何問題歡迎直接回覆訊息 🙏';
    else if (req.notify) text = '您好，「' + r.model + '」的保留已取消。\n' + (refund > 0 ? '應退還訂金 ' + money_(refund) +
      (refund < Number(r.deposit || 0) ? '（訂金 ' + money_(r.deposit) + '，扣除禮包「' + (r.bundle || '') + '」原價 ' + money_(Number(r.deposit) - refund) + '）' : '') +
      '，店員會再跟您聯繫退款方式。' : '依訂金規則，這次訂金無法退還。') + '\n有任何問題歡迎直接回覆訊息 🙏';
  } else if (req.op === 'done') { upd.status = 'done'; upd.doneAt = now.toISOString(); }
  else return { ok: false, error: '不明的動作' };
  patchDoc_('reservations/' + id, upd);
  var sent = false;
  if (text && r.userId) {
    var st = STORES[r.store] || storeByBranch_(r.branch);
    var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + prop_(st.tokenProp) }, payload: JSON.stringify({ to: r.userId, messages: [{ type: 'text', text: text }] }) });
    sent = res.getResponseCode() === 200;
  }
  return { ok: true, sent: sent };
}

// 保留到期前一天提醒客人（每天中午 12 點跑一次；只提醒 LINE 客人，現場保留的沒有 LINE）
function setupResvReminder() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'resvReminder') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('resvReminder').timeBased().everyDays(1).atHour(12).inTimezone('Asia/Taipei').create();
  return { ok: true, at: '每天 12:00' };
}
function resvReminder() {
  var tmr = Utilities.formatDate(new Date(Date.now() + 864e5), 'Asia/Taipei', 'yyyy-MM-dd'), sent = 0;
  activeResv_().forEach(function (r) {
    if (r.status !== 'paid' || r.holdUntil !== tmr || r.reminded || !r.userId) return;
    var st = STORES[r.store] || storeByBranch_(r.branch);
    var text = r.method === 'visit' ? '⏰ 提醒您：明天（' + visitLabel_(r.holdUntil, r.visitTime) + '）預約到「' + r.branch + '」看「' + r.model + '」。\n地址：' + (STORE_ADDR[r.branch] || '') + '，營業時間 11:00–21:00。\n\n時間要改或不來了，直接回覆訊息跟我們說就好 🙏' :
      '⏰ 提醒您：「' + r.model + '」幫您保留到明天（' + tmr.slice(5).replace('-', '/') + '）營業結束。\n請到「' + r.branch + '」取機（' + (STORE_ADDR[r.branch] || '') + '），營業時間 11:00–21:00。\n\n' +
      '需要延後的話直接回覆訊息跟我們說 🙏' + (Number(r.bundleValue) ? '\n※ 逾期未取會扣除禮包原價 ' + money_(r.bundleValue) + ' 後退還其餘訂金。' : '');
    var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + prop_(st.tokenProp) }, payload: JSON.stringify({ to: r.userId, messages: [{ type: 'text', text: text }] }) });
    if (res.getResponseCode() === 200) { patchDoc_('reservations/' + r._id, { reminded: true }); sent++; }
  });
  return sent;
}
function usedInterest_(ev, store, token, raw) {
  var m = raw.match(/（(楠梓店|德賢店)）/), at = m ? m[1] : store.branch;
  var userId = ev.source && ev.source.userId, head = raw.split('\n')[0];
  var hm = head.match(/^我有興趣[:：]\s*(.+?)（(楠梓店|德賢店)）\s*\$([\d,]+)/);
  var it = hm ? showcaseByLabel_(hm[1].trim(), hm[2], Number(hm[3].replace(/,/g, ''))) : null;
  var ad = it ? parseAddons_(raw) : null;
  if (ad && userId) CacheService.getScriptCache().put('addon_' + userId, JSON.stringify({ id: it.id, acc: ad }), 21600);
  var k = at === '德賢店' ? 'dexian' : 'nanzi', phone = String(STORE_PHONE[k] || '').replace(/[^\d+]/g, '');
  var msg = '收到！這台在「' + at + '」（' + STORE_ADDR[at] + '）。\n店員看到訊息會盡快回覆您 🙏\n\n想預約看機或有問題，也可以直接打電話：' + phone +
    '\n營業時間：週一～週六 11:00–21:00（週日公休）\n\n※ 中古機數量有限，實際庫存以門市為準';
  if (ad) msg = '✅ 已幫您記下加購配件 ' + ad.items.length + ' 件，配件 ' + money_(ad.pay) + (ad.off ? '（已折 ' + money_(ad.off) + '）' : '') +
    '\n按下方「📅 預約看機」選到店時間（不用付訂金），配件會一起帶進預約、交機時確認 👍\n\n' + msg;
  var qr = [{ type: 'action', action: { type: 'uri', label: '📞 打電話給' + at, uri: 'tel:' + phone } }];
  if (it) qr.unshift({ type: 'action', action: { type: 'postback', label: ad ? '📅 預約看機＋' + ad.items.length + '件配件' : '📅 預約看機',
    data: 'act=dep&id=' + it.id, displayText: '我要預約看機：' + itemTitle_(it).slice(0, 40) } });
  reply_(ev.replyToken, token, [{ type: 'text', text: msg, quickReply: { items: qr } }]);
}

/* ───────── 線上估價：官網查價 → 客人傳到 LINE → 回報價卡 ─────────
 * 價格來源：Google 試算表「復原者維修價目表（官網＋LINE 報價用）」（指令碼屬性 PRICE_SHEET_ID，沒設用下面預設值）
 *   每間店一個分頁（A 品牌｜B 型號｜C 官網顯示｜之後每個項目「原廠／副廠」兩欄，或單一「價格」欄），第 1 列項目名、第 2 列原廠／副廠／價格
 *   「門市資料」分頁：門市、地址、電話、營業時間；「OPPO・realme原廠參考」C3＝預估工資
 * 官網：GET ?action=prices&store=楠梓店 → 只給「官網顯示」不是「否」的機型（iPhone、iPad 預設否）
 * LINE：客人傳「【線上估價】…機型：…項目：…」→ 依「這個官方帳號的分店」價格回 Flex 報價卡（Reply，免費）
 * 價格改完 10 分鐘內生效（快取）。
 */
var PRICE_SHEET_ID_DEFAULT = '15keMB8gVm1ef5FiqWvP6ihZc_-BJtH15vky1V6-TPi8';
var PRICE_TTL = 600;
var PRICE_SKIP = ['說明', '門市資料', '官網價格區間', 'OPPO・realme原廠參考', '中古機收購', '收購扣款'];
var PRICE_LABOUR_BRANDS = /^(OPPO|realme)$/i;   // 這兩牌原廠價只有零件費 → 顯示 零件費～零件費＋工資
var PRICE_LIMIT = 10;                           // 同一位客人 6 小時內最多查幾次
var STORE_OA = { '楠梓店': '@826ztlds', '德賢店': '@347agrda' };
var ITEM_CAT = { '螢幕': 'screen', '電池': 'battery', '充電孔': 'port', '後鏡頭': 'camera', '前鏡頭': 'camera', '麥克風': 'flex', '主機板': 'board' };
var ITEM_ALIAS = { '換螢幕': '螢幕', '液晶': '螢幕', '換電池': '電池', '尾插': '充電孔', '充電': '充電孔', '鏡頭': '後鏡頭', '主鏡頭': '後鏡頭' };

function priceBook_() {
  var c = CacheService.getScriptCache(), hit = cacheGetBig_(c, 'pb_v1');
  if (hit) return JSON.parse(hit);
  var id = PropertiesService.getScriptProperties().getProperty('PRICE_SHEET_ID') || PRICE_SHEET_ID_DEFAULT;
  var ss = SpreadsheetApp.openById(id), book = { at: new Date().toISOString(), labour: 700, stores: [], data: {} };
  var lab = ss.getSheetByName('OPPO・realme原廠參考');
  if (lab) { var lv = Number(lab.getRange('C3').getValue()); if (lv > 0) book.labour = lv; }
  var info = ss.getSheetByName('門市資料'), infoMap = {};
  if (info) {
    var iv = info.getDataRange().getDisplayValues(), h = -1;
    iv.forEach(function (r, i) { if (h < 0 && String(r[0]).trim() === '門市') h = i; });
    if (h >= 0) iv.slice(h + 1).forEach(function (r) {
      var n = String(r[0]).trim(); if (!n || !r[1]) return;
      infoMap[n] = { n: n, addr: String(r[1]).trim(), tel: String(r[2]).trim(), hours: String(r[3]).trim() };
    });
  }
  ss.getSheets().forEach(function (sh) {
    var name = sh.getName();
    if (PRICE_SKIP.indexOf(name) >= 0 || String(sh.getRange('A1').getValue()).trim() !== '品牌' || sh.getLastRow() < 3) return;
    var v = sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getValues(), cols = [], item = '';
    for (var j = 3; j < v[0].length; j++) {
      if (String(v[0][j]).trim()) item = String(v[0][j]).trim();
      var kind = String(v[1][j]).trim();
      if (item) cols.push({ j: j, item: item, k: kind === '副廠' ? 1 : kind === '原廠' ? 0 : -1 });
    }
    var data = {};
    for (var i = 2; i < v.length; i++) {
      var b = String(v[i][0]).trim(), m = String(v[i][1]).trim(); if (!b || !m) continue;
      var p = {};
      cols.forEach(function (col) {
        var n = Number(String(v[i][col.j]).replace(/[^\d.]/g, '')) || 0; if (!n) return;
        if (col.k < 0) p[col.item] = n;
        else { if (!Array.isArray(p[col.item])) p[col.item] = [0, 0]; p[col.item][col.k] = n; }
      });
      (data[b] = data[b] || {})[m] = { s: String(v[i][2]).trim() === '否' ? 0 : 1, p: p };
    }
    book.data[name] = data;
    var si = infoMap[name] || { n: name };
    si.oa = STORE_OA[name] || '';
    book.stores.push(si);
  });
  cachePutBig_(c, 'pb_v1', JSON.stringify(book), PRICE_TTL);
  return book;
}
function pricesPublic_(store) {
  try {
    var book = priceBook_(), st = book.data[store] ? store : (book.stores[0] || {}).n, out = {};
    var d = book.data[st] || {};
    Object.keys(d).forEach(function (b) { Object.keys(d[b]).forEach(function (m) {
      if (d[b][m].s) (out[b] = out[b] || {})[m] = d[b][m].p;
    }); });
    return { ok: true, at: book.at, labour: book.labour, stores: book.stores, store: st, data: out };
  } catch (e) { console.error(e); return { ok: false, error: String(e.message || e) }; }
}
// 估價顯示規則（官網 index.html 的 est() 是同一套，改這裡要一起改）
function estimate_(brand, v, labour) {
  if (typeof v === 'number') return { text: money_(v), lo: v, hi: v };
  var o = (v && v[0]) || 0, a = (v && v[1]) || 0, top = o && PRICE_LABOUR_BRANDS.test(brand) ? o + labour : o;
  if (o && a) { var lo = Math.min(a, o), hi = Math.max(a, top); return { text: money_(lo) + '～' + money_(hi), lo: lo, hi: hi }; }
  if (a) return { text: '副廠 ' + money_(a) + ' 起', lo: a, hi: 0 };
  if (o) return { text: top > o ? money_(o) + '～' + money_(top) : money_(o), lo: o, hi: top };
  return { text: 'LINE 詢價', lo: 0, hi: 0 };
}
// 保固天數讀 care/rules.js 的 CATS（保固規則唯一來源），6 小時快取
function warrantyCats_() {
  var c = CacheService.getScriptCache(), hit = c.get('rules_cats');
  if (hit) return JSON.parse(hit);
  var cats = {};
  try {
    var js = UrlFetchApp.fetch('https://a0900038552-coder.github.io/-warranty/care/rules.js', { muteHttpExceptions: true }).getContentText();
    var re = /(\w+):\s*\{\s*label:\s*'([^']*)',\s*base:\s*(\d+|null),\s*care:\s*(\d+)/g, m;
    while ((m = re.exec(js))) cats[m[1]] = { base: m[3] === 'null' ? null : Number(m[3]), care: Number(m[4]) };
  } catch (e) { console.error(e); }
  c.put('rules_cats', JSON.stringify(cats), 21600);
  return cats;
}
function pnorm_(s) { return String(s || '').toLowerCase().replace(/[\s\-_()（）／\/+＋]/g, ''); }
function findPriceModel_(data, text) {
  var q = pnorm_(text), best = null, bestLen = 0;
  Object.keys(data).forEach(function (b) { Object.keys(data[b]).forEach(function (m) {
    var full = pnorm_(b + m), mm = pnorm_(m), len = 0;
    if (q === full || q === mm) len = 999;
    else if (q.slice(-mm.length) === mm) len = mm.length;
    if (len > bestLen) { bestLen = len; best = { brand: b, model: m, p: data[b][m].p }; }
  }); });
  return best;
}
function onlineQuote_(ev, store, token, userId, raw) {
  var t = String(raw || '');
  var mLine = (t.match(/機型[:：]\s*(.+)/) || [])[1] || '', iLine = (t.match(/項目[:：]\s*(.+)/) || [])[1] || '';
  var c = CacheService.getScriptCache(), key = 'oq_' + userId, n = Number(c.get(key) || 0);
  if (n >= PRICE_LIMIT) {
    reply_(ev.replyToken, token, '您今天查詢的次數比較多，我們已收到訊息，門市師傅會直接回覆您報價，請稍候 🙏');
    autoLog_(store.branch, t.replace(/\s+/g, ' ').slice(0, 80), '線上估價（超過次數）', '');
    return;
  }
  c.put(key, String(n + 1), 21600);
  var book;
  try { book = priceBook_(); } catch (e) { console.error(e); }
  var hit = book && findPriceModel_(book.data[store.branch] || {}, mLine.trim());
  if (!hit) {
    reply_(ev.replyToken, token, '收到您的估價需求 🙏\n' + (mLine ? '機型：' + mLine.trim() + '\n' : '') + (iLine ? '項目：' + iLine.trim() + '\n' : '') + '\n這款我們還沒有建檔價格，師傅看到會直接回覆您報價～');
    autoLog_(store.branch, t.replace(/\s+/g, ' ').slice(0, 80), '線上估價（查無機型）', mLine);
    return;
  }
  var want = [];
  iLine.split(/[、,，\/／;；]/).forEach(function (x) {
    x = x.replace(/[（(].*$/, '').trim(); x = ITEM_ALIAS[x] || x;
    if (x && want.indexOf(x) < 0) want.push(x);
  });
  if (!want.length) want = Object.keys(hit.p);
  var cats = warrantyCats_(), rows = [], codes = [];
  want.slice(0, 6).forEach(function (it) {
    var v = hit.p[it], lines = [];
    if (Array.isArray(v) && v[0] && v[1]) lines.push(['參考價', estimate_(hit.brand, v, book.labour).text + '（依零件等級）']);   // 原廠＋副廠都有 → 一個區間（老闆不報最高或最低）
    else if (Array.isArray(v)) {
      if (v[0]) lines.push(['原廠', PRICE_LABOUR_BRANDS.test(hit.brand) ? money_(v[0]) + '～' + money_(v[0] + book.labour) + '（零件＋工資）' : money_(v[0])]);
      if (v[1]) lines.push(['副廠', money_(v[1])]);
    } else if (typeof v === 'number') lines.push(['價格', money_(v)]);
    if (!lines.length) lines.push(['價格', '請師傅報價']);
    var cat = ITEM_CAT[it], w = cat && cats[cat];
    if (w && w.base) lines.push(['保固', w.base + ' 天' + (w.care ? '（加 LINE 綁 CARE+ 再＋' + w.care + ' 天）' : '')]);
    if (cat && ['screen', 'battery', 'port', 'camera', 'board'].indexOf(cat) >= 0 && codes.indexOf(cat) < 0) codes.push(cat);
    rows.push({ type: 'box', layout: 'vertical', spacing: 'xs', margin: 'lg', contents: [{ type: 'text', text: it, weight: 'bold', size: 'md', color: '#d7261e' }].concat(lines.map(function (l) {
      return { type: 'box', layout: 'baseline', contents: [{ type: 'text', text: l[0], size: 'sm', color: '#888888', flex: 2 }, { type: 'text', text: l[1], size: 'sm', wrap: true, flex: 7, weight: l[0] === '保固' ? 'regular' : 'bold' }] };
    })) });
  });
  var title = hit.brand + ' ' + hit.model;
  rememberQuote_(userId, title, want.length === 1 ? want[0] : '');   // 記住型號 1 天：接著問「螢幕多少」、打「預約」都不用再問一次
  var q = ['store=' + storeKey_(store), 'model=' + encodeURIComponent(title)];
  if (codes.length) q.push('issue=' + codes.join(','));
  var phone = String(STORE_PHONE[storeKey_(store)] || '').replace(/[^\d+]/g, '');
  var btns = [{ type: 'button', style: 'primary', color: '#d7261e', height: 'sm', action: { type: 'uri', label: '📅 預約維修', uri: 'https://liff.line.me/' + BOOKING_LIFF_ID + '?' + q.join('&') } }];
  if (phone) btns.push({ type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '📞 打電話給' + store.branch, uri: 'tel:' + phone } });
  var bubble = { type: 'bubble',
    header: { type: 'box', layout: 'vertical', backgroundColor: '#16181d', paddingAll: '16px', contents: [
      { type: 'text', text: '🔧 線上估價｜' + store.branch, color: '#ffc928', size: 'sm', weight: 'bold' },
      { type: 'text', text: title, color: '#ffffff', size: 'lg', weight: 'bold', wrap: true }] },
    body: { type: 'box', layout: 'vertical', contents: rows.concat([{ type: 'text', text: '👨‍🔧 稍後請師傅回覆您確切價格', size: 'sm', color: '#d7261e', weight: 'bold', wrap: true, margin: 'xl' }, { type: 'text', text: '以上為參考價，實際價格以到店檢測為準。現場維修多數當天完成。', size: 'xs', color: '#888888', wrap: true, margin: 'sm' }]) },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: btns } };
  var ok = reply_(ev.replyToken, token, [{ type: 'flex', altText: '線上估價：' + title, contents: bubble }]);
  if (!ok) ok = reply_(ev.replyToken, token, '線上估價：' + title + '\n' + want.map(function (it) { return it + ' ' + estimate_(hit.brand, hit.p[it], book.labour).text; }).join('\n') + '\n（參考價，稍後請師傅回覆您確切價格）');
  autoLog_(store.branch, t.replace(/\s+/g, ' ').slice(0, 80), '線上估價', title + ' ' + want.join('、') + (ok ? '' : ' 回覆失敗'));
}
/* ───────── LINE 內直接估價：客人打「電池」→ 問型號 → 回報價卡（楠梓、德賢）─────────
 * 1. 客人只打「電池／換電池／螢幕／充電孔／尾插／鏡頭…」（可加「多少錢」）→ 回「請輸入型號」，記住項目 15 分鐘（快取 qa_<userId>）
 * 2. 15 分鐘內客人打型號（例：A55、三星 A55、Reno12）→ 找到一款就直接回報價卡（同 onlineQuote_）；
 *    像「15」這種有好幾款對得上 → 給最多 4 個按鈕讓客人點；找不到 → 請他再打一次，第二次還找不到就交給店員
 * ⚠️ LINE 後台的「電池」「螢幕」關鍵字自動回應要關掉，Cloudflare Worker 的 gasHandles() 也要讓這些訊息給 GAS
 */
var QA_WAIT_SEC = 900;
var QA_MODEL_SEC = 86400;   // 報過價的型號、項目記 1 天（快取最多 6 小時，所以存指令碼屬性，見 memPut_）
var QA_RECENT_SEC = 1800;   // 剛估過價 30 分鐘內直接丟型號（「那 S24 呢」）才自動再報
function lastItem_(userId) { return memGet_('qai_' + userId) || ''; }
function recentQuote_(userId) { try { return CacheService.getScriptCache().get('qr_' + userId) === '1'; } catch (e) { return false; } }
function rememberQuote_(userId, model, item) {
  try {
    if (model) memPut_('qam_' + userId, model, QA_MODEL_SEC);
    if (item) memPut_('qai_' + userId, item, QA_MODEL_SEC);
    CacheService.getScriptCache().put('qr_' + userId, '1', QA_RECENT_SEC);
  } catch (e) { console.error(e); }
}
/* 長時間記憶（快取最多只能放 6 小時）：指令碼屬性 MEM_<key> = { v: 值, e: 到期毫秒 }，過期的偶爾順手清掉 */
function memPut_(key, val, sec) {
  var p = PropertiesService.getScriptProperties();
  p.setProperty('MEM_' + key, JSON.stringify({ v: val, e: Date.now() + sec * 1000 }));
  if (Math.random() < 0.05) memPrune_();
}
function memGet_(key) {
  try { var o = JSON.parse(PropertiesService.getScriptProperties().getProperty('MEM_' + key) || 'null'); return o && o.e > Date.now() ? o.v : null; } catch (e) { return null; }
}
function memDel_(key) { try { PropertiesService.getScriptProperties().deleteProperty('MEM_' + key); } catch (e) {} }
function memPrune_() {
  var p = PropertiesService.getScriptProperties(), all = p.getProperties(), now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('MEM_') !== 0) return;
    try { if (!(JSON.parse(all[k]).e > now)) p.deleteProperty(k); } catch (e) { p.deleteProperty(k); }
  });
}
// 品牌判斷：客人有講品牌就只留那個牌子；沒講品牌、型號又只是代號（A55、S24）→ 先確認是不是這個牌子（OPPO 也有 A55）
var QA_BRANDS = ['samsung', 'oppo', 'vivo', 'realme', 'asus', 'sony', 'xiaomi', 'redmi', 'poco', 'google', 'pixel', 'iphone', 'apple', 'ipad', 'motorola', 'nokia', 'htc', 'huawei', 'honor', 'nothing', 'galaxy'];
function qaBrandText_(text) {
  var s = String(text || '');
  QA_BRAND_ALIAS.forEach(function (a) { s = s.replace(a[0], a[1]); });
  return s.toLowerCase().replace(/apple/g, 'iphone').replace(/galaxy/g, 'samsung galaxy');
}
function qaMentionedBrands_(text) { var t = qaBrandText_(text); return QA_BRANDS.filter(function (b) { return t.indexOf(b) >= 0 && b !== 'apple'; }); }
function qaHitHasBrand_(hit, brands) { var h = (hit.brand + ' ' + hit.model).toLowerCase(); return brands.some(function (b) { return h.indexOf(b) >= 0; }); }
function qaBrandConfirmed_(text, hit) {
  var brands = qaMentionedBrands_(text);
  if (brands.length) return qaHitHasBrand_(hit, brands);
  var series = (String(hit.model).match(/^[a-z]{3,}/i) || [''])[0].toLowerCase();   // Reno、Pixel、Redmi、Xperia 這種系列名本身就看得出牌子
  return !!series && series !== 'galaxy' && pnorm_(text).indexOf(series) >= 0;
}
function lastModel_(userId) { return memGet_('qam_' + userId) || ''; }
var QA_ITEMS = [[/^(換|更換)?電池(更換|維修)?(多少錢|價格|報價|費用)?[?？]?$/, '電池'], [/^(換|更換)?(螢幕|液晶|面板|屏幕)(更換|維修|破了|破裂)?(多少錢|價格|報價|費用)?[?？]?$/, '螢幕'],
  [/^(充電孔|尾插|充電口)(維修|更換)?(多少錢|價格|報價|費用)?[?？]?$/, '充電孔'], [/^(後)?鏡頭(維修|更換)?(多少錢|價格|報價|費用)?[?？]?$/, '後鏡頭'],
  // 原本 LINE 後台「螢幕」「電池」關鍵字回應的其他說法（後台那兩則已停用，改由這裡問型號）
  [/^(螢幕|手機)?(玻璃)?(破裂|摔破|破掉|裂了|摔壞)了?$|^(看不到畫面|沒畫面|黑屏|綠線|有綠線|螢幕綠線|顯示異常|螢幕顯示異常|螢幕閃爍|觸控失靈|螢幕沒反應)$/, '螢幕'],
  [/^(電池)?(膨脹|耗電|耗電快|掉電快|很耗電|充不飽|不耐用|電池不耐用|老化|電池老化)了?$|^(iphone|蘋果)?換電池$/, '電池']];
var QA_EMOJI = { '電池': '🔋', '螢幕': '📱', '充電孔': '🔌', '後鏡頭': '📷' };
var QA_BRAND_ALIAS = [[/三星/g, 'samsung '], [/華碩/g, 'asus '], [/紅米/g, 'redmi '], [/小米/g, 'xiaomi '], [/谷歌/g, 'google '], [/索尼/g, 'sony '], [/蘋果/g, 'iphone ']];
// 口語問法（「有更換電池嗎」「換螢幕多少」「A55換電池多少錢」）：拿掉客套／問句字，剩下「項目」或「項目＋型號」就算
var QA_FILLER = /(你好|您好|哈囉|請問|想問|問一下|想要|請|有沒有|有|可以|可否|能不能|能|嗎|呢|吧|喔|哦|要|想|我|的|一下|多少錢|多少|幾錢|價格|價錢|報價|費用|怎麼算|怎麼辦|大概|大約|約|更換|換|維修|修理|修|破了|破掉|壞掉|壞了|了|[?？!！~～。，,、])/g;
var QA_ITEM_WORD = /(電池|螢幕|液晶|面板|屏幕|充電孔|尾插|充電口|後?鏡頭)/;
function quoteIntent_(text) {
  var t = String(text || '').replace(/\s+/g, '').toLowerCase();
  if (!t || t.length > 30) return null;
  var item = quoteAskItem_(t);
  if (item) return { item: item, rest: '' };
  var n = t.replace(QA_FILLER, ''), m = n.match(QA_ITEM_WORD);
  item = quoteAskItem_(n);
  if (item) return { item: item, rest: '' };
  if (!m) return null;
  var rest = n.replace(m[0], '');
  item = quoteAskItem_(m[0]);
  if (!rest) return { item: item, rest: '' };
  if (/[a-z0-9]/.test(rest) && rest.length <= 20) return { item: item, rest: rest };   // 可能帶型號
  return null;
}
function quoteAskItem_(text) {
  var t = String(text || '').replace(/\s+/g, '').toLowerCase();
  for (var i = 0; i < QA_ITEMS.length; i++) if (QA_ITEMS[i][0].test(t)) return QA_ITEMS[i][1];
  return '';
}
function quoteAsk_(ev, store, token, userId, item) {
  CacheService.getScriptCache().put('qa_' + userId, JSON.stringify({ item: item, n: 0 }), QA_WAIT_SEC);
  memPut_('qai_' + userId, item, QA_MODEL_SEC);
  reply_(ev.replyToken, token, (QA_EMOJI[item] || '🔧') + ' ' + item + '維修報價\n\n請告訴我手機的「品牌＋型號」，我先給您參考價 👇\n例：三星 A55、OPPO Reno12、Pixel 8\n\n（不知道型號：手機「設定 →關於手機」可以看到）');
  autoLog_(store.branch, item, 'LINE估價：問型號', '');
}
function quoteWaiting_(userId) {
  try { return JSON.parse(CacheService.getScriptCache().get('qa_' + userId) || 'null'); } catch (e) { return null; }
}
// 型號寬鬆比對：完整相同 > 型號結尾相同（「A55」對到 Galaxy A55）；回傳最多 4 款候選
function findPriceModels_(data, text, strip, brands) {   // brands：外層已知客人講的牌子（遞迴時帶進來）
  var s = String(text || '');
  QA_BRAND_ALIAS.forEach(function (a) { s = s.replace(a[0], a[1]); });
  var q = pnorm_(s.replace(/(一樣是|一樣的|一樣|同一支|同支|也是|這支|那支|手機|型號|機型|我的|用的|的|我|是|換|電池|螢幕|充電孔|尾插|鏡頭|多少錢|多少|請問|呢|喔|哦|啦|[?？!！。，,~～])/g, ''));
  if (q.length < 2) return [];
  var exact = [], tail = [];
  Object.keys(data).forEach(function (b) { Object.keys(data[b]).forEach(function (m) {
    var full = pnorm_(b + m), mm = pnorm_(m), hit = { brand: b, model: m, p: data[b][m].p };
    if (q === full || q === mm || q === pnorm_(b.split(/[／\/]/)[0] + m)) exact.push(hit);
    else if (/^\d+$/.test(q)) { if (new RegExp('[\\s　]' + q + '$').test(m)) tail.push(hit); }   // 「15」只對「iPhone 15」「Xiaomi 15」這種，不對 A15
    else if (mm.slice(-q.length) === q && /^[^\d]/.test(mm.slice(-q.length - 1) || 'x')) tail.push(hit);   // 「s24」對到 galaxys24，但「4」不會對到 s24
    else if (q.length > mm.length && q.slice(-mm.length) === mm && mm.length >= 3) tail.push(hit);
  }); });
  var mb = brands || (strip ? [] : qaMentionedBrands_(text)), byBrand = function (h) { return qaHitHasBrand_(h, mb); };
  if (mb.length) { exact = exact.filter(byBrand); tail = tail.filter(byBrand); }   // 先濾牌子再挑（「三星A55」別被 OPPO A55 擋掉）
  var out = /^\d+$/.test(q) ? exact.concat(tail) : (exact.length ? exact : tail);   // 只打數字（「15」）→ 各牌都列出來讓客人點
  if (!out.length && !strip) {
    var q2 = s.replace(/^\s*(samsung|galaxy|oppo|vivo|realme|asus|sony|xiaomi|apple|google|motorola|nokia|htc)\s*/i, '');   // 「三星 A55」「OPPO Reno12」→ 拿掉品牌再找一次
    if (q2 !== s) out = findPriceModels_(data, q2, true, mb);
    var tok = s.match(/[a-z][a-z0-9 +]*\d[a-z0-9 +]*|\d+[a-z0-9 +]*/i);   // 夾在句子裡的型號（「一樣是a55喔」「我手機是 Reno 12 F 的」）
    if (!out.length && tok && tok[0].trim() !== s.trim()) out = findPriceModels_(data, tok[0], true, mb);
    var tok2 = s.match(/[a-z]*\d[a-z0-9+]*(\s*(ultra|pro|plus|max|lite|fe|[a-z]))?/i);   // 「samsung a55」→「a55」
    if (!out.length && tok2 && (!tok || tok2[0] !== tok[0])) out = findPriceModels_(data, tok2[0], true, mb);
  }
  return out.slice(0, 5);
}
function quoteWaitReply_(ev, store, token, userId, raw, w) {
  var c = CacheService.getScriptCache(), book, lm = lastModel_(userId);
  if (lm && /^\s*(一樣|同一支|同支|同一隻|同一台|跟剛剛一樣|剛剛那支)/.test(raw)) {   // 「一樣」「同一支」→ 剛報過價的型號
    c.remove('qa_' + userId);
    onlineQuote_(ev, store, token, userId, '【線上估價】\n機型：' + lm + '\n項目：' + w.item);
    return true;
  }
  try { book = priceBook_(); } catch (e) { console.error(e); c.remove('qa_' + userId); return false; }
  var hits = findPriceModels_(book.data[store.branch] || {}, raw);
  if (hits.length === 1 && lm !== hits[0].brand + ' ' + hits[0].model && !qaBrandConfirmed_(raw, hits[0])) {   // 「A55」沒講牌子 → 問是不是三星（OPPO 也有 A55）
    var h1 = hits[0], b1 = h1.brand.split(/[／\/]/)[0], l1 = pnorm_(h1.model).indexOf(pnorm_(b1)) === 0 ? h1.model : b1 + ' ' + h1.model;
    c.put('qa_' + userId, JSON.stringify({ item: w.item, n: 1 }), QA_WAIT_SEC);
    reply_(ev.replyToken, token, [{ type: 'text', text: '請問是 ' + l1 + ' 嗎？\n不是的話請打品牌＋型號（例：OPPO A55）👇', quickReply: { items: [
      { type: 'action', action: { type: 'message', label: (l1.length > 20 ? h1.model : l1).slice(0, 20), text: '【線上估價】\n機型：' + h1.brand + ' ' + h1.model + '\n項目：' + w.item } },
      { type: 'action', action: { type: 'message', label: '其他品牌', text: '其他品牌' } }] } }]);
    autoLog_(store.branch, raw.slice(0, 40), 'LINE估價：確認品牌', l1);
    return true;
  }
  if (hits.length === 1) {
    c.remove('qa_' + userId);
    onlineQuote_(ev, store, token, userId, '【線上估價】\n機型：' + hits[0].brand + ' ' + hits[0].model + '\n項目：' + w.item);
    return true;
  }
  if (hits.length > 1) {
    var items = hits.slice(0, 4).map(function (h) {
      var b0 = h.brand.split(/[／\/]/)[0], label = pnorm_(h.model).indexOf(pnorm_(b0)) === 0 ? h.model : b0 + ' ' + h.model;
      label = label.length > 20 ? h.model.slice(0, 20) : label;
      return { type: 'action', action: { type: 'message', label: label, text: '【線上估價】\n機型：' + h.brand + ' ' + h.model + '\n項目：' + w.item } };
    });
    c.remove('qa_' + userId);
    reply_(ev.replyToken, token, [{ type: 'text', text: '請問是哪一款呢？點下面的按鈕 👇', quickReply: { items: items } }]);
    autoLog_(store.branch, raw.slice(0, 40), 'LINE估價：多款', hits.length + '');
    return true;
  }
  if (!/[a-z0-9]/i.test(raw)) return false;   // 沒有英文數字（「謝謝」「好」）不像型號 → 照一般訊息處理
  if (w.n >= 1) {   // 第二次還找不到 → 交給店員
    c.remove('qa_' + userId);
    reply_(ev.replyToken, token, '收到～「' + raw.trim().slice(0, 30) + '」這款我們還沒有建檔價格，師傅看到會直接回覆您' + w.item + '報價 🙏');
    autoLog_(store.branch, raw.slice(0, 40), 'LINE估價：找不到（交店員）', w.item);
    return true;
  }
  c.put('qa_' + userId, JSON.stringify({ item: w.item, n: 1 }), QA_WAIT_SEC);
  reply_(ev.replyToken, token, '找不到「' + raw.trim().slice(0, 30) + '」這個型號 🤔\n請再輸入一次，例：A55、S24 Ultra、Reno12 F\n（或直接描述狀況，師傅會回覆您）');
  autoLog_(store.branch, raw.slice(0, 40), 'LINE估價：找不到', w.item);
  return true;
}
// 編輯器執行：檢查價目表讀不讀得到（看執行紀錄）
function testPrices() {
  CacheService.getScriptCache().remove('pb_v1_n');
  var r = pricesPublic_('楠梓店');
  console.log(JSON.stringify({ ok: r.ok, error: r.error, stores: (r.stores || []).map(function (s) { return s.n + (s.oa ? '(' + s.oa + ')' : ''); }), brands: Object.keys(r.data || {}), labour: r.labour }));
  var s = r.data && r.data.Samsung, m = s && Object.keys(s)[0];
  if (m) console.log(m + ' ' + JSON.stringify(s[m]));
  console.log(JSON.stringify(warrantyCats_()));
}

/* ───────── 中古機收購估價：估價頁（sell/）→ 客人傳到 LINE → 回收購估價卡 ─────────
 * 價格放在維修價目表同一份試算表（PRICE_SHEET_ID）的兩個分頁，第一次讀取時自動建立：
 *   「中古機收購」：A 品牌｜B 型號｜C 容量｜D 收購價最低｜E 收購價最高｜F 顯示（否＝不顯示）｜G 備註
 *     D～E 是「外觀近全新、功能正常、電池 85% 以上」的良品價；沒填價格的列不會出現在估價頁
 *   「收購扣款」：A 分類｜B 選項｜C 扣款｜D 說明。C 填數字＝扣多少元（負數＝加價）、填 10%＝扣價格的 10%、填「到店評估」＝不給價
 *     每個分類第一個選項是預設；分類順序＝估價頁上問題的順序
 * 估價頁：GET ?action=buyback → 機型價格＋扣款規則（10 分鐘快取）
 * LINE：客人傳「【中古機估價】…機型：…」→ 這裡重新計算（不相信網頁帶來的金額）→ 回 Flex 估價卡
 * 計算規則 buyEstimate_ 跟 sell/index.html 的 calc() 是同一套，改這裡要一起改。
 */
var BUY_SHEET = '中古機收購', BUY_DED_SHEET = '收購扣款';
var BUY_PAGE = 'https://a0900038552-coder.github.io/-warranty/sell/';
var BUY_SEED = [   // 第一次建立分頁時預先列好的機型與容量（價格空白，老闆填）
  ['iPhone', 'iPhone 17 Pro Max', '256GB,512GB,1TB,2TB'], ['iPhone', 'iPhone 17 Pro', '256GB,512GB,1TB'], ['iPhone', 'iPhone Air', '256GB,512GB,1TB'], ['iPhone', 'iPhone 17', '256GB,512GB'],
  ['iPhone', 'iPhone 16 Pro Max', '256GB,512GB,1TB'], ['iPhone', 'iPhone 16 Pro', '128GB,256GB,512GB,1TB'], ['iPhone', 'iPhone 16 Plus', '128GB,256GB,512GB'], ['iPhone', 'iPhone 16', '128GB,256GB,512GB'], ['iPhone', 'iPhone 16e', '128GB,256GB,512GB'],
  ['iPhone', 'iPhone 15 Pro Max', '256GB,512GB,1TB'], ['iPhone', 'iPhone 15 Pro', '128GB,256GB,512GB,1TB'], ['iPhone', 'iPhone 15 Plus', '128GB,256GB,512GB'], ['iPhone', 'iPhone 15', '128GB,256GB,512GB'],
  ['iPhone', 'iPhone 14 Pro Max', '128GB,256GB,512GB,1TB'], ['iPhone', 'iPhone 14 Pro', '128GB,256GB,512GB,1TB'], ['iPhone', 'iPhone 14 Plus', '128GB,256GB,512GB'], ['iPhone', 'iPhone 14', '128GB,256GB,512GB'],
  ['iPhone', 'iPhone 13 Pro Max', '128GB,256GB,512GB,1TB'], ['iPhone', 'iPhone 13 Pro', '128GB,256GB,512GB,1TB'], ['iPhone', 'iPhone 13', '128GB,256GB,512GB'], ['iPhone', 'iPhone 13 mini', '128GB,256GB,512GB'],
  ['iPhone', 'iPhone 12 Pro Max', '128GB,256GB,512GB'], ['iPhone', 'iPhone 12 Pro', '128GB,256GB,512GB'], ['iPhone', 'iPhone 12', '64GB,128GB,256GB'], ['iPhone', 'iPhone 12 mini', '64GB,128GB,256GB'],
  ['iPhone', 'iPhone 11 Pro Max', '64GB,256GB,512GB'], ['iPhone', 'iPhone 11 Pro', '64GB,256GB,512GB'], ['iPhone', 'iPhone 11', '64GB,128GB,256GB'],
  ['iPhone', 'iPhone SE (第3代)', '64GB,128GB,256GB'], ['iPhone', 'iPhone SE (第2代)', '64GB,128GB,256GB'],
  ['Samsung', 'Galaxy S25 Ultra', '256GB,512GB,1TB'], ['Samsung', 'Galaxy S25+', '256GB,512GB'], ['Samsung', 'Galaxy S25', '256GB,512GB'],
  ['Samsung', 'Galaxy S24 Ultra', '256GB,512GB,1TB'], ['Samsung', 'Galaxy S24+', '256GB,512GB'], ['Samsung', 'Galaxy S24', '256GB,512GB'], ['Samsung', 'Galaxy S24 FE', '128GB,256GB'],
  ['Samsung', 'Galaxy S23 Ultra', '256GB,512GB,1TB'], ['Samsung', 'Galaxy S23+', '256GB,512GB'], ['Samsung', 'Galaxy S23', '128GB,256GB'],
  ['Samsung', 'Galaxy Z Fold7', '256GB,512GB,1TB'], ['Samsung', 'Galaxy Z Flip7', '256GB,512GB'], ['Samsung', 'Galaxy Z Fold6', '256GB,512GB,1TB'], ['Samsung', 'Galaxy Z Flip6', '256GB,512GB'],
  ['Samsung', 'Galaxy Z Fold5', '256GB,512GB,1TB'], ['Samsung', 'Galaxy Z Flip5', '256GB,512GB'],
  ['Samsung', 'Galaxy A56', '128GB,256GB'], ['Samsung', 'Galaxy A55', '128GB,256GB'], ['Samsung', 'Galaxy A36', '128GB,256GB'], ['Samsung', 'Galaxy A35', '128GB,256GB'],
  ['Google', 'Pixel 10 Pro XL', '256GB,512GB,1TB'], ['Google', 'Pixel 10 Pro', '128GB,256GB,512GB'], ['Google', 'Pixel 10', '128GB,256GB'],
  ['Google', 'Pixel 9 Pro XL', '128GB,256GB,512GB'], ['Google', 'Pixel 9 Pro', '128GB,256GB,512GB'], ['Google', 'Pixel 9', '128GB,256GB'], ['Google', 'Pixel 9a', '128GB,256GB'],
  ['Google', 'Pixel 8 Pro', '128GB,256GB'], ['Google', 'Pixel 8', '128GB,256GB'], ['Google', 'Pixel 8a', '128GB']
];
var BUY_DED_SEED = [   // 建議值，老闆可直接在試算表改
  ['外觀', '近全新（幾乎看不到刮痕）', 0, ''], ['外觀', '輕微使用痕跡', '5%', ''], ['外觀', '明顯刮傷／掉漆／撞傷', '15%', ''], ['外觀', '背蓋或邊框破裂', '到店評估', ''],
  ['螢幕', '正常', 0, ''], ['螢幕', '有細刮痕', '3%', ''], ['螢幕', '有烙印／亮點／色斑', '20%', ''], ['螢幕', '螢幕破裂', '到店評估', ''],
  ['電池健康度', '85% 以上', 0, 'iPhone：設定→電池→電池健康度'], ['電池健康度', '80～84%', 500, ''], ['電池健康度', '79% 以下或顯示需維修', 1000, ''], ['電池健康度', '不清楚（到店檢測）', 0, ''],
  ['功能', '全部正常', 0, '含 Face ID／指紋、鏡頭、喇叭、按鍵、充電、訊號'], ['功能', '曾經維修過或換過非原廠零件', '10%', ''], ['功能', '有功能異常', '到店評估', ''],
  ['配件', '只有手機', 0, ''], ['配件', '原廠盒裝配件齊全', -300, '負數＝加價']
];
function buyBook_() {
  var c = CacheService.getScriptCache(), hit = cacheGetBig_(c, 'bb_v1');
  if (hit) return JSON.parse(hit);
  var id = PropertiesService.getScriptProperties().getProperty('PRICE_SHEET_ID') || PRICE_SHEET_ID_DEFAULT;
  var ss = SpreadsheetApp.openById(id), sh = ss.getSheetByName(BUY_SHEET), dd = ss.getSheetByName(BUY_DED_SHEET);
  if (!sh) {
    sh = ss.insertSheet(BUY_SHEET);
    var rows = [['品牌', '型號', '容量', '收購價最低', '收購價最高', '顯示', '備註']];
    BUY_SEED.forEach(function (r) { r[2].split(',').forEach(function (cap) { rows.push([r[0], r[1], cap, '', '', '是', '']); }); });
    sh.getRange(1, 1, rows.length, 7).setValues(rows);
    sh.getRange('A1:G1').setFontWeight('bold').setBackground('#fff2cc'); sh.setFrozenRows(1);
    sh.getRange('I1').setValue('D～E 填「外觀近全新、功能正常、電池 85% 以上」的收購價（可只填一個）；價格空白的機型不會出現在估價頁；F 填「否」可暫時隱藏。改完 10 分鐘內生效。');
  }
  if (!dd) {
    dd = ss.insertSheet(BUY_DED_SHEET);
    var d = [['分類', '選項', '扣款', '說明']].concat(BUY_DED_SEED);
    dd.getRange(1, 1, d.length, 4).setValues(d);
    dd.getRange('A1:D1').setFontWeight('bold').setBackground('#fff2cc'); dd.setFrozenRows(1);
    dd.getRange('F1').setValue('扣款：數字＝扣多少元（負數＝加價）、10%＝扣收購價的 10%、「到店評估」＝不給價。每個分類第一個選項是預設；分類順序＝估價頁問題順序。');
  }
  var book = { at: new Date().toISOString(), models: [], groups: [] }, idx = {};
  sh.getDataRange().getValues().slice(1).forEach(function (r) {
    var b = String(r[0]).trim(), m = String(r[1]).trim(), cap = String(r[2]).trim();
    var lo = Number(String(r[3]).replace(/[^\d.]/g, '')) || 0, hi = Number(String(r[4]).replace(/[^\d.]/g, '')) || 0;
    if (!b || !m || String(r[5]).trim() === '否' || !(lo || hi)) return;
    if (!lo) lo = hi; if (!hi) hi = lo;
    var k = b + '|' + m;
    if (!idx[k]) { idx[k] = { b: b, m: m, c: [] }; book.models.push(idx[k]); }
    idx[k].c.push([cap, Math.min(lo, hi), Math.max(lo, hi)]);
  });
  var gi = {};
  dd.getDataRange().getDisplayValues().slice(1).forEach(function (r) {   // 用顯示值：試算表會把 5% 存成 0.05
    var g = String(r[0]).trim(), o = String(r[1]).trim(); if (!g || !o) return;
    if (!gi[g]) { gi[g] = { g: g, o: [] }; book.groups.push(gi[g]); }
    gi[g].o.push([o, String(r[2]).trim() || '0', String(r[3]).trim()]);
  });
  cachePutBig_(c, 'bb_v1', JSON.stringify(book), PRICE_TTL);
  return book;
}
function buybackPublic_() {
  try { var b = buyBook_(); return { ok: true, at: b.at, models: b.models, groups: b.groups, oa: STORE_OA }; }
  catch (e) { console.error(e); return { ok: false, error: String(e.message || e) }; }
}
// 估價計算（sell/index.html 的 calc() 是同一套）：lo/hi 良品價；picks＝每個分類選到的扣款字串
function buyEstimate_(lo, hi, picks) {
  var pct = 0, amt = 0, ask = false;
  picks.forEach(function (v) {
    v = String(v || '0').trim();
    if (/評估|洽詢/.test(v)) ask = true;
    else if (/%$/.test(v)) pct += Number(v.replace(/[^\d.\-]/g, '')) || 0;
    else amt += Number(v.replace(/[^\d.\-]/g, '')) || 0;
  });
  var f = function (x) { return Math.max(0, Math.floor((x * (1 - pct / 100) - amt) / 100) * 100); };
  var a = f(lo), b = f(hi);
  if (ask || !b) return { ask: true, lo: 0, hi: 0, text: '需到店評估' };
  return { ask: false, lo: a, hi: b, text: a === b ? money_(a) : money_(a) + '～' + money_(b) };
}
function buyQuote_(ev, store, token, userId, raw) {
  var t = String(raw || ''), mLine = ((t.match(/機型[:：]\s*(.+)/) || [])[1] || '').trim();
  var c = CacheService.getScriptCache(), key = 'bq_' + userId, n = Number(c.get(key) || 0);
  var log = t.replace(/\s+/g, ' ').slice(0, 80);
  if (n >= PRICE_LIMIT) { reply_(ev.replyToken, token, '您今天估價的次數比較多，我們已收到訊息，門市會直接回覆您收購價，請稍候 🙏'); autoLog_(store.branch, log, '中古機估價（超過次數）', ''); return; }
  c.put(key, String(n + 1), 21600);
  var book; try { book = buyBook_(); } catch (e) { console.error(e); }
  var hit = null, cap = null, q = pnorm_(mLine), best = 0;
  (book ? book.models : []).forEach(function (md) { md.c.forEach(function (cc) {
    var full = pnorm_(md.b + md.m + cc[0]), short = pnorm_(md.m + cc[0]);
    var len = (q === full || q === short) ? 999 : (q.slice(-short.length) === short ? short.length : 0);
    if (len > best) { best = len; hit = md; cap = cc; }
  }); });
  if (!hit) {
    reply_(ev.replyToken, token, '收到您的收購估價 🙏\n' + (mLine ? '機型：' + mLine + '\n' : '') + '\n這款目前沒有建檔收購價，門市看到會直接回覆您～\n可以先拍手機正面、背面和「電池健康度」畫面傳給我們，估價會更準 📷');
    autoLog_(store.branch, log, '中古機估價（查無機型）', mLine); return;
  }
  var rows = [], picks = [];
  book.groups.forEach(function (g) {
    var said = ((t.match(new RegExp(g.g + '[:：]\\s*(.+)')) || [])[1] || '').trim();
    var o = g.o.filter(function (x) { return x[0] === said; })[0] || g.o.filter(function (x) { return pnorm_(said) && pnorm_(x[0]).indexOf(pnorm_(said)) === 0; })[0] || g.o[0];
    picks.push(o[1]); rows.push([g.g, o[0]]);
  });
  var r = buyEstimate_(cap[1], cap[2], picks), title = hit.m + ' ' + cap[0];
  var line = function (a, b, bold) { return { type: 'box', layout: 'baseline', contents: [{ type: 'text', text: a, size: 'sm', color: '#888888', flex: 3 }, { type: 'text', text: b, size: 'sm', wrap: true, flex: 6, weight: bold ? 'bold' : 'regular' }] }; };
  var body = [{ type: 'text', text: '參考收購價', size: 'sm', color: '#888888' },
    { type: 'text', text: r.ask ? '需到店評估' : r.text, size: 'xxl', weight: 'bold', color: '#d7261e', wrap: true },
    { type: 'separator', margin: 'lg' },
    { type: 'box', layout: 'vertical', spacing: 'xs', margin: 'lg', contents: rows.map(function (x) { return line(x[0], x[1]); }) },
    { type: 'text', text: (r.ask ? '這個狀況要師傅看過實機才能報價。' : '') + '實際收購價以到店檢測為準。來店前請先備份資料、登出 iCloud／Google 帳號，並攜帶身分證件。', size: 'xs', color: '#888888', wrap: true, margin: 'xl' }];
  var phone = String(STORE_PHONE[storeKey_(store)] || '').replace(/[^\d+]/g, '');
  var bq = ['store=' + storeKey_(store), 'model=' + encodeURIComponent((title.toLowerCase().indexOf(hit.b.toLowerCase()) === 0 ? '' : hit.b + ' ') + title + '（收購估價）')];
  var btns = [{ type: 'button', style: 'primary', color: '#d7261e', height: 'sm', action: { type: 'uri', label: '📅 預約到店估價', uri: 'https://liff.line.me/' + BOOKING_LIFF_ID + '?' + bq.join('&') } }];
  if (phone) btns.push({ type: 'button', style: 'secondary', height: 'sm', action: { type: 'uri', label: '📞 打電話給' + store.branch, uri: 'tel:' + phone } });
  var bubble = { type: 'bubble',
    header: { type: 'box', layout: 'vertical', backgroundColor: '#16181d', paddingAll: '16px', contents: [
      { type: 'text', text: '💰 中古機收購估價｜' + store.branch, color: '#ffc928', size: 'sm', weight: 'bold' },
      { type: 'text', text: title, color: '#ffffff', size: 'lg', weight: 'bold', wrap: true }] },
    body: { type: 'box', layout: 'vertical', contents: body },
    footer: { type: 'box', layout: 'vertical', spacing: 'sm', contents: btns } };
  var ok = reply_(ev.replyToken, token, [{ type: 'flex', altText: '收購估價：' + title + ' ' + r.text, contents: bubble }]);
  if (!ok) ok = reply_(ev.replyToken, token, '收購估價：' + title + '\n' + rows.map(function (x) { return x[0] + '：' + x[1]; }).join('\n') + '\n參考收購價：' + r.text + '\n（實際以到店檢測為準）');
  autoLog_(store.branch, log, '中古機估價', title + ' ' + r.text + (ok ? '' : ' 回覆失敗'));
}
// 客人想把手機賣給我們（圖文選單送的「中古機」「二手機」交給 LINE 後台關鍵字回覆，這裡不搶）
function isSellIntent_(raw) {
  var t = String(raw || '').replace(/\s+/g, '');
  if (/^(中古機|二手機)$/.test(t) || t.length > 120) return false;
  return /收購|回收|折抵|舊機換|我要賣|想賣|賣給你|賣掉|收嗎|收不收|收二手|收中古|二手.*估價|舊.*估價|估.*舊/.test(t) && !/維修|修理|換電池|換螢幕|報價單/.test(t);
}
function sellLink_(ev, store, token, raw) {
  var url = BUY_PAGE + '?store=' + storeKey_(store);
  reply_(ev.replyToken, token, [{ type: 'flex', altText: '中古機收購估價：' + url, contents: { type: 'bubble',
    body: { type: 'box', layout: 'vertical', spacing: 'sm', contents: [
      { type: 'text', text: '💰 舊手機收購估價', weight: 'bold', size: 'lg' },
      { type: 'text', text: '選機型、容量和外觀狀況，馬上看參考收購價，一鍵傳給' + store.branch + '～', size: 'sm', color: '#666666', wrap: true }] },
    footer: { type: 'box', layout: 'vertical', contents: [{ type: 'button', style: 'primary', color: '#d7261e', action: { type: 'uri', label: '開始估價', uri: url } }] } } }]);
  autoLog_(store.branch, String(raw).replace(/\s+/g, '').slice(0, 80), '收購估價連結', '');
}
// 編輯器執行：建立／檢查「中古機收購」「收購扣款」分頁（看執行紀錄）
function testBuyback() {
  CacheService.getScriptCache().remove('bb_v1_n');
  var r = buybackPublic_();
  console.log(JSON.stringify({ ok: r.ok, error: r.error, models: (r.models || []).length, groups: (r.groups || []).map(function (g) { return g.g + '(' + g.o.length + ')'; }) }));
  var m = r.models && r.models[0];
  if (m) console.log(m.b + ' ' + m.m + ' ' + JSON.stringify(m.c) + ' → 全選預設：' + buyEstimate_(m.c[0][1], m.c[0][2], r.groups.map(function (g) { return g.o[0][1]; })).text);
}

var STORE_ADDR = { '楠梓店': '高雄市楠梓區楠梓路10號', '德賢店': '高雄市楠梓區德賢路258號' };

/* ───────── 預約管理（員工在保固系統按按鈕） ───────── */
/* ═══ 登入通知：員工帳號在「沒用過的裝置」登入時，用報價機器人私訊老闆；名單外的帳號登入一律通知 ═══
 * 名單要跟 firestore.rules 一致（rules 才是真正擋資料的地方，這裡只負責通知）
 */
var ALLOWED_EMAILS = ['a0900038552@gmail.com', 'soso770724@gmail.com', 'i0935349954@gmail.com', 'i0935349455@gmail.com', BOT_EMAIL];
function loginAlert_(req) {
  var who = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: req.idToken || '' }) });
  if (who.getResponseCode() !== 200) return { ok: false };
  var u = (JSON.parse(who.getContentText()).users || [{}])[0], email = String(u.email || '').toLowerCase();
  var allowed = ALLOWED_EMAILS.indexOf(email) >= 0;
  var dev = String(req.device || '').slice(0, 64), props = PropertiesService.getScriptProperties();
  var key = 'LOGIN_DEV_' + email, known = JSON.parse(props.getProperty(key) || '[]');
  var isNew = known.indexOf(dev) < 0;
  if (allowed && !isNew) return { ok: true, allowed: true };
  if (allowed) { known.push(dev); props.setProperty(key, JSON.stringify(known.slice(-30))); }
  if (!allowed) {   // 名單外：任何人都能自己註冊帳號一直登入 → 每小時最多通知 1 次，免得把小幫手的訊息額度用光
    var c = CacheService.getScriptCache(), cnt = Number(c.get('la_out_n') || 0);
    c.put('la_out_n', String(cnt + 1), 3600);
    if (cnt > 0) return { ok: true, allowed: false };
  }
  var when = Utilities.formatDate(new Date(), 'Asia/Taipei', 'M/d HH:mm');
  var msg = allowed
    ? '🔐 新裝置登入通知\n\n帳號：' + email + '\n時間：' + when + '\n裝置：' + uaShort_(req.ua) + '\n頁面：' + String(req.page || '').slice(0, 30) +
      '\n\n是你或員工本人就不用理會。\n不是的話：請立刻到 Firebase 改這個帳號的密碼，或請 Claude 協助把它停用。'
    : '⚠️ 名單外的帳號嘗試登入\n\n帳號：' + (email || '（不明）') + '\n時間：' + when + '\n裝置：' + uaShort_(req.ua) +
      '\n\n這個帳號看不到任何資料（已被資料庫規則擋下）。如果不是你建立的，可以到 Firebase 把它刪除。\n（名單外的登入 1 小時內只通知這一次）';
  notifyOwner_(msg);
  return { ok: true, allowed: allowed };
}
function uaShort_(ua) {
  ua = String(ua || '');
  var os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Windows/.test(ua) ? 'Windows 電腦' : /Mac OS/.test(ua) ? 'Mac 電腦' : '其他';
  var br = /Line\//.test(ua) ? 'LINE 內建瀏覽器' : /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : /Firefox/.test(ua) ? 'Firefox' : '瀏覽器';
  return os + '・' + br;
}
function notifyOwner_(text) {
  var props = PropertiesService.getScriptProperties(), token = props.getProperty('QUOTE_TOKEN'), owner = props.getProperty('QUOTE_OWNER');
  if (!token || !owner) return;
  UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { Authorization: 'Bearer ' + token }, payload: JSON.stringify({ to: owner, messages: [{ type: 'text', text: text }] }) });
}

/* 退修通知：保固系統按「LINE 通知客人」→ 傳給有綁定 LINE 的客人，說明這次維修的保固（含 CARE+）已終止 */
function refundNotice_(req) {
  var who = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: req.idToken || '' }) });
  if (who.getResponseCode() !== 200) return { ok: false, error: '登入已失效，請重新登入' };
  var staff = String((JSON.parse(who.getContentText()).users || [{}])[0].email || '').toLowerCase();
  if (ALLOWED_EMAILS.indexOf(staff) < 0 || staff === BOT_EMAIL) return { ok: false, error: '沒有權限' };
  req.id = String(req.id || '').replace(/[^\w\-]/g, '');
  var rf = req.id ? getDoc_('records/' + req.id) : null;
  if (!rf || rf.kind !== 'refund') return { ok: false, error: '找不到這筆退修紀錄' };
  var store = storeByBranch_(rf.branch); if (!store) return { ok: false, error: '分店不正確' };
  // 找客人綁定的 LINE（CARE+ 登錄時記下的）
  var res = fsFetch_(fsBase_() + ':runQuery', { method: 'post', payload: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: 'care_bindings' }], where: { fieldFilter: { field: { fieldPath: 'phone' }, op: 'EQUAL', value: { stringValue: rf.phone } } }, limit: 20 } }) });
  var ids = [];
  if (res.getResponseCode() === 200) JSON.parse(res.getContentText()).forEach(function (x) {
    if (!x.document) return; var b = fromFields_(x.document.fields);
    if (b.branch === rf.branch && b.lineUserId && ids.indexOf(b.lineUserId) < 0) ids.push(b.lineUserId);
  });
  if (!ids.length) return { ok: false, error: '這位客人沒有綁定 ' + rf.branch + ' 的 LINE，沒辦法傳。請當面或電話告知。' };
  var d = function (s) { return s ? String(s).slice(5, 10).replace('-', '/') : ''; };
  var money = Math.abs(Number(String(rf.price || '').replace(/[^\d.\-]/g, '')) || 0);
  var text = '【復原者' + rf.branch + '｜保固異動通知】\n\n' + (rf.name ? rf.name + ' 您好，\n' : '您好，\n') +
    '您' + (rf.origDate ? '於 ' + d(rf.origDate) + ' ' : '') + '在本店維修的「' + (rf.origItem || '維修項目') + '」，已於 ' + d(rf.repairDate) + ' 辦理退修' + (money ? '（退款 NT$ ' + money.toLocaleString() + '）' : '') + '。\n\n' +
    '該項維修的保固（含 Repair CARE+ 延長保固）自 ' + d(rf.repairDate) + ' 起終止，先前收到的保固訊息或截圖不再適用。\n其他維修項目的保固不受影響。\n\n如有疑問請直接在此聊天室詢問，謝謝您！';
  var token = prop_(store.tokenProp), sent = 0;
  ids.forEach(function (to) {
    var r = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token }, payload: JSON.stringify({ to: to, messages: [{ type: 'text', text: text }] }) });
    if (r.getResponseCode() === 200) sent++;
  });
  if (!sent) return { ok: false, error: 'LINE 傳送失敗（客人可能已封鎖，或本月訊息額度用完）' };
  patchDoc_('records/' + req.id, { notifiedAt: new Date().toISOString(), notifiedBy: staff });
  return { ok: true, sent: sent };
}

function staffAction_(req) {
  // 1. 驗證員工：用 Firebase 登入憑證向 Google 確認身分
  var who = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    payload: JSON.stringify({ idToken: req.idToken || '' }) });
  if (who.getResponseCode() !== 200) return { ok: false, error: '登入已失效，請重新登入' };
  var staff = String((JSON.parse(who.getContentText()).users || [{}])[0].email || '').toLowerCase();
  if (ALLOWED_EMAILS.indexOf(staff) < 0 || staff === BOT_EMAIL) return { ok: false, error: '沒有權限' };   // 只有員工名單上的帳號（Firebase 關不掉自行註冊）
  req.id = String(req.id || '').replace(/[^\w-]/g, '');   // 預約 ID 只留英數，避免拼出別的資料路徑
  if (!req.id) return { ok: false, error: '找不到這筆預約' };

  var b = getDoc_('bookings/' + req.id);
  if (!b) return { ok: false, error: '找不到這筆預約' };
  // 用客人「當初預約的那個 LINE 官方帳號」傳訊息（轉店後客人仍是原本那間的好友）
  var store = (b.store && STORES[b.store]) || storeByBranch_(b.branch);
  var token = prop_(store.tokenProp);
  var now = new Date().toISOString();
  var text, quick = null, upd = { updatedAt: now, updatedBy: staff };

  if (req.type === 'confirm') {
    var time = req.time || b.proposedTime || b.wish;
    var price = String(req.price || '').trim();
    var priceTxt = !price ? '' : /^\d+$/.test(price) ? 'NT$ ' + Number(price).toLocaleString() : price.replace(/(\d{4,})/g, function (n) { return Number(n).toLocaleString(); }) + ' 元';
    text = '✅ 您的預約已確認\n\n🕐 ' + time + '\n📍 復原者' + b.branch + '（' + STORE_ADDR[b.branch] + '）\n📱 ' + b.model + '｜' + b.issues +
           (priceTxt ? '\n💰 預估費用：' + priceTxt + '\n（實際費用以到店檢測結果為準）' : '') +
           '\n\n如需更改時間，請直接在此聊天室告訴我們，謝謝！';
    upd.status = 'confirmed'; upd.confirmedTime = time; if (price) upd.price = price;
  } else if (req.type === 'propose') {
    if (!req.time) return { ok: false, error: '請選擇新的時間' };
    text = '🔄 關於您的預約\n\n您希望的時間（' + b.wish + '）目前無法安排，' + (req.reason ? '原因：' + req.reason + '。' : '') +
           '\n\n建議改為：\n🕐 ' + req.time + '\n📍 復原者' + b.branch + '\n\n可以的話請按下方「接受新時間」；不方便也可以重新選時間 🙏';
    quick = { items: [
      { type: 'action', action: { type: 'message', label: '接受新時間', text: '接受改約 #' + req.id } },
      { type: 'action', action: { type: 'uri', label: '重新選時間', uri: 'https://liff.line.me/' + BOOKING_LIFF_ID + '?store=' + storeKey_(store) } }
    ] };
    upd.status = 'proposed'; upd.proposedTime = req.time;
  } else if (req.type === 'decline') {
    text = '🙏 很抱歉，您的預約（' + b.wish + '）目前無法安排。' + (req.reason ? '\n原因：' + req.reason : '') +
           '\n\n如有需要，歡迎直接在此聊天室與我們討論其他時間，謝謝您！';
    upd.status = 'declined'; upd.declineReason = req.reason || '';
  } else if (req.type === 'transfer') {
    // 客人改去另一間店修：改預約的分店；可選擇是否用 LINE 通知客人
    var to = req.to;
    if (!STORE_ADDR[to] || to === b.branch) return { ok: false, error: '要轉去的分店不正確' };
    upd.branch = to; upd.transferredFrom = b.branch; upd.transferredAt = now;
    if (req.notify) text = '📍 預約分店變更\n\n您的預約已改到：復原者' + to + '\n（' + STORE_ADDR[to] + '）\n🕐 ' + (b.confirmedTime || b.proposedTime || b.wish) +
      '\n📱 ' + b.model + '｜' + b.issues + '\n\n如有問題請直接在此聊天室告訴我們，謝謝！';
  } else if (req.type === 'reschedule') {
    // 電話預約改時間：直接改，不傳 LINE（客人沒有 LINE，是電話講好的）
    if (!req.time) return { ok: false, error: '請選擇新的時間' };
    upd.status = 'confirmed'; upd.confirmedTime = req.time;
  } else if (req.type === 'done' || req.type === 'noshow' || req.type === 'cancel') {
    upd.status = { done: 'done', noshow: 'noshow', cancel: 'cancelled' }[req.type];   // 不通知客人
  } else return { ok: false, error: '未知的操作' };

  if (text && !b.lineUserId) {
    // 電話預約沒有 LINE：確認／婉拒只改狀態；轉店照轉、不通知
    if (req.type === 'propose') return { ok: false, error: '電話預約請用「改時間」直接修改' };
    text = '';
  }
  if (text) {
    var msg = { type: 'text', text: text };
    if (quick) msg.quickReply = quick;
    var msgs = [msg];
    if (req.type === 'confirm') msgs = [msg, ADDON_TEXT_, ADDON_IMG_];   // 同一次推播多附圖不另計額度
    var res = UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', {
      method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token },
      payload: JSON.stringify({ to: b.lineUserId, messages: msgs }) });
    if (res.getResponseCode() !== 200) return { ok: false, error: 'LINE 傳送失敗（可能客人已封鎖或本月訊息額度用完）：' + res.getContentText() };
  }
  patchDoc_('bookings/' + req.id, upd);
  sheetStatus_(req.id, upd.status, upd.confirmedTime || upd.proposedTime || '');
  return { ok: true, status: upd.status || b.status, branch: upd.branch || b.branch };
}

/* 客人按「接受新時間」 */
function acceptProposal_(ev, store, token, userId, id) {
  var b = getDoc_('bookings/' + id);
  if (!b || b.lineUserId !== userId || b.status !== 'proposed') {
    reply_(ev.replyToken, token, '這筆改約已失效或已處理，如有問題請直接留言給我們 🙏'); return;
  }
  var msg = '✅ 預約已確認，謝謝您！\n\n🕐 ' + b.proposedTime + '\n📍 復原者' + b.branch + '（' + STORE_ADDR[b.branch] + '）';
  if (!reply_(ev.replyToken, token, [{ type: 'text', text: msg }, ADDON_TEXT_, ADDON_IMG_])) return;
  patchDoc_('bookings/' + id, { status: 'confirmed', confirmedTime: b.proposedTime, updatedAt: new Date().toISOString(), updatedBy: 'customer' });
  sheetStatus_(id, 'confirmed', b.proposedTime);
}

/* ───────── 📞 電話預約（客人打電話來約；老闆／店員新增，不會傳 LINE 給客人）─────────
 * 兩個入口，寫進同一個 bookings（source: 'phone'，沒有 lineUserId，直接是「已確認」）：
 *  1. 保固系統 → 預約分頁「📞 新增電話預約」→ POST ?action=phoneBooking（員工 idToken）
 *  2. 私訊復原者Ai機器人：「電話預約 德賢 王先生 0912345678 iPhone 15 換電池 11/28 15:00 備註:先報價」
 * 欄位跟 LIFF 預約表單一樣（姓名、電話、機型、問題、希望時間、備註），另可填預估金額。
 */
var PHONE_BK_HELP = '📞 電話預約格式（一行或分行都可以）：\n\n' +
  '電話預約 德賢 王先生 0912345678 iPhone 15 換電池 11/28 15:00 備註:先報價\n\n' +
  '・分店：楠梓／德賢（必填）\n・電話（必填）\n・日期：11/28、明天、週六…（必填）\n' +
  '・時間：15:00、3點、下午3點半（可不填）\n・機型＋問題（必填其一）\n・預估金額：$1800 或 1800元（可不填）\n・備註：寫在「備註」後面（可不填）\n\n' +
  '也可以照 LINE 預約表單的格式分行打：\n電話預約\n分店：德賢\n姓名：王先生\n電話：0912345678\n機型：iPhone 15\n問題：換電池\n時間：11/28 15:00';
var CN_NUM_ = { '一': 1, '二': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9, '十': 10, '十一': 11, '十二': 12 };

function normPhone_(s) {
  var d = String(s || '').replace(/\D/g, '').replace(/^886/, '0');
  if (/^9\d{8}$/.test(d)) d = '0' + d;
  return d;
}
function staffEmail_(idToken) {
  var who = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + FIREBASE_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: idToken || '' }) });
  if (who.getResponseCode() !== 200) return '';
  return String((JSON.parse(who.getContentText()).users || [{}])[0].email || '').toLowerCase();
}
// 注意客人：1 支電話只讀 1 筆
function watchOf_(phone) {
  if (!/^09\d{8}$/.test(phone)) return null;
  var w = getDoc_('watchlist/' + phone);
  return w && w.entries && w.entries.length ? w : null;
}
function watchText_(w) {
  if (!w) return '';
  var last = w.entries[w.entries.length - 1] || {};
  return '⚠️ 注意客人：這支電話有 ' + w.entries.length + ' 筆紀錄\n最近：' + [last.date, last.branch, last.type, last.note].filter(Boolean).join(' ');
}
function phoneWish_(ymd, time) {   // 跟 LIFF 一樣的寫法：2026/11/28（六）15:00
  var p = ymd.split('-').map(Number), wd = new Date(Date.UTC(p[0], p[1] - 1, p[2])).getUTCDay();
  return p[0] + '/' + p[1] + '/' + p[2] + '（' + WD_ZH[wd] + '）' + (time || '');
}

function createPhoneBooking_(f, by, via) {
  var store = storeByBranch_(f.branch);
  if (!store) throw new Error('分店不正確');
  var now = new Date().toISOString();
  var doc = { branch: f.branch, store: storeKey_(store), lineUserId: '', source: 'phone', via: via,
    name: f.name || '', phone: f.phone || '', model: f.model || '', issues: f.issues || '', wish: f.wish || '', note: f.note || '',
    status: 'confirmed', confirmedTime: f.wish || '', createdAt: now, createdBy: by, updatedAt: now, updatedBy: by };
  if (f.price) doc.price = f.price;
  var id = createDoc_('bookings', doc);
  var sid = PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID');
  if (sid) {
    try {
      SpreadsheetApp.openById(sid).getSheets()[0].appendRow([
        Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm'), f.branch,
        sheetText_(f.name), "'" + (f.phone || ''), sheetText_(f.model), sheetText_(f.issues), sheetText_(f.wish), ('📞電話預約 ' + (f.note || '')).trim(), STATUS_ZH.confirmed, id ]);
    } catch (err) { console.error('電話預約寫入試算表失敗：' + err); }
  }
  var w = null; try { w = watchOf_(f.phone); } catch (e) {}
  return { id: id, watch: w };
}

/* 入口 1：保固系統網頁 */
function phoneBookingWeb_(req) {
  var email = staffEmail_(req.idToken);
  if (!email) return { ok: false, error: '登入已失效，請重新登入' };
  if (ALLOWED_EMAILS.indexOf(email) < 0 || email === BOT_EMAIL) return { ok: false, error: '沒有權限' };
  var b = req.b || {}, f = {
    branch: String(b.branch || ''), name: String(b.name || '').trim().slice(0, 30), phone: normPhone_(b.phone),
    model: String(b.model || '').trim().slice(0, 60), issues: String(b.issues || '').trim().slice(0, 100),
    wish: String(b.wish || '').trim().slice(0, 60), note: String(b.note || '').trim().slice(0, 300),
    price: String(b.price || '').trim().replace(/[元$＄]|NT\$?/gi, '').trim().slice(0, 30) };
  if (!STORE_ADDR[f.branch]) return { ok: false, error: '請選擇分店' };
  if (!f.name) return { ok: false, error: '請填姓名' };
  if (!/^0\d{8,9}$/.test(f.phone)) return { ok: false, error: '電話格式不對（09 開頭 10 碼，或市話含區碼）' };
  if (!f.model && !f.issues) return { ok: false, error: '請填機型或問題' };
  if (!f.wish) return { ok: false, error: '請選日期' };
  var r = createPhoneBooking_(f, email, 'web');
  return { ok: true, id: r.id, watch: r.watch ? watchText_(r.watch) : '' };
}

/* ───────── 網頁預約（不在 LINE 裡打開預約表單，例如 FB 粉專 Muse AI 給的連結）─────────
 * 客人沒有 LINE 身分 → 寫進 bookings（source: 'web'、待確認），門市打電話確認；同時用復原者Ai通知老闆。
 * 公開入口：擋機器人（隱藏欄位 hp）、同一支電話 10 分鐘 1 次、全部 1 小時最多 30 筆。
 */
function webBooking_(b) {
  if (b.hp) return { ok: true };   // 機器人亂填隱藏欄位：假裝成功
  var store = STORES[b.store];
  if (!store || !storeKey_(store) || ['nanzi', 'dexian'].indexOf(b.store) < 0) return { ok: false, error: '請選擇門市' };
  var f = { name: String(b.name || '').trim().slice(0, 30), phone: normPhone_(b.phone), model: String(b.model || '').trim().slice(0, 60),
    issues: String(b.issues || '').trim().slice(0, 100), wish: String(b.wish || '').trim().slice(0, 60), note: String(b.note || '').trim().slice(0, 300),
    quote: String(b.quote || '').trim().slice(0, 60), src: String(b.src || 'web').replace(/[^\w-]/g, '').slice(0, 20) || 'web' };
  if (!f.name) return { ok: false, error: '請填寫姓名' };
  if (!/^09\d{8}$/.test(f.phone)) return { ok: false, error: '手機號碼格式應為 09 開頭 10 碼' };
  if (!f.model) return { ok: false, error: '請填寫手機品牌與型號' };
  if (!f.issues) return { ok: false, error: '請至少選一個問題' };
  if (!/^\d{4}\/\d{1,2}\/\d{1,2}/.test(f.wish)) return { ok: false, error: '請選擇希望的日期與時段' };
  var cache = CacheService.getScriptCache();
  if (cache.get('wb_' + f.phone)) return { ok: false, error: '這支電話剛剛已經送出預約了，門市會盡快打電話跟您確認 🙏' };
  var n = Number(cache.get('wb_count') || 0);
  if (n >= 30) {   // 一小時超過 30 筆多半是有人亂灌：擋下來，並通知老闆一次
    if (!cache.get('wb_full_told')) { cache.put('wb_full_told', '1', 3600); try { notifyOwner_('⚠️ 網頁預約 1 小時內超過 30 筆，可能有人在亂送，先暫停收單到下個小時。\n真的客人會看到「請直接打電話給門市」。'); } catch (e) {} }
    return { ok: false, error: '目前預約太多，請稍後再試，或直接打電話給門市' };
  }
  cache.put('wb_count', String(n + 1), 3600);
  cache.put('wb_' + f.phone, '1', 600);
  var price = f.quote.replace(/[（(].*$/, '').replace(/[^\d～~\-]/g, '').replace(/[~\-]/g, '～');
  var srcZh = f.src === 'fb' ? 'FB 粉專' : '網頁';
  var now = new Date().toISOString();
  var note = [f.note, f.quote ? '師傅報價：' + f.quote : ''].filter(Boolean).join('\n');
  var doc = { branch: store.branch, store: b.store, lineUserId: '', source: 'web', via: f.src,
    name: f.name, phone: f.phone, model: f.model, issues: f.issues, wish: f.wish, note: note,
    status: 'pending', createdAt: now };
  if (price) doc.price = price;
  var id = createDoc_('bookings', doc);
  var sid = PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID');
  if (sid) {
    try {
      SpreadsheetApp.openById(sid).getSheets()[0].appendRow([
        Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/MM/dd HH:mm'), store.branch,
        sheetText_(f.name), "'" + f.phone, sheetText_(f.model), sheetText_(f.issues), sheetText_(f.wish), ('🌐' + srcZh + '預約 ' + note.replace(/\n/g, '／')).trim(), '待確認', id ]);
    } catch (err) { console.error('網頁預約寫入試算表失敗：' + err); }
  }
  var w = null; try { w = watchOf_(f.phone); } catch (e) {}
  if (n < 8) try {   // 每小時前 8 筆才一筆一筆推 LINE（省小幫手訊息額度）；之後的照樣進「預約管理」
    notifyOwner_('🌐 新的' + srcZh + '預約（' + store.branch + '）\n\n👤 ' + f.name + '　📞 ' + f.phone + '\n📱 ' + f.model + '｜' + f.issues +
      '\n🕐 ' + f.wish + (note ? '\n📝 ' + note : '') + (w ? '\n\n' + watchText_(w) : '') +
      '\n\n客人沒有 LINE，請打電話確認後，到保固系統「預約管理」按「已電話確認」。' + (n === 7 ? '\n\n（這小時網頁預約比較多，之後的不再一筆筆通知，請直接看預約管理）' : ''));
  } catch (err) { console.error(err); }
  return { ok: true, id: id };
}

/* 入口 2：私訊復原者Ai機器人（只有老闆、已登記的店員） */
function parsePhoneBooking_(text) {
  var s = String(text || '').replace(/^\s*(📞\s*)?(電話)?預約\s*[:：]?/, '');
  var f = { branch: '', name: '', phone: '', model: '', issues: '', note: '', price: '' }, timeTxt = '';
  // 分行、有標籤的寫法（跟 LIFF 送出的格式一樣）
  var LABEL = { '分店': 'branch', '門市': 'branch', '姓名': 'name', '名字': 'name', '電話': 'phone', '手機': 'phone', '機型': 'model',
    '問題': 'issues', '項目': 'issues', '維修': 'issues', '時間': 'time', '希望時間': 'time', '日期': 'time', '預約時間': 'time',
    '備註': 'note', '金額': 'price', '預估': 'price', '預估金額': 'price', '報價': 'price' };
  var rest = [];
  s.split(/\n/).forEach(function (line) {
    var m = line.match(/^\s*(希望時間|預約時間|預估金額|分店|門市|姓名|名字|電話|手機|機型|問題|項目|維修|時間|日期|備註|金額|預估|報價)\s*[:：]\s*(.*)$/);
    if (!m) { rest.push(line); return; }
    var k = LABEL[m[1]], v = m[2].trim();
    if (k === 'time') timeTxt += ' ' + v; else if (k === 'note' && f.note) f.note += '；' + v; else f[k] = v;
  });
  s = rest.join(' ');
  // 備註：「備註」後面全部
  var m = s.match(/(?:備註|备注)\s*[:：]?\s*(.*)$/);
  if (m) { f.note = (f.note ? f.note + '；' : '') + m[1].trim(); s = s.slice(0, m.index); }
  // 分店
  var brTxt = f.branch + ' ' + s;
  f.branch = /德賢/.test(brTxt) ? '德賢店' : /楠梓/.test(brTxt) ? '楠梓店' : '';
  s = s.replace(/(楠梓|德賢)店?/g, ' ');
  // 電話（先抓手機，再抓市話）
  if (f.phone) f.phone = normPhone_(f.phone);
  else if ((m = s.match(/(?:\+?886[\s\-]?|0)9\d{2}[\s\-]?\d{3}[\s\-]?\d{3}/)) || (m = s.match(/(?:^|[^\d])(0\d{1,2}[\s\-]?\d{6,8})(?!\d)/))) {
    var hit = m[1] && m[0] !== m[1] ? m[1] : m[0];
    f.phone = normPhone_(hit); s = s.replace(hit, ' ');
  }
  // 預估金額：$1800、1800元、預估1800、報價 1500～2000
  if (f.price) f.price = f.price.replace(/[元$＄]|NT\$?/gi, '').trim();
  else if ((m = s.match(/(?:預估|報價|金額|價格)\s*[:：]?\s*\$?\s*(\d[\d,]*(?:\s*[～~\-]\s*\d[\d,]*)?)\s*元?/)) || (m = s.match(/[$＄]\s*(\d[\d,]*(?:\s*[～~\-]\s*\$?\d[\d,]*)?)/)) || (m = s.match(/(\d[\d,]*(?:\s*[～~\-]\s*\d[\d,]*)?)\s*元/))) {
    f.price = m[1].replace(/,/g, '').replace(/\s+/g, '').replace(/[~\-]/g, '～').replace(/\$/g, ''); s = s.replace(m[0], ' ');
  }
  // 日期
  var DATE_RES = [/(?:\d{4}\s*[\/年\-]\s*)?\d{1,2}\s*[\/月]\s*\d{1,2}\s*[日號号]?/, /大後天|後天|明天|明日|今天|今日/,
    /(?:下下|下個?|這個?|本)?(?:週|周|星期|禮拜)[一二三四五六日天]/, /(?:^|[^\d:：])\d{1,2}\s*[日號号]/];
  var dTxt = timeTxt;
  DATE_RES.forEach(function (re) { var x = s.match(re); if (x && !dTxt.match(re)) { dTxt += ' ' + x[0]; s = s.replace(x[0], ' '); } });
  var d = dTxt.trim() ? parseWantDate_(dTxt.replace(/\s+/g, '').replace(/^\d{4}[\/年\-]/, '')) : null;
  if (d && d.past) {   // 打 1/5 但現在是 11 月 → 明年
    var p = d.ymd.split('-').map(Number), now = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
    var ny = (p[0] + 1) + '-' + d.ymd.slice(5);
    if (Date.parse(now) - Date.parse(d.ymd) > 60 * 864e5) { d.ymd = ny; d.past = false; d.wd = new Date(Date.parse(ny)).getUTCDay(); d.sunday = d.wd === 0; }
  }
  // 時間：15:00、15:00-17:00、3點、下午3點半、晚上七點
  var tAll = timeTxt + ' ' + s, time = '', hour = null;
  if ((m = tAll.match(/(\d{1,2})\s*[:：]\s*(\d{2})(?:\s*[~～\-–到]\s*(\d{1,2})\s*[:：]\s*(\d{2}))?/))) {
    hour = +m[1]; time = pad2_(hour) + ':' + m[2] + (m[3] ? '–' + pad2_(+m[3]) + ':' + m[4] : '');
  } else if ((m = tAll.match(/(早上|上午|中午|下午|傍晚|晚上)?\s*(\d{1,2}|十[一二]?|[一二兩三四五六七八九])\s*[點点時]\s*(半|(\d{1,2})\s*分?)?/))) {
    hour = /^\d+$/.test(m[2]) ? +m[2] : CN_NUM_[m[2]];
    if ((/下午|傍晚|晚上/.test(m[1] || '') || (!m[1] && hour <= 9)) && hour < 12) hour += 12;
    time = pad2_(hour) + ':' + (m[3] === '半' ? '30' : m[4] ? pad2_(+m[4]) : '00');
  }
  if (m && time) s = s.replace(m[0], ' ');
  f.wish = d ? phoneWish_(d.ymd, time) : '';
  // 剩下的字：姓名、機型、問題
  var toks = s.replace(/[，,、。;；\t]+/g, ' ').trim().split(/\s+/).filter(String);
  var isIssue = function (t) { return ISSUE_RULES.some(function (r) { return r[2].test(t); }) || /換|修|檢測|轉移|救|貼|更新|升級|清潔/.test(t); };
  if (!f.name) {
    var ni = -1;
    toks.forEach(function (t, i) { if (ni < 0 && !/\d/.test(t) && /(先生|小姐|太太|女士|媽媽|爸爸|阿姨|伯伯|大哥|大姐|哥|姐|姊)$/.test(t)) ni = i; });
    if (ni < 0) toks.forEach(function (t, i) {
      if (ni < 0 && /^[一-鿿]{2,4}$/.test(t) && !isIssue(t) && !/^(蘋果|三星|小米|紅米|華碩|索尼|谷歌|摺疊|平板|手錶|中古|二手|手機)/.test(t)) ni = i;
    });
    if (ni >= 0) f.name = toks.splice(ni, 1)[0];
  }
  var r = toks.join(' ');
  if (!f.model && !f.issues) {
    var cut = -1;
    toks.forEach(function (t, i) { if (cut < 0 && isIssue(t)) cut = i; });
    if (cut < 0) { var mm = r.match(/[一-鿿]/); f.model = mm ? r.slice(0, mm.index).trim() : r; f.issues = mm ? r.slice(mm.index).trim() : ''; }
    else { f.model = toks.slice(0, cut).join(' '); f.issues = toks.slice(cut).join(' '); }
  } else if (!f.model) f.model = r;
  else if (!f.issues) f.issues = r;
  f.model = f.model.slice(0, 60); f.issues = f.issues.slice(0, 100); f.note = f.note.slice(0, 300); f.name = f.name.slice(0, 30);
  var miss = [];
  if (!f.branch) miss.push('分店');
  if (!/^0\d{8,9}$/.test(f.phone)) miss.push('電話');
  if (!d) miss.push('日期');
  else if (d.past) miss.push('日期（' + d.label + ' 已經過了）');
  if (!f.model && !f.issues) miss.push('機型／問題');
  return { f: f, miss: miss, sunday: d && d.sunday, hour: hour };
}
function pad2_(n) { return (n < 10 ? '0' : '') + n; }

function phoneBookingBot_(ev, token, by, text) {
  var body = text.replace(/^\s*(📞\s*)?(電話)?預約\s*[:：]?/, '').trim();
  if (!body) { reply_(ev.replyToken, token, PHONE_BK_HELP); return; }
  var p = parsePhoneBooking_(text), f = p.f;
  if (p.miss.length) {
    var msg = { type: 'text', text: '⚠️ 還沒新增，缺：' + p.miss.join('、') + '\n\n我看到的：\n' +
      ['分店：' + (f.branch || '？'), '姓名：' + (f.name || '？'), '電話：' + (f.phone || '？'), '機型：' + (f.model || '？'), '問題：' + (f.issues || '？'), '時間：' + (f.wish || '？')].join('\n') +
      '\n\n補上後整句再傳一次。打「電話預約」看格式。' };
    // 只缺分店 → 給兩個按鈕，按了直接重送
    if (p.miss.length === 1 && p.miss[0] === '分店' && text.length < 280) msg.quickReply = { items: ['楠梓', '德賢'].map(function (b) {
      return { type: 'action', action: { type: 'message', label: b + '店', text: '電話預約 ' + b + ' ' + body } }; }) };
    reply_(ev.replyToken, token, [msg]);
    return;
  }
  if (!f.name) f.name = '（電話客人）';
  var r;
  try { r = createPhoneBooking_(f, by, 'bot'); }
  catch (err) {
    console.error(err);
    reply_(ev.replyToken, token, '⚠️ 沒有存成功（' + (String(err.message).indexOf('429') >= 0 ? '資料庫今天額度用完' : '資料庫忙碌') + '），請稍後再傳一次。');
    return;
  }
  var warn = [];
  if (p.sunday) warn.push('⚠️ 這天是週日（公休），確定的話不用理會。');
  if (p.hour !== null && (p.hour < 11 || p.hour >= 21)) warn.push('⚠️ 時間在營業時間（11:00–21:00）外，確定的話不用理會。');
  if (r.watch) warn.push(watchText_(r.watch));
  var out = '✅ 已新增電話預約（' + f.branch + '）\n\n' +
    '👤 ' + f.name + '　' + f.phone + '\n📱 ' + (f.model || '—') + '｜' + (f.issues || '—') + '\n🕐 ' + f.wish +
    (f.price ? '\n💰 預估 ' + (/^\d+$/.test(f.price) ? 'NT$ ' + Number(f.price).toLocaleString() : f.price) : '') +
    (f.note ? '\n📝 ' + f.note : '') + '\n\n狀態：已確認（不會傳 LINE 給客人）' +
    (warn.length ? '\n\n' + warn.join('\n') : '') + '\n\n解析錯了？按「取消這筆」再重傳一次，或到保固系統修改。';
  reply_(ev.replyToken, token, [{ type: 'text', text: out, quickReply: { items: [
    { type: 'action', action: { type: 'message', label: '取消這筆', text: '取消電話預約 #' + r.id } },
    { type: 'action', action: { type: 'uri', label: '打開預約管理', uri: 'https://a0900038552-coder.github.io/-warranty/care/#booking' } }
  ] } }]);
}
function cancelPhoneBookingBot_(ev, token, by, id) {
  id = String(id || '').replace(/[^\w\-]/g, '');
  var b = id ? getDoc_('bookings/' + id) : null;
  if (!b || b.source !== 'phone') { reply_(ev.replyToken, token, '找不到這筆電話預約 🤔'); return; }
  if (b.status === 'cancelled') { reply_(ev.replyToken, token, '這筆已經取消過了 👍'); return; }
  patchDoc_('bookings/' + id, { status: 'cancelled', updatedAt: new Date().toISOString(), updatedBy: by });
  sheetStatus_(id, 'cancelled', '');
  reply_(ev.replyToken, token, '🗑 已取消：' + b.name + '　' + b.wish + '（' + b.branch + '）');
}

var STATUS_ZH = { pending: '待確認', confirmed: '已確認', proposed: '已提議改時間', declined: '已婉拒', done: '已完成', noshow: '未到', cancelled: '已取消（未通知）' };
function sheetStatus_(id, status, time) {
  var sid = PropertiesService.getScriptProperties().getProperty('BOOKING_SHEET_ID');
  if (!sid) return;
  try {
    var sh = SpreadsheetApp.openById(sid).getSheets()[0];
    var ids = sh.getRange(1, 10, sh.getLastRow(), 1).getValues();
    for (var i = ids.length - 1; i >= 1; i--) {
      if (String(ids[i][0]) === id) {
        sh.getRange(i + 1, 9).setValue((STATUS_ZH[status] || status) + (time && status !== 'done' && status !== 'noshow' && status !== 'cancelled' ? '：' + time : ''));
        return;
      }
    }
  } catch (err) { console.error('更新試算表狀態失敗：' + err); }
}

/* 封鎖時段（表單讀取用，不含個資） */
function blocksFor_(branch) {
  var res = fsFetch_(fsBase_() + ':runQuery', { method: 'post', payload: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: 'slot_blocks' }],
    where: { fieldFilter: { field: { fieldPath: 'branch' }, op: 'EQUAL', value: { stringValue: branch } } }, limit: 500 } }) });
  if (res.getResponseCode() !== 200) return [];
  return JSON.parse(res.getContentText()).filter(function (x) { return x.document; })
    .map(function (x) { var d = fromFields_(x.document.fields); return d.date + '|' + d.slot; });
}

/* 在編輯器選 setupBookingSheet 按「執行」一次：建立「復原者 LINE 預約紀錄」試算表 */
function setupBookingSheet() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty('BOOKING_SHEET_ID');
  if (id) { console.log('已存在：' + SpreadsheetApp.openById(id).getUrl()); return; }
  var ss = SpreadsheetApp.create('復原者 LINE 預約紀錄');
  var sh = ss.getSheets()[0];
  sh.setName('預約');
  sh.appendRow(['送出時間', '分店', '姓名', '電話', '機型', '問題', '希望時間', '備註', '狀態']);
  sh.setFrozenRows(1);
  sh.getRange(1, 1, 1, 9).setFontWeight('bold').setBackground('#16181d').setFontColor('#ffffff');
  sh.setColumnWidths(1, 9, 130);
  props.setProperty('BOOKING_SHEET_ID', ss.getId());
  console.log('預約試算表已建立：' + ss.getUrl());
}


/* ═════════ 報價小幫手（另一個 LINE 官方帳號，放在同行群組，安靜記錄報價，不在群組發言）═════════
 * 指令碼屬性：
 *   QUOTE_TOKEN  小幫手的 Channel access token（自己貼）
 *   QUOTE_KEY    webhook 網址暗號（執行 setupQuoteHelper 自動產生，防止別人偽造報價）
 *   QUOTE_OWNER  老闆的 LINE 使用者 ID（老闆私訊小幫手「我是老闆」自動設定）
 */
var WEBHOOK_EXEC = 'https://script.google.com/macros/s/AKfycbxBK7c2Oledgo-jT-kRnueuU8grZxVinuocyp2iLI8u-c5Q94fZSeiemH0UkeAqdjfTlw/exec';
function setupQuoteHelper() {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('QUOTE_KEY');
  if (!key) { key = Utilities.getUuid().replace(/-/g, '').slice(0, 20); props.setProperty('QUOTE_KEY', key); }
  console.log('報價小幫手 Webhook 網址：' + WEBHOOK_EXEC + '?store=quote&k=' + key);
}
// 店員加入暗號：獨立的 10 碼亂數（指令碼屬性 TEAM_CODE），不再用 webhook 暗號的末 4 碼
function teamCode_(props) {
  var c = props.getProperty('TEAM_CODE');
  if (!c) { c = Utilities.getUuid().replace(/-/g, '').slice(0, 10).toUpperCase(); props.setProperty('TEAM_CODE', c); }
  return c;
}
// 兩店 webhook 網址暗號：在編輯器執行一次 → 記錄裡會印出兩店要填到 LINE 後台的新網址。
// 先把兩店 LINE 後台的 Webhook 網址換成新網址，再到指令碼屬性新增 STORE_KEY＝印出來的暗號（順序不能反，不然會漏訊息）。
function setupStoreKey() {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('STORE_KEY') || props.getProperty('STORE_KEY_NEXT');
  if (!key) { key = Utilities.getUuid().replace(/-/g, '').slice(0, 20); props.setProperty('STORE_KEY_NEXT', key); }
  console.log('暗號：' + key + '\n楠梓店：' + WEBHOOK_EXEC + '?store=nanzi&k=' + key + '\n德賢店：' + WEBHOOK_EXEC + '?store=dexian&k=' + key);
  return key;
}
function handleQuoteWebhook_(p, body) {
  var props = PropertiesService.getScriptProperties();
  var key = props.getProperty('QUOTE_KEY');
  if (!key || p.k !== key) return;
  var token = props.getProperty('QUOTE_TOKEN');
  if (!token) return;
  (body.events || []).forEach(function (ev) { try { quoteEvent_(ev, token, props); } catch (err) { console.error(err); } });
}
// 報價群組開關：QUOTE_GROUPS = { groupId: { name, on } }。老闆還沒設定過時，新群組預設記錄；設定過一次後，新群組預設不記錄
function quoteGroups_(props) { try { return JSON.parse(props.getProperty('QUOTE_GROUPS') || '{}'); } catch (e) { return {}; } }
function quoteGroupSeen_(props, gid, name) {
  var gs = quoteGroups_(props);
  if (!gs[gid]) { gs[gid] = { name: name || '群組', on: props.getProperty('QUOTE_GROUP_DEFAULT') !== 'off' }; props.setProperty('QUOTE_GROUPS', JSON.stringify(gs)); }
  else if (name && gs[gid].name !== name) { gs[gid].name = name; props.setProperty('QUOTE_GROUPS', JSON.stringify(gs)); }
  return gs;
}
function quoteGroupCmd_(props, cmd) {
  var gs = quoteGroups_(props), ids = Object.keys(gs);
  var m = cmd.match(/^記價(開|關)(\d+)$/);
  if (m) {
    var g = ids[Number(m[2]) - 1];
    if (!g) return '找不到第 ' + m[2] + ' 個群組，請先傳「記價群組」看編號。';
    gs[g].on = m[1] === '開'; props.setProperty('QUOTE_GROUPS', JSON.stringify(gs)); props.setProperty('QUOTE_GROUP_DEFAULT', 'off');
  }
  if (!ids.length) return '還沒有看到任何群組 🤔\n群組裡有人說話之後，我就會認得那個群組，再傳一次「記價群組」。';
  return (m ? '✅ 已' + (m[1] === '開' ? '開啟' : '關閉') + '「' + gs[ids[Number(m[2]) - 1]].name + '」\n\n' : '') + '📋 報價記錄群組：\n' +
    ids.map(function (g, i) { return (i + 1) + '. ' + (gs[g].on ? '✅ 記錄' : '⛔ 不記錄') + '　' + gs[g].name; }).join('\n') +
    '\n\n開啟：傳「記價開 1」\n關閉：傳「記價關 2」\n（設定過之後，新加入的群組預設不記錄）\n※ 群組裡要有人說過話，這裡才會列出來';
}
function quoteEvent_(ev, token, props) {
  // 被邀請進群組／被移出群組：私訊通知老闆（不在群組裡說話，同行不會發現）
  if (ev.type === 'join' || ev.type === 'leave') {
    var s0 = ev.source || {};
    var gname = s0.groupId ? groupName_(s0.groupId, token) : '多人聊天室', gidJ = s0.groupId || s0.roomId || '';
    if (ev.type === 'join' && gidJ) quoteGroupSeen_(props, gidJ, gname);
    var onNow = ev.type === 'join' && gidJ ? quoteGroups_(props)[gidJ].on : false;
    notifyOwner_(ev.type === 'join'
      ? '✅ 復原者Ai機器人已加入「' + gname + '」\n' + (onNow ? '這個群組的報價會自動記錄。' : '這個群組目前「不記錄」報價。') + '（機器人不會在群組裡發言）\n要開關請私訊我「記價群組」。'
      : '👋 復原者Ai機器人已被移出「' + gname + '」');
    return;
  }
  if (ev.type !== 'message' || !ev.message || ev.message.type !== 'text') return;
  var src = ev.source || {}, uid = src.userId || '', text = String(ev.message.text || '').trim();
  var owner = props.getProperty('QUOTE_OWNER') || '';
  if (src.type === 'user') {
    if (text === '我是老闆') {
      if (!owner) { props.setProperty('QUOTE_OWNER', uid); reply_(ev.replyToken, token, '✅ 已設定您為老闆。\n之後您在群組報的價會記成「我的報價」，對象預設是群組名稱；同行報的價記成「同行報價」。\n\n要指定對象可以寫：13 pro 感應排線 3000（大昌）或 @大昌 13 pro 感應排線 3000\n\n也可以直接私訊我報價，我會回覆記錄結果。\n\n店員要加入：請店員私訊我「我是店員' + teamCode_(props) + '」（之後忘了可以私訊我「店員暗號」）'); }
      else if (owner === uid) reply_(ev.replyToken, token, '您已經是老闆囉 👍');
      return;
    }
    if (uid === owner && /^記價群組$|^記價(開|關)\s*\d+$/.test(text.replace(/\s+/g, ''))) { reply_(ev.replyToken, token, quoteGroupCmd_(props, text.replace(/\s+/g, ''))); return; }
    if (uid === owner && text.replace(/\s+/g, '') === '店員暗號') { reply_(ev.replyToken, token, '店員要加入：請店員私訊我「我是店員' + teamCode_(props) + '」\n（暗號只有老闆查得到，不要貼在群組裡）'); return; }
    var code = teamCode_(props);
    if (code && text.replace(/\s+/g, '') === '我是店員' + code) {
      var team = teamIds_(props); if (team.indexOf(uid) < 0) { team.push(uid); props.setProperty('QUOTE_TEAM', team.join(',')); }
      reply_(ev.replyToken, token, '✅ 已加入店員。之後您在群組回的價格也會記成「我們的報價」。'); return;
    }
    if (uid !== owner && teamIds_(props).indexOf(uid) < 0) return;   // 私訊只處理老闆和已登記的店員
    // 🙋 手動聊天：「手動 王小明」→ 機器人先不回這位客人；「自動 王小明」恢復（見 manualCmd_）
    var mcr = manualCmd_(uid, text) || menuCmd_(uid, text);
    if (mcr) { reply_(ev.replyToken, token, mcr); return; }
    // 💰 師傅報價存起來：「報價」看名單、「報價 2 1200」「報價 王小明 三星A55 原裝電池 1200」→ 客人打「預約」就跳填好的預約表單（見 staffQuoteCmd_）
    var sqr = staffQuoteCmd_(uid, text);
    if (sqr) { reply_(ev.replyToken, token, sqr); return; }
    // 📞 電話預約：「電話預約 德賢 王先生 0912… iPhone 15 換電池 11/28 15:00」
    var who0 = uid === owner ? 'LINE:老闆' : 'LINE:店員' + uid.slice(-4);
    if (/^\s*(📞\s*)?(電話)?預約/.test(text)) { phoneBookingBot_(ev, token, who0, text); return; }
    var cm = text.match(/^取消電話預約\s*#\s*([\w\-]+)/);
    if (cm) { cancelPhoneBookingBot_(ev, token, who0, cm[1]); return; }
  }
  var mine = !!uid && (uid === owner || teamIds_(props).indexOf(uid) >= 0);
  var gid0 = src.groupId || src.roomId || '';
  if (gid0) {   // 只記錄老闆開啟的群組（私訊「記價群組」設定）
    var gs = quoteGroups_(props);
    if (!gs[gid0]) gs = quoteGroupSeen_(props, gid0, src.groupId ? groupName_(src.groupId, token) : '多人聊天室');
    if (!gs[gid0].on) return;
  }
  // 群組裡客人／同行的問題：記下最近問的機型、維修項目，等我們只回「800」時拿來配對
  if (gid0 && !mine) rememberAsk_(gid0, text, memberName_(src, token), ev.message.id);
  // 私訊「記價 傻傻修 poco x5 pro 電池 1000」→ 開頭是店名 → 記成同行報價
  var body = src.type === 'user' ? text.replace(/^\s*(記價|記錄|登記)\s*/, '') : text, peerName = '';
  if (src.type === 'user') { peerName = peerPrefix_(body); if (peerName) body = body.slice(body.indexOf(peerName) + peerName.length).trim(); }
  var items = parseQuoteLines_(body);
  if (!mine) items = items.filter(function (q) { return !q.review; });   // 同行訊息：機型＋零件＋價格都有才記
  // 我們在群組只回價格（例：店員問「A71 電池 $?」→ 回「800 要訂」）→ 用前面的問題補上機型／項目
  if (mine && gid0 && (!items.length || items.every(function (q) { return q.review; }))) {
    var ctxItems = contextQuotes_(gid0, text, ev.message.quotedMessageId);
    if (ctxItems.length) items = ctxItems;
  }
  if (!items.length) {
    // 私訊沒有價格 → 當成查價：「13 pro 電池」「查 A54 螢幕」
    if (src.type === 'user') reply_(ev.replyToken, token, lookupQuotes_(text) ||
      '找不到這項的報價紀錄 🤔\n\n查價：直接打機型＋項目，例「13 pro 電池」\n記價：機型＋項目＋價格，例「13 pro 電池 1200」');
    return;
  }
  var gid = src.groupId || src.roomId || '';
  var group = src.groupId ? groupName_(src.groupId, token) : (src.roomId ? '多人聊天' : '私訊');
  var speaker = peerName || (mine ? '我' : memberName_(src, token));
  var now = new Date(ev.timestamp || Date.now());
  var docs = items.map(function (q, i) {
    return { ts: now.toISOString(), date: Utilities.formatDate(now, 'Asia/Taipei', 'yyyy-MM-dd'),
      who: mine && !peerName ? 'me' : 'peer', speaker: speaker, groupId: gid, group: group,
      model: q.model, modelKey: mkey_(q.model), part: partOf_(q.part) || q.part, price: q.price, raw: q.raw, review: q.review, msgId: ev.message.id + '_' + i,
      kind: q.kind, target: q.target || (mine && src.groupId ? shortTarget_(group) : ''), asker: q.asker || '' };
  });
  // 私訊記價：先回覆（感覺比較快），再一次存進資料庫；萬一存失敗再補傳一則通知
  if (src.type === 'user') reply_(ev.replyToken, token, '✅ 已記錄 ' + items.length + ' 筆：\n' + items.map(function (q) {
    return '・' + (peerName ? '［同行 ' + peerName + '］' : '') + (q.model || '（機型？）') + ' ' + (q.part || '（零件？）') + ' $' + q.price + (q.target ? '（給 ' + q.target + '）' : '') + (q.kind === 'commission' ? '［門號佣金］' : '');
  }).join('\n') + (items.some(function (q) { return q.review; }) ? '\n\n有標「？」的請到報價頁補上。' : ''));
  try { createDocs_('quotes', docs); }
  catch (err) {
    console.error(err);
    if (src.type === 'user' && uid) UrlFetchApp.fetch('https://api.line.me/v2/bot/message/push', { method: 'post', contentType: 'application/json', muteHttpExceptions: true,
      headers: { Authorization: 'Bearer ' + token }, payload: JSON.stringify({ to: uid, messages: [{ type: 'text', text: '⚠️ 剛剛的報價沒有存成功（' + (String(err.message).indexOf('429') >= 0 ? '資料庫今天額度用完' : '資料庫忙碌') + '），請稍後再傳一次。' }] }) });
  }
  if (mine && gid0) clearAsk_(gid0);
}

/* ═══ 同行官網價目表（每天自動更新，查價時一起顯示）═══
 * 在編輯器選 setupWebPrices 按「執行」一次：立刻抓一次＋設定每天早上 6 點自動更新
 */
var WEB_SOURCES = [
  { key: 'gs', name: '保衛站', url: 'https://www.guardstation.com.tw/pages/iphone-repair-price', dateRe: /價格更新日期[：:]\s*([\d\/]+)/ },
  { key: 'gsirp', name: '保衛站', url: 'https://www.guardstation.com.tw/pages/irp-repair-price', dateRe: /價格更新日期[：:]\s*([\d\/]+)/, layout: 'rows', prefix: '原廠' },
  // 傻傻修的價目是圖片：價格由 Claude 看圖登打在 SASA_DATA；每天只檢查圖片有沒有換，換了就在查價時提醒
  { key: 'sasa', name: '傻傻修', url: 'https://www.sasamobile.com.tw/price.html', layout: 'static', updated: '115/08/19',
    imgs: ['202608191408256517', '202608191408364993'] },
  // CER 手機急診室（台北）：各品牌一頁，每列一個機型、每欄一個維修項目
  { key: 'cer', name: 'CER(台北)', layout: 'grid', updated: '',
    urls: ['apple', 'samsung', 'google', 'sony', 'asus', 'oppo', 'mi', 'huawei_etc'].map(function (b) { return 'https://cerphone.com/index.php/quotation_' + b + '/'; }) },
  { key: 'qg', name: 'Q哥', url: 'https://docs.google.com/spreadsheets/d/1-7xeM1y80unFb8XBMJRci1K22XyK-sXYgPYT5H3DX9Q/htmlembed/sheet?headers=false&gid=0', dateRe: /更新日期\s*(?:<[^>]*>\s*)*([\d\/]+)/ }
];
// 機型｜螢幕｜電池（傻傻修 115/08/19 價目圖）
var SASA_DATA = {
  '螢幕': '17 Pro Max:12000|17:7900|17 Pro:9900|Air:9900|17e:6900|16 Pro Max:9900|16 Pro:8900|16:6500|16 Plus:6500|16e:5900|' +
        '15 Pro Max:8500|15 Pro:7900|15 Plus:5900|15:5500|14 Pro Max:7500|14 Pro:6500|14 Plus:4900|14:4500|' +
        '13 Pro Max:5900|13 Pro:5500|13:3900|13 mini:4800|12 Pro Max:4900|12 Pro:3900|12:3500|12 mini:3500|' +
        '11 Pro Max:3500|11 Pro:3500|11:2900|SE2:2000|SE3:2000|XS Max:2900|XS:2900|XR:2500|X:2500',
  '電池': '17 Pro Max:1990|17:1990|17 Pro:1990|Air:1990|17e:1890|16 Pro Max:1990|16 Pro:1990|16:1890|16 Plus:1890|16e:1790|' +
        '15 Pro Max:1690|15 Pro:1690|15 Plus:1690|15:1690|14 Pro Max:1490|14 Pro:1490|14 Plus:1490|14:1490|' +
        '13 Pro Max:1390|13 Pro:1390|13:1390|13 mini:1390|12 Pro Max:1290|12 Pro:1290|12:1290|12 mini:1290|' +
        '11 Pro Max:990|11 Pro:990|11:990|SE2:790|SE3:890|XS Max:890|XS:890|XR:890|X:890',
  '原廠螢幕': '17 Pro Max:16300|17 Pro:14600|Air:14600|17:14200|17e:12000|16 Pro Max:15900|16 Pro:14300|16 Plus:14300|16:12500|16e:12500|' +
        '15 Pro Max:15900|15 Pro:13900|15 Plus:13900|15:12300|14 Pro Max:15900|14 Pro:13900|14 Plus:13900|14:12300|' +
        '13 Pro Max:13790|13 Pro:12190|13:12190|13 mini:10000|12 Pro Max:13790|12 Pro:12190|12:12190|12 mini:10000|' +
        '11 Pro Max:12900|11 Pro:11190|11:7900',
  '原廠電池': '17 Pro Max:4150|17 Pro:4150|Air:4150|17:3350|17e:3350|16 Pro Max:4150|16 Pro:4150|16 Plus:3350|16:3350|16e:3350|' +
        '15 Pro Max:3350|15 Pro:3350|15 Plus:3350|15:3350|14 Pro Max:3350|14 Pro:3350|14 Plus:3350|14:3350|' +
        '13 Pro Max:2990|13 Pro:2990|13:2990|13 mini:2990|12 Pro Max:2990|12 Pro:2990|12:2990|12 mini:2990|11 Pro Max:2990|11 Pro:2990|11:2990'
};
function sasaRows_() {
  var out = [];
  Object.keys(SASA_DATA).forEach(function (item) {
    SASA_DATA[item].split('|').forEach(function (kv) { var p = kv.split(':'); out.push({ model: 'iPhone ' + p[0], item: item, price: Number(p[1]) }); });
  });
  return out;
}
function setupWebPrices() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'refreshWebPrices') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('refreshWebPrices').timeBased().atHour(6).everyDays(1).inTimezone('Asia/Taipei').create();
  refreshWebPrices();
}
function refreshWebPrices() {
  var props = PropertiesService.getScriptProperties();
  WEB_SOURCES.forEach(function (src) {
    try {
      var html = (src.urls || [src.url]).map(function (u) {
        var res = UrlFetchApp.fetch(u, { muteHttpExceptions: true, followRedirects: true });
        if (res.getResponseCode() !== 200) { console.error(src.name + ' HTTP ' + res.getResponseCode() + ' ' + u); return ''; }
        return res.getContentText('UTF-8');
      }).join('\n');
      if (!html) return;
      if (src.layout === 'static') {
        var same = src.imgs.every(function (id) { return html.indexOf(id) >= 0; });
        props.setProperty('WEB_STALE_' + src.key, same ? '' : '1');
        if (!same) console.error(src.name + '：價目圖已更換，請找 Claude 重新看圖登打');
      }
      var rows = src.layout === 'static' ? sasaRows_() : src.layout === 'rows' ? parseRowTable_(html, src.prefix || '') : src.layout === 'grid' ? parseGrid_(html) : parseWebPrices_(html);
      if (rows.length < 30) { console.error(src.name + ' 只讀到 ' + rows.length + ' 筆，網頁可能改版，這次不更新'); return; }
      var dm = src.dateRe && html.match(src.dateRe), updated = src.updated || (dm ? dm[1] : '');
      var hash = 'v2' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, JSON.stringify(rows) + updated, Utilities.Charset.UTF_8));
      var run = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
      if (props.getProperty('WEB_HASH_' + src.key) === hash) { props.setProperty('WEB_CHECK_' + src.key, run); console.log(src.name + '：價格沒變（' + rows.length + ' 筆）'); return; }
      var writes = rows.map(function (r) {
        var id = src.key + '_' + Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, r.model + '|' + r.item, Utilities.Charset.UTF_8)).slice(0, 16);
        return { update: { name: 'projects/' + FIREBASE_PROJECT_ID + '/databases/(default)/documents/web_prices/' + id,
          fields: toFields_({ src: src.key, site: src.name, model: r.model, modelKey: wkey_(r.model), item: r.item, part: webPart_(r.item), price: r.price, run: run, updated: updated }) } };
      });
      // 官網已經拿掉的項目，從資料庫刪掉
      var keep = {}; writes.forEach(function (w) { keep[w.update.name] = 1; });
      var old = fsFetch_(fsBase_() + ':runQuery', { method: 'post', payload: JSON.stringify({ structuredQuery: {
        from: [{ collectionId: 'web_prices' }], select: { fields: [{ fieldPath: 'src' }] },
        where: { fieldFilter: { field: { fieldPath: 'src' }, op: 'EQUAL', value: { stringValue: src.key } } }, limit: 5000 } }) });
      if (old.getResponseCode() === 200) JSON.parse(old.getContentText()).forEach(function (x) {
        if (x.document && !keep[x.document.name]) writes.push({ delete: x.document.name });
      });
      for (var i = 0; i < writes.length; i += 400) {
        var c = fsFetch_(fsBase_().replace(/\/documents$/, '/documents:commit'), { method: 'post', payload: JSON.stringify({ writes: writes.slice(i, i + 400) }) });
        if (c.getResponseCode() !== 200) throw new Error(c.getContentText().slice(0, 300));
      }
      props.setProperty('WEB_HASH_' + src.key, hash); props.setProperty('WEB_RUN_' + src.key, run); props.setProperty('WEB_CHECK_' + src.key, run);
      console.log(src.name + '：已更新 ' + rows.length + ' 筆（官網標示更新日 ' + updated + '）');
    } catch (e) { console.error(src.name + ' 更新失敗：' + e); }
  });
}
function wkey_(m) { return String(m || '').toLowerCase().replace(/iphone/g, '').replace(/\s+/g, ''); }
function webPart_(it) {
  var t = String(it), R = [[/電池/, '電池'], [/螢幕|白屏|綠屏|玻璃破裂|液晶/, '螢幕'], [/鏡頭|攝像頭/, '鏡頭'], [/聽筒|揚聲器|喇叭/, '喇叭/聽筒'], [/face ?id|臉部/i, 'Face ID'],
    [/主機板|主板|搬板|機板/, '主板'], [/無線充電/, '無線充電'], [/尾插|尾部充電|充電孔|充電/, '充電孔'], [/泡水/, '泡水'], [/開機|音量|home|靜音|相機控制/i, '按鍵'],
    [/wifi|藍芽|藍牙/i, 'WiFi/藍牙'], [/背蓋|背板|中框/, '背蓋'], [/震動|振動/, '震動器'], [/無線充電/, '無線充電'], [/sim/i, 'SIM']];
  for (var i = 0; i < R.length; i++) if (R[i][0].test(t)) return R[i][1];
  return t;
}
// 讀網頁裡所有表格：遇到「機型／維修項目」那一列當表頭（各欄是機型），之後每列＝維修項目＋各機型價格
function parseWebPrices_(html) {
  var out = [], ent = function (x) { return x.replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'"); };
  (html.match(/<table[\s\S]*?<\/table>/gi) || []).forEach(function (tb) {
    var head = null;
    (tb.match(/<tr[\s\S]*?<\/tr>/gi) || []).forEach(function (tr) {
      var cells = (tr.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map(function (c) {
        return ent(c.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '')).replace(/[ \t]+/g, ' ').trim();
      });
      if (cells.length && /^\d+$/.test(cells[0])) cells.shift();      // Google 試算表的列號
      if (!cells.length) return;
      // 表頭：第一格是「機型／維修項目」，或後面幾格大多是 iPhone 型號（對方表格偶爾把表頭打在別列）
      var mods = cells.slice(1).filter(function (c) { return /^iphone/i.test(c); }).length;
      if (/^(機型|維修項目)$/.test(cells[0]) || mods >= 2) { head = cells.slice(1).map(function (h) { return h.replace(/\s+/g, ' ').trim(); }); return; }
      if (!head || !cells[0]) return;
      for (var i = 1; i < cells.length && i <= head.length; i++) {
        var m = String(cells[i]).split('\n')[0].replace(/,/g, '').match(/^\s*\$?\s*(\d{2,6})/);
        if (m && head[i - 1]) out.push({ model: head[i - 1], item: cells[0].replace(/\s+/g, ' '), price: Number(m[1]) });
      }
    });
  });
  return out;
}
// 另一種表格：每列一個機型、每欄一個維修項目（保衛站原廠零件頁）
function parseRowTable_(html, prefix) {
  var out = [];
  (html.match(/<table[\s\S]*?<\/table>/gi) || []).forEach(function (tb) {
    var head = null;
    (tb.match(/<tr[\s\S]*?<\/tr>/gi) || []).forEach(function (tr) {
      var cells = (tr.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map(function (c) {
        return c.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();
      });
      if (!cells.length) return;
      if (/機型/.test(cells[0])) { head = cells; return; }
      if (!head || !/^iphone/i.test(cells[0])) return;
      for (var i = 1; i < cells.length && i < head.length; i++) {
        var m = cells[i].replace(/,/g, '').match(/^\s*\$?\s*(\d{2,6})/);
        if (m) out.push({ model: cells[0], item: (/原廠/.test(head[i]) ? '' : prefix) + head[i], price: Number(m[1]) });
      }
    });
  });
  return out;
}
// 通用格子表：第一列＝表頭（第一格是品牌，其餘是維修項目），之後每列＝機型＋各項價格
// 機型格可能寫「小米 9T／9T Pro」→ 拆成兩個機型；價格格可能寫「3500／2800」「京東方8000/三星11000」→ 取第一個數字
function parseGrid_(html) {
  var out = [], clean = function (c) { return c.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#8211;|&#8212;/g, '-').replace(/\s+/g, ' ').trim(); };
  (html.match(/<table[\s\S]*?<\/table>/gi) || []).forEach(function (tb) {
    var trs = tb.match(/<tr[\s\S]*?<\/tr>/gi) || [];
    if (trs.length < 2) return;
    var head = (trs[0].match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map(clean);
    if (head.length < 2) return;
    var first = head[0].split(/\s+/)[0];
    var brand = /^(機型|型號|品牌|項目)$/.test(first) ? '' : (/^[A-Za-z\u4e00-\u9fff]+$/.test(first) ? first : '');
    trs.slice(1).forEach(function (tr) {
      var cells = (tr.match(/<t[dh][^>]*>[\s\S]*?<\/t[dh]>/gi) || []).map(clean);
      if (cells.length < 2 || !cells[0]) return;
      var models = cells[0].replace(/[（(][^）)]*[）)]/g, ' ').split(/[／\/、,]/).map(function (x) { return x.trim(); }).filter(String);
      models.forEach(function (raw) {
        var withBrand = brand && raw.toLowerCase().indexOf(brand.toLowerCase()) < 0 && !/^iphone/i.test(raw) ? brand + ' ' + raw : raw;
        if (/^samsung$/i.test(brand) && /^(z\s*)?(flip|fold)/i.test(raw)) withBrand = raw;
        var name = ctxModel_(withBrand) || withBrand;
        // 別的品牌的表格，不能被猜成 iPhone（例：NOKIA X、Samsung J7）
        if (/^iPhone/.test(name) && brand && !/^(iphone|apple)$/i.test(brand)) name = withBrand.replace(/\s+/g, ' ').toUpperCase();
        for (var i = 1; i < cells.length && i < head.length; i++) {
          var m = cells[i].replace(/,/g, '').match(/(\d{3,6})/);
          if (m && Number(m[1]) >= 100) out.push({ model: name, item: head[i], price: Number(m[1]) });
        }
      });
    });
  });
  return out;
}
function webQuotes_(model, part) {
  if (!model) return [];
  var props = PropertiesService.getScriptProperties();
  var res = fsFetch_(fsBase_() + ':runQuery', { method: 'post', payload: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: 'web_prices' }], where: { fieldFilter: { field: { fieldPath: 'modelKey' }, op: 'EQUAL', value: { stringValue: wkey_(model) } } }, limit: 300 } }) });
  if (res.getResponseCode() === 429) QUOTA_HIT = true;
  if (res.getResponseCode() !== 200) return [];
  return JSON.parse(res.getContentText()).filter(function (x) { return x.document; }).map(function (x) { return fromFields_(x.document.fields); })
    .filter(function (r) { return r.run === props.getProperty('WEB_RUN_' + r.src) && (part ? r.part === part : (r.part === '螢幕' || r.part === '電池')); });
}

// 開頭第一段不是機型、不是品牌、也不是維修項目，後面接著機型 → 當成同行店名
function peerPrefix_(t) {
  var m = String(t).match(/^\s*([^\s\d@＠(（][^\s]{0,19})\s+(.+)$/);
  if (!m) return '';
  var name = m[1], rest = m[2];
  if (/^(三星|samsung|紅米|redmi|小米|apple|iphone|ip|蘋果|oppo|vivo|華碩|asus|sony|google|pixel|realme|poco|htc|nokia|摩托|moto|華為|huawei|榮耀|honor|查|查價)$/i.test(name)) return '';
  if (ctxModel_(name) || partOf_(name)) return '';
  var restModel = ctxModel_(rest);
  if (!restModel || mkey_(ctxModel_(t)) !== mkey_(restModel)) return '';
  return name;
}

/* ═══ 私訊查價 ═══ */
var QUOTA_HIT = false;   // 這次查詢是否碰到 Firebase 每日讀取額度用完（429）
function runQuery_(where, max) {
  var res = fsFetch_(fsBase_() + ':runQuery', { method: 'post', payload: JSON.stringify({ structuredQuery: {
    from: [{ collectionId: 'quotes' }], where: where, limit: max || 500 } }) });
  if (res.getResponseCode() === 429) QUOTA_HIT = true;
  if (res.getResponseCode() !== 200) { console.error(res.getContentText()); return []; }
  return JSON.parse(res.getContentText()).filter(function (x) { return x.document; }).map(function (x) { return fromFields_(x.document.fields); });
}
// 機型比對用：不分大小寫、空白、紅米/Redmi、4G/5G
function mkey_(m) { return String(m || '').toLowerCase().replace(/紅米/g, 'redmi').replace(/iphone/g, '').replace(/(^|\s)[45]g(?=\s|$)/g, ' ').replace(/\s+/g, ''); }
function lookupQuotes_(text) {
  var q = String(text).replace(/^\s*(幫我)?(查價|查詢|查一下|查)\s*/, '');
  var model = ctxModel_(q), part = partOf_(q);
  if (!model && !part) return '';
  var norm = mkey_;
  var rows;
  // 有機型就先用機型找（筆數少、省讀取額度）；只問零件沒講機型時才用零件找
  if (!model) rows = runQuery_({ fieldFilter: { field: { fieldPath: 'part' }, op: 'EQUAL', value: { stringValue: part } } }, 300);
  else {
    var vars = [model, model.toUpperCase(), model.replace(/^VIVO/, 'vivo').replace(/^REDMI/, 'Redmi').replace(/^PIXEL/, 'Pixel').replace(/^REALME/, 'realme').replace(/^SONY/, 'Sony')]
      .filter(function (v, i, a) { return a.indexOf(v) === i; });
    rows = runQuery_({ fieldFilter: { field: { fieldPath: 'model' }, op: 'IN', value: { arrayValue: { values: vars.map(function (v) { return { stringValue: v }; }) } } } });
    var seen = {}; rows.forEach(function (r) { seen[r.ts + r.price + r.part] = 1; });
    runQuery_({ fieldFilter: { field: { fieldPath: 'modelKey' }, op: 'EQUAL', value: { stringValue: mkey_(model) } } })
      .forEach(function (r) { if (!seen[r.ts + r.price + r.part]) rows.push(r); });
  }
  if (part && !rows.length) rows = [];
  // 自由輸入的零件名（例：感應排線）也一起找
  rows = rows.filter(function (r) { return (!model || norm(r.model) === norm(model)) && (!part || r.part === part || partOf_(r.part) === part); });
  var web = [];
  try { web = webQuotes_(model, part); } catch (e) { console.error(e); }
  if (!rows.length && !web.length) return QUOTA_HIT ? '⚠️ 資料庫今天的免費查詢次數用完了，暫時查不到價格。\n台灣時間下午 4 點後會自動恢復，請稍後再查。' : '';
  rows.sort(function (a, b) { return String(b.ts).localeCompare(String(a.ts)); });
  var now = Date.now(), day = 86400000;
  var age = function (r) {
    var d = Math.floor((now - Date.parse(r.ts)) / day), lim = r.kind === 'commission' ? [3, 14] : [7, 30];
    return (d <= lim[0] ? '🟢' : d <= lim[1] ? '🟡' : '🔴') + (d === 0 ? '今天' : d + '天前');
  };
  var md = function (r) { return String(r.date || '').slice(5).replace('-', '/'); };
  var money = function (n) { return '$' + Number(n).toLocaleString('en-US'); };
  var groups = {};
  rows.forEach(function (r) { var k = r.model + '｜' + r.part; (groups[k] = groups[k] || []).push(r); });
  var keys = Object.keys(groups).slice(0, 4);
  var out = keys.map(function (k) {
    var g = groups[k], mine = g.filter(function (r) { return r.who === 'me'; }), peer = g.filter(function (r) { return r.who !== 'me'; });
    var lines = ['🔎 ' + k.replace('｜', ' ') + '（共 ' + g.length + ' 筆）'];
    mine.slice(0, 3).forEach(function (r, i) {
      lines.push((i ? '　　' : '我報 ') + money(r.price) + '　' + md(r) + (r.target ? ' 給' + r.target : '') + '　' + age(r) +
        (/\[(.*?)\]/.test(r.raw || '') ? '　' + r.raw.match(/\[(.*?)\]/)[1] : ''));
    });
    peer.slice(0, 2).forEach(function (r, i) { lines.push((i ? '　　' : '同行 ') + money(r.price) + '　' + md(r) + ' ' + (r.speaker || '') + '　' + age(r)); });
    return lines.join('\n');
  });
  if (Object.keys(groups).length > keys.length) out.push('…還有 ' + (Object.keys(groups).length - keys.length) + ' 項，打得更精確一點可縮小範圍');
  if (web.length) {
    var bySite = {};
    web.sort(function (a, b) { return a.price - b.price; }).forEach(function (r) { (bySite[r.site] = bySite[r.site] || []).push(r); });
    var wl = ['🌐 官網價（' + (web[0].model || model) + (part ? ' ' + part : '') + '）'];
    Object.keys(bySite).forEach(function (site) {
      bySite[site].slice(0, part ? 4 : 3).forEach(function (r, i) {
        var stale = !i && PropertiesService.getScriptProperties().getProperty('WEB_STALE_' + r.src) ? '⚠️官網已換新價目，這是舊價' : '';
        wl.push((i ? '　　' : site + ' ') + money(r.price) + '　' + r.item + (i ? '' : (r.updated ? '（官網 ' + r.updated + ' 更新）' : '（' + String(r.run || '').slice(5).replace('-', '/') + ' 抓取）') + stale));
      });
    });
    out.push(wl.join('\n'));
  }
  return out.join('\n\n');
}

/* ═══ 一問一答配對（客人問、我們只回價格）═══ */
function teamIds_(props) { return (props.getProperty('QUOTE_TEAM') || '').split(',').filter(String); }
function shortTarget_(g) { return String(g || '').replace(/[\s\-－_]*(手機)?維修.*$/, '').trim() || g; }
var Q_PARTS_ = [['電池', /電池|便池|膨脹|耗電|蓄電|掉電/], ['螢幕', /螢幕|銀幕|屏幕|綠線|亮線|閃屏|線條|面板|液晶|總成|觸控|綠屏|黑屏|破屏|內屏|外屏/],
  ['充電孔', /充電孔|尾插|尾差|充電口|無法充電|不能充電|充不進|充不了/], ['背蓋', /背蓋|背面|後蓋|背板|背玻|後玻|玻璃/], ['鏡頭', /鏡頭|相機|拍照/],
  ['主板', /主板|主機板|不開機|無服務|基頻|sim/i], ['泡水', /泡水|進水|落水|受潮/], ['重刷', /重刷|刷機/], ['排線', /排線/],
  ['喇叭/聽筒', /喇叭|聽筒|麥克風|沒聲音|收音|話筒/], ['Face ID', /face ?id|面容/i], ['按鍵', /home ?鍵|開關鍵|按鍵|音量鍵|電源鍵|側鍵/],
  ['中框', /中框|外框/], ['WiFi/藍牙', /wifi|藍芽|藍牙/i]];
function partOf_(t) { for (var i = 0; i < Q_PARTS_.length; i++) if (Q_PARTS_[i][1].test(t)) return Q_PARTS_[i][0]; return ''; }
function ctxModel_(t) {
  var s = ' ' + String(t).replace(/@\S+/g, ' ').replace(/([\u4e00-\u9fff])([a-z0-9])/gi, '$1 $2').replace(/([a-z0-9])([\u4e00-\u9fff])/gi, '$1 $2')
    .replace(/[，,。？?！!：:$＄()（）]/g, ' ') + ' ';
  var m = s.match(/(?:^|\s)((oppo|vivo|redmi|紅米|小米|poco|pixel|sony|xperia|zenfone|asus|realme|nokia|htc|reno|moto|huawei|honor|nothing)\s*(?:reno\s*|note\s*)?[a-z]*\s*\d+[a-z]*(?:\s*(?:pro\+?|plus|ultra|lite|neo|z))?)(?=\s|$)/i);
  if (m) { var n = m[1].replace(/\s+/g, ' ').trim(); if (/^reno/i.test(n)) n = 'OPPO ' + n; return n.toUpperCase(); }
  var mm = modelOf_(s);
  return mm && !/^iPhone 10\b/.test(mm.name) ? mm.name : '';
}
function rememberAsk_(gid, text, who, msgId) {
  var c = CacheService.getScriptCache(), k = 'qa_' + gid, o = JSON.parse(c.get(k) || '{}'), now = Date.now();
  var md = ctxModel_(text), pt = partOf_(text);
  if (md || pt) {
    if (md) { o.model = md; o.mt = now; if (!pt) { o.part = ''; } }
    if (pt) { o.part = pt; o.pt = now; }
    o.asker = who; c.put(k, JSON.stringify(o), 7200);
  }
  // 每則問題另外記一份（6 小時），我們用「回覆」引用這則時，直接用它配對（同時問兩題也不會配錯）
  if (msgId) {
    var fresh = function (t) { return t && now - t < 7200000; };
    c.put('qm_' + msgId, JSON.stringify({ model: md || (fresh(o.mt) ? o.model : ''), part: pt || (md ? '' : (fresh(o.pt) ? o.part : '')), asker: who }), 21600);
  }
}
function clearAsk_(gid) { CacheService.getScriptCache().remove('qa_' + gid); }
function ctxPrices_(t) {
  t = String(t);
  if (/[a-z]\d+\s*20[12]\d|20[12]\d\s*(版|年)/i.test(t)) t = t.replace(/20[12]\d/g, ' ');
  var c = t.replace(/\d+\.\d+/g, ' ').replace(/\d{1,2}[.:]\d\d/g, ' ').replace(/\d+\s*(%|分|點|天|工作天|號|日|月|年|g|小時|h|台|支|個|折)/gi, ' ').replace(/09\d{8}/g, ' ');
  var re = /(\d{3,5})(?:\s*[-~～到]\s*(\d{3,5}))?/g, m, out = [];
  while ((m = re.exec(c))) { var a = +m[1], b = m[2] ? +m[2] : 0; if (a >= 200 && a <= 80000 && (!b || b > a)) out.push({ lo: a, txt: b ? a + '-' + b : String(a) }); }
  return out;
}
function contextQuotes_(gid, text, quotedId) {
  if (/已收|收到|轉帳|匯款|發票|收款|付款|帳號|總共|合計|找你/.test(text)) return [];
  var cache = CacheService.getScriptCache(), o = JSON.parse(cache.get('qa_' + gid) || '{}'), now = Date.now(), out = [];
  var cm = o.mt && now - o.mt < 7200000 ? o.model : '', cp = o.pt && now - o.pt < 7200000 ? o.part : '';
  var q = quotedId ? JSON.parse(cache.get('qm_' + quotedId) || 'null') : null;
  if (q) { var sameModel = !q.model || q.model === cm; cm = q.model || cm; cp = q.part || (sameModel ? cp : ''); o = { asker: q.asker }; }   // 有引用 → 以被回覆的那則為準
  String(text).split(/\n+/).forEach(function (line) {
    // 「電池1300 螢幕 原裝9400副廠5500」→ 一段一項
    var segs = line.split(/(?=原裝|原廠|副廠|拆機|原\s*\d|副\s*\d)|(?=電池|螢幕|尾插|充電孔|背蓋|背板|鏡頭|主板|聽筒|喇叭|排線)/).filter(function (x) { return ctxPrices_(x).length; });
    if (!segs.length) return;
    var lastPart = '';
    segs.forEach(function (seg) {
      var ps = ctxPrices_(seg); if (!ps.length) return;
      var part = partOf_(seg) || lastPart || partOf_(line) || cp, model = ctxModel_(seg) || ctxModel_(line) || cm;
      lastPart = part;
      if (!model && !part) return;
      var tags = [];
      if (/現貨|有貨|有料/.test(line)) tags.push('現貨');
      if (/要訂|訂貨|客訂|需要訂|調貨|到貨|沒貨/.test(line)) tags.push('需訂貨');
      if (/副廠|副\s*\d/.test(seg)) tags.push('副廠');
      if (/原廠|原裝|原\s*\d/.test(seg)) tags.push('原廠');
      out.push({ raw: (tags.length ? '[' + tags.join('、') + '] ' : '') + line.trim().slice(0, 70) + (ps[0].txt !== String(ps[0].lo) ? ' (' + ps[0].txt + ')' : ''),
        model: model, part: part, price: ps[0].lo, target: '', kind: /佣金|攜碼|門號|續約|新辦|專案|月租/.test(line) ? 'commission' : 'repair',
        review: !model || !part, asker: o.asker || '' });
    });
  });
  return out;
}
function lineGet_(url, token) {
  var r = UrlFetchApp.fetch(url, { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  return r.getResponseCode() === 200 ? JSON.parse(r.getContentText()) : null;
}
function groupName_(gid, token) {
  var c = CacheService.getScriptCache(), k = 'g_' + gid, v = c.get(k);
  if (v) return v;
  var j = lineGet_('https://api.line.me/v2/bot/group/' + gid + '/summary', token);
  v = (j && j.groupName) || '群組'; c.put(k, v, 21600); return v;
}
function memberName_(src, token) {
  if (!src.userId) return '同行';
  var c = CacheService.getScriptCache(), k = 'm_' + (src.groupId || src.roomId) + '_' + src.userId, v = c.get(k);
  if (v) return v;
  var url = src.groupId ? 'https://api.line.me/v2/bot/group/' + src.groupId + '/member/' + src.userId
          : src.roomId ? 'https://api.line.me/v2/bot/room/' + src.roomId + '/member/' + src.userId : '';
  var j = url ? lineGet_(url, token) : null;
  v = (j && j.displayName) || '同行'; c.put(k, v, 21600); return v;
}

/* ═══ 報價解析（GAS 與報價頁共用；改這段請兩邊一起更新）═══
 * 一則訊息可多行，每行一項：「13 pro 感應排線 3000 元」「i14PM 電池 1200」「S23U 液晶 $5,800」
 */
function parseQuoteLines_(text) {
  var out = [];
  String(text || '').split(/\n+/).forEach(function (line) {
    var raw = line.trim();
    if (!raw || raw.length > 60) return;
    if (/[?？]|多少|幾錢|嗎|有沒有|請問|報價一下|收不收/.test(raw)) return;          // 問句不是報價
    if (/總金額|總價|總額|總計|總共|合計|小計|共計|一共|加總|全部共|全部加起來|total/i.test(raw)) return;   // 總金額不是單項報價，不記
    // 報價對象：「@大昌」、結尾「（大昌）」、開頭「大昌：」；沒寫就用群組名稱
    var target = '', body = raw, tm;
    if ((tm = body.match(/[@＠]\s*([^\s\d@＠][^\s@＠]{0,11})/))) { target = tm[1]; body = body.replace(tm[0], ' '); }
    if (!target && (tm = body.match(/[（(]\s*([^（）()\d][^（）()]{0,11})\s*[）)]\s*$/))) { target = tm[1].trim(); body = body.slice(0, tm.index); }
    if (!target && (tm = body.match(/^\s*([^\d\s:：@＠]{1,8})\s*[:：]\s*/))) { target = tm[1]; body = body.slice(tm[0].length); }
    body = body.trim();
    var m = body.match(/(?:NT\$?|\$)?\s*(\d{1,3}(?:,\d{3})+|\d{2,6})\s*(?:元|塊|圓|\$|nt)?\s*(?:\/?\s*(?:個|顆|片|支|組))?\s*$/i);
    if (!m) return;
    var price = Number(m[1].replace(/,/g, ''));
    if (!(price >= 50 && price <= 200000)) return;
    var rest = body.slice(0, m.index).replace(/[:：=＝\-－~～]+\s*$/, '').trim();
    if (!rest) return;
    var mm = modelOf_(rest);
    var part = (mm ? rest.replace(mm.raw, ' ') : rest).replace(/^[\s,，、\/]+|[\s,，、\/]+$/g, '').replace(/\s+/g, ' ');
    if (!part && !mm) return;
    var kind = /佣金|攜碼|門號|續約|新辦|專案|月租|吃到飽/.test(raw) ? 'commission' : 'repair';
    out.push({ raw: raw, model: mm ? mm.name : '', part: part, price: price, target: target, kind: kind, review: !mm || !part });
  });
  return out;
}

function modelOf_(s) {
  var t = String(s), m;
  // iPhone：13 pro、i14pm、iPhone 15 Pro Max、SE3、XR、XS Max、8P
  // iPad／Apple Watch／AirPods：iPad 5、iPad Air 4、iPad mini 6、iPad Pro 11、AW S7、Apple Watch Ultra 2、AirPods Pro 2
  if ((m = t.match(/(?:^|\s)(ipad\s*(pro|air|mini)?\s*(\d{1,2}(?:\.\d)?)?\s*(?:代|th|吋)?)(?=\s|$|[^\da-z])/i))) {
    var v = (m[2] || '').toLowerCase(), vm = { pro: ' Pro', air: ' Air', mini: ' mini' };
    return { raw: m[1], name: 'iPad' + (vm[v] || '') + (m[3] ? ' ' + m[3] : '') };
  }
  if ((m = t.match(/(?:^|\s)((?:apple\s*watch|aw)\s*(?:series\s*|s)?(\d{1,2}|se\s*\d?|ultra\s*\d?))(?=\s|$|[^\da-z])/i))) {
    var w = m[2].replace(/\s+/g, ''); return { raw: m[1], name: 'Apple Watch ' + (/^\d/.test(w) ? 'S' + w : w.toUpperCase().replace('ULTRA', 'Ultra ').trim()) };
  }
  if ((m = t.match(/(?:^|\s)(airpods?\s*(pro|max)?\s*(\d)?)(?=\s|$|[^\da-z])/i)))
    return { raw: m[1], name: 'AirPods' + (m[2] ? ' ' + m[2][0].toUpperCase() + m[2].slice(1).toLowerCase() : '') + (m[3] ? ' ' + m[3] : '') };
  // 其他品牌先判斷（避免「紅米 note 10」被當成 iPhone）
  if ((m = t.match(/(?:^|\s)((oppo|vivo|redmi|紅米|小米|poco|mi|pixel|sony|xperia|zf|zenfone|asus|realme|nokia|htc)\s*[a-z]*\s*\d+[a-z]*(?:\s*(?:pro|plus|ultra|lite|5g))?)(?=\s|$)/i)))
    return { raw: m[1], name: m[1].replace(/\s+/g, ' ').toUpperCase() };
  if ((m = t.match(/(?:^|\s)((?:iphone\s*|ip\s*|i)?(1[1-9]|[6-9])\s*(pro\s*max|promax|pm|pro|plus|mini|max|p|e)?(?=\s|$|[^\da-z]))/i))) {
    var suf = (m[3] || '').toLowerCase().replace(/\s+/g, '');
    var map = { promax: 'Pro Max', pm: 'Pro Max', pro: 'Pro', plus: 'Plus', p: 'Plus', mini: 'mini', max: 'Max', e: 'e' };
    if (!(Number(m[2]) <= 9 && suf === 'pro'))
      return { raw: m[1], name: 'iPhone ' + m[2] + (suf ? ' ' + map[suf] : '') };
  }
  if ((m = t.match(/(?:^|\s)((?:iphone\s*)?(xs\s*max|xsmax|xr|xs|x|se\s*[23]|se))(?=\s|$|[^\da-z])/i)))
    return { raw: m[1], name: 'iPhone ' + m[2].toUpperCase().replace(/\s+/g, ' ').replace('XSMAX', 'XS Max').replace('XS MAX', 'XS Max') };
  // 其他品牌：OPPO A77、Redmi Note 12、ZF12U、Pixel 7
  if ((m = t.match(/(?:^|\s)((oppo|vivo|redmi|紅米|小米|poco|mi|pixel|sony|xperia|zf|zenfone|asus|realme|nokia|htc)\s*[a-z]*\s*\d+[a-z]*(?:\s*(?:pro|plus|ultra|lite|5g))?)(?=\s|$)/i)))
    return { raw: m[1], name: m[1].replace(/\s+/g, ' ').toUpperCase() };
  // Samsung：S23U、S24 Ultra、A52s、Note20、Z Flip5
  if ((m = t.match(/(?:^|\s)((?:samsung\s*|三星\s*)?(s|a|m|note\s*)(\d{1,2})\s*(ultra|u|plus|\+|fe|s|5g)?)(?=\s|$|[^\da-z])/i))) {
    var sx = (m[4] || '').toLowerCase(), smap = { ultra: ' Ultra', u: ' Ultra', plus: '+', '+': '+', fe: ' FE', s: 's', '5g': ' 5G' };
    return { raw: m[1], name: 'Samsung ' + m[2].replace(/\s+/g, '').replace(/^note$/i, 'Note').toUpperCase().replace('NOTE', 'Note') + m[3] + (smap[sx] || '') };
  }
  if ((m = t.match(/(?:^|\s)((?:z\s*)?(flip|fold)\s*(\d))(?=\s|$)/i)))
    return { raw: m[1], name: 'Samsung Z ' + m[2][0].toUpperCase() + m[2].slice(1).toLowerCase() + m[3] };
  return null;
}

/* ───────── 每週自動備份：把 Firestore 全部資料存到 Google 雲端硬碟 ─────────
 * 第一次：在編輯器上方選 setupBackup → 執行（會跳出 Google 授權，允許存取雲端硬碟）。
 * 之後每週日（公休）凌晨 3 點自動備份到雲端硬碟「復原者系統備份」資料夾，保留 1 年。
 * 失敗會用小幫手 LINE 通知老闆。需要時也可以手動執行 backupFirestore 立刻備份一次。
 *   （免費方案每天只有 5 萬次讀取，全部備份一次要讀每一筆資料，所以排在公休的週日；改成每週後要重新執行一次 setupBackup）
 * 檔案是 .json.gz（原始格式，可以完整還原）。還原請交給 Claude 處理（restoreBackup_）。
 */
var BACKUP_FOLDER = '復原者系統備份';
function setupBackup() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'backupFirestore') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('backupFirestore').timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(3).inTimezone('Asia/Taipei').create();
  var r = backupFirestore();
  notifyOwner_('🗄️ 每週自動備份已開啟（每週日凌晨 3 點）\n第一份備份完成：' + r.docs + ' 筆資料、' + r.cols + ' 個資料表\n存在 Google 雲端硬碟「' + BACKUP_FOLDER + '」資料夾。');
  return r;
}
function backupFolder_() {
  var it = DriveApp.getFoldersByName(BACKUP_FOLDER);
  return it.hasNext() ? it.next() : DriveApp.createFolder(BACKUP_FOLDER);
}
// 系統用到的全部資料表（若 Google 不允許自動列出，就用這份清單）
var BACKUP_COLLECTIONS = ['records', 'bookings', 'care_bindings', 'line_users', 'slot_blocks', 'ledger', 'ledger_meta', 'ledger_cash', 'ledger_bak', 'ledger_bak_rows',
  'quotes', 'web_prices', 'used_stock', 'settings', 'credit', 'todos', 'transfers', 'reservations', 'watchlist', 'accessories'];
function listCollections_() {
  try { var got = listCollectionsApi_(); BACKUP_COLLECTIONS.forEach(function (c) { if (got.indexOf(c) < 0) got.push(c); }); return got; }
  catch (e) { return BACKUP_COLLECTIONS.slice(); }
}
function listCollectionsApi_() {
  var ids = [], token = '';
  do {
    var res = fsFetch_(fsBase_() + ':listCollectionIds', { method: 'post', payload: JSON.stringify({ pageSize: 100, pageToken: token }) });
    if (res.getResponseCode() !== 200) throw new Error('讀取資料表清單失敗：' + res.getContentText().slice(0, 200));
    var j = JSON.parse(res.getContentText());
    ids = ids.concat(j.collectionIds || []); token = j.nextPageToken || '';
  } while (token);
  return ids;
}
function backupFirestore() {
  try {
    var out = { project: FIREBASE_PROJECT_ID, at: new Date().toISOString(), collections: {} }, total = 0;
    var cols = listCollections_();
    cols.forEach(function (c) {
      var docs = [], token = '';
      do {
        var url = fsBase_() + '/' + encodeURIComponent(c) + '?pageSize=300' + (token ? '&pageToken=' + encodeURIComponent(token) : '');
        var res = fsFetch_(url);
        if (res.getResponseCode() !== 200) throw new Error(c + ' 讀取失敗：' + res.getContentText().slice(0, 200));
        var j = JSON.parse(res.getContentText());
        (j.documents || []).forEach(function (d) { docs.push({ name: d.name, fields: d.fields || {} }); });
        token = j.nextPageToken || '';
      } while (token);
      out.collections[c] = docs; total += docs.length;
    });
    var day = Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy-MM-dd');
    var blob = Utilities.gzip(Utilities.newBlob(JSON.stringify(out), 'application/json', 'backup-' + day + '.json'), 'backup-' + day + '.json.gz');
    var folder = backupFolder_();
    var same = folder.getFilesByName(blob.getName()); while (same.hasNext()) same.next().setTrashed(true);
    folder.createFile(blob);
    pruneBackups_(folder);
    PropertiesService.getScriptProperties().setProperty('BACKUP_LAST', day + ' ' + total);
    return { docs: total, cols: cols.length, file: blob.getName() };
  } catch (err) {
    notifyOwner_('⚠️ 系統每週備份失敗\n' + String(err && err.message || err).slice(0, 300) + '\n請告訴 Claude 處理。');
    throw err;
  }
}
function pruneBackups_(folder) {
  var now = Date.now(), files = folder.getFiles();
  while (files.hasNext()) {
    var f = files.next(), m = f.getName().match(/^backup-(\d{4})-(\d{2})-(\d{2})\.json\.gz$/);
    if (!m) continue;
    var age = (now - new Date(m[1] + '-' + m[2] + '-' + m[3] + 'T00:00:00+08:00').getTime()) / 864e5;
    var keep = age <= 370;   // 保留 1 年
    if (!keep) f.setTrashed(true);
  }
}
/* 還原（只在需要時由 Claude 執行）：fileName 例 'backup-2026-11-16.json.gz'；
 * onlyCollections 例 ['ledger']，不填＝全部。只會「寫回／覆蓋」備份裡有的文件，不會刪除備份後新增的資料。 */
function restoreBackup_(fileName, onlyCollections) {
  var it = backupFolder_().getFilesByName(fileName);
  if (!it.hasNext()) throw new Error('找不到備份檔：' + fileName);
  var data = JSON.parse(Utilities.ungzip(it.next().getBlob().setContentType('application/x-gzip')).getDataAsString());
  var n = 0;
  Object.keys(data.collections).forEach(function (c) {
    if (onlyCollections && onlyCollections.indexOf(c) < 0) return;
    data.collections[c].forEach(function (d) {
      var res = fsFetch_('https://firestore.googleapis.com/v1/' + d.name, { method: 'patch', payload: JSON.stringify({ fields: d.fields }) });
      if (res.getResponseCode() !== 200) throw new Error('還原失敗：' + d.name + ' ' + res.getContentText().slice(0, 200));
      n++;
    });
  });
  return n;
}

/* ───────── 員工系統（另一個 Firebase 專案 warranty-system-4d18d）：每日 LINE 彙整＋員工反映即時通知 ─────────
 * 讀資料用 Apps Script 擁有者（老闆的 Google 帳號）的權限（ScriptApp.getOAuthToken），不用另開機器人帳號、不存密碼。
 * appsscript.json 的 oauthScopes 要有 https://www.googleapis.com/auth/datastore。
 * 執行一次 setupStaffDigest 建立觸發器：每天 12:00、22:30（台灣時間）傳給老闆（復原者Ai，QUOTE_OWNER）。
 * 指令碼屬性 HR_EMAIL（例如 hr@gmfix.com.tw）有設定時，員工反映的信件會另外寄一份副本到這個信箱。 */
var STAFF_PROJECT_ID = 'warranty-system-4d18d';
var STAFF_API_KEY = 'AIzaSyDyg9BqlmlgHQRlxtgk0Bm0_kpmfmNRcWs';   // 網頁公開用的 key（staff-system.html 也有），不是機密
var STAFF_URL = 'https://a0900038552-coder.github.io/-warranty/staff-system.html';

function staffFs_(path, opt) {
  opt = opt || {};
  opt.muteHttpExceptions = true;
  opt.headers = { Authorization: 'Bearer ' + ScriptApp.getOAuthToken() };
  if (opt.payload) opt.contentType = 'application/json';
  return UrlFetchApp.fetch('https://firestore.googleapis.com/v1/projects/' + STAFF_PROJECT_ID + '/databases/(default)/documents' + path, opt);
}
function staffVal_(v) {
  if ('timestampValue' in v) return new Date(v.timestampValue);
  if ('mapValue' in v) return staffFields_(v.mapValue.fields);
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(staffVal_);
  if ('nullValue' in v) return null;
  return fromVal_(v);
}
function staffFields_(f) { var o = {}; Object.keys(f || {}).forEach(function (k) { o[k] = staffVal_(f[k]); }); return o; }
function staffQuery_(col, where, max) {
  var q = { from: [{ collectionId: col }], limit: max || 300 };
  if (where) q.where = where;
  var res = staffFs_(':runQuery', { method: 'post', payload: JSON.stringify({ structuredQuery: q }) });
  if (res.getResponseCode() !== 200) throw new Error('讀員工系統失敗：' + res.getContentText().slice(0, 300));
  return JSON.parse(res.getContentText()).filter(function (x) { return x.document; })
    .map(function (x) { var o = staffFields_(x.document.fields); o._id = x.document.name.split('/').pop(); return o; });
}
function staffEq_(field, val) { return { fieldFilter: { field: { fieldPath: field }, op: 'EQUAL', value: { stringValue: val } } }; }

function setupStaffDigest() {
  ScriptApp.getProjectTriggers().forEach(function (t) { if (t.getHandlerFunction() === 'staffDigest') ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger('staffDigest').timeBased().everyDays(1).atHour(12).nearMinute(0).inTimezone('Asia/Taipei').create();
  ScriptApp.newTrigger('staffDigest').timeBased().everyDays(1).atHour(22).nearMinute(30).inTimezone('Asia/Taipei').create();
  return { ok: true, at: '每天 12:00、22:30 左右（Google 觸發器會有幾分鐘誤差）', preview: staffDigestText_(true) };
}
function staffDigest() {
  var text = staffDigestText_(false);
  if (text) notifyOwner_(text);
}
// 測試用：不傳 LINE，只回傳內容
function staffDigestPreview() { return staffDigestText_(true); }

function staffDigestText_(preview) {
  var tz = 'Asia/Taipei', now = new Date();
  var today = Utilities.formatDate(now, tz, 'yyyy-MM-dd');
  var dow = Number(Utilities.formatDate(now, tz, 'u')) % 7;   // 0 = 週日
  var hour = Number(Utilities.formatDate(now, tz, 'H'));
  var evening = hour >= 17;
  var dayStart = new Date(today + 'T00:00:00+08:00');

  var exempt = {};   // 區經理免打卡：不列入未打卡、異常打卡、加班統計
  var emps = staffQuery_('employees', null, 300).filter(function (e) {
    if (e.role === 'regional_manager') { exempt[e._id] = 1; return false; }
    return ['待審核', '離職', '拒絕'].indexOf(e.status || '在職') < 0;
  });
  var att = staffQuery_('attendance', { fieldFilter: { field: { fieldPath: 'createdAt' }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: dayStart.toISOString() } } }, 500);
  var leaves = staffQuery_('leave_requests', { fieldFilter: { field: { fieldPath: 'end' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: today } } }, 300);
  var closed = staffQuery_('typhoon_days', staffEq_('date', today), 20).map(function (t) { return t.store; });
  var pendingReq = staffQuery_('staff_requests', staffEq_('status', 'pending'), 100);
  var mails = staffQuery_('internal_mails', staffEq_('status', 'unread'), 100).filter(function (m) { return m.direction === 'to_management'; });
  var shifts = staffQuery_('shifts', staffEq_('date', today), 100);
  var nowHM = Utilities.formatDate(now, tz, 'HH:mm');

  var onLeave = {};
  leaves.forEach(function (l) { if (l.status === 'approved' && l.start <= today && today <= l.end) onLeave[l.uid] = l.type === '排休調整' ? '休假' : l.type; });
  var pendingLeaves = leaves.filter(function (l) { return l.status === 'pending'; });

  var noIn = [], noOut = [], abnormal = [];
  emps.forEach(function (e) {
    var pt = (e.employType || 'fulltime') === 'parttime';
    var sh = pt ? shifts.filter(function (s) { return s.uid === e._id; })[0] : null;
    if (pt && !sh) return;                                              // PT 只看今天有排班的
    if ((!pt && (e.weeklyOff || []).indexOf(dow) >= 0) || onLeave[e._id] || closed.indexOf(e.store) >= 0) return;
    var mine = att.filter(function (a) { return a.uid === e._id; });
    var hasIn = mine.some(function (a) { return a.type === 'in'; }), hasOut = mine.some(function (a) { return a.type === 'out'; });
    var label = e.name + '（' + e.store + (sh ? ' PT ' + sh.start + '-' + sh.end : '') + '）';
    if (!hasIn && (!sh || sh.start <= nowHM)) noIn.push(label);
    else if (hasIn && !hasOut && (sh ? sh.end <= nowHM : evening)) noOut.push(label);
  });
  att.forEach(function (a) { if (a.abnormal && !exempt[a.uid]) abnormal.push(a.name + ' ' + (a.type === 'in' ? '上班' : '下班') + '：' + String(a.abnormalReason || '').slice(0, 40)); });

  var lines = ['📋 員工系統 ' + Utilities.formatDate(now, tz, 'M/d') + (evening ? ' 晚間' : ' 中午') + '彙整'];
  lines.push(noIn.length ? '\n⏰ 還沒打上班卡（' + noIn.length + '）\n' + noIn.join('、') : '\n✅ 今天該上班的人都打上班卡了');
  if (noOut.length) lines.push('\n🌙 還沒打下班卡（' + noOut.length + '）\n' + noOut.join('、'));
  if (abnormal.length) lines.push('\n⚠ 異常打卡（不在店內 WiFi／店附近）\n' + abnormal.join('\n'));
  if (pendingLeaves.length) lines.push('\n🗓 待審假單 ' + pendingLeaves.length + ' 張：' + pendingLeaves.slice(0, 8).map(function (l) { return l.name + ' ' + l.type + ' ' + l.start.slice(5); }).join('、'));
  if (pendingReq.length) lines.push('\n📋 待審申請（補打卡等）' + pendingReq.length + ' 件');
  var ot = staffOvertimeLines_(emps, now);
  if (ot) lines.push(ot);
  if (mails.length) lines.push('\n✉️ 員工反映未讀 ' + mails.length + ' 封：' + mails.slice(0, 5).map(function (m) { return m.senderName + '「' + String(m.title || '').slice(0, 15) + '」'; }).join('、'));
  lines.push('\n打開員工系統：' + STAFF_URL);
  return lines.join('\n');
}

// 本月加班分鐘數（每日彙整用）
// 打卡推算：每天最晚的下班卡，超過「下班時間」的分鐘數（正職看指令碼屬性 STAFF_OFF_TIME，預設 21:00；PT 看當天排班的下班時間）
// 早到不算；沒打下班卡的那天不算。另外列出本月已核准的加班申請時數，給老闆對照。
function staffOvertimeLines_(emps, now) {
  var tz = 'Asia/Taipei';
  var month = Utilities.formatDate(now, tz, 'yyyy-MM');
  var offHM = String(PropertiesService.getScriptProperties().getProperty('STAFF_OFF_TIME') || '21:00');
  if (!/^\d{1,2}:\d{2}$/.test(offHM)) offHM = '21:00';
  var monthStart = new Date(month + '-01T00:00:00+08:00');
  var att = staffQuery_('attendance', { fieldFilter: { field: { fieldPath: 'createdAt' }, op: 'GREATER_THAN_OR_EQUAL', value: { timestampValue: monthStart.toISOString() } } }, 3000);
  var shifts = staffQuery_('shifts', { fieldFilter: { field: { fieldPath: 'date' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: month + '-01' } } }, 1000);
  var otReq = staffQuery_('staff_requests', staffEq_('category', '加班'), 300)
    .filter(function (r) { return r.status === 'approved' && String(r.otDate || '').slice(0, 7) === month; });
  // 補休帳戶：今年存入（comp_leave 合計）－ 今年核准的補休假時數（有填 hours 用它，不然每天 8 小時）
  var year = month.slice(0, 4);
  var compIn = staffQuery_('comp_leave', { fieldFilter: { field: { fieldPath: 'date' }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: year + '-01-01' } } }, 1000)
    .filter(function (c) { return String(c.date || '').slice(0, 4) === year; });
  var compUsed = staffQuery_('leave_requests', staffEq_('type', '補休'), 500)
    .filter(function (l) { return l.status === 'approved' && String(l.start || '').slice(0, 4) === year; });
  var leaveH = function (l) {
    if (typeof l.hours === 'number' && l.hours > 0) return l.hours;
    var d = Math.round((new Date(l.end + 'T00:00:00Z') - new Date(l.start + 'T00:00:00Z')) / 86400000) + 1;
    return Math.max(d, 1) * 8;
  };
  var shiftEnd = {};
  shifts.forEach(function (sh) { if (/^\d{2}:\d{2}$/.test(sh.end || '')) shiftEnd[sh.uid + '_' + sh.date] = sh.end; });
  var lastOut = {};   // uid_日期 → 當天最晚的下班卡
  att.forEach(function (a) {
    if (a.type !== 'out' || !(a.createdAt instanceof Date)) return;
    var k = a.uid + '_' + Utilities.formatDate(a.createdAt, tz, 'yyyy-MM-dd');
    if (!lastOut[k] || a.createdAt > lastOut[k]) lastOut[k] = a.createdAt;
  });
  var rows = [];
  emps.forEach(function (e) {
    var pt = (e.employType || 'fulltime') === 'parttime';
    var mins = 0, days = 0;
    Object.keys(lastOut).forEach(function (k) {
      if (k.indexOf(e._id + '_') !== 0) return;
      var date = k.slice(e._id.length + 1);
      var end = pt ? shiftEnd[k] : offHM;
      if (!end) return;                                   // PT 那天沒排班就不算
      var m = Math.floor((lastOut[k] - new Date(date + 'T' + (end.length === 4 ? '0' + end : end) + ':00+08:00')) / 60000);
      if (m > 0) { mins += m; days++; }
    });
    var mineReq = otReq.filter(function (r) { return r.uid === e._id; });
    var sumH = function (arr) { return arr.reduce(function (t, r) { return t + (Number(r.otHours) || 0); }, 0); };
    var compH = sumH(mineReq.filter(function (r) { return r.otChoice !== 'pay'; }));
    var payH = sumH(mineReq.filter(function (r) { return r.otChoice === 'pay'; }));
    var earned = compIn.filter(function (c) { return c.uid === e._id; }).reduce(function (t, c) { return t + (Number(c.hours) || 0); }, 0);
    var used = compUsed.filter(function (l) { return l.uid === e._id; }).reduce(function (t, l) { return t + leaveH(l); }, 0);
    var hasComp = earned !== 0 || used !== 0;
    if (mins > 0 || compH > 0 || payH > 0 || hasComp)
      rows.push({ name: e.name, mins: mins, days: days, compH: compH, payH: payH, left: hasComp ? Math.round((earned - used) * 10) / 10 : null });
  });
  if (!rows.length) return '\n⏱ 本月加班：目前沒有人超過下班時間，也沒有核准的加班';
  rows.sort(function (a, b) { return b.mins - a.mins; });
  return '\n⏱ 本月加班與補休（' + Number(month.slice(5)) + '/1 起）\n' + rows.map(function (r) {
    var h = r.mins >= 60 ? '（約 ' + Math.round(r.mins / 6) / 10 + ' 小時）' : '';
    var parts = [];
    if (r.compH) parts.push('換補休 ' + r.compH + ' 小時');
    if (r.payH) parts.push('領加班費 ' + r.payH + ' 小時');
    var sub = [];
    if (parts.length) sub.push('核准加班：' + parts.join('、'));
    if (r.left !== null) sub.push('補休剩 ' + r.left + ' 小時');
    return r.name + (r.mins > 0 ? ' 打卡超時 ' + r.mins + ' 分鐘' + h + '（' + r.days + ' 天）' : '') + (sub.length ? '\n　' + sub.join('｜') : '');
  }).join('\n') + '\n（打卡超時：正職以 ' + offHM + ' 為下班時間、PT 以排班時間，早到不算。核准＝本月核准的加班申請；補休剩＝今年存入－已請補休）';
}

// 手機行事曆訂閱：網址帶一組亂碼（存在 private_settings/ics，只有主管讀得到，網頁上可換新）
// 內容只有「姓名＋假別」、公休日、PT 班表；15 分鐘快取，省 Firestore 讀取
function staffIcs_(k) {
  var text = function (s) { return ContentService.createTextOutput(s).setMimeType(ContentService.MimeType.TEXT); };
  k = String(k || '').replace(/[^0-9a-f]/g, '');
  if (k.length < 32) return text('連結無效');
  var cache = CacheService.getScriptCache();
  var key = cache.get('staffics_key');
  if (!key) {
    var res = staffFs_('/private_settings/ics');
    if (res.getResponseCode() !== 200) return text('連結無效');
    key = String(staffFields_(JSON.parse(res.getContentText()).fields).key || '');
    if (key) cache.put('staffics_key', key, 600);
  }
  if (!key || key !== k) return text('連結無效（可能已經換新，請到員工系統重新訂閱）');
  var hit = cache.get('staffics_body');
  if (hit) return ContentService.createTextOutput(hit).setMimeType(ContentService.MimeType.ICAL);

  var tz = 'Asia/Taipei', now = new Date();
  var from = Utilities.formatDate(new Date(now.getTime() - 60 * 86400000), tz, 'yyyy-MM-dd');
  var ge = function (field) { return { fieldFilter: { field: { fieldPath: field }, op: 'GREATER_THAN_OR_EQUAL', value: { stringValue: from } } }; };
  var leaves = staffQuery_('leave_requests', ge('end'), 1000).filter(function (l) { return l.status === 'approved' && l.start && l.end; });
  var closed = staffQuery_('typhoon_days', ge('date'), 200);
  var shifts = staffQuery_('shifts', ge('date'), 1000);
  var esc = function (x) { return String(x || '').replace(/\\/g, '\\\\').replace(/[,;]/g, '\\$&').replace(/\n/g, '\\n'); };
  var d8 = function (s) { return String(s).replace(/-/g, ''); };
  var next = function (s) { var d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + 1); return Utilities.formatDate(d, 'UTC', 'yyyyMMdd'); };
  var utc = function (date, hm) { return Utilities.formatDate(new Date(date + 'T' + hm + ':00+08:00'), 'UTC', "yyyyMMdd'T'HHmmss'Z'"); };
  var stamp = Utilities.formatDate(now, 'UTC', "yyyyMMdd'T'HHmmss'Z'");
  var ev = [];
  leaves.forEach(function (l) {
    var type = '休假';   // 共用的假表不顯示假別（補休、病假等是個人的）
    ev.push(['BEGIN:VEVENT', 'UID:leave-' + l._id + '@gmfix.com.tw', 'DTSTAMP:' + stamp,
      'DTSTART;VALUE=DATE:' + d8(l.start), 'DTEND;VALUE=DATE:' + next(l.end),
      'SUMMARY:' + esc(l.name + ' ' + type + (l.hours ? ' ' + l.hours + 'h' : '')), 'DESCRIPTION:' + esc(l.store), 'TRANSP:TRANSPARENT', 'END:VEVENT'].join('\r\n'));
  });
  closed.forEach(function (t) {
    ev.push(['BEGIN:VEVENT', 'UID:closed-' + t._id + '@gmfix.com.tw', 'DTSTAMP:' + stamp,
      'DTSTART;VALUE=DATE:' + d8(t.date), 'DTEND;VALUE=DATE:' + next(t.date),
      'SUMMARY:' + esc('🚫 ' + t.store + ' 公休' + (t.note ? ' ' + t.note : '')), 'TRANSP:TRANSPARENT', 'END:VEVENT'].join('\r\n'));
  });
  shifts.forEach(function (s) {
    if (!/^\d{2}:\d{2}$/.test(s.start || '') || !/^\d{2}:\d{2}$/.test(s.end || '')) return;
    ev.push(['BEGIN:VEVENT', 'UID:shift-' + s._id + '@gmfix.com.tw', 'DTSTAMP:' + stamp,
      'DTSTART:' + utc(s.date, s.start), 'DTEND:' + utc(s.date, s.end),
      'SUMMARY:' + esc(s.name + ' PT 上班'), 'DESCRIPTION:' + esc(s.store), 'TRANSP:TRANSPARENT', 'END:VEVENT'].join('\r\n'));
  });
  var ics = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//gmfix//staff//ZH', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH',
    'X-WR-CALNAME:復原者 員工假表', 'X-WR-TIMEZONE:Asia/Taipei', 'REFRESH-INTERVAL;VALUE=DURATION:PT1H', 'X-PUBLISHED-TTL:PT1H']
    .concat(ev).concat(['END:VCALENDAR']).join('\r\n');
  try { cache.put('staffics_body', ics, 900); } catch (e) { /* 超過 100KB 就不快取 */ }
  return ContentService.createTextOutput(ics).setMimeType(ContentService.MimeType.ICAL);
}

// 員工寄「向上反映」→ 網頁呼叫這裡 → 立刻 LINE 通知老闆（＋寄副本到 HR_EMAIL）
// 安全：用員工系統的登入憑證確認是誰、信件真的是他寄的、每封只通知一次、每人每天最多 10 次
function staffMailNotify_(req) {
  var who = UrlFetchApp.fetch('https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=' + STAFF_API_KEY, {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true, payload: JSON.stringify({ idToken: req.idToken || '' }) });
  if (who.getResponseCode() !== 200) return { ok: false, error: '登入已失效' };
  var uid = String((JSON.parse(who.getContentText()).users || [{}])[0].localId || '');
  var id = String(req.id || '').replace(/[^\w\-]/g, '');
  if (!uid || !id) return { ok: false };
  var cache = CacheService.getScriptCache(), props = PropertiesService.getScriptProperties();
  var rateKey = 'staffmail_n_' + uid, n = Number(cache.get(rateKey) || 0);
  if (n >= 10) return { ok: false, error: '今天通知次數已滿' };
  if (props.getProperty('STAFFMAIL_' + id)) return { ok: true, dup: true };
  var res = staffFs_('/internal_mails/' + id);
  if (res.getResponseCode() !== 200) return { ok: false };
  var m = staffFields_(JSON.parse(res.getContentText()).fields);
  if (m.senderUid !== uid || m.direction !== 'to_management') return { ok: false };
  props.setProperty('STAFFMAIL_' + id, '1');
  cache.put(rateKey, String(n + 1), 21600);
  var title = String(m.title || '').slice(0, 40), body = String(m.content || '');
  notifyOwner_('✉️ 員工反映（內部信件）\n\n' + m.senderName + '（' + m.senderStore + '）\n[' + m.category + '] ' + title + '\n\n' + body.slice(0, 120) + (body.length > 120 ? '…' : '') + '\n\n完整內容：' + STAFF_URL);
  var hr = props.getProperty('HR_EMAIL');
  if (hr) {
    try {
      MailApp.sendEmail({ to: hr, subject: '[員工反映] ' + m.senderName + '：' + title,
        body: '寄件人：' + m.senderName + '（' + m.senderStore + '）\n分類：' + m.category + '\n時間：' + Utilities.formatDate(new Date(), 'Asia/Taipei', 'yyyy/M/d HH:mm') + '\n\n' + body + '\n\n（員工系統自動寄出的副本，原件保存在 ' + STAFF_URL + '）' });
    } catch (e) { console.error('HR 副本寄送失敗', e); }
  }
  return { ok: true };
}

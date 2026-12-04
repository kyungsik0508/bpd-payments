/**
 * BPD 입금 요청·회계 자료 웹페이지와 회계 시트를 잇는 코드.
 *
 * 비밀번호는 두 가지다.
 * - PASSCODE: 보기·입금 처리용 (대표님). 입금 요청을 보고 완료를 누르고, 자료를 내려받을 수 있다.
 * - STAFF_PASSCODE: 올리기용 (직원). 위 권한에 더해 현금 지출·현금매출·파일을 올릴 수 있다.
 *
 * 코드를 바꾼 뒤에는 [배포] > [배포 관리] > 연필 아이콘 > 버전 "새 버전" 으로 다시 배포해야 반영된다.
 * 파일은 내 드라이브의 "BPD 회계 자료" 폴더에 월별로 저장된다.
 */
const PASSCODE = '여기에-비밀번호';
const STAFF_PASSCODE = '여기에-올리기-비밀번호';

const VERSION = 4;

const SHEET_NAME = '입금 요청';
const CASH_NAME = '현금 매출 및 보유';
const FILES_NAME = '자료';
const ROOT_FOLDER_NAME = 'BPD 회계 자료';
const COLS = {
  id: 'ID', status: '상태', due: '마감일', title: '항목', amount: '금액(EUR)',
  payee: '받는 곳', account: 'IBAN', bank: '은행/BIC', ref: '송금 메모',
  feeNote: '늦으면 생기는 일', memo: '메모', sourceUrl: '증빙자료 링크',
  seenAt: '확인 시각', paidAt: '완료 시각', createdAt: '등록일'
};
const FILE_COLS = ['파일 ID', '종류', '날짜', '제목', '금액(EUR)', '파일명', '형식', '크기(KB)', '올린 사람', '올린 시각', '링크'];
const INVOICE_NAME = '매입 자료';
const INVOICE_COLS = ['인보이스 일자', '인보이스 번호', '공급처', '내용', '금액', '통화', '입고일', '비고', '증빙 파일', '올린 사람', '등록 시각'];
const SETTLE_NAME = '월별 매출 정산서';
const SETTLE_COLS = ['대상 월', '채널', '총매출(EUR)', '환불(EUR)', '수수료(EUR)', '입금액(EUR)', '비고', '증빙 파일', '올린 사람', '등록 시각'];
const CURRENCIES = ['EUR', 'KRW', 'USD'];
const CHANNELS = ['자사몰', '매장'];
const FILE_KINDS = ['현금 지출', '현금 매출', '매입 인보이스', '매출 정산서', '기타'];
const FILE_TYPES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf', 'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx'
};
const EXPENSE_CATEGORIES = ['비품', '매입', '통신비', '임대료', '택배', '기타', '세금', '보험료', '인건비'];
const MAX_FILE_B64 = 20 * 1024 * 1024;   // 원본 약 15MB
const STATUS_TO_KEY = { '요청': 'open', '확인': 'seen', '완료': 'paid' };
const KEY_TO_STATUS = { open: '요청', seen: '확인', paid: '완료' };
const LEDGER_NAME = /^\d{4} 지출 내역$/;  // 완료하면 처리 유무를 함께 체크할 탭
const DEFAULT_DUE_DAYS = 7;   // 마감일을 비워 두면 등록일에서 이만큼 뒤로 잡는다
const MAX_FAILS = 20;        // 틀린 비밀번호가 10분 안에 이만큼 쌓이면
const LOCK_SECONDS = 600;    // 10분 동안 모든 요청을 막는다

function doGet() {
  return json_({ ok: true, service: 'bpd-payments', version: VERSION });
}

function configured_(v) {
  return !!v && v.indexOf('여기에-') !== 0;
}

function doPost(e) {
  let req = {};
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_request' });
  }
  if (!configured_(PASSCODE)) return json_({ ok: false, error: 'not_configured' });
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) return json_({ ok: false, error: 'locked' });
  const pass = String(req.pass || '');
  let role = '';
  if (configured_(STAFF_PASSCODE) && pass === STAFF_PASSCODE) role = 'staff';
  else if (pass === PASSCODE) role = 'viewer';
  if (!role) {
    cache.put('fails', String(fails + 1), LOCK_SECONDS);
    return json_({ ok: false, error: 'wrong_pass' });
  }

  try {
    const a = req.action;
    if (a === 'list') return json_(withRole_(list_(), role));
    if (a === 'set') return json_(withRole_(setStatus_(String(req.id || ''), String(req.status || '')), role));
    if (a === 'files.list') return json_(filesList_());
    if (a === 'file.get') return json_(fileGet_(String(req.id || '')));
    if (a === 'cash.add' || a === 'file.add' || a === 'invoice.add' || a === 'settlement.add') {
      if (role !== 'staff') return json_({ ok: false, error: 'forbidden' });
      if (a === 'cash.add') return json_(cashAdd_(req));
      if (a === 'invoice.add') return json_(invoiceAdd_(req));
      if (a === 'settlement.add') return json_(settlementAdd_(req));
      return json_(fileAdd_(req));
    }
    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return json_({ ok: false, error: 'server_error', message: String(err && err.message || err) });
  }
}

function withRole_(res, role) {
  if (res && res.ok) { res.role = role; res.canUpload = role === 'staff'; res.categories = EXPENSE_CATEGORIES; res.kinds = FILE_KINDS; res.currencies = CURRENCIES; res.channels = CHANNELS; res.version = VERSION; }
  return res;
}

// ───────── 입금 요청 ─────────

function sheet_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) throw new Error('"' + SHEET_NAME + '" 탭을 찾을 수 없습니다.');
  return { ss: ss, sh: sh, tz: ss.getSpreadsheetTimeZone() || 'Europe/Berlin' };
}

function headerIndex_(headerRow) {
  const idx = {};
  Object.keys(COLS).forEach(function (key) {
    const i = headerRow.indexOf(COLS[key]);
    if (i < 0) throw new Error('머리글 "' + COLS[key] + '" 을 찾을 수 없습니다.');
    idx[key] = i;
  });
  return idx;
}

function day_(v, tz) {
  if (v instanceof Date && !isNaN(v)) return Utilities.formatDate(v, tz, 'yyyy-MM-dd');
  const s = String(v || '').trim();
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : '';
}

function stamp_(v, tz) {
  if (v instanceof Date && !isNaN(v)) return Utilities.formatDate(v, tz, "yyyy-MM-dd'T'HH:mm");
  return String(v || '').trim();
}

function addDays_(day, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]) + n * 86400000);
  return Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd');
}

// 손으로 추가한 줄의 빈 칸을 채운다: ID, 상태(요청), 등록일(오늘), 마감일(등록일 + 7일).
function fillDefaults_(ctx, values, idx) {
  const today = Utilities.formatDate(new Date(), ctx.tz, 'yyyy-MM-dd');
  let changed = false;
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    if (!String(row[idx.title] || '').trim()) continue;
    const set = function (key, v) {
      // 날짜는 시트 시간대의 자정으로 넣어야 시트의 날짜 계산과 맞는다.
      const cell = (key === 'due' || key === 'createdAt') ? Utilities.parseDate(v, ctx.tz, 'yyyy-MM-dd') : v;
      ctx.sh.getRange(r + 1, idx[key] + 1).setValue(cell);
      row[idx[key]] = cell;
      changed = true;
    };
    if (!String(row[idx.id] || '').trim()) set('id', 'r-' + Utilities.getUuid().slice(0, 8));
    if (!String(row[idx.status] || '').trim()) set('status', '요청');
    let created = day_(row[idx.createdAt], ctx.tz);
    if (!created) { created = today; set('createdAt', today); }
    if (!day_(row[idx.due], ctx.tz) && !String(row[idx.due] || '').trim()) set('due', addDays_(created, DEFAULT_DUE_DAYS));
  }
  if (changed) SpreadsheetApp.flush();
  return changed;
}

function list_() {
  const ctx = sheet_();
  let values = ctx.sh.getDataRange().getValues();
  const idx = headerIndex_(values[0].map(String));
  const needs = values.some(function (row, r) {
    return r > 0 && String(row[idx.title] || '').trim() &&
      (!String(row[idx.id] || '').trim() || !String(row[idx.status] || '').trim() || !row[idx.due] || !row[idx.createdAt]);
  });
  if (needs) {
    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      values = ctx.sh.getDataRange().getValues();
      if (fillDefaults_(ctx, values, idx)) values = ctx.sh.getDataRange().getValues();
    } finally {
      lock.releaseLock();
    }
  }
  const items = [];
  for (let r = 1; r < values.length; r++) {
    const row = values[r];
    const id = String(row[idx.id] || '').trim();
    if (!id) continue;
    const amount = Number(row[idx.amount]);
    items.push({
      id: id,
      status: STATUS_TO_KEY[String(row[idx.status] || '').trim()] || 'open',
      due: day_(row[idx.due], ctx.tz),
      title: String(row[idx.title] || ''),
      amount: isFinite(amount) ? amount : 0,
      currency: 'EUR',
      payee: String(row[idx.payee] || ''),
      account: String(row[idx.account] || ''),
      bank: String(row[idx.bank] || ''),
      ref: String(row[idx.ref] || ''),
      feeNote: String(row[idx.feeNote] || ''),
      memo: String(row[idx.memo] || ''),
      sourceUrl: String(row[idx.sourceUrl] || ''),
      seenAt: stamp_(row[idx.seenAt], ctx.tz),
      paidAt: stamp_(row[idx.paidAt], ctx.tz)
    });
  }
  return { ok: true, today: Utilities.formatDate(new Date(), ctx.tz, 'yyyy-MM-dd'), items: items };
}

function setStatus_(id, statusKey) {
  if (!id || !KEY_TO_STATUS[statusKey]) return { ok: false, error: 'bad_request' };
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const ctx = sheet_();
    const values = ctx.sh.getDataRange().getValues();
    const idx = headerIndex_(values[0].map(String));
    let rowNumber = 0;
    for (let r = 1; r < values.length; r++) {
      if (String(values[r][idx.id] || '').trim() === id) { rowNumber = r + 1; break; }
    }
    if (!rowNumber) return { ok: false, error: 'not_found' };
    const row = values[rowNumber - 1];
    const now = new Date();
    ctx.sh.getRange(rowNumber, idx.status + 1).setValue(KEY_TO_STATUS[statusKey]);
    if (statusKey === 'paid') {
      ctx.sh.getRange(rowNumber, idx.paidAt + 1).setValue(now);
    } else {
      ctx.sh.getRange(rowNumber, idx.paidAt + 1).setValue('');
      if (statusKey === 'seen' && !row[idx.seenAt]) ctx.sh.getRange(rowNumber, idx.seenAt + 1).setValue(now);
      if (statusKey === 'open') ctx.sh.getRange(rowNumber, idx.seenAt + 1).setValue('');
    }
    syncLedger_(ctx.ss, String(row[idx.sourceUrl] || '').trim(), Number(row[idx.amount]), statusKey === 'paid');
    SpreadsheetApp.flush();
  } finally {
    lock.releaseLock();
  }
  return list_();
}

// "YYYY 지출 내역" 탭에서 증빙자료 링크와 금액이 같은 줄이 정확히 하나일 때만 처리 유무를 맞춘다.
function syncLedger_(ss, link, amount, paid) {
  if (!link || !isFinite(amount)) return;
  const hits = [];
  ss.getSheets().forEach(function (sh) {
    if (!LEDGER_NAME.test(sh.getName())) return;
    const values = sh.getDataRange().getValues();
    const head = values[0].map(String);
    const cLink = head.indexOf('증빙자료 링크'), cAmt = head.indexOf('금액(EUR)'), cDone = head.indexOf('처리 유무');
    if (cLink < 0 || cAmt < 0 || cDone < 0) return;
    for (let r = 1; r < values.length; r++) {
      if (String(values[r][cLink] || '').trim() === link && Math.abs(Number(values[r][cAmt]) - amount) < 0.005) {
        hits.push(sh.getRange(r + 1, cDone + 1));
      }
    }
  });
  if (hits.length === 1) hits[0].setValue(paid);
}

// ───────── 올리기: 현금 지출, 현금 매출, 파일 ─────────

function clean_(v, max) {
  return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').trim().slice(0, max);
}

function readEntry_(req) {
  const date = String(req.date || '');
  const amount = Number(req.amount);
  const out = {
    date: /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '',
    title: clean_(req.title, 120),
    detail: clean_(req.detail, 200),
    amount: isFinite(amount) ? Math.round(amount * 100) / 100 : NaN,
    category: EXPENSE_CATEGORIES.indexOf(String(req.category)) >= 0 ? String(req.category) : '기타',
    payee: clean_(req.payee, 80),
    by: clean_(req.by, 30),
    kind: String(req.kind || '')
  };
  return out;
}

// 내용이 있는 마지막 줄의 다음 줄 번호. cols 는 "비어 있는지" 볼 열 번호들(0부터).
function nextRow_(values, cols) {
  let last = 0;
  for (let r = 1; r < values.length; r++) {
    if (cols.some(function (c) { const v = values[r][c]; return v !== '' && v !== null && v !== undefined; })) last = r;
  }
  return last + 2;
}

function copyFormat_(sh, fromRow, toRow, width) {
  if (fromRow < 2) return;
  sh.getRange(fromRow, 1, 1, width).copyTo(sh.getRange(toRow, 1, 1, width), SpreadsheetApp.CopyPasteType.PASTE_FORMAT, false);
}

function cashAdd_(req) {
  const en = readEntry_(req);
  if (en.kind !== 'expense' && en.kind !== 'sale') return { ok: false, error: 'bad_request', message: 'kind' };
  if (!en.date || !en.title || !(en.amount > 0)) return { ok: false, error: 'bad_request', message: 'fields' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
    const dateCell = Utilities.parseDate(en.date, tz, 'yyyy-MM-dd');
    const cash = ss.getSheetByName(CASH_NAME);
    if (!cash) throw new Error('"' + CASH_NAME + '" 탭을 찾을 수 없습니다.');
    const year = en.date.slice(0, 4);
    let ledger = null;
    if (en.kind === 'expense') {
      ledger = ss.getSheetByName(year + ' 지출 내역');
      if (!ledger) throw new Error('"' + year + ' 지출 내역" 탭을 찾을 수 없습니다.');
    }
    // 시트에 쓰기 전에 파일부터 저장한다. 파일 저장이 실패하면 아무 줄도 생기지 않는다.
    let saved = null;
    if (req.file) {
      saved = saveFile_(ss, tz, {
        kind: en.kind === 'expense' ? '현금 지출' : '현금 매출', date: en.date,
        title: en.detail || en.title, amount: en.amount, by: en.by
      }, req.file);
    }
    const label = en.kind === 'expense' ? (en.detail || en.title) : en.title;
    const cv = cash.getDataRange().getValues();
    const cr = nextRow_(cv, [0, 1, 2]);
    copyFormat_(cash, cr - 1, cr, 3);
    cash.getRange(cr, 1).setValue(dateCell);
    cash.getRange(cr, 2).setValue(label);
    cash.getRange(cr, 3).setValue(en.kind === 'expense' ? -en.amount : en.amount);
    if (ledger) {
      const lv = ledger.getDataRange().getValues();
      const head = lv[0].map(String);
      const col = function (name) { const i = head.indexOf(name); if (i < 0) throw new Error('머리글 "' + name + '" 을 찾을 수 없습니다.'); return i; };
      const c = {
        month: col('월'), date: col('날짜'), item: col('지출 항목명'), detail: col('상세 내역'), amount: col('금액(EUR)'),
        cat: col('카테고리'), payee: col('지급처'), method: col('지급 방법'), link: col('증빙자료 링크'), done: col('처리 유무'), note: col('비고')
      };
      const lr = nextRow_(lv, [c.date, c.item, c.amount]);
      copyFormat_(ledger, lr - 1, lr, c.note + 1);
      const put = function (ci, v) { ledger.getRange(lr, ci + 1).setValue(v); };
      put(c.month, Number(en.date.slice(5, 7)));
      put(c.date, dateCell);
      put(c.item, en.title);
      put(c.detail, en.detail || en.title);
      put(c.amount, en.amount);
      put(c.cat, en.category);
      put(c.payee, en.payee);
      put(c.method, '현금');
      put(c.link, saved ? saved.url : '');
      put(c.done, true);
      put(c.note, '웹 등록' + (en.by ? ' (' + en.by + ')' : ''));
    }
    SpreadsheetApp.flush();
    return { ok: true, fileId: saved ? saved.id : '' };
  } finally {
    lock.releaseLock();
  }
}

function fileAdd_(req) {
  const en = readEntry_(req);
  if (FILE_KINDS.indexOf(en.kind) < 0) return { ok: false, error: 'bad_request', message: 'kind' };
  if (!en.date || !en.title || !req.file) return { ok: false, error: 'bad_request', message: 'fields' };
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
    const saved = saveFile_(ss, tz, { kind: en.kind, date: en.date, title: en.title, amount: en.amount > 0 ? en.amount : '', by: en.by }, req.file);
    SpreadsheetApp.flush();
    return { ok: true, fileId: saved.id };
  } finally {
    lock.releaseLock();
  }
}

// 탭이 없으면 머리글과 함께 새로 만든다.
function tab_(ss, name, cols) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]);
    sh.setFrozenRows(1);
  }
  return sh;
}

function filesSheet_(ss) {
  return tab_(ss, FILES_NAME, FILE_COLS);
}

function money_(v) {
  const n = Number(String(v == null ? '' : v).replace(',', '.'));
  return isFinite(n) ? Math.round(n * 100) / 100 : NaN;
}

// 한국 → 독일 입고 인보이스. 파일을 저장하고 "매입 자료" 탭에 한 줄을 남긴다.
function invoiceAdd_(req) {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.date || '')) ? String(req.date) : '';
  const received = /^\d{4}-\d{2}-\d{2}$/.test(String(req.received || '')) ? String(req.received) : '';
  const title = clean_(req.title, 120);
  const amount = money_(req.amount);
  const currency = CURRENCIES.indexOf(String(req.currency)) >= 0 ? String(req.currency) : 'EUR';
  if (!date || !title || !(amount > 0) || !req.file) return { ok: false, error: 'bad_request', message: 'fields' };
  const by = clean_(req.by, 30);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
    const saved = saveFile_(ss, tz, { kind: '매입 인보이스', date: date, title: title, amount: amount, currency: currency, by: by }, req.file);
    const sh = tab_(ss, INVOICE_NAME, INVOICE_COLS);
    const r = nextRow_(sh.getDataRange().getValues(), [0, 3, 4]);
    const row = [Utilities.parseDate(date, tz, 'yyyy-MM-dd'), clean_(req.number, 40), clean_(req.supplier, 80) || '주식회사 오데야', title, amount, currency,
      received ? Utilities.parseDate(received, tz, 'yyyy-MM-dd') : '', clean_(req.note, 200), saved.url, by, new Date()];
    sh.getRange(r, 1, 1, row.length).setValues([row]);
    sh.getRange(r, 1).setNumberFormat('yyyy-mm-dd');
    sh.getRange(r, 5).setNumberFormat('#,##0.00');
    sh.getRange(r, 7).setNumberFormat('yyyy-mm-dd');
    sh.getRange(r, 11).setNumberFormat('yyyy-mm-dd hh:mm');
    SpreadsheetApp.flush();
    return { ok: true, fileId: saved.id };
  } finally {
    lock.releaseLock();
  }
}

// 월별 매출 정산서. 파일을 저장하고 "월별 매출 정산서" 탭에 한 줄을 남긴다. 기존 "매장 월별 매출 정산" 탭은 건드리지 않는다.
function settlementAdd_(req) {
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(req.month || '')) ? String(req.month) : '';
  const channel = CHANNELS.indexOf(String(req.channel)) >= 0 ? String(req.channel) : '';
  const gross = money_(req.gross);
  const opt = function (v) { const n = money_(v); return v === '' || v == null ? '' : (n >= 0 ? n : NaN); };
  const refund = opt(req.refund), fee = opt(req.fee), payout = opt(req.payout);
  if (!month || !channel || !(gross >= 0) || !req.file) return { ok: false, error: 'bad_request', message: 'fields' };
  if ([refund, fee, payout].some(function (v) { return v !== '' && !isFinite(v); })) return { ok: false, error: 'bad_request', message: 'amounts' };
  const by = clean_(req.by, 30);
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
    const saved = saveFile_(ss, tz, { kind: '매출 정산서', date: month + '-01', title: channel + ' ' + month + ' 매출 정산서', amount: gross, by: by }, req.file);
    const sh = tab_(ss, SETTLE_NAME, SETTLE_COLS);
    const r = nextRow_(sh.getDataRange().getValues(), [0, 1, 2]);
    sh.getRange(r, 1).setNumberFormat('@');
    const row = [month, channel, gross, refund, fee, payout, clean_(req.note, 200), saved.url, by, new Date()];
    sh.getRange(r, 1, 1, row.length).setValues([row]);
    sh.getRange(r, 3, 1, 4).setNumberFormat('[$€]#,##0.00');
    sh.getRange(r, 10).setNumberFormat('yyyy-mm-dd hh:mm');
    SpreadsheetApp.flush();
    return { ok: true, fileId: saved.id };
  } finally {
    lock.releaseLock();
  }
}

function folderFor_(month) {
  const props = PropertiesService.getScriptProperties();
  let root = null;
  const rootId = props.getProperty('ROOT_FOLDER');
  if (rootId) { try { root = DriveApp.getFolderById(rootId); } catch (err) { root = null; } }
  if (!root) {
    root = DriveApp.createFolder(ROOT_FOLDER_NAME);
    props.setProperty('ROOT_FOLDER', root.getId());
  }
  const it = root.getFoldersByName(month);
  return it.hasNext() ? it.next() : root.createFolder(month);
}

function saveFile_(ss, tz, meta, file) {
  const type = String(file.type || '');
  const ext = FILE_TYPES[type];
  if (!ext) throw new Error('올릴 수 없는 파일 형식입니다: ' + type);
  const data = String(file.data || '');
  if (!data || data.length > MAX_FILE_B64) throw new Error('파일이 비었거나 너무 큽니다.');
  const bytes = Utilities.base64Decode(data);
  const safe = function (s) { return String(s).replace(/[\\\/:*?"<>|#%]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60); };
  const name = meta.date.replace(/-/g, '') + '_' + safe(meta.kind) + '_' + safe(meta.title) +
    (meta.amount !== '' && isFinite(Number(meta.amount)) ? '_' + Number(meta.amount).toFixed(2) + (meta.currency || 'EUR') : '') + '.' + ext;
  const f = folderFor_(meta.date.slice(0, 7)).createFile(Utilities.newBlob(bytes, type, name));
  const sh = filesSheet_(ss);
  const values = sh.getDataRange().getValues();
  const r = nextRow_(values, [0]);
  const row = [f.getId(), meta.kind, Utilities.parseDate(meta.date, tz, 'yyyy-MM-dd'), meta.title,
    meta.amount === '' || (meta.currency && meta.currency !== 'EUR') ? '' : Number(meta.amount), name, type, Math.round(bytes.length / 1024), meta.by || '', new Date(), f.getUrl()];
  sh.getRange(r, 1, 1, row.length).setValues([row]);
  return { id: f.getId(), url: f.getUrl(), name: name };
}

function filesList_() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
  const sh = ss.getSheetByName(FILES_NAME);
  const files = [];
  if (sh) {
    const values = sh.getDataRange().getValues();
    for (let r = 1; r < values.length; r++) {
      const v = values[r];
      const id = String(v[0] || '').trim();
      if (!id) continue;
      const amount = v[4] === '' ? null : Number(v[4]);
      files.push({
        id: id, kind: String(v[1] || ''), date: day_(v[2], tz), title: String(v[3] || ''),
        amount: amount !== null && isFinite(amount) ? amount : null, name: String(v[5] || ''), type: String(v[6] || ''),
        sizeKb: Number(v[7]) || 0, by: String(v[8] || ''), at: stamp_(v[9], tz)
      });
    }
  }
  files.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : (a.at < b.at ? 1 : -1); });
  return { ok: true, files: files.slice(0, 500) };
}

// 자료 탭에 적힌 파일만 내준다. 드라이브의 다른 파일은 ID를 알아도 받을 수 없다.
function fileGet_(id) {
  if (!id) return { ok: false, error: 'bad_request' };
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sh = ss.getSheetByName(FILES_NAME);
  if (!sh) return { ok: false, error: 'not_found' };
  const values = sh.getDataRange().getValues();
  let row = null;
  for (let r = 1; r < values.length; r++) {
    if (String(values[r][0] || '').trim() === id) { row = values[r]; break; }
  }
  if (!row) return { ok: false, error: 'not_found' };
  const blob = DriveApp.getFileById(id).getBlob();
  return { ok: true, name: String(row[5] || 'file'), type: String(row[6] || blob.getContentType()), data: Utilities.base64Encode(blob.getBytes()) };
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

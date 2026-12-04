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

const VERSION = 10;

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
const FILE_COLS = ['파일 ID', '종류', '날짜', '제목', '금액(EUR)', '파일명', '형식', '크기(KB)', '올린 사람', '올린 시각', '링크', '지급 방법', '카테고리', '지급처', '원본 링크', '원본 ID', '제목(EN)', '제목(DE)', '원본 제목', '확인 필요'];
const CHECK_ROW = '어느 장부 줄의 증빙인지 확인 필요';
const LANG_COL = { en: '제목(EN)', de: '제목(DE)' };
const TRANSLATE_PER_CALL = 60;
const INVOICE_NAME = '매입 자료';
const INVOICE_COLS = ['인보이스 일자', '인보이스 번호', '공급처', '내용', '금액', '통화', '입고일', '비고', '증빙 파일', '올린 사람', '등록 시각'];
const SETTLE_NAME = '월별 매출 정산서';
const SETTLE_COLS = ['대상 월', '채널', '총매출(EUR)', '환불(EUR)', '수수료(EUR)', '입금액(EUR)', '비고', '증빙 파일', '올린 사람', '등록 시각'];
const CURRENCIES = ['EUR', 'KRW', 'USD'];
const CHANNELS = ['자사몰', '매장'];
const FILE_KINDS = ['지출 증빙', '현금 지출', '현금 매출', '매입 인보이스', '매출 정산서', '기타'];
const STORE_NAME = '매장 월별 매출 정산';
const IMPORT_TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', pdf: 'application/pdf', csv: 'text/csv', txt: 'text/plain',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', xls: 'application/vnd.ms-excel',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', doc: 'application/msword', zip: 'application/zip' };
const TICKET_SECONDS = 1800;  // 가져오기용 임시 표는 30분 뒤 저절로 만료된다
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
  if (req.ticket) {
    // 임시 표는 올리기용 비밀번호로 들어온 사람만 받을 수 있고, 가져오기에만 쓸 수 있다.
    if (req.action === 'import.add' && cache.get('ticket:' + String(req.ticket)) === 'staff') role = 'ticket';
  } else if (configured_(STAFF_PASSCODE) && pass === STAFF_PASSCODE) role = 'staff';
  else if (pass === PASSCODE) role = 'viewer';
  if (!role) {
    cache.put('fails', String(fails + 1), LOCK_SECONDS);
    return json_({ ok: false, error: 'wrong_pass' });
  }

  try {
    const a = req.action;
    if (a === 'import.add') return json_(role === 'staff' || role === 'ticket' ? importAdd_(req) : { ok: false, error: 'forbidden' });
    if (role === 'ticket') return json_({ ok: false, error: 'forbidden' });
    if (a === 'ticket.new' || a === 'import.links') {
      if (role !== 'staff') return json_({ ok: false, error: 'forbidden' });
      if (a === 'import.links') return json_(importLinks_(String(req.year || '')));
      const ticket = Utilities.getUuid() + Utilities.getUuid();
      cache.put('ticket:' + ticket, 'staff', TICKET_SECONDS);
      return json_({ ok: true, ticket: ticket, minutes: TICKET_SECONDS / 60 });
    }
    if (a === 'list') return json_(withRole_(list_(), role));
    if (a === 'set') return json_(withRole_(setStatus_(String(req.id || ''), String(req.status || '')), role));
    if (a === 'files.list') return json_(filesList_());
    if (a === 'cash.list') return json_(cashList_(String(req.lang || '')));
    if (a === 'files.reorg') return json_(role === 'staff' ? filesReorg_() : { ok: false, error: 'forbidden' });
    if (a === 'file.note' || a === 'file.remove') return json_(role === 'staff' ? fileEdit_(a, req) : { ok: false, error: 'forbidden' });
    if (a === 'files.translate') return json_(filesTranslate_(String(req.lang || '')));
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
  const sh = tab_(ss, FILES_NAME, FILE_COLS);
  const head = sh.getDataRange().getValues()[0] || [];
  if (FILE_COLS.some(function (c, i) { return String(head[i] || '') !== c; })) sh.getRange(1, 1, 1, FILE_COLS.length).setValues([FILE_COLS]);
  return sh;
}

// ───────── 플로우에서 가져오기 ─────────

function flowLink_(v) {
  const s = String(v || '').trim();
  return /^https:\/\/flow\.team\/l\/[A-Za-z0-9]+$/.test(s) ? s : '';
}

function ledgerRows_(ss, tz) {
  const out = [];
  ss.getSheets().forEach(function (sh) {
    if (!LEDGER_NAME.test(sh.getName())) return;
    const values = sh.getDataRange().getValues();
    const head = values[0].map(String);
    const c = { date: head.indexOf('날짜'), item: head.indexOf('지출 항목명'), detail: head.indexOf('상세 내역'), amount: head.indexOf('금액(EUR)'),
      cat: head.indexOf('카테고리'), payee: head.indexOf('지급처'), method: head.indexOf('지급 방법'), link: head.indexOf('증빙자료 링크') };
    if (c.link < 0 || c.amount < 0) return;
    const year = sh.getName().slice(0, 4);
    for (let r = 1; r < values.length; r++) {
      const link = flowLink_(values[r][c.link]);
      if (!link) continue;
      out.push({ key: sh.getName() + '!' + (r + 1), year: year, link: link, date: day_(values[r][c.date], tz), item: String(values[r][c.item] || '').trim(), detail: String(values[r][c.detail] || values[r][c.item] || '').trim(), amount: Number(values[r][c.amount]),
        cat: String(values[r][c.cat] || ''), payee: String(values[r][c.payee] || ''), method: String(values[r][c.method] || '') });
    }
  });
  return out;
}

function storeRows_(ss) {
  const sh = ss.getSheetByName(STORE_NAME);
  const out = [];
  if (!sh) return out;
  const values = sh.getDataRange().getValues();
  const head = values[0].map(String);
  const c = { year: head.indexOf('년도'), month: head.indexOf('월'), gross: head.indexOf('총매출'), link: head.indexOf('증빙 자료') };
  if (c.link < 0 || c.year < 0 || c.month < 0) return out;
  for (let r = 1; r < values.length; r++) {
    const link = flowLink_(values[r][c.link]);
    const m = parseInt(String(values[r][c.month]), 10);
    if (!link || !(m >= 1 && m <= 12)) continue;
    out.push({ year: String(values[r][c.year]).slice(0, 4), month: m, link: link, gross: Number(values[r][c.gross]) });
  }
  return out;
}

// 올해 시트에 적힌 플로우 증빙 링크 목록.
function importLinks_(year) {
  if (!/^\d{4}$/.test(year)) return { ok: false, error: 'bad_request' };
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
  const seen = {}, links = [];
  ledgerRows_(ss, tz).concat(storeRows_(ss)).forEach(function (x) {
    if (x.year === year && !seen[x.link]) { seen[x.link] = 1; links.push(x.link); }
  });
  return { ok: true, links: links };
}

function uniq_(list) {
  const out = [];
  list.forEach(function (v) { if (v && out.indexOf(v) < 0) out.push(v); });
  return out.join(', ');
}

// 플로우 글의 첨부 하나를 드라이브로 옮기고, 시트에서 같은 링크를 찾아 날짜·금액·지급 방법을 붙인다.
function importAdd_(req) {
  const src = req.source || {};
  const url = flowLink_(src.url), id = clean_(src.id, 40), name = clean_(src.name, 150);
  const postDate = /^\d{4}-\d{2}-\d{2}$/.test(String(src.postDate || '')) ? String(src.postDate) : '';
  if (!url || !id || !name || !req.file || !req.file.data) return { ok: false, error: 'bad_request', message: 'fields' };
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
    const sh = filesSheet_(ss);
    const idx = sh.getDataRange().getValues();
    const cSrc = FILE_COLS.indexOf('원본 링크'), cId = FILE_COLS.indexOf('원본 ID');
    let samePost = false;
    for (let r = 1; r < idx.length; r++) {
      if (String(idx[r][cId] || '') === id) return { ok: true, skipped: true };
      if (String(idx[r][cSrc] || '') === url) samePost = true;
    }
    const postTitle = clean_(src.postTitle, 120);
    const meta = { kind: '기타', date: postDate, title: postTitle || name, amount: '', by: clean_(src.by, 30) || '플로우', name: name, source: url, sourceId: id, sourceTitle: postTitle, method: '', category: '', payee: '' };
    // 장부에 줄이 없는 자료는 올리는 쪽이 알려 준 종류·금액·지급처를 쓴다 (장부에 줄이 있으면 장부가 우선).
    if (FILE_KINDS.indexOf(String(src.kind)) >= 0) meta.kind = String(src.kind);
    if (src.amount !== undefined && src.amount !== '' && isFinite(Number(src.amount))) meta.amount = Math.round(Number(src.amount) * 100) / 100;
    meta.payee = clean_(src.payee, 60); meta.method = clean_(src.method, 20); meta.category = clean_(src.category, 20);
    const rows = ledgerRows_(ss, tz).filter(function (x) { return x.link === url; });
    const store = storeRows_(ss).filter(function (x) { return x.link === url; });
    if (rows.length) {
      const methods = rows.map(function (x) { return x.method; });
      meta.kind = methods.every(function (m) { return m === '현금'; }) ? '현금 지출' : '지출 증빙';
      meta.date = rows[0].date || postDate;
      meta.title = rows.length === 1 ? (rows[0].detail || postTitle || name) : (postTitle || rows[0].detail || name);
      const sum = rows.reduce(function (a, x) { return a + (isFinite(x.amount) ? x.amount : 0); }, 0);
      meta.amount = Math.round(sum * 100) / 100;
      meta.method = uniq_(methods);
      meta.category = uniq_(rows.map(function (x) { return x.cat; }));
      meta.payee = uniq_(rows.map(function (x) { return x.payee; }));
    } else if (store.length) {
      meta.kind = '매출 정산서';
      meta.date = store[0].year + '-' + (store[0].month < 10 ? '0' : '') + store[0].month + '-01';
      meta.title = postTitle || (store[0].year + '년 ' + store[0].month + '월 매장 매출 정산');
      meta.amount = isFinite(store[0].gross) ? Math.round(store[0].gross * 100) / 100 : '';
      meta.payee = 'SumUp';
    }
    if (!meta.date) return { ok: false, error: 'bad_request', message: 'date' };
    // 한 글에 파일이 여러 개면 금액은 첫 파일에만 적어, 목록에서 합계가 두 번 잡히지 않게 한다.
    if (samePost && (rows.length || store.length)) meta.amount = '';
    const ext = (/\.([A-Za-z0-9]+)$/.exec(name) || ['', ''])[1].toLowerCase();
    const saved = saveFile_(ss, tz, meta, { type: IMPORT_TYPES[ext] || 'application/octet-stream', data: req.file.data }, true);
    SpreadsheetApp.flush();
    // 같은 글의 파일들을 장부 줄에 하나씩 맞춰 이름과 금액을 다시 적는다.
    reorgIn_(ss, tz, url);
    SpreadsheetApp.flush();
    return { ok: true, fileId: saved.id, kind: meta.kind };
  } finally {
    lock.releaseLock();
  }
}

// ───────── 장부 기준으로 이름 맞추기 ─────────

// 파일 이름만으로는 어느 거래처인지 알 수 없는 정기 청구서들.
const VENDOR_HINTS = [
  [/administration and secretary|123\s*factory/i, /123/],
  [/mandant|hausmann|steuerberat/i, /hausmann/i],
  [/techniker|krankenkasse|sv-beitrag|beitragsbescheid/i, /^\s*tk\s*$/i],
  [/finanzamt|lohnsteuer/i, /finanzamt|zamt/i]
];

function esc_(t) { return String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function hasAmount_(text, n) {
  if (!isFinite(n) || n <= 0) return false;
  const fixed = n.toFixed(2), whole = fixed.split('.')[0], cents = fixed.split('.')[1];
  const grouped = whole.replace(/\B(?=(\d{3})+(?!\d))/g, '#');
  const forms = [whole + '.' + cents, whole + ',' + cents, grouped.replace(/#/g, '.') + ',' + cents, grouped.replace(/#/g, ',') + '.' + cents];
  if (cents.charAt(1) === '0') { forms.push(whole + '.' + cents.charAt(0)); forms.push(whole + ',' + cents.charAt(0)); }
  // 소수점 없는 금액은 날짜나 번호와 헷갈리므로 통화 표시가 붙어 있을 때만 인정한다.
  if (cents === '00' && (new RegExp('(^|[^0-9.,])' + whole + '\\s*(유로|eur|€)', 'i').test(text) || new RegExp('€\\s*' + whole + '(?![0-9.,])').test(text))) return true;
  return forms.some(function (f) { return new RegExp('(^|[^0-9])' + esc_(f) + '(?![0-9])(?![.,][0-9])').test(text); });
}

// 장부의 한 줄이 이 파일(이름 + 원본 글 제목)과 얼마나 맞는지 점수를 매긴다.
function scoreRow_(text, row) {
  // 맥에서 올린 파일 이름은 한글 자모가 풀려 있어(NFD) 장부 글자와 달라 보인다. 합쳐서 비교한다.
  text = String(text).normalize('NFC');
  const t = text.toLowerCase();
  let s = 0;
  if (hasAmount_(t, row.amount)) s += 5;
  const payee = String(row.payee || '').normalize('NFC').toLowerCase().trim();
  if (payee.length >= 2 && payee !== '개인' && new RegExp('(^|[^a-z0-9])' + esc_(payee) + '([^a-z0-9]|$)').test(t)) s += 3;
  VENDOR_HINTS.forEach(function (h) { if (h[0].test(text) && h[1].test(row.payee)) s += 4; });
  const seen = {};
  let words = 0;
  String(row.item + ' ' + row.detail).normalize('NFC').toLowerCase().split(/[\s,()\/·_\-\[\]]+/).forEach(function (w) {
    if (seen[w] || w.length < 2 || /^\d+$/.test(w)) return;
    seen[w] = 1;
    if (t.indexOf(w) < 0) return;
    // 긴 낱말일수록 그 줄만의 이름일 가능성이 높다 ('보험'보다 '법률보호보험').
    if (w.charAt(0) === '#') s += 4; else if (words < 3) { words++; s += w.length >= 4 ? 2 : 1; }
  });
  if (row.date && t.indexOf(row.date.replace(/-/g, '')) >= 0) s += 1;
  return s;
}

function pickRow_(text, rows) {
  if (rows.length === 1) return rows[0];
  let best = null, top = 0, second = 0;
  rows.forEach(function (r) {
    const sc = scoreRow_(text, r);
    if (sc > top) { second = top; top = sc; best = r; } else if (sc > second) second = sc;
  });
  return top > 0 && top > second ? best : null;
}

// 장부에 적힌 이름: "지출 항목명 · 상세 내역"
function label_(row) {
  const item = String(row.item || ''), detail = String(row.detail || '');
  return (item && detail && detail.indexOf(item) < 0 ? item + ' · ' + detail : (detail || item)).slice(0, 120);
}

function reorgIn_(ss, tz, onlyLink) {
  const sh = filesSheet_(ss);
  const range = sh.getDataRange();
  const values = range.getValues();
  const C = {};
  FILE_COLS.forEach(function (c, i) { C[c] = i; });
  for (let r = 0; r < values.length; r++) while (values[r].length < FILE_COLS.length) values[r].push('');
  const ledger = ledgerRows_(ss, tz), store = storeRows_(ss);
  const byLink = {};
  for (let r = 1; r < values.length; r++) {
    const link = String(values[r][C['원본 링크']] || '');
    if (!values[r][0] || !link || (onlyLink && link !== onlyLink)) continue;
    (byLink[link] = byLink[link] || []).push(r);
  }
  let changed = 0;
  const loose = [];
  const put = function (r, m) {
    const v = values[r];
    const before = [v[C['종류']], day_(v[C['날짜']], tz), v[C['제목']], v[C['금액(EUR)']], v[C['지급 방법']], v[C['카테고리']], v[C['지급처']]].join('|');
    const after = [m.kind, m.date, m.title, m.amount, m.method, m.category, m.payee].join('|');
    // 자동 표시는 자동으로만 붙이고 뗀다. 사람이 적은 확인 메모는 건드리지 않는다.
    const was = String(v[C['확인 필요']] || '');
    const now = m.check ? (was && was !== CHECK_ROW ? was : CHECK_ROW) : (was === CHECK_ROW ? '' : was);
    if (was !== now) { v[C['확인 필요']] = now; if (before === after) changed++; }
    if (before === after) return;
    if (String(v[C['제목']]) !== m.title) { v[C['제목(EN)']] = ''; v[C['제목(DE)']] = ''; }
    v[C['종류']] = m.kind; v[C['날짜']] = Utilities.parseDate(m.date, tz, 'yyyy-MM-dd'); v[C['제목']] = m.title; v[C['금액(EUR)']] = m.amount;
    v[C['지급 방법']] = m.method; v[C['카테고리']] = m.category; v[C['지급처']] = m.payee;
    changed++;
  };
  const kindOf = function (rows) { return rows.every(function (x) { return x.method === '현금'; }) ? '현금 지출' : '지출 증빙'; };
  Object.keys(byLink).forEach(function (link) {
    const files = byLink[link];
    const rows = ledger.filter(function (x) { return x.link === link; });
    if (!rows.length) {
      if (store.some(function (x) { return x.link === link; })) return;
      files.forEach(function (r) {
        const v = values[r];
        if (String(v[C['종류']]) !== '기타') return;
        const text = String(v[C['제목']] + ' ' + v[C['원본 제목']] + ' ' + v[C['파일명']]).normalize('NFC');
        const kind = /매입/.test(text) ? '매입 인보이스' : (/sumup|정산금액/i.test(text) ? '매출 정산서' : '');
        if (kind) { v[C['종류']] = kind; changed++; }
      });
      return;
    }
    const used = {}, rest = [];
    files.forEach(function (r) {
      const v = values[r];
      const row = pickRow_(v[C['파일명']] + ' ' + v[C['원본 제목']], rows);
      if (!row) { rest.push(r); return; }
      put(r, { kind: kindOf([row]), date: row.date || day_(v[C['날짜']], tz), title: label_(row), amount: used[row.key] || !isFinite(row.amount) ? '' : Math.round(row.amount * 100) / 100,
        method: row.method, category: row.cat, payee: row.payee });
      used[row.key] = 1;
    });
    if (!rest.length) return;
    const open = rows.filter(function (x) { return !used[x.key]; });
    const base = open.length ? open : rows;
    const sum = open.reduce(function (a, x) { return a + (isFinite(x.amount) ? x.amount : 0); }, 0);
    const names = [];
    base.forEach(function (x) { const n = x.detail || x.item; if (n && names.indexOf(n) < 0) names.push(n); });
    const title = names.length === 1 ? label_(base[0]) : names.join(' / ').slice(0, 120);
    rest.forEach(function (r, i) {
      put(r, { kind: kindOf(base), date: base[0].date || day_(values[r][C['날짜']], tz), title: title, amount: i === 0 && open.length ? Math.round(sum * 100) / 100 : '',
        method: uniq_(base.map(function (x) { return x.method; })), category: uniq_(base.map(function (x) { return x.cat; })), payee: uniq_(base.map(function (x) { return x.payee; })), check: names.length > 1 });
      if (names.length > 1) loose.push({ file: String(values[r][C['파일명']]), link: link, title: title });
    });
  });
  if (changed) sh.getRange(1, 1, values.length, FILE_COLS.length).setValues(values);
  return { changed: changed, loose: loose };
}

// 자료 한 건에 메모를 달거나(file.note) 자료실에서 뺀다(file.remove: 드라이브 휴지통으로 옮기고 줄을 지운다).
function fileEdit_(action, req) {
  const id = String(req.id || '').trim();
  if (!id) return { ok: false, error: 'bad_request' };
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
    const sh = filesSheet_(ss);
    const values = sh.getDataRange().getValues();
    let r = -1;
    for (let k = 1; k < values.length; k++) if (String(values[k][0] || '').trim() === id) { r = k; break; }
    if (r < 0) return { ok: false, error: 'not_found' };
    if (action === 'file.remove') {
      DriveApp.getFileById(id).setTrashed(true);
      sh.deleteRow(r + 1);
      return { ok: true };
    }
    if (req.hint !== undefined) sh.getRange(r + 1, FILE_COLS.indexOf('원본 제목') + 1).setValue(clean_(req.hint, 150));
    if (req.check !== undefined) sh.getRange(r + 1, FILE_COLS.indexOf('확인 필요') + 1).setValue(clean_(req.check, 150));
    SpreadsheetApp.flush();
    const link = String(values[r][FILE_COLS.indexOf('원본 링크')] || '');
    if (link) reorgIn_(ss, tz, link);
    return { ok: true };
  } finally {
    lock.releaseLock();
  }
}

// 자료 탭 전체를 장부 기준으로 다시 맞추고 날짜순으로 정렬한다.
function filesReorg_() {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
    const res = reorgIn_(ss, tz, '');
    SpreadsheetApp.flush();
    const sh = filesSheet_(ss);
    const last = sh.getLastRow();
    if (last > 2) sh.getRange(2, 1, last - 1, FILE_COLS.length).sort([{ column: 3, ascending: true }, { column: 4, ascending: true }]);
    return { ok: true, changed: res.changed, loose: res.loose.slice(0, 60) };
  } finally {
    lock.releaseLock();
  }
}

// 현금 장부: "현금 매출 및 보유" 탭을 날짜, 내용, 금액, 잔액으로 돌려준다. lang이 en/de면 내용을 옮겨 함께 준다.
function cashList_(lang) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const tz = ss.getSpreadsheetTimeZone() || 'Europe/Berlin';
  const sh = ss.getSheetByName(CASH_NAME);
  const rows = [];
  let balance = 0, remaining = 0;
  if (sh && sh.getLastRow() > 1) {
    const values = sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues();
    values.forEach(function (v) {
      const text = String(v[1] || '').replace(/\s+/g, ' ').trim();
      if (!text || v[2] === '' || !isFinite(Number(v[2]))) return;
      const amount = Math.round(Number(v[2]) * 100) / 100;
      balance = Math.round((balance + amount) * 100) / 100;
      rows.push({ date: day_(v[0], tz), text: text, amount: amount, balance: balance, kind: amount < 0 ? '현금 지출' : '현금 매출' });
    });
    if (lang === 'en' || lang === 'de') {
      const cache = CacheService.getScriptCache();
      let budget = TRANSLATE_PER_CALL;
      rows.forEach(function (x) {
        const key = 'tr:' + lang + ':' + Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, x.text, Utilities.Charset.UTF_8));
        let t = cache.get(key);
        if (!t && budget > 0) { budget--; t = LanguageApp.translate(x.text, 'ko', lang); cache.put(key, t, 21600); }
        if (t) x.textT = t; else remaining++;
      });
    }
  }
  return { ok: true, rows: rows, balance: balance, remaining: remaining };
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

function saveFile_(ss, tz, meta, file, keepName) {
  const type = String(file.type || '');
  const ext = FILE_TYPES[type];
  if (!ext && !keepName) throw new Error('올릴 수 없는 파일 형식입니다: ' + type);
  const data = String(file.data || '');
  if (!data || data.length > MAX_FILE_B64) throw new Error('파일이 비었거나 너무 큽니다.');
  const bytes = Utilities.base64Decode(data);
  const safe = function (s) { return String(s).replace(/[\\\/:*?"<>|#%]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60); };
  const name = keepName ? String(meta.name).replace(/[\\\/:*?"<>|]+/g, ' ').trim().slice(0, 150) : meta.date.replace(/-/g, '') + '_' + safe(meta.kind) + '_' + safe(meta.title) +
    (meta.amount !== '' && isFinite(Number(meta.amount)) ? '_' + Number(meta.amount).toFixed(2) + (meta.currency || 'EUR') : '') + '.' + ext;
  const f = folderFor_(meta.date.slice(0, 7)).createFile(Utilities.newBlob(bytes, type, name));
  const sh = filesSheet_(ss);
  const values = sh.getDataRange().getValues();
  const r = nextRow_(values, [0]);
  const row = [f.getId(), meta.kind, Utilities.parseDate(meta.date, tz, 'yyyy-MM-dd'), meta.title,
    meta.amount === '' || (meta.currency && meta.currency !== 'EUR') ? '' : Number(meta.amount), name, type, Math.round(bytes.length / 1024), meta.by || '', new Date(), f.getUrl(),
    meta.method || '', meta.category || '', meta.payee || '', meta.source || '', meta.sourceId || '', '', '', meta.sourceTitle || ''];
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
        sizeKb: Number(v[7]) || 0, by: String(v[8] || ''), at: stamp_(v[9], tz),
        method: String(v[11] || ''), category: String(v[12] || ''), payee: String(v[13] || ''), source: flowLink_(v[14]),
        titleEn: String(v[16] || ''), titleDe: String(v[17] || ''), check: String(v[19] || '')
      });
    }
  }
  files.sort(function (a, b) { return a.date < b.date ? 1 : a.date > b.date ? -1 : (a.at < b.at ? 1 : -1); });
  return { ok: true, files: files.slice(0, 2000) };
}

// 제목을 영어나 독일어로 옮겨 자료 탭에 적어 둔다 (구글 번역, 한 번에 60건). 남은 건수를 돌려준다.
function filesTranslate_(lang) {
  if (!LANG_COL[lang]) return { ok: false, error: 'bad_request' };
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss.getSheetByName(FILES_NAME)) return { ok: true, remaining: 0, translated: 0 };
    const sh = filesSheet_(ss);
    const values = sh.getDataRange().getValues();
    const col = FILE_COLS.indexOf(LANG_COL[lang]);
    let done = 0, remaining = 0;
    const memo = {};
    for (let r = 1; r < values.length; r++) {
      const title = String(values[r][3] || '').trim();
      if (!String(values[r][0] || '').trim() || !title || String(values[r][col] || '').trim()) continue;
      if (done >= TRANSLATE_PER_CALL) { remaining++; continue; }
      if (!memo[title]) memo[title] = LanguageApp.translate(title, 'ko', lang);
      sh.getRange(r + 1, col + 1).setValue(memo[title]);
      done++;
    }
    SpreadsheetApp.flush();
    return { ok: true, translated: done, remaining: remaining };
  } finally {
    lock.releaseLock();
  }
}

// 편집기에서 한 번 실행하면 이 코드가 쓰는 권한(시트, 드라이브, 번역)을 한꺼번에 승인받는다.
function authorize() {
  // 시트, 드라이브(파일 만들기 포함), 번역 권한을 모두 요청한다.
  try { ScriptApp.requireAllScopes(ScriptApp.AuthMode.FULL); } catch (err) {}
  const name = SpreadsheetApp.getActiveSpreadsheet().getName();
  const probe = DriveApp.createFile('bpd-권한-확인.txt', 'ok');
  probe.setTrashed(true);
  PropertiesService.getScriptProperties().getProperty('ROOT_FOLDER');
  LanguageApp.translate('확인', 'ko', 'en');
  return name;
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

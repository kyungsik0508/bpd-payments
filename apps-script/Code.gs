/**
 * BPD 입금 요청 웹페이지와 회계 시트를 잇는 코드.
 *
 * 쓰는 법
 * 1. 아래 PASSCODE 를 원하는 비밀번호로 바꾼다. (대표님이 웹페이지에서 입력할 값)
 * 2. 오른쪽 위 [배포] > [새 배포] > 유형 "웹 앱"
 *    - 다음 사용자 인증 정보로 실행: 나
 *    - 액세스 권한이 있는 사용자: 모든 사용자
 * 3. 배포 후 나오는 "웹 앱 URL" (https://script.google.com/macros/s/.../exec) 을 Claude 에게 알려준다.
 *
 * 비밀번호를 바꾸면 [배포] > [배포 관리] > 연필 아이콘 > 버전 "새 버전" 으로 다시 배포해야 반영된다.
 */
const PASSCODE = '여기에-비밀번호';

const SHEET_NAME = '입금 요청';
const COLS = {
  id: 'ID', status: '상태', due: '마감일', title: '항목', amount: '금액(EUR)',
  payee: '받는 곳', account: 'IBAN', bank: '은행/BIC', ref: '송금 메모',
  feeNote: '늦으면 생기는 일', memo: '메모', sourceUrl: '증빙자료 링크',
  seenAt: '확인 시각', paidAt: '완료 시각', createdAt: '등록일'
};
const STATUS_TO_KEY = { '요청': 'open', '확인': 'seen', '완료': 'paid' };
const KEY_TO_STATUS = { open: '요청', seen: '확인', paid: '완료' };
const LEDGER_NAME = /^\d{4} 지출 내역$/;  // 완료하면 처리 유무를 함께 체크할 탭
const DEFAULT_DUE_DAYS = 7;   // 마감일을 비워 두면 등록일에서 이만큼 뒤로 잡는다
const MAX_FAILS = 20;        // 틀린 비밀번호가 10분 안에 이만큼 쌓이면
const LOCK_SECONDS = 600;    // 10분 동안 모든 요청을 막는다

function doGet() {
  return json_({ ok: true, service: 'bpd-payments' });
}

function doPost(e) {
  let req = {};
  try {
    req = JSON.parse((e && e.postData && e.postData.contents) || '{}');
  } catch (err) {
    return json_({ ok: false, error: 'bad_request' });
  }
  if (PASSCODE === '여기에-비밀번호' || !PASSCODE) {
    return json_({ ok: false, error: 'not_configured' });
  }
  const cache = CacheService.getScriptCache();
  const fails = Number(cache.get('fails') || 0);
  if (fails >= MAX_FAILS) return json_({ ok: false, error: 'locked' });
  if (String(req.pass || '') !== PASSCODE) {
    cache.put('fails', String(fails + 1), LOCK_SECONDS);
    return json_({ ok: false, error: 'wrong_pass' });
  }

  try {
    if (req.action === 'list') return json_(list_());
    if (req.action === 'set') return json_(setStatus_(String(req.id || ''), String(req.status || '')));
    return json_({ ok: false, error: 'unknown_action' });
  } catch (err) {
    return json_({ ok: false, error: 'server_error', message: String(err && err.message || err) });
  }
}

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

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

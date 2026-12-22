/**
 * 광주시 청년지원센터 - 프로그램 참가자 출석 등록 시스템
 * Google Apps Script 백엔드 (apps-script/Code.gs)
 *
 * [시트 구성]
 * 1. 프로그램목록: 생성일시 | 프로그램코드 | 프로그램명 | 프로그램일자 | 프로그램시간 | 강사명 | 출석부명단 | 다회차여부 | 위치제한여부 | 장소명 | 위도 | 경도 | 허용반경 | 담당자확인코드 | 재료수령동의여부
 * 2. 참가자명단:   등록날짜 | 등록시간 | 프로그램코드 | 프로그램명 | 참가자명 | 청년구분 | 생년월일 | 성별 | 개인정보 동의 | 재료수령 동의 | 연령구분 | 기기ID | 출석상태 | 비고
 */

const SHEET_PROGRAMS = '프로그램목록';
const SHEET_PARTICIPANTS = '참가자명단';

const PROGRAM_HEADERS = [
  '생성일시',
  '프로그램코드',
  '프로그램명',
  '프로그램일자',
  '프로그램시간',
  '강사명',
  '출석부명단',
  '다회차여부',
  '위치제한여부',
  '장소명',
  '위도',
  '경도',
  '허용반경',
  '담당자확인코드',
  '재료수령동의여부',
];

const PARTICIPANT_HEADERS = [
  '등록날짜',
  '등록시간',
  '프로그램코드',
  '프로그램명',
  '참가자명',
  '청년구분',
  '생년월일',
  '성별',
  '개인정보 동의',
  '재료수령 동의',
  '연령구분',
  '기기ID',
  '출석상태',
  '비고',
];

const TIMEZONE = 'Asia/Seoul';
const ADMIN_PASSWORD_PROPERTY_KEY = 'ADMIN_PASSWORD';
const DEFAULT_ADMIN_PASSWORD = '1234';
const PROGRAM_CACHE_PREFIX = 'program_v1_';
const PROGRAM_META_CACHE_PREFIX = 'program_meta_v1_';
const PROGRAM_LIST_CACHE_KEY = 'program_list_v1';
const PROGRAM_CACHE_TTL_SEC = 480; // 8분 캐싱 (5~10분 범위)
const MAX_CACHE_VALUE_LENGTH = 95000;
const WEEKDAY_LABELS = ['일', '월', '화', '수', '목', '금', '토'];

// 단일 요청 실행 컨텍스트 내 시트 조회 캐시
var _executionSs = null;
var _executionSheetMap = {};

const ERROR_MSG_NOT_IN_ROSTER = '출석부에 등록되어있지 않은 정보입니다.';
const ERROR_MSG_DEVICE_DUPLICATE = '이미 이 기기에서 출석 등록이 완료되었습니다.';
const ERROR_MSG_PARTICIPANT_DUPLICATE = '이미 출석 처리가 완료된 참가자입니다.';
const ERROR_MSG_GPS_FAILED = '위치 정보를 확인할 수 없습니다. 스마트폰의 위치(GPS) 권한을 허용해주세요.';
const ERROR_MSG_INVALID_MANAGER_CODE = '담당자 확인 코드가 일치하지 않습니다.';
const ERROR_MSG_BEFORE_CLASS = '수업 시작 전입니다.';
const ERROR_MSG_AFTER_CLASS = '수업이 종료되었습니다.';
const MANUAL_CONFIRM_NOTE = '담당자 수동확인';

/**
 * 관리자 비밀번호 검증
 * - 스크립트 속성(ADMIN_PASSWORD)이 설정되어 있으면 해당 값을 사용하고, 미설정 시 기본값('1234') 사용
 */
function verifyAdminPassword(providedPassword) {
  const savedPassword =
    PropertiesService.getScriptProperties().getProperty(ADMIN_PASSWORD_PROPERTY_KEY) ||
    DEFAULT_ADMIN_PASSWORD;

  const input = String(providedPassword || '');
  if (input !== savedPassword) {
    return {
      ok: false,
      status: 'unauthorized',
      message: '관리자 비밀번호가 일치하지 않습니다.',
    };
  }
  return { ok: true };
}

/**
 * GET 요청 처리
 * - ?action=getProgram&code=gjyouth-XXXXXX[&deviceId=...&deviceFingerprint=...&attendanceDate=...]
 */
function doGet(e) {
  try {
    const params = (e && e.parameter) || {};
    const action = String(params.action || '').trim();

    if (action === 'getProgram') {
      const code = String(params.code || '').trim();
      if (!code) {
        return createJsonResponse({
          status: 'error',
          message: '프로그램 코드가 필요합니다.',
        });
      }
      return handleGetProgram(
        code,
        String(params.deviceId || '').trim(),
        String(params.deviceFingerprint || '').trim(),
        String(params.attendanceDate || '').trim()
      );
    }

    return createJsonResponse({
      status: 'error',
      message: '지원하지 않는 요청(action)입니다.',
    });
  } catch (err) {
    return createJsonResponse({
      status: 'error',
      message: '서버 처리 중 오류가 발생했습니다: ' + err.message,
    });
  }
}

/**
 * POST 요청 처리
 * - 읽기 전용 액션(verifyAdmin / listPrograms / verifyManagerCode)은 Lock 없이 즉시 처리
 * - 쓰기/등록 액션(createProgram / updateProgram / deleteProgram / registerParticipant)만
 *   필요 구간에서 LockService를 사용해 동시 접속 충돌 방지
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return createJsonResponse({
        status: 'error',
        message: '요청 데이터가 비어 있습니다.',
      });
    }

    const payload = JSON.parse(e.postData.contents);
    const action = String(payload.action || '').trim();

    if (
      action === 'verifyAdmin' ||
      action === 'listPrograms' ||
      action === 'listParticipants' ||
      action === 'addParticipantAdmin' ||
      action === 'updateParticipantAdmin' ||
      action === 'deleteParticipantAdmin' ||
      action === 'createProgram' ||
      action === 'updateProgram' ||
      action === 'deleteProgram'
    ) {
      const auth = verifyAdminPassword(payload.adminPassword);
      if (!auth.ok) {
        return createJsonResponse({
          status: auth.status,
          message: auth.message,
        });
      }

      if (action === 'verifyAdmin') {
        return createJsonResponse({
          status: 'success',
          message: '관리자 인증이 완료되었습니다.',
        });
      }
      if (action === 'listPrograms') {
        return handleListPrograms();
      }
      if (action === 'listParticipants') {
        return handleListParticipants(payload);
      }
      if (action === 'addParticipantAdmin') {
        return withScriptLock(function () {
          return handleAddParticipantAdmin(payload);
        });
      }
      if (action === 'updateParticipantAdmin') {
        return withScriptLock(function () {
          return handleUpdateParticipantAdmin(payload);
        });
      }
      if (action === 'deleteParticipantAdmin') {
        return withScriptLock(function () {
          return handleDeleteParticipantAdmin(payload);
        });
      }
      if (action === 'createProgram') {
        return withScriptLock(function () {
          return handleCreateProgram(payload);
        });
      }
      if (action === 'updateProgram') {
        return withScriptLock(function () {
          return handleUpdateProgram(payload);
        });
      }
      if (action === 'deleteProgram') {
        return withScriptLock(function () {
          return handleDeleteProgram(payload);
        });
      }
    }

    if (action === 'verifyManagerCode') {
      return handleVerifyManagerCode(payload);
    }

    if (action === 'registerParticipant') {
      return handleRegisterParticipant(payload);
    }

    return createJsonResponse({
      status: 'error',
      message: '지원하지 않는 요청(action)입니다.',
    });
  } catch (err) {
    return createJsonResponse({
      status: 'error',
      message: '서버 처리 중 오류가 발생했습니다: ' + err.message,
    });
  }
}

/**
 * 쓰기 임계 구역 전용 ScriptLock 헬퍼
 */
function withScriptLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(30000);
  try {
    return fn();
  } finally {
    try {
      lock.releaseLock();
    } catch (releaseErr) {
      // Lock 미획득 시 예외 무시
    }
  }
}

/**
 * 시트 조회 또는 자동 생성 (실행 컨텍스트 내 캐싱 + 누락된 우측 헤더 열 자동 보완)
 */
function getOrCreateSheet(sheetName, headers) {
  if (_executionSheetMap[sheetName]) {
    return _executionSheetMap[sheetName];
  }

  if (!_executionSs) {
    _executionSs = SpreadsheetApp.getActiveSpreadsheet();
  }
  let sheet = _executionSs.getSheetByName(sheetName);

  if (!sheet) {
    sheet = _executionSs.insertSheet(sheetName);
    const headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setValues([headers]);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#f1f5f9');
    sheet.setFrozenRows(1);
  } else if (sheet.getLastRow() === 0) {
    const headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setValues([headers]);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#f1f5f9');
    sheet.setFrozenRows(1);
  } else if (sheetName === SHEET_PARTICIPANTS) {
    migrateParticipantSheetColumnsIfNeeded(sheet, headers);
  } else if (sheet.getLastColumn() < headers.length) {
    const existingColCount = sheet.getLastColumn();
    const missingHeaders = headers.slice(existingColCount);
    const missingRange = sheet.getRange(1, existingColCount + 1, 1, missingHeaders.length);
    missingRange.setValues([missingHeaders]);
    missingRange.setFontWeight('bold');
    missingRange.setBackground('#f1f5f9');
  }

  _executionSheetMap[sheetName] = sheet;
  return sheet;
}

/**
 * 기존 참가자명단 시트의 헤더 순서/이름이 최신 PARTICIPANT_HEADERS와 다를 경우
 * 기존 데이터를 손실 없이 새 칼럼 순서로 자동 재배치
 */
function canonicalizeParticipantHeaderName(raw) {
  var key = String(raw || '').replace(/\s+/g, '');
  if (key === '개인정보동의') return '개인정보 동의';
  if (key === '재료수령동의') return '재료수령 동의';
  if (key === '청년대상' || key === '청년구분') return '청년구분';
  return String(raw || '').trim();
}

function migrateParticipantSheetColumnsIfNeeded(sheet, targetHeaders) {
  const lastCol = sheet.getLastColumn();
  if (lastCol === 0) return;

  const currentHeaders = sheet
    .getRange(1, 1, 1, lastCol)
    .getValues()[0]
    .map(function (h) {
      return String(h || '').trim();
    });

  // 이미 정확히 일치하면 추가 시트 작업 없이 즉시 종료
  var isExactMatch = currentHeaders.length === targetHeaders.length;
  if (isExactMatch) {
    for (var i = 0; i < targetHeaders.length; i++) {
      if (currentHeaders[i] !== targetHeaders[i]) {
        isExactMatch = false;
        break;
      }
    }
  }
  if (isExactMatch) return;

  // 기존 헤더 -> 인덱스 매핑
  var sourceIndexByHeader = {};
  for (var c = 0; c < currentHeaders.length; c++) {
    var canonical = canonicalizeParticipantHeaderName(currentHeaders[c]);
    if (canonical && sourceIndexByHeader[canonical] === undefined) {
      sourceIndexByHeader[canonical] = c;
    }
  }

  const lastRow = sheet.getLastRow();
  const remappedRows = [targetHeaders];

  if (lastRow >= 2) {
    const oldData = sheet.getRange(2, 1, lastRow - 1, lastCol).getValues();
    const currentYear = getCurrentKstYear();
    for (var r = 0; r < oldData.length; r++) {
      var oldRow = oldData[r];
      var newRow = [];
      for (var t = 0; t < targetHeaders.length; t++) {
        var headerName = targetHeaders[t];
        var srcIdx = sourceIndexByHeader[headerName];
        var val = srcIdx !== undefined ? oldRow[srcIdx] : '';

        if (headerName === '등록날짜') {
          if ((val === '' || val === null || val === undefined) && sourceIndexByHeader['출석일자'] !== undefined) {
            val = oldRow[sourceIndexByHeader['출석일자']];
          }
          val = normalizeDateToIso(val, currentYear);
        } else if (headerName === '등록시간') {
          val = normalizeSheetTimeCell(val);
        } else if (headerName === '생년월일') {
          val = normalizeBirthDate(val);
        } else {
          val = normalizeSheetTextCell(val);
        }
        newRow.push(val);
      }
      remappedRows.push(newRow);
    }
  }

  // 기존 열이 더 많으면 초과 열 삭제
  if (lastCol > targetHeaders.length) {
    sheet.deleteColumns(targetHeaders.length + 1, lastCol - targetHeaders.length);
  }

  const fullRange = sheet.getRange(1, 1, remappedRows.length, targetHeaders.length);
  fullRange.setNumberFormat('@');
  fullRange.setValues(remappedRows);

  const headerRange = sheet.getRange(1, 1, 1, targetHeaders.length);
  headerRange.setFontWeight('bold');
  headerRange.setBackground('#f1f5f9');
  sheet.setFrozenRows(1);
}

/**
 * Apps Script 편집기에서 직접 선택 후 [실행] 버튼으로
 * 참가자명단 시트 칼럼을 새 14열 순서로 즉시 정리할 때 사용하는 수동 실행 함수
 */
function syncParticipantSheetNow() {
  _executionSheetMap = {};
  getOrCreateSheet(SHEET_PARTICIPANTS, PARTICIPANT_HEADERS);
  SpreadsheetApp.flush();
}

/**
 * 프로그램 캐시 관리 헬퍼 (CacheService.getScriptCache)
 */
function getProgramCacheKey(code) {
  return PROGRAM_CACHE_PREFIX + String(code || '').trim();
}

function getProgramMetaCacheKey(code) {
  return PROGRAM_META_CACHE_PREFIX + String(code || '').trim();
}

function getCachedProgram(code) {
  try {
    const raw = CacheService.getScriptCache().get(getProgramCacheKey(code));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    return null;
  }
}

function getCachedProgramMeta(code) {
  try {
    const raw = CacheService.getScriptCache().get(getProgramMetaCacheKey(code));
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    return null;
  }
}

function buildPublicProgramMetadata(program) {
  const dates = parseProgramDates(
    Array.isArray(program.dates) && program.dates.length > 0 ? program.dates : program.date,
    extractYearFromDateLike(program.createdAt)
  );
  const displayDates = dates.map(formatDateToShortKorean);
  return {
    code: program.code,
    name: program.name,
    date: dates.join(', '),
    dates: dates,
    displayDate: displayDates.join(', '),
    displayDates: displayDates,
    time: program.time,
    instructor: program.instructor,
    rosterCount: Array.isArray(program.roster) ? program.roster.length : Number(program.rosterCount) || 0,
    isMultiSession: Boolean(program.isMultiSession),
    locationEnabled: Boolean(program.locationEnabled),
    locationName: program.locationName || '',
    latitude: program.latitude || '',
    longitude: program.longitude || '',
    allowedRadius: Number(program.allowedRadius) || 300,
    hasManagerCode:
      typeof program.hasManagerCode === 'boolean'
        ? program.hasManagerCode
        : Boolean(program.managerCode),
    materialConsentEnabled: program.materialConsentEnabled !== false,
  };
}

function putProgramInCache(program) {
  if (!program || !program.code) return;
  try {
    const cache = CacheService.getScriptCache();
    const metaJson = JSON.stringify(buildPublicProgramMetadata(program));
    if (metaJson.length <= MAX_CACHE_VALUE_LENGTH) {
      cache.put(getProgramMetaCacheKey(program.code), metaJson, PROGRAM_CACHE_TTL_SEC);
    }
    const fullJson = JSON.stringify(program);
    if (fullJson.length <= MAX_CACHE_VALUE_LENGTH) {
      cache.put(getProgramCacheKey(program.code), fullJson, PROGRAM_CACHE_TTL_SEC);
    }
  } catch (err) {
    // 캐시 용량 초과 또는 일시적 오류는 무시하고 정상 동작 유지
  }
}

function invalidateProgramCache(code) {
  try {
    const cache = CacheService.getScriptCache();
    const keysToRemove = [PROGRAM_LIST_CACHE_KEY];
    if (code) {
      keysToRemove.push(getProgramCacheKey(code));
      keysToRemove.push(getProgramMetaCacheKey(code));
    }
    cache.removeAll(keysToRemove);
  } catch (err) {
    // 캐시 삭제 오류 무시
  }
}

/**
 * 불리언 플래그 파싱 ('Y' / 'TRUE' / true -> true)
 */
function parseBoolFlag(val) {
  if (val === true) return true;
  const s = String(val || '').trim().toUpperCase();
  return s === 'Y' || s === 'TRUE' || s === '1' || s === 'YES';
}

function parseOptionalBoolFlag(val, defaultVal) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultVal;
  }
  return parseBoolFlag(val);
}

function toSheetFlag(val) {
  return parseBoolFlag(val) ? 'Y' : 'N';
}

function getCurrentKstYear() {
  return Number(Utilities.formatDate(new Date(), TIMEZONE, 'yyyy'));
}

function getTodayIsoKst(dateObj) {
  return Utilities.formatDate(dateObj || new Date(), TIMEZONE, 'yyyy-MM-dd');
}

function isDateObject(val) {
  return Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime());
}

function extractYearFromDateLike(raw) {
  if (isDateObject(raw)) {
    return Number(Utilities.formatDate(raw, TIMEZONE, 'yyyy'));
  }
  var s = String(raw || '').trim().replace(/^'+/, '');
  var m = s.match(/^(\d{4})[-/.년]/);
  if (m) {
    var y = parseInt(m[1], 10);
    if (y >= 2000 && y <= 2100) return y;
  }
  return getCurrentKstYear();
}

function pad2(n) {
  var s = String(Number(n));
  return s.length < 2 ? '0' + s : s;
}

function isValidCalendarDate(year, month, day) {
  if (isNaN(year) || isNaN(month) || isNaN(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  var maxDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= maxDays;
}

/**
 * 다양한 날짜 입력(Date 객체, yyyy-MM-dd, yyyy. MM. dd., yyyy/MM/dd, 12/22(화), 12/22 등)을
 * 반드시 yyyy-MM-dd 문자열로 정규화 (Asia/Seoul 기준)
 * - 연도가 없는 MM/DD 형식은 referenceYear(프로그램 생성 연도 또는 오늘 KST 연도)로 보정
 */
function normalizeDateToIso(token, referenceYear) {
  if (token === null || token === undefined || token === '') return '';

  if (isDateObject(token)) {
    return Utilities.formatDate(token, TIMEZONE, 'yyyy-MM-dd');
  }

  var s = String(token).trim().replace(/^'+/, '').trim();
  if (!s) return '';

  // ISO 타임스탬프 (예: 2026-12-22T00:00:00.000Z)
  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    var parsedIso = new Date(s);
    if (!isNaN(parsedIso.getTime())) {
      return Utilities.formatDate(parsedIso, TIMEZONE, 'yyyy-MM-dd');
    }
  }

  // 뒤쪽 요일 괄호 제거 (예: "2026-12-22 (화)", "12/22(화)")
  var cleaned = s.replace(/\s*\([일월화수목금토]\)\s*$/, '').trim();
  // 뒤쪽 시간 제거 (예: "2026-12-22 14:00:00")
  cleaned = cleaned.replace(/\s+\d{1,2}:\d{2}(?::\d{2})?$/, '').trim();

  var year, month, day;

  // 1) YYYY-MM-DD / YYYY/MM/DD / YYYY. MM. DD.
  var fullMatch = cleaned.match(/^(\d{4})[-/.]\s*(\d{1,2})[-/.]\s*(\d{1,2})\.?$/);
  if (fullMatch) {
    year = parseInt(fullMatch[1], 10);
    month = parseInt(fullMatch[2], 10);
    day = parseInt(fullMatch[3], 10);
    if (isValidCalendarDate(year, month, day)) {
      return year + '-' + pad2(month) + '-' + pad2(day);
    }
  }

  // 2) YYYY년 M월 D일
  var korFullMatch = cleaned.match(/^(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일?$/);
  if (korFullMatch) {
    year = parseInt(korFullMatch[1], 10);
    month = parseInt(korFullMatch[2], 10);
    day = parseInt(korFullMatch[3], 10);
    if (isValidCalendarDate(year, month, day)) {
      return year + '-' + pad2(month) + '-' + pad2(day);
    }
  }

  // 3) 연도 없는 M/D, M-D, M.D, M월 D일 (예: "12/22(화)", "12/22")
  var fallbackYear = Number(referenceYear) || getCurrentKstYear();
  var shortMatch = cleaned.match(/^(\d{1,2})[-/.]\s*(\d{1,2})\.?$/);
  if (!shortMatch) {
    shortMatch = cleaned.match(/^(\d{1,2})월\s*(\d{1,2})일?$/);
  }
  if (shortMatch) {
    month = parseInt(shortMatch[1], 10);
    day = parseInt(shortMatch[2], 10);
    if (isValidCalendarDate(fallbackYear, month, day)) {
      return fallbackYear + '-' + pad2(month) + '-' + pad2(day);
    }
  }

  return s;
}

function normalizeIsoDateToken(token, referenceYear) {
  return normalizeDateToIso(token, referenceYear);
}

/**
 * yyyy-MM-dd -> 화면 표시용 M/D(요일) 변환 (예: 2026-12-22 -> 12/22(화))
 */
function formatDateToShortKorean(dateStr, referenceYear) {
  var iso = normalizeDateToIso(dateStr, referenceYear);
  var match = String(iso || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(dateStr || '').trim();
  var year = parseInt(match[1], 10);
  var month = parseInt(match[2], 10);
  var day = parseInt(match[3], 10);
  var weekday = WEEKDAY_LABELS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return month + '/' + day + '(' + weekday + ')';
}

/**
 * 프로그램 일자 파싱 (단일/복수 날짜 지원 + yyyy-MM-dd 정규화 + 중복 제거 + 오름차순 정렬)
 */
function parseProgramDates(raw, referenceYear) {
  var fallbackYear = Number(referenceYear) || getCurrentKstYear();
  var items = [];
  if (isDateObject(raw)) {
    items = [normalizeDateToIso(raw, fallbackYear)];
  } else if (Array.isArray(raw)) {
    items = raw.map(function (item) {
      return normalizeDateToIso(item, fallbackYear);
    });
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    items = raw.split(/[,\r\n]+/).map(function (item) {
      return normalizeDateToIso(item, fallbackYear);
    });
  }
  var seen = {};
  var result = [];
  for (var i = 0; i < items.length; i++) {
    var d = items[i];
    if (d && !seen[d]) {
      seen[d] = true;
      result.push(d);
    }
  }
  result.sort();
  return result;
}

/**
 * 시트 셀 값을 안전한 문자열로 정규화 (Date 객체 자동 변환 포함)
 */
function normalizeSheetTimestampCell(val) {
  if (isDateObject(val)) {
    return Utilities.formatDate(val, TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  }
  return String(val || '').trim().replace(/^'+/, '');
}

function normalizeSheetTextCell(val) {
  if (val === null || val === undefined) return '';
  return String(val).trim().replace(/^'+/, '');
}

/**
 * 시트 행 저장 시 날짜 등이 자동 서식 변환되지 않도록 텍스트 서식('@') 선적용 후 일괄 기록
 */
function writeRowAsPlainText(sheet, rowIndex, rowValues) {
  const stringRow = rowValues.map(function (cell) {
    if (cell === null || cell === undefined) return '';
    return String(cell);
  });
  const targetRange = sheet.getRange(rowIndex, 1, 1, stringRow.length);
  targetRange.setNumberFormat('@');
  targetRange.setValues([stringRow]);
}

const VALID_YOUTH_TARGETS = ['거주', '재직', '재학', '활동'];

/**
 * 청년구분 정규화 (거주/재직/재학/활동 중복 선택 지원 -> '거주, 재직' 형식)
 */
function normalizeYouthTarget(raw) {
  var tokens = [];
  if (Array.isArray(raw)) {
    tokens = raw;
  } else {
    var str = normalizeSheetTextCell(raw);
    if (!str) return '';
    tokens = str.split(/[,\/·\s]+/);
  }
  var selectedSet = {};
  for (var i = 0; i < tokens.length; i++) {
    var t = normalizeSheetTextCell(tokens[i]);
    if (VALID_YOUTH_TARGETS.indexOf(t) !== -1) {
      selectedSet[t] = true;
    }
  }
  var ordered = [];
  for (var j = 0; j < VALID_YOUTH_TARGETS.length; j++) {
    var item = VALID_YOUTH_TARGETS[j];
    if (selectedSet[item]) ordered.push(item);
  }
  return ordered.join(', ');
}

function normalizeAttendanceStatus(raw) {
  var val = normalizeSheetTextCell(raw);
  if (val === '지각' || val === '노쇼') return val;
  return '';
}

/**
 * 성별 문자열 정규화 ('남성' -> '남', '여성' -> '여')
 */
function normalizeGender(raw) {
  const val = String(raw || '').trim();
  if (val === '남' || val === '남성') return '남';
  if (val === '여' || val === '여성') return '여';
  return val;
}

/**
 * 생년월일 정규화 (Date 객체, YYMMDD 6자리 또는 YYYY-MM-DD -> YYYY-MM-DD)
 * - 60~99 => 1960~1999, 00~12 => 2000~2012
 */
function normalizeBirthDate(raw) {
  if (isDateObject(raw)) {
    return Utilities.formatDate(raw, TIMEZONE, 'yyyy-MM-dd');
  }
  const str = String(raw || '').trim().replace(/^'+/, '');
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }
  const dotted = str.match(/^(\d{4})[-/.]\s*(\d{1,2})[-/.]\s*(\d{1,2})\.?$/);
  if (dotted) {
    return dotted[1] + '-' + pad2(dotted[2]) + '-' + pad2(dotted[3]);
  }
  const digits = str.replace(/\D/g, '');
  if (/^\d{6}$/.test(digits)) {
    var yy = parseInt(digits.slice(0, 2), 10);
    var mm = digits.slice(2, 4);
    var dd = digits.slice(4, 6);
    var fullYear = null;
    if (yy >= 60 && yy <= 99) {
      fullYear = 1900 + yy;
    } else if (yy >= 0 && yy <= 12) {
      fullYear = 2000 + yy;
    }
    if (fullYear !== null) {
      return fullYear + '-' + mm + '-' + dd;
    }
  }
  return str;
}

/**
 * 하버사인(Haversine) 직선거리(m) 계산
 */
function calculateHaversineDistanceMeters(lat1, lon1, lat2, lon2) {
  var R = 6371000;
  var toRad = function (deg) {
    return (deg * Math.PI) / 180;
  };
  var dLat = toRad(lat2 - lat1);
  var dLon = toRad(lon2 - lon1);
  var a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  var c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

/**
 * 출석부 명단 파싱 + 중복 제거 + 한글 가나다순 오름차순 자동 정렬
 */
function parseRosterList(raw) {
  let source = [];

  if (Array.isArray(raw)) {
    source = raw;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim();
    if (trimmed.charAt(0) === '[') {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) source = parsed;
      } catch (err) {
        source = [];
      }
    }
  }

  const seen = {};
  const result = [];
  for (var i = 0; i < source.length; i++) {
    var entry = source[i];
    if (!entry || typeof entry !== 'object') continue;

    var name = String(entry.name || '').replace(/\s+/g, '');
    var birthDate = normalizeBirthDate(entry.birthDate || '');
    var gender = normalizeGender(entry.gender);
    if (!name) continue;

    var key = name + '|' + birthDate + '|' + gender;
    if (!seen[key]) {
      seen[key] = true;
      result.push({
        name: name,
        birthDate: birthDate,
        gender: gender,
      });
    }
  }

  result.sort(function (a, b) {
    var nameDiff = a.name.localeCompare(b.name, 'ko-KR');
    if (nameDiff !== 0) return nameDiff;
    return String(a.birthDate || '').localeCompare(String(b.birthDate || ''));
  });

  return result;
}

function serializeRosterList(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return '';
  }
  return JSON.stringify(list);
}

/**
 * 기기ID 열 직렬화/파싱 (기기ID + 보조 지문 deviceFingerprint 함께 저장/대조)
 */
function formatDeviceCell(deviceId, deviceFingerprint) {
  const id = String(deviceId || '').trim();
  const fp = String(deviceFingerprint || '').trim();
  if (id && fp) return id + '::' + fp;
  return id || fp;
}

function parseDeviceCell(cellValue) {
  const raw = String(cellValue || '').trim();
  if (!raw) {
    return { deviceId: '', deviceFingerprint: '' };
  }
  const idx = raw.indexOf('::');
  if (idx === -1) {
    return { deviceId: raw, deviceFingerprint: '' };
  }
  return {
    deviceId: raw.slice(0, idx).trim(),
    deviceFingerprint: raw.slice(idx + 2).trim(),
  };
}

function isSameDeviceRecord(cellValue, deviceId, deviceFingerprint) {
  const stored = parseDeviceCell(cellValue);
  if (deviceId && stored.deviceId && stored.deviceId === deviceId) {
    return true;
  }
  if (deviceFingerprint && stored.deviceFingerprint && stored.deviceFingerprint === deviceFingerprint) {
    return true;
  }
  return false;
}

/**
 * 시트 행 데이터를 프로그램 객체로 변환 (15열)
 * - 원본 데이터(date / dates)는 항상 yyyy-MM-dd 형식으로 정규화
 * - 화면 표기용 displayDate / displayDates는 M/D(요일) 형식으로 함께 제공
 */
function rowToProgramObject(row) {
  const createdAt = normalizeSheetTimestampCell(row[0]);
  const createdYear = extractYearFromDateLike(row[0]);
  const dates = parseProgramDates(row[3], createdYear);
  const displayDates = dates.map(function (d) {
    return formatDateToShortKorean(d, createdYear);
  });
  const roster = parseRosterList(row[6]);
  const isMultiSession = parseBoolFlag(row[7]);
  const locationEnabled = parseBoolFlag(row[8]);
  const locationName = normalizeSheetTextCell(row[9]);
  const latitude = normalizeSheetTextCell(row[10]);
  const longitude = normalizeSheetTextCell(row[11]);
  const allowedRadius = Number(row[12]) || 300;
  const managerCode = normalizeSheetTextCell(row[13]);
  const materialConsentEnabled = parseOptionalBoolFlag(row[14], true);

  return {
    createdAt: createdAt,
    code: normalizeSheetTextCell(row[1]),
    name: normalizeSheetTextCell(row[2]),
    date: dates.join(', '),
    dates: dates,
    displayDate: displayDates.join(', '),
    displayDates: displayDates,
    time: normalizeSheetTextCell(row[4]),
    instructor: normalizeSheetTextCell(row[5]),
    roster: roster,
    preRegisteredList: roster,
    isMultiSession: isMultiSession,
    locationEnabled: locationEnabled,
    locationName: locationName,
    latitude: latitude,
    longitude: longitude,
    allowedRadius: allowedRadius,
    managerCode: managerCode,
    materialConsentEnabled: materialConsentEnabled,
  };
}

/**
 * 프로그램코드 열(B열)만 탐색해 정확히 일치하는 행 번호 반환 (전체 시트 읽기 회피)
 */
function findProgramRowIndex(sheet, code) {
  const targetCode = String(code || '').trim();
  if (!targetCode) return -1;

  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;

  const codeColumnRange = sheet.getRange(2, 2, lastRow - 1, 1);
  const match = codeColumnRange
    .createTextFinder(targetCode)
    .matchEntireCell(true)
    .matchCase(true)
    .findNext();

  return match ? match.getRow() : -1;
}

/**
 * 특정 프로그램 코드 조회 (ScriptCache 우선 조회 -> 미스 시 B열 탐색 후 해당 1행만 읽기)
 */
function findProgramByCode(code, options) {
  const targetCode = String(code || '').trim();
  if (!targetCode) return null;

  const bypassCache = Boolean(options && options.bypassCache);
  if (!bypassCache) {
    const cached = getCachedProgram(targetCode);
    if (cached && cached.code === targetCode) {
      return cached;
    }
  }

  const sheet = getOrCreateSheet(SHEET_PROGRAMS, PROGRAM_HEADERS);
  const rowIndex = findProgramRowIndex(sheet, targetCode);
  if (rowIndex === -1) {
    return null;
  }

  const rowValues = sheet.getRange(rowIndex, 1, 1, PROGRAM_HEADERS.length).getValues()[0];
  const program = rowToProgramObject(rowValues);
  putProgramInCache(program);
  return program;
}

/**
 * GET 전용 경량 메타데이터 조회 (메타 캐시 우선 -> 미스 시 findProgramByCode로 적재)
 */
function findProgramMetaByCode(code) {
  const targetCode = String(code || '').trim();
  if (!targetCode) return null;

  const cachedMeta = getCachedProgramMeta(targetCode);
  if (cachedMeta && cachedMeta.code === targetCode) {
    return cachedMeta;
  }

  const program = findProgramByCode(targetCode);
  if (!program) return null;
  return buildPublicProgramMetadata(program);
}

/**
 * 특정 기기(deviceId 또는 deviceFingerprint)가 동일 프로그램·동일 등록날짜에 이미 제출했는지 확인
 * - 필요한 열 범위(A~L열: 등록날짜~기기ID)만 getValues()로 일괄 조회
 */
function hasDeviceAlreadySubmitted(programCode, attendanceDate, deviceId, deviceFingerprint) {
  if (!deviceId && !deviceFingerprint) return false;

  const sheet = getOrCreateSheet(SHEET_PARTICIPANTS, PARTICIPANT_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return false;

  const currentYear = getCurrentKstYear();
  const normalizedTargetDate = normalizeDateToIso(attendanceDate, currentYear);

  // A열(1: 등록날짜) ~ L열(12: 기기ID) 총 12열 조회
  // 인덱스: 0=등록날짜, 2=프로그램코드, 11=기기ID
  const rows = sheet.getRange(2, 1, lastRow - 1, 12).getValues();

  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    var existingCode = normalizeSheetTextCell(row[2]);
    if (existingCode !== programCode) continue;

    var existingRegDate = normalizeDateToIso(row[0], currentYear);
    if (existingRegDate !== normalizedTargetDate) continue;

    var existingDeviceCell = normalizeSheetTextCell(row[11]);
    if (isSameDeviceRecord(existingDeviceCell, deviceId, deviceFingerprint)) {
      return true;
    }
  }
  return false;
}

/**
 * GET: 특정 프로그램 기본 정보 반환
 * - 개인정보/보안 보호를 위해 출석부 원본 명단과 담당자확인코드 원문은 브라우저로 노출하지 않음
 * - ScriptCache 기반 메타데이터 조회로 반복 접근 시 시트 전체 읽기 방지
 */
function handleGetProgram(code, deviceId, deviceFingerprint, attendanceDate) {
  const programMeta = findProgramMetaByCode(code);
  if (!programMeta) {
    return createJsonResponse({
      status: 'not_found',
      message: '유효하지 않은 프로그램 코드입니다.',
    });
  }

  const currentYear = getCurrentKstYear();
  const todayKstIso = getTodayIsoKst();
  const targetAttendanceDate =
    normalizeDateToIso(attendanceDate, currentYear) || todayKstIso;

  const alreadySubmittedOnDevice = hasDeviceAlreadySubmitted(
    programMeta.code,
    targetAttendanceDate,
    deviceId,
    deviceFingerprint
  );

  return createJsonResponse({
    status: 'success',
    data: {
      code: programMeta.code,
      name: programMeta.name,
      date: programMeta.date,
      dates: programMeta.dates,
      displayDate: programMeta.displayDate,
      displayDates: programMeta.displayDates,
      time: programMeta.time,
      instructor: programMeta.instructor,
      rosterCount: programMeta.rosterCount,
      isMultiSession: programMeta.isMultiSession,
      locationEnabled: programMeta.locationEnabled,
      locationName: programMeta.locationName,
      latitude: programMeta.latitude,
      longitude: programMeta.longitude,
      allowedRadius: programMeta.allowedRadius,
      hasManagerCode: programMeta.hasManagerCode,
      materialConsentEnabled: programMeta.materialConsentEnabled,
      alreadySubmittedOnDevice: alreadySubmittedOnDevice,
      serverToday: todayKstIso,
    },
  });
}

/**
 * 프로그램별 담당자 확인 코드 검증 (기존 미설정 프로그램은 관리자 비밀번호를 폴백으로 허용)
 */
function isValidProgramManagerCode(program, providedCode) {
  const input = String(providedCode || '').trim();
  if (!input) return false;
  const expected =
    String((program && program.managerCode) || '').trim() ||
    PropertiesService.getScriptProperties().getProperty(ADMIN_PASSWORD_PROPERTY_KEY) ||
    DEFAULT_ADMIN_PASSWORD;
  return input === expected;
}

/**
 * POST: 담당자 확인 코드 검증 (수동 출석 모달 사전 확인용)
 */
function handleVerifyManagerCode(payload) {
  const programCode = String(payload.programCode || '').trim();
  const managerCode = String(payload.managerCode || '').trim();

  if (!programCode || !managerCode) {
    return createJsonResponse({
      status: 'invalid_manager_code',
      message: ERROR_MSG_INVALID_MANAGER_CODE,
    });
  }

  const program = findProgramByCode(programCode);
  if (!program) {
    return createJsonResponse({
      status: 'not_found',
      message: '유효하지 않은 프로그램입니다.',
    });
  }

  if (!isValidProgramManagerCode(program, managerCode)) {
    return createJsonResponse({
      status: 'invalid_manager_code',
      message: ERROR_MSG_INVALID_MANAGER_CODE,
    });
  }

  return createJsonResponse({
    status: 'success',
    message: '담당자 확인 코드가 확인되었습니다.',
  });
}

/**
 * POST(관리자): 전체 프로그램 목록 조회 (최신순, ScriptCache 활용)
 */
function handleListPrograms() {
  try {
    const cached = CacheService.getScriptCache().get(PROGRAM_LIST_CACHE_KEY);
    if (cached) {
      return createJsonResponse({
        status: 'success',
        data: JSON.parse(cached),
      });
    }
  } catch (err) {}

  const sheet = getOrCreateSheet(SHEET_PROGRAMS, PROGRAM_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return createJsonResponse({
      status: 'success',
      data: [],
    });
  }

  const values = sheet.getRange(2, 1, lastRow - 1, PROGRAM_HEADERS.length).getValues();
  const programs = [];
  for (var i = values.length - 1; i >= 0; i--) {
    var code = normalizeSheetTextCell(values[i][1]);
    if (code) {
      programs.push(rowToProgramObject(values[i]));
    }
  }

  try {
    const serialized = JSON.stringify(programs);
    if (serialized.length <= MAX_CACHE_VALUE_LENGTH) {
      CacheService.getScriptCache().put(PROGRAM_LIST_CACHE_KEY, serialized, PROGRAM_CACHE_TTL_SEC);
    }
  } catch (err) {}

  return createJsonResponse({
    status: 'success',
    data: programs,
  });
}

/**
 * POST(관리자): 신규 프로그램 및 출석부·위치·다회차 설정 저장
 * - 모든 프로그램 일자를 yyyy-MM-dd로 정규화하고 텍스트 서식('@')으로 저장
 * - 저장 직후 관련 캐시를 즉시 제거(invalidate)
 */
function handleCreateProgram(payload) {
  const now = new Date();
  const currentYear = Number(Utilities.formatDate(now, TIMEZONE, 'yyyy'));
  const code = String(payload.code || '').trim();
  const name = String(payload.name || '').trim();
  const normalizedDates = parseProgramDates(
    Array.isArray(payload.dates) && payload.dates.length > 0 ? payload.dates : payload.date,
    currentYear
  );
  const date = normalizedDates.join(', ');
  const time = String(payload.time || '').trim();
  const instructor = String(payload.instructor || '').trim();
  const roster = parseRosterList(payload.roster || payload.preRegisteredList);
  const isMultiSession = parseBoolFlag(payload.isMultiSession);
  const locationEnabled = parseBoolFlag(payload.locationEnabled);
  const locationName = locationEnabled ? String(payload.locationName || '').trim() : '';
  const latitude = locationEnabled ? String(payload.latitude || '').trim() : '';
  const longitude = locationEnabled ? String(payload.longitude || '').trim() : '';
  const allowedRadius = locationEnabled ? Number(payload.allowedRadius) || 300 : '';
  const managerCode = String(payload.managerCode || '').trim();
  const materialConsentEnabled = parseOptionalBoolFlag(payload.materialConsentEnabled, true);

  if (!code || !name || !date || !time || !instructor) {
    return createJsonResponse({
      status: 'error',
      message: '필수 항목(프로그램 코드, 프로그램명, 일자, 시간, 강사명)을 모두 입력해주세요.',
    });
  }

  const sheet = getOrCreateSheet(SHEET_PROGRAMS, PROGRAM_HEADERS);
  if (findProgramRowIndex(sheet, code) !== -1) {
    return createJsonResponse({
      status: 'duplicate_code',
      message: '이미 사용 중인 프로그램 코드입니다. 다시 시도해주세요.',
    });
  }

  const createdAt = Utilities.formatDate(now, TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
  const rosterSerialized = serializeRosterList(roster);

  const newRow = [
    createdAt,
    code,
    name,
    date,
    time,
    instructor,
    rosterSerialized,
    toSheetFlag(isMultiSession),
    toSheetFlag(locationEnabled),
    locationName,
    latitude,
    longitude,
    allowedRadius === '' ? '' : String(allowedRadius),
    managerCode,
    toSheetFlag(materialConsentEnabled),
  ];

  const nextRow = sheet.getLastRow() + 1;
  writeRowAsPlainText(sheet, nextRow, newRow);
  invalidateProgramCache(code);

  return createJsonResponse({
    status: 'success',
    message: '프로그램이 생성되었습니다.',
    data: rowToProgramObject(newRow),
  });
}

/**
 * POST(관리자): 기존 프로그램 정보 수정 (기존 참가자명단 출석 기록 유지)
 * - B열 탐색으로 대상 행만 조회/갱신하고 수정 즉시 캐시 제거(remove)
 */
function handleUpdateProgram(payload) {
  const code = String(payload.code || '').trim();
  const name = String(payload.name || '').trim();
  const time = String(payload.time || '').trim();
  const instructor = String(payload.instructor || '').trim();
  const roster = parseRosterList(payload.roster || payload.preRegisteredList);
  const isMultiSession = parseBoolFlag(payload.isMultiSession);
  const locationEnabled = parseBoolFlag(payload.locationEnabled);
  const locationName = locationEnabled ? String(payload.locationName || '').trim() : '';
  const latitude = locationEnabled ? String(payload.latitude || '').trim() : '';
  const longitude = locationEnabled ? String(payload.longitude || '').trim() : '';
  const allowedRadius = locationEnabled ? Number(payload.allowedRadius) || 300 : '';
  const managerCode = String(payload.managerCode || '').trim();
  const materialConsentEnabled = parseOptionalBoolFlag(payload.materialConsentEnabled, true);

  if (!code || !name || !time || !instructor) {
    return createJsonResponse({
      status: 'error',
      message: '필수 항목(프로그램 코드, 프로그램명, 일자, 시간, 강사명)을 모두 입력해주세요.',
    });
  }

  const sheet = getOrCreateSheet(SHEET_PROGRAMS, PROGRAM_HEADERS);
  const targetRowIndex = findProgramRowIndex(sheet, code);
  if (targetRowIndex === -1) {
    return createJsonResponse({
      status: 'not_found',
      message: '수정할 프로그램을 찾을 수 없습니다.',
    });
  }

  const originalCreatedAtCell = sheet.getRange(targetRowIndex, 1).getValue();
  const originalCreatedAt = normalizeSheetTimestampCell(originalCreatedAtCell);
  const referenceYear = extractYearFromDateLike(originalCreatedAtCell);
  const normalizedDates = parseProgramDates(
    Array.isArray(payload.dates) && payload.dates.length > 0 ? payload.dates : payload.date,
    referenceYear
  );
  const date = normalizedDates.join(', ');

  if (!code || !name || !date || !time || !instructor) {
    return createJsonResponse({
      status: 'error',
      message: '필수 항목(프로그램 코드, 프로그램명, 일자, 시간, 강사명)을 모두 입력해주세요.',
    });
  }

  const rosterSerialized = serializeRosterList(roster);
  const updatedRow = [
    originalCreatedAt,
    code,
    name,
    date,
    time,
    instructor,
    rosterSerialized,
    toSheetFlag(isMultiSession),
    toSheetFlag(locationEnabled),
    locationName,
    latitude,
    longitude,
    allowedRadius === '' ? '' : String(allowedRadius),
    managerCode,
    toSheetFlag(materialConsentEnabled),
  ];

  writeRowAsPlainText(sheet, targetRowIndex, updatedRow);
  invalidateProgramCache(code);

  return createJsonResponse({
    status: 'success',
    message: '프로그램 정보가 수정되었습니다.',
    data: rowToProgramObject(updatedRow),
  });
}

/**
 * POST(관리자): 프로그램 삭제 (기존 참가자명단 출석 기록 유지)
 * - B열 탐색으로 대상 행만 삭제하고 즉시 캐시 제거(remove)
 */
function handleDeleteProgram(payload) {
  const code = String(payload.code || '').trim();
  if (!code) {
    return createJsonResponse({
      status: 'error',
      message: '삭제할 프로그램 코드가 필요합니다.',
    });
  }

  const sheet = getOrCreateSheet(SHEET_PROGRAMS, PROGRAM_HEADERS);
  const targetRowIndex = findProgramRowIndex(sheet, code);

  if (targetRowIndex === -1) {
    return createJsonResponse({
      status: 'not_found',
      message: '삭제할 프로그램을 찾을 수 없습니다.',
    });
  }

  sheet.deleteRow(targetRowIndex);
  invalidateProgramCache(code);

  return createJsonResponse({
    status: 'success',
    message: '프로그램이 삭제되었습니다.',
    data: { code: code },
  });
}

/**
 * 연도별 청년 연령 자동 계산 (하드코딩 금지)
 * - 등록 연도(currentYear) 기준 연 나이 19세~39세
 *   (currentYear - 39 이상 currentYear - 19 이하) => '청년', 그 외 => '청년외'
 */
function calculateAgeGroup(birthDateStr, currentYear) {
  const yearNum =
    Number(currentYear) || Number(Utilities.formatDate(new Date(), TIMEZONE, 'yyyy'));
  const normalized = normalizeBirthDate(birthDateStr);
  const match = String(normalized || '').trim().match(/^(\d{4})/);
  if (!match) {
    return '청년외';
  }
  const birthYear = parseInt(match[1], 10);
  const minYouthBirthYear = yearNum - 39;
  const maxYouthBirthYear = yearNum - 19;

  if (birthYear >= minYouthBirthYear && birthYear <= maxYouthBirthYear) {
    return '청년';
  }
  return '청년외';
}

/**
 * 단일 시간 문자열(예: "14:00", "오후 2:30", "18시 30분")을 자정 기준 초로 변환
 */
function parseSingleTimeToSeconds(token) {
  var str = String(token || '').trim();
  if (!str) return null;

  var period = '';
  var hour = NaN;
  var minute = 0;

  var colonMatch = str.match(/^(오전|오후)?\s*(\d{1,2})\s*:\s*(\d{2})$/);
  if (colonMatch) {
    period = colonMatch[1] || '';
    hour = parseInt(colonMatch[2], 10);
    minute = parseInt(colonMatch[3], 10);
  } else {
    var korMatch = str.match(/^(오전|오후)?\s*(\d{1,2})시(?:\s*(\d{1,2})분?)?$/);
    if (!korMatch) return null;
    period = korMatch[1] || '';
    hour = parseInt(korMatch[2], 10);
    minute = korMatch[3] ? parseInt(korMatch[3], 10) : 0;
  }

  if (isNaN(hour) || isNaN(minute) || minute < 0 || minute > 59) return null;

  if (period === '오전') {
    if (hour < 1 || hour > 12) return null;
    hour = hour === 12 ? 0 : hour;
  } else if (period === '오후') {
    if (hour < 1 || hour > 12) return null;
    hour = hour === 12 ? 12 : hour + 12;
  } else {
    if (hour < 0 || hour > 24 || (hour === 24 && minute > 0)) return null;
  }

  return hour * 3600 + minute * 60;
}

/**
 * 프로그램 시간 문자열(예: "14:00 ~ 16:00", "18:00-20:00") 파싱
 */
function parseProgramTimeRange(timeStr) {
  var raw = String(timeStr || '').trim();
  if (!raw) return null;

  var parts = raw.split(/\s*(?:~|-|–|—)\s*/);
  if (parts.length !== 2) return null;

  var startSec = parseSingleTimeToSeconds(parts[0]);
  var endSec = parseSingleTimeToSeconds(parts[1]);
  if (startSec === null || endSec === null || endSec < startSec) return null;

  return { startSec: startSec, endSec: endSec };
}

function parseHmsToSeconds(hmsStr) {
  var match = String(hmsStr || '').trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (!match) return null;
  var hh = parseInt(match[1], 10);
  var mm = parseInt(match[2], 10);
  var ss = match[3] ? parseInt(match[3], 10) : 0;
  return hh * 3600 + mm * 60 + ss;
}

/**
 * 출석 등록 가능 시간 검증 및 지각 자동 판정
 * - 등록 가능 시간: [수업 시작 30분 전] ~ [수업 종료 10분 후]
 *   - 수업 시작 30분 전 이전 => "수업 시작 전입니다."
 *   - 수업 종료 10분 후 이후 => "수업이 종료되었습니다."
 * - 지각 판정:
 *   - [수업 시작 시간 + 30분] 이상 (예: 18:00 수업일 때 18:30:00부터) => "지각"
 *   - 그 이전 정상 출석 => "" (빈칸)
 */
function evaluateClassAttendanceTime(programTimeStr, regTimeHms) {
  var range = parseProgramTimeRange(programTimeStr);
  if (!range) {
    return { allowed: true, attendanceStatus: '' };
  }

  var nowSec = parseHmsToSeconds(regTimeHms);
  if (nowSec === null) {
    return { allowed: true, attendanceStatus: '' };
  }

  var openSec = range.startSec - 30 * 60;
  var lateSec = range.startSec + 30 * 60;
  var closeSec = range.endSec + 10 * 60;

  if (nowSec < openSec) {
    return {
      allowed: false,
      status: 'before_class',
      message: ERROR_MSG_BEFORE_CLASS,
      attendanceStatus: '',
    };
  }

  if (nowSec > closeSec) {
    return {
      allowed: false,
      status: 'after_class',
      message: ERROR_MSG_AFTER_CLASS,
      attendanceStatus: '',
    };
  }

  return {
    allowed: true,
    attendanceStatus: nowSec >= lateSec ? '지각' : '',
  };
}

/**
 * POST: 참가자 본인 출석 등록 (일반 GPS 출석 + 담당자 수동 출석 승인)
 * - 단 1번의 POST 요청으로 프로그램 조회(캐시), 명단 검증, 일자/시간/GPS 검증, 중복 체크, 시트 기록 일괄 처리
 * - 상태 변경/중복 체크 임계 구역에서만 ScriptLock을 획득해 동시 접속 대기 시간 최소화
 */
function handleRegisterParticipant(payload) {
  const programCode = String(payload.programCode || '').trim();
  const participantName = String(payload.participantName || '').replace(/\s+/g, '');
  const birthDate = normalizeBirthDate(payload.birthDate);
  const gender = normalizeGender(payload.gender);
  const youthTarget = normalizeYouthTarget(payload.youthTarget);
  const privacyConsent = String(payload.privacyConsent || '').trim();
  const materialConsent = String(payload.materialConsent || '').trim();
  const deviceId = String(payload.deviceId || '').trim();
  const deviceFingerprint = String(payload.deviceFingerprint || '').trim();
  const manualOverride = parseBoolFlag(payload.manualOverride);
  const managerCode = String(payload.managerCode || '').trim();

  if (!programCode || !participantName || !birthDate || !gender) {
    return createJsonResponse({
      status: 'error',
      message: '필수 입력 항목이 누락되었습니다.',
    });
  }

  if (privacyConsent !== '동의함') {
    return createJsonResponse({
      status: 'error',
      message: '개인정보 수집 및 이용에 동의하셔야 출석 등록이 가능합니다.',
    });
  }

  // 1. 프로그램 존재 여부 확인 (ScriptCache 우선 조회)
  const program = findProgramByCode(programCode);
  if (!program) {
    return createJsonResponse({
      status: 'not_found',
      message: '유효하지 않은 프로그램입니다.',
    });
  }

  if (program.materialConsentEnabled && materialConsent !== '동의함') {
    return createJsonResponse({
      status: 'error',
      message: '프로그램 재료 수령에 동의하셔야 출석 등록이 가능합니다.',
    });
  }

  // 2. 담당자 수동 출석 승인 요청 시 확인 코드 검증
  if (manualOverride) {
    if (!isValidProgramManagerCode(program, managerCode)) {
      return createJsonResponse({
        status: 'invalid_manager_code',
        message: ERROR_MSG_INVALID_MANAGER_CODE,
      });
    }
  }

  // 3. 한국 표준시(Asia/Seoul) 기준 등록날짜 / 등록시간 / 등록연도 / 출석일자 생성 (모두 yyyy-MM-dd)
  const now = new Date();
  const currentYear = Number(Utilities.formatDate(now, TIMEZONE, 'yyyy'));
  const programCreatedYear = extractYearFromDateLike(program.createdAt);
  const regDate = Utilities.formatDate(now, TIMEZONE, 'yyyy-MM-dd');
  const regTime = Utilities.formatDate(now, TIMEZONE, 'HH:mm:ss');
  const attendanceDate =
    normalizeDateToIso(payload.attendanceDate, programCreatedYear || currentYear) || regDate;

  // 4. 프로그램 일자 유효성 검증 (Asia/Seoul 기준 yyyy-MM-dd 문자열 정확 비교)
  const scheduledDates = parseProgramDates(
    Array.isArray(program.dates) && program.dates.length > 0 ? program.dates : program.date,
    programCreatedYear || currentYear
  );
  if (!program.isMultiSession && scheduledDates.length > 0 && scheduledDates.indexOf(regDate) === -1) {
    const displayScheduled = scheduledDates.map(formatDateToShortKorean).join(', ');
    return createJsonResponse({
      status: 'invalid_date',
      message: '출석 가능한 일자가 아닙니다. (프로그램 일자: ' + displayScheduled + ')',
    });
  }

  // 4-2. 출석 등록 가능 시간 검증 ([수업 시작 30분 전] ~ [수업 종료 10분 후]) 및 지각 자동 판정
  const timeEval = evaluateClassAttendanceTime(program.time, regTime);
  if (!manualOverride && !timeEval.allowed) {
    return createJsonResponse({
      status: timeEval.status,
      message: timeEval.message,
    });
  }

  // 5. 위치 기반 출석 반경 검증 (담당자 수동 출석 승인 시 우회)
  if (program.locationEnabled && !manualOverride) {
    var targetLat = Number(program.latitude);
    var targetLng = Number(program.longitude);
    var userLat =
      payload.userLat !== null && payload.userLat !== undefined && payload.userLat !== ''
        ? Number(payload.userLat)
        : NaN;
    var userLng =
      payload.userLng !== null && payload.userLng !== undefined && payload.userLng !== ''
        ? Number(payload.userLng)
        : NaN;
    var allowedRadius = Number(program.allowedRadius) || 300;

    if (isNaN(userLat) || isNaN(userLng) || isNaN(targetLat) || isNaN(targetLng)) {
      return createJsonResponse({
        status: 'gps_error',
        message: ERROR_MSG_GPS_FAILED,
      });
    }

    var distance = calculateHaversineDistanceMeters(targetLat, targetLng, userLat, userLng);
    if (distance > allowedRadius) {
      return createJsonResponse({
        status: 'out_of_range',
        message: '지정된 프로그램 장소 인근(반경 ' + allowedRadius + 'm 이내)에서만 출석 등록이 가능합니다.',
      });
    }
  }

  // 6. 출석부 명단 대조 (이름 + 생년월일 + 성별 정확 일치 확인)
  if (program.roster.length > 0) {
    var exactMatched = false;
    for (var r = 0; r < program.roster.length; r++) {
      var candidate = program.roster[r];
      if (
        candidate.name === participantName &&
        normalizeBirthDate(candidate.birthDate) === birthDate &&
        normalizeGender(candidate.gender) === gender
      ) {
        exactMatched = true;
        break;
      }
    }

    if (!exactMatched) {
      return createJsonResponse({
        status: 'not_in_roster',
        message: ERROR_MSG_NOT_IN_ROSTER,
      });
    }
  }

  const ageGroup = calculateAgeGroup(birthDate, currentYear);
  const deviceCellValue = formatDeviceCell(deviceId, deviceFingerprint);
  const attendanceStatus = normalizeAttendanceStatus(timeEval.attendanceStatus);
  const note = manualOverride ? MANUAL_CONFIRM_NOTE : '';
  const materialConsentValue = program.materialConsentEnabled ? materialConsent : '';

  const newRow = [
    attendanceDate,
    regTime,
    programCode,
    program.name,
    participantName,
    youthTarget,
    birthDate,
    gender,
    privacyConsent,
    materialConsentValue,
    ageGroup,
    deviceCellValue,
    attendanceStatus,
    note,
  ];

  // 7. 중복 출석 차단 및 시트 기록 (임계 구역에서만 Lock 획득 + 필요한 A~L열만 조회)
  return withScriptLock(function () {
    const sheet = getOrCreateSheet(SHEET_PARTICIPANTS, PARTICIPANT_HEADERS);
    const lastRow = sheet.getLastRow();

    if (lastRow >= 2) {
      // A열(1: 등록날짜) ~ L열(12: 기기ID) 총 12열만 getValues()로 일괄 조회
      // 인덱스: 0=등록날짜, 2=프로그램코드, 4=참가자명, 6=생년월일, 11=기기ID
      const existingRows = sheet.getRange(2, 1, lastRow - 1, 12).getValues();

      for (var i = 0; i < existingRows.length; i++) {
        var row = existingRows[i];
        var existingCode = normalizeSheetTextCell(row[2]);
        if (existingCode !== programCode) continue;

        var existingRegDate = normalizeDateToIso(row[0], currentYear);
        if (existingRegDate !== attendanceDate) continue;

        var existingDeviceCell = normalizeSheetTextCell(row[11]);
        // ① 동일한 기기ID 또는 보조 지문 차단 (담당자 수동 출석 승인 시 우회)
        if (!manualOverride && isSameDeviceRecord(existingDeviceCell, deviceId, deviceFingerprint)) {
          return createJsonResponse({
            status: 'device_duplicate',
            message: ERROR_MSG_DEVICE_DUPLICATE,
          });
        }

        // ② 동일한 참가자명 + 생년월일 중복 출석 차단
        var existingName = normalizeSheetTextCell(row[4]);
        var existingBirth = normalizeBirthDate(row[6]);
        if (existingName === participantName && existingBirth === birthDate) {
          return createJsonResponse({
            status: 'duplicate',
            message: ERROR_MSG_PARTICIPANT_DUPLICATE,
          });
        }
      }
    }

    const nextRow = lastRow + 1;
    writeRowAsPlainText(sheet, nextRow, newRow);

    return createJsonResponse({
      status: 'success',
      message: '출석이 완료되었습니다.',
      data: {
        regDate: attendanceDate,
        regTime: regTime,
        programCode: programCode,
        programName: program.name,
        attendanceDate: attendanceDate,
        displayAttendanceDate: formatDateToShortKorean(attendanceDate, currentYear),
        participantName: participantName,
        birthDate: birthDate,
        ageGroup: ageGroup,
        youthTarget: youthTarget,
        gender: gender,
        privacyConsent: privacyConsent,
        materialConsent: materialConsentValue,
        deviceId: deviceId,
        note: note,
        attendanceStatus: attendanceStatus,
      },
    });
  });
}

/**
 * 생년월일 연도만 남기고 마스킹 (예: 1996-02-11 -> 1996-**-**)
 */
function maskBirthDateToYearOnly(raw) {
  var rawStr = normalizeSheetTextCell(raw);
  if (/^\d{4}-\*\*-\*\*$/.test(rawStr)) {
    return rawStr;
  }
  var normalized = normalizeBirthDate(raw);
  var match = String(normalized || '').trim().match(/^(\d{4})/);
  if (!match) {
    return '-';
  }
  return match[1] + '-**-**';
}

function normalizeSheetTimeCell(val) {
  if (isDateObject(val)) {
    return Utilities.formatDate(val, TIMEZONE, 'HH:mm:ss');
  }
  return normalizeSheetTextCell(val);
}

/**
 * POST(관리자): 특정 프로그램 출석부(참가자명단) 조회
 * - 기본 응답은 PDF/EXCEL용 마스킹 생년월일(yyyy-**-**) 제공
 * - includeEditable: true 인 경우 관리자 수정 화면용 rowIndex 및 birthDateFull(yyyy-MM-dd) 포함
 */
function handleListParticipants(payload) {
  const programCode = String(payload.programCode || '').trim();
  const includeEditable = parseBoolFlag(payload.includeEditable);
  if (!programCode) {
    return createJsonResponse({
      status: 'error',
      message: '조회할 프로그램 코드가 필요합니다.',
    });
  }

  const sheet = getOrCreateSheet(SHEET_PARTICIPANTS, PARTICIPANT_HEADERS);
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) {
    return createJsonResponse({
      status: 'success',
      data: [],
    });
  }

  const currentYear = getCurrentKstYear();
  const rows = sheet.getRange(2, 1, lastRow - 1, PARTICIPANT_HEADERS.length).getValues();
  const records = [];

  for (var i = 0; i < rows.length; i++) {
    var row = rows[i];
    var rowCode = normalizeSheetTextCell(row[2]);
    if (rowCode !== programCode) continue;

    var regDate = normalizeDateToIso(row[0], currentYear);
    var regTime = normalizeSheetTimeCell(row[1]);
    var participantName = normalizeSheetTextCell(row[4]);
    var youthTarget = normalizeYouthTarget(row[5]);
    var normalizedBirth = normalizeBirthDate(row[6]);
    var gender = normalizeGender(row[7]);
    var privacyConsent = normalizeSheetTextCell(row[8]);
    var materialConsent = normalizeSheetTextCell(row[9]);
    var ageGroup =
      normalizeSheetTextCell(row[10]) ||
      (normalizedBirth ? calculateAgeGroup(normalizedBirth, extractYearFromDateLike(regDate)) : '');
    var attendanceStatus = normalizeAttendanceStatus(row[12]);
    var note = normalizeSheetTextCell(row[13]);

    var item = {
      rowIndex: i + 2,
      regDate: regDate,
      regTime: regTime,
      programCode: rowCode,
      programName: normalizeSheetTextCell(row[3]),
      attendanceDate: regDate,
      displayAttendanceDate: formatDateToShortKorean(regDate, currentYear),
      participantName: participantName,
      birthDate: maskBirthDateToYearOnly(normalizedBirth),
      ageGroup: ageGroup,
      youthTarget: youthTarget,
      gender: gender,
      privacyConsent: privacyConsent,
      materialConsent: materialConsent,
      note: note,
      attendanceStatus: attendanceStatus,
    };
    if (includeEditable) {
      item.birthDateFull = normalizedBirth;
    }
    records.push(item);
  }

  records.sort(function (a, b) {
    if (a.regDate !== b.regDate) {
      return a.regDate < b.regDate ? -1 : 1;
    }
    return a.regTime < b.regTime ? -1 : a.regTime > b.regTime ? 1 : 0;
  });

  return createJsonResponse({
    status: 'success',
    data: records,
  });
}

/**
 * 참가자명단 시트에서 수정/삭제 대상 행 안전 탐색
 * - 1차로 전달받은 rowIndex의 행이 일치하는지 확인하고, 행 이동 발생 시 전체 스캔으로 폴백
 */
function findParticipantRowIndex(sheet, match) {
  if (!match || typeof match !== 'object') return -1;
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return -1;

  const currentYear = getCurrentKstYear();
  const targetCode = String(match.programCode || '').trim();
  const targetRegDate = normalizeDateToIso(match.regDate || match.attendanceDate, currentYear);
  const targetRegTime = normalizeSheetTextCell(match.regTime);
  const targetName = normalizeSheetTextCell(match.participantName);

  function rowMatches(row) {
    if (normalizeSheetTextCell(row[2]) !== targetCode) return false;
    if (normalizeSheetTextCell(row[4]) !== targetName) return false;
    if (targetRegDate && normalizeDateToIso(row[0], currentYear) !== targetRegDate) return false;
    if (targetRegTime && normalizeSheetTimeCell(row[1]) !== targetRegTime) return false;
    return true;
  }

  const hintedRow = Number(match.rowIndex);
  if (hintedRow >= 2 && hintedRow <= lastRow) {
    var hintedValues = sheet.getRange(hintedRow, 1, 1, PARTICIPANT_HEADERS.length).getValues()[0];
    if (rowMatches(hintedValues)) {
      return hintedRow;
    }
  }

  const allRows = sheet.getRange(2, 1, lastRow - 1, 5).getValues();
  for (var i = 0; i < allRows.length; i++) {
    if (rowMatches(allRows[i])) {
      return i + 2;
    }
  }
  return -1;
}

/**
 * POST(관리자): 출석인원 수동 추가 (정상 / 지각 / 노쇼 -> 출석상태 칸에 기록)
 */
function handleAddParticipantAdmin(payload) {
  const programCode = String(payload.programCode || '').trim();
  const participantName = String(payload.participantName || '').replace(/\s+/g, '');
  const birthDate = normalizeBirthDate(payload.birthDate);
  const gender = normalizeGender(payload.gender);
  const youthTarget = normalizeYouthTarget(payload.youthTarget);
  const attendanceStatus = normalizeAttendanceStatus(payload.attendanceStatus);
  const isNoShow = attendanceStatus === '노쇼';
  const privacyConsent =
    payload.privacyConsent !== undefined
      ? String(payload.privacyConsent || '').trim()
      : isNoShow
        ? ''
        : '동의함';
  const materialConsent = String(payload.materialConsent || '').trim();

  if (!programCode || !participantName) {
    return createJsonResponse({
      status: 'error',
      message: '프로그램 코드와 참가자명을 입력해주세요.',
    });
  }

  if (!isNoShow && (!birthDate || !gender || !youthTarget)) {
    return createJsonResponse({
      status: 'error',
      message: '필수 항목(이름, 생년월일, 성별, 청년구분)을 모두 입력해주세요.',
    });
  }

  const program = findProgramByCode(programCode);
  if (!program) {
    return createJsonResponse({
      status: 'not_found',
      message: '유효하지 않은 프로그램입니다.',
    });
  }

  const now = new Date();
  const currentYear = Number(Utilities.formatDate(now, TIMEZONE, 'yyyy'));
  const todayIso = Utilities.formatDate(now, TIMEZONE, 'yyyy-MM-dd');
  const regTime = Utilities.formatDate(now, TIMEZONE, 'HH:mm:ss');
  const regDate =
    normalizeDateToIso(
      payload.attendanceDate || payload.regDate,
      extractYearFromDateLike(program.createdAt) || currentYear
    ) || todayIso;

  const sheet = getOrCreateSheet(SHEET_PARTICIPANTS, PARTICIPANT_HEADERS);
  const lastRow = sheet.getLastRow();

  // 동일 프로그램 + 등록날짜 + 이름 + 생년월일 중복 방지
  if (lastRow >= 2) {
    const existingRows = sheet.getRange(2, 1, lastRow - 1, 7).getValues();
    for (var i = 0; i < existingRows.length; i++) {
      var r = existingRows[i];
      if (
        normalizeSheetTextCell(r[2]) === programCode &&
        normalizeDateToIso(r[0], currentYear) === regDate &&
        normalizeSheetTextCell(r[4]) === participantName &&
        normalizeBirthDate(r[6]) === birthDate
      ) {
        return createJsonResponse({
          status: 'duplicate',
          message: ERROR_MSG_PARTICIPANT_DUPLICATE,
        });
      }
    }
  }

  const ageGroup = birthDate
    ? calculateAgeGroup(birthDate, extractYearFromDateLike(regDate))
    : '';
  const materialConsentValue = isNoShow
    ? materialConsent
    : program.materialConsentEnabled
      ? materialConsent || '동의함'
      : materialConsent;
  const note = payload.note !== undefined ? String(payload.note || '').trim() : '';

  const newRow = [
    regDate,
    regTime,
    programCode,
    program.name,
    participantName,
    youthTarget,
    birthDate,
    gender,
    privacyConsent,
    materialConsentValue,
    ageGroup,
    '',
    attendanceStatus,
    note,
  ];

  const nextRow = lastRow + 1;
  writeRowAsPlainText(sheet, nextRow, newRow);

  return createJsonResponse({
    status: 'success',
    message: '출석인원이 추가되었습니다.',
    data: {
      rowIndex: nextRow,
      regDate: regDate,
      regTime: regTime,
      programCode: programCode,
      programName: program.name,
      attendanceDate: regDate,
      displayAttendanceDate: formatDateToShortKorean(regDate, currentYear),
      participantName: participantName,
      birthDate: maskBirthDateToYearOnly(birthDate),
      birthDateFull: birthDate,
      ageGroup: ageGroup,
      youthTarget: youthTarget,
      gender: gender,
      privacyConsent: privacyConsent,
      materialConsent: materialConsentValue,
      note: note,
      attendanceStatus: attendanceStatus,
    },
  });
}

/**
 * POST(관리자): 기존 출석인원 정보 수정 (정상 / 지각 / 노쇼 -> 출석상태 칸에 기록)
 */
function handleUpdateParticipantAdmin(payload) {
  const match = payload.match || {};
  const programCode = String(payload.programCode || match.programCode || '').trim();
  const participantName = String(payload.participantName || '').replace(/\s+/g, '');
  const birthDate = normalizeBirthDate(payload.birthDate);
  const gender = normalizeGender(payload.gender);
  const youthTarget = normalizeYouthTarget(payload.youthTarget);
  const hasStatusPayload = payload.attendanceStatus !== undefined;
  const parsedStatus = hasStatusPayload ? normalizeAttendanceStatus(payload.attendanceStatus) : null;
  const isNoShow = parsedStatus === '노쇼';
  const privacyConsent =
    payload.privacyConsent !== undefined ? String(payload.privacyConsent || '').trim() : null;
  const materialConsent = String(payload.materialConsent || '').trim();

  if (!programCode || !participantName) {
    return createJsonResponse({
      status: 'error',
      message: '프로그램 코드와 참가자명을 입력해주세요.',
    });
  }

  if (!isNoShow && (!birthDate || !gender || !youthTarget)) {
    return createJsonResponse({
      status: 'error',
      message: '필수 항목(이름, 생년월일, 성별, 청년구분)을 모두 입력해주세요.',
    });
  }

  const sheet = getOrCreateSheet(SHEET_PARTICIPANTS, PARTICIPANT_HEADERS);
  const targetRowIndex = findParticipantRowIndex(sheet, match);
  if (targetRowIndex === -1) {
    return createJsonResponse({
      status: 'not_found',
      message: '수정할 출석 기록을 찾을 수 없습니다. 목록을 새로고침 후 다시 시도해주세요.',
    });
  }

  const currentYear = getCurrentKstYear();
  const existingRow = sheet.getRange(targetRowIndex, 1, 1, PARTICIPANT_HEADERS.length).getValues()[0];
  const regDate =
    normalizeDateToIso(payload.attendanceDate || payload.regDate, currentYear) ||
    normalizeDateToIso(existingRow[0], currentYear) ||
    getTodayIsoKst();
  const regTime = normalizeSheetTimeCell(existingRow[1]);
  const programName = normalizeSheetTextCell(existingRow[3]);
  const ageGroup = birthDate
    ? calculateAgeGroup(birthDate, extractYearFromDateLike(regDate))
    : '';
  const deviceCell = normalizeSheetTextCell(existingRow[11]);
  const finalStatus =
    parsedStatus !== null ? parsedStatus : normalizeAttendanceStatus(existingRow[12]);
  const note =
    payload.note !== undefined ? String(payload.note || '').trim() : normalizeSheetTextCell(existingRow[13]);
  const finalPrivacy =
    privacyConsent !== null ? privacyConsent : normalizeSheetTextCell(existingRow[8]);

  const updatedRow = [
    regDate,
    regTime,
    programCode,
    programName,
    participantName,
    youthTarget,
    birthDate,
    gender,
    finalPrivacy,
    materialConsent,
    ageGroup,
    deviceCell,
    finalStatus,
    note,
  ];

  writeRowAsPlainText(sheet, targetRowIndex, updatedRow);

  return createJsonResponse({
    status: 'success',
    message: '출석인원 정보가 수정되었습니다.',
    data: {
      rowIndex: targetRowIndex,
      regDate: regDate,
      regTime: regTime,
      programCode: programCode,
      programName: programName,
      attendanceDate: regDate,
      displayAttendanceDate: formatDateToShortKorean(regDate, currentYear),
      participantName: participantName,
      birthDate: maskBirthDateToYearOnly(birthDate),
      birthDateFull: birthDate,
      ageGroup: ageGroup,
      youthTarget: youthTarget,
      gender: gender,
      privacyConsent: finalPrivacy,
      materialConsent: materialConsent,
      note: note,
      attendanceStatus: finalStatus,
    },
  });
}

/**
 * POST(관리자): 기존 출석인원 기록 삭제
 */
function handleDeleteParticipantAdmin(payload) {
  const match = payload.match || {};
  const sheet = getOrCreateSheet(SHEET_PARTICIPANTS, PARTICIPANT_HEADERS);
  const targetRowIndex = findParticipantRowIndex(sheet, match);

  if (targetRowIndex === -1) {
    return createJsonResponse({
      status: 'not_found',
      message: '삭제할 출석 기록을 찾을 수 없습니다. 목록을 새로고침 후 다시 시도해주세요.',
    });
  }

  sheet.deleteRow(targetRowIndex);

  return createJsonResponse({
    status: 'success',
    message: '출석 기록이 삭제되었습니다.',
  });
}

/**
 * JSON 응답 생성 헬퍼
 */
function createJsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

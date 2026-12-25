/**
 * 광주시 청년지원센터 - 관리자 페이지 로직 (admin.js)
 */

// ============================================================================
// 설정
// ============================================================================
const APP_CONFIG = window.APP_CONFIG || {};

// true: 브라우저 localStorage를 사용하는 로컬 테스트 모드
// false: Google Apps Script(GAS) + Google Sheets 실연동 모드
const IS_TEST_MODE =
  typeof APP_CONFIG.IS_TEST_MODE === 'boolean' ? APP_CONFIG.IS_TEST_MODE : true;

// GAS 웹 앱 URL (config.js 또는 배포 환경에서 주입)
const GAS_WEB_APP_URL = String(APP_CONFIG.GAS_WEB_APP_URL || '').trim();

// 관리자 기본 비밀번호 상수
const ADMIN_PASSWORD = '1234';

// 인증 통과 후 메모리에만 유지하는 관리자 비밀번호
let adminSessionPassword = '';

const STORAGE_KEY_PROGRAMS = 'gjyouth_programs';
const STORAGE_KEY_PARTICIPANTS = 'gjyouth_participants';
const STORAGE_KEY_PDF_MANAGER_NAME = 'gjyouth_pdf_manager_name';
const STORAGE_KEY_PDF_MANAGER_SIGN = 'gjyouth_pdf_manager_sign';
const CODE_PREFIX = 'gjyouth-';
const CODE_CHARSET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const CODE_LENGTH = 6;
const WEEKDAY_LABELS = ['일', '월', '화', '수', '목', '금', '토'];
const VALID_YOUTH_TARGETS = ['거주', '재직', '재학', '활동'];

function parseYouthTargets(raw) {
  const str = Array.isArray(raw) ? raw.join(', ') : String(raw || '').trim();
  if (!str) return [];
  return VALID_YOUTH_TARGETS.filter((item) => str.includes(item));
}

function normalizeYouthTarget(raw) {
  const str = Array.isArray(raw) ? raw.join(', ') : String(raw || '').trim();
  if (!str) return '';
  const matched = parseYouthTargets(str);
  return matched.length > 0 ? matched.join(', ') : str;
}

const ERROR_MSG_INVALID_BIRTH6 = '올바른 생년월일 6자리(예: 960211)를 입력해주세요.';

const NAME_BLACKLIST = [
  '홍길동',
  '테스트',
  '관리자',
  '아무개',
  '가나다',
  '이름없음',
  '김철수',
  '이영희',
  '박민수',
  '성명',
  '이름',
];

let cachedPrograms = [];
let editingProgramCode = null;

// ============================================================================
// 유틸리티 함수
// ============================================================================

function parseBoolFlag(val) {
  if (typeof val === 'boolean') return val;
  const s = String(val || '').trim().toUpperCase();
  return s === 'Y' || s === 'TRUE' || s === '1' || s === 'YES';
}

function parseOptionalBoolFlag(val, defaultVal = true) {
  if (val === undefined || val === null || String(val).trim() === '') {
    return defaultVal;
  }
  return parseBoolFlag(val);
}

function getKstDateParts(dateObj = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Seoul',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).formatToParts(dateObj);
    const map = {};
    parts.forEach((p) => {
      map[p.type] = p.value;
    });
    const hour = map.hour === '24' ? '00' : map.hour;
    if (map.year && map.month && map.day) {
      return {
        year: Number(map.year),
        month: Number(map.month),
        day: Number(map.day),
        isoDate: `${map.year}-${map.month}-${map.day}`,
        dateTime: `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}:${map.second}`,
      };
    }
  } catch (err) {}
  const kst = new Date(dateObj.getTime() + 9 * 60 * 60 * 1000);
  const y = kst.getUTCFullYear();
  const m = kst.getUTCMonth() + 1;
  const d = kst.getUTCDate();
  const pad = (n) => String(n).padStart(2, '0');
  return {
    year: y,
    month: m,
    day: d,
    isoDate: `${y}-${pad(m)}-${pad(d)}`,
    dateTime: `${y}-${pad(m)}-${pad(d)} ${pad(kst.getUTCHours())}:${pad(kst.getUTCMinutes())}:${pad(kst.getUTCSeconds())}`,
  };
}

function isValidCalendarDate(year, month, day) {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const maxDays = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= maxDays;
}

function isDateObject(val) {
  return Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime());
}

function extractYearFromDateLike(raw) {
  if (isDateObject(raw)) {
    return getKstDateParts(raw).year;
  }
  const s = String(raw || '').trim().replace(/^'+/, '');
  const m = s.match(/^(\d{4})[-/.년]/);
  if (m) {
    const y = parseInt(m[1], 10);
    if (y >= 2000 && y <= 2100) return y;
  }
  return getKstDateParts().year;
}

/**
 * 다양한 날짜 입력(yyyy-MM-dd, yyyy. MM. dd., yyyy/MM/dd, 12/22(화), 12/22 등)을
 * 표준 yyyy-MM-dd 문자열로 정규화 (원본 저장/value 전용)
 */
function normalizeDateToIso(token, referenceYear) {
  if (token === null || token === undefined || token === '') return '';
  if (isDateObject(token)) {
    return getKstDateParts(token).isoDate;
  }

  const s = String(token).trim().replace(/^'+/, '').trim();
  if (!s) return '';

  if (/^\d{4}-\d{2}-\d{2}T/.test(s)) {
    const parsedIso = new Date(s);
    if (!isNaN(parsedIso.getTime())) {
      return getKstDateParts(parsedIso).isoDate;
    }
  }

  let cleaned = s.replace(/\s*\([일월화수목금토]\)\s*$/, '').trim();
  cleaned = cleaned.replace(/\s+\d{1,2}:\d{2}(?::\d{2})?$/, '').trim();

  const fullMatch = cleaned.match(/^(\d{4})[-/.]\s*(\d{1,2})[-/.]\s*(\d{1,2})\.?$/);
  if (fullMatch) {
    const y = Number(fullMatch[1]);
    const m = Number(fullMatch[2]);
    const d = Number(fullMatch[3]);
    if (isValidCalendarDate(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  const korFullMatch = cleaned.match(/^(\d{4})년\s*(\d{1,2})월\s*(\d{1,2})일?$/);
  if (korFullMatch) {
    const y = Number(korFullMatch[1]);
    const m = Number(korFullMatch[2]);
    const d = Number(korFullMatch[3]);
    if (isValidCalendarDate(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  const fallbackYear = Number(referenceYear) || getKstDateParts().year;
  const shortMatch =
    cleaned.match(/^(\d{1,2})[-/.]\s*(\d{1,2})\.?$/) ||
    cleaned.match(/^(\d{1,2})월\s*(\d{1,2})일?$/);
  if (shortMatch) {
    const m = Number(shortMatch[1]);
    const d = Number(shortMatch[2]);
    if (isValidCalendarDate(fallbackYear, m, d)) {
      return `${fallbackYear}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return s;
}

function parseProgramDates(raw, referenceYear) {
  const fallbackYear = Number(referenceYear) || getKstDateParts().year;
  let items = [];
  if (Array.isArray(raw)) {
    items = raw.map((v) => normalizeDateToIso(v, fallbackYear));
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    items = raw.split(/[,\r\n]+/).map((v) => normalizeDateToIso(v, fallbackYear));
  }
  const unique = Array.from(new Set(items.filter((v) => v.length > 0)));
  unique.sort();
  return unique;
}

function toIsoDate(year, monthZeroBased, day) {
  const m = String(monthZeroBased + 1).padStart(2, '0');
  const d = String(day).padStart(2, '0');
  return `${year}-${m}-${d}`;
}

/**
 * yyyy-MM-dd -> 화면 표기용 M/D(요일) 변환 공통 유틸 (예: 2026-12-22 -> 12/22(화))
 * - 원본 데이터/value는 항상 yyyy-MM-dd로 유지하고 렌더링 시에만 호출
 */
function formatDateToShortKorean(dateStr, referenceYear) {
  const iso = normalizeDateToIso(dateStr, referenceYear);
  const match = String(iso || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return String(dateStr || '').trim();
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const weekday = WEEKDAY_LABELS[new Date(Date.UTC(year, month - 1, day)).getUTCDay()];
  return `${month}/${day}(${weekday})`;
}

function formatDateWithWeekday(dateStr) {
  return formatDateToShortKorean(dateStr);
}

function formatProgramDatesSummary(program) {
  const createdYear = extractYearFromDateLike(program.createdAt);
  const dates = parseProgramDates(
    Array.isArray(program.dates) && program.dates.length > 0 ? program.dates : program.date,
    createdYear
  );
  if (dates.length === 0) return String(program.displayDate || program.date || '');
  if (dates.length === 1) return formatDateToShortKorean(dates[0], createdYear);
  return `총 ${dates.length}회기 (${dates
    .map((d) => formatDateToShortKorean(d, createdYear))
    .join(', ')})`;
}

function normalizeGender(raw) {
  const val = String(raw || '').trim();
  if (val === '남' || val === '남성') return '남';
  if (val === '여' || val === '여성') return '여';
  return '';
}

/**
 * 생년월일 6자리(YYMMDD) 검증 및 YYYY-MM-DD 변환
 * - 60 ~ 99 => 1960 ~ 1999년
 * - 00 ~ 12 => 2000 ~ 2012년
 * - 그 외 연도(13 ~ 59) 또는 존재하지 않는 월/일 차단
 */
function parseBirthDate6(rawValue) {
  const digits = String(rawValue || '').replace(/\D/g, '');
  if (!/^\d{6}$/.test(digits)) {
    return { valid: false, message: ERROR_MSG_INVALID_BIRTH6 };
  }

  const yy = parseInt(digits.slice(0, 2), 10);
  const mm = parseInt(digits.slice(2, 4), 10);
  const dd = parseInt(digits.slice(4, 6), 10);

  let fullYear = null;
  if (yy >= 60 && yy <= 99) {
    fullYear = 1900 + yy;
  } else if (yy >= 0 && yy <= 12) {
    fullYear = 2000 + yy;
  } else {
    return { valid: false, message: ERROR_MSG_INVALID_BIRTH6 };
  }

  if (mm < 1 || mm > 12) {
    return { valid: false, message: ERROR_MSG_INVALID_BIRTH6 };
  }

  const maxDays = new Date(fullYear, mm, 0).getDate();
  if (dd < 1 || dd > maxDays) {
    return { valid: false, message: ERROR_MSG_INVALID_BIRTH6 };
  }

  const iso = `${fullYear}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  return { valid: true, iso, digits, fullYear };
}

/**
 * YYYY-MM-DD -> YYMMDD 6자리 변환 (수정 모드 입력칸 표시용)
 */
function formatIsoToBirth6(rawValue) {
  const str = String(rawValue || '').trim();
  const m = str.match(/^\d{2}(\d{2})-(\d{2})-(\d{2})$/);
  if (m) return `${m[1]}${m[2]}${m[3]}`;
  return str.replace(/\D/g, '').slice(0, 6);
}

function normalizeBirthDateToIso(rawValue) {
  const str = String(rawValue || '').trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) return str;
  const parsed = parseBirthDate6(str);
  return parsed.valid ? parsed.iso : str;
}

/**
 * 생년월일을 yyyy-**-** 형식으로 마스킹 (PDF 출석부 개인정보 보호용)
 */
function maskBirthDateToYearOnly(rawValue) {
  if (isDateObject(rawValue)) {
    return `${getKstDateParts(rawValue).year}-**-**`;
  }
  const str = String(rawValue || '').trim().replace(/^'+/, '');
  if (!str) return '-';
  if (/^\d{4}-\*\*-\*\*$/.test(str)) return str;
  const iso = normalizeBirthDateToIso(str);
  const match = String(iso || '').trim().match(/^(\d{4})/);
  if (match) return `${match[1]}-**-**`;
  return '-';
}

function escapeHtml(raw) {
  return String(raw === null || raw === undefined ? '' : raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function calculateAgeGroup(birthDateStr, referenceYear) {
  const yearNum = Number(referenceYear) || getKstDateParts().year;
  const normalized = normalizeBirthDateToIso(birthDateStr);
  const match = String(normalized || '').trim().match(/^(\d{4})/);
  if (!match) return '청년외';
  const birthYear = parseInt(match[1], 10);
  return birthYear >= yearNum - 39 && birthYear <= yearNum - 19 ? '청년' : '청년외';
}

function sortRosterKorean(list) {
  return [...list].sort((a, b) => {
    const nameDiff = a.name.localeCompare(b.name, 'ko-KR');
    if (nameDiff !== 0) return nameDiff;
    return String(a.birthDate || '').localeCompare(String(b.birthDate || ''));
  });
}

/**
 * 출석부 명단 정규화 + 한글 가나다순 오름차순 자동 정렬
 */
function normalizeRosterList(raw) {
  let source = [];

  if (Array.isArray(raw)) {
    source = raw;
  } else if (typeof raw === 'string' && raw.trim() !== '') {
    const trimmed = raw.trim();
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) source = parsed;
      } catch (err) {
        source = [];
      }
    }
  }

  const seen = new Set();
  const result = [];

  source.forEach((entry) => {
    if (!entry || typeof entry !== 'object') return;
    const name = String(entry.name || '').replace(/\s+/g, '');
    const birthDate = normalizeBirthDateToIso(entry.birthDate || '');
    const gender = normalizeGender(entry.gender);
    if (!name) return;

    const key = `${name}|${birthDate}|${gender}`;
    if (!seen.has(key)) {
      seen.add(key);
      result.push({ name, birthDate, gender });
    }
  });

  return sortRosterKorean(result);
}

function normalizeProgramObject(p) {
  const createdYear = extractYearFromDateLike(p.createdAt);
  const roster = normalizeRosterList(p.roster || p.preRegisteredList);
  const dates = parseProgramDates(
    Array.isArray(p.dates) && p.dates.length > 0 ? p.dates : p.date,
    createdYear
  );
  const displayDates = dates.map((d) => formatDateToShortKorean(d, createdYear));
  const locationEnabled = parseBoolFlag(p.locationEnabled);
  return {
    ...p,
    date: dates.join(', '),
    dates,
    displayDate: displayDates.join(', '),
    displayDates,
    roster,
    preRegisteredList: roster,
    isMultiSession: parseBoolFlag(p.isMultiSession),
    locationEnabled,
    locationName: String(p.locationName || '').trim(),
    latitude: p.latitude !== undefined && p.latitude !== '' ? String(p.latitude).trim() : '',
    longitude: p.longitude !== undefined && p.longitude !== '' ? String(p.longitude).trim() : '',
    allowedRadius: Number(p.allowedRadius) || 300,
    managerCode: String(p.managerCode || '').trim(),
    materialConsentEnabled: parseOptionalBoolFlag(p.materialConsentEnabled, true),
  };
}

/**
 * 두벌식 영문 타자 -> 한글 실시간 자동 조합 변환기
 * - 비밀번호/숫자 입력 후 OS 한영 상태가 영문으로 남아있어도 이름칸 입력 시 즉시 한글로 조합
 */
const ENG_TO_JAMO = {
  r: 'ㄱ', R: 'ㄲ', s: 'ㄴ', e: 'ㄷ', E: 'ㄸ', f: 'ㄹ', a: 'ㅁ',
  q: 'ㅂ', Q: 'ㅃ', t: 'ㅅ', T: 'ㅆ', d: 'ㅇ', w: 'ㅈ', W: 'ㅉ',
  c: 'ㅊ', z: 'ㅋ', x: 'ㅌ', v: 'ㅍ', g: 'ㅎ',
  k: 'ㅏ', o: 'ㅐ', i: 'ㅑ', O: 'ㅒ', j: 'ㅓ', p: 'ㅔ', u: 'ㅕ',
  P: 'ㅖ', h: 'ㅗ', y: 'ㅛ', n: 'ㅜ', b: 'ㅠ', m: 'ㅡ', l: 'ㅣ',
};
const CHOSEONG_LIST = ['ㄱ','ㄲ','ㄴ','ㄷ','ㄸ','ㄹ','ㅁ','ㅂ','ㅃ','ㅅ','ㅆ','ㅇ','ㅈ','ㅉ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
const JUNGSEONG_LIST = ['ㅏ','ㅐ','ㅑ','ㅒ','ㅓ','ㅔ','ㅕ','ㅖ','ㅗ','ㅘ','ㅙ','ㅚ','ㅛ','ㅜ','ㅝ','ㅞ','ㅟ','ㅠ','ㅡ','ㅢ','ㅣ'];
const JONGSEONG_LIST = ['','ㄱ','ㄲ','ㄳ','ㄴ','ㄵ','ㄶ','ㄷ','ㄹ','ㄺ','ㄻ','ㄼ','ㄽ','ㄾ','ㄿ','ㅀ','ㅁ','ㅂ','ㅄ','ㅅ','ㅆ','ㅇ','ㅈ','ㅊ','ㅋ','ㅌ','ㅍ','ㅎ'];
const COMPLEX_VOWEL_MAP = { 'ㅗㅏ':'ㅘ','ㅗㅐ':'ㅙ','ㅗㅣ':'ㅚ','ㅜㅓ':'ㅝ','ㅜㅔ':'ㅞ','ㅜㅣ':'ㅟ','ㅡㅣ':'ㅢ' };
const SPLIT_VOWEL_MAP = { 'ㅘ':['ㅗ','ㅏ'],'ㅙ':['ㅗ','ㅐ'],'ㅚ':['ㅗ','ㅣ'],'ㅝ':['ㅜ','ㅓ'],'ㅞ':['ㅜ','ㅔ'],'ㅟ':['ㅜ','ㅣ'],'ㅢ':['ㅡ','ㅣ'] };
const COMPLEX_JONG_MAP = { 'ㄱㅅ':'ㄳ','ㄴㅈ':'ㄵ','ㄴㅎ':'ㄶ','ㄹㄱ':'ㄺ','ㄹㅁ':'ㄻ','ㄹㅂ':'ㄼ','ㄹㅅ':'ㄽ','ㄹㅌ':'ㄾ','ㄹㅍ':'ㄿ','ㄹㅎ':'ㅀ','ㅂㅅ':'ㅄ' };
const SPLIT_JONG_MAP = { 'ㄳ':['ㄱ','ㅅ'],'ㄵ':['ㄴ','ㅈ'],'ㄶ':['ㄴ','ㅎ'],'ㄺ':['ㄹ','ㄱ'],'ㄻ':['ㄹ','ㅁ'],'ㄼ':['ㄹ','ㅂ'],'ㄽ':['ㄹ','ㅅ'],'ㄾ':['ㄹ','ㅌ'],'ㄿ':['ㄹ','ㅍ'],'ㅀ':['ㄹ','ㅎ'],'ㅄ':['ㅂ','ㅅ'] };
const CHOSEONG_SET = new Set(CHOSEONG_LIST);
const JUNGSEONG_SET = new Set(JUNGSEONG_LIST);

function isVowelJamo(ch) {
  return JUNGSEONG_SET.has(ch);
}

function isConsonantJamo(ch) {
  return CHOSEONG_SET.has(ch);
}

function decomposeToJamoStream(text) {
  const stream = [];
  for (const ch of String(text || '')) {
    const code = ch.charCodeAt(0);
    if (code >= 0xac00 && code <= 0xd7a3) {
      const offset = code - 0xac00;
      const cho = Math.floor(offset / 588);
      const jung = Math.floor((offset % 588) / 28);
      const jong = offset % 28;
      stream.push(CHOSEONG_LIST[cho]);
      const v = JUNGSEONG_LIST[jung];
      if (SPLIT_VOWEL_MAP[v]) stream.push(...SPLIT_VOWEL_MAP[v]);
      else stream.push(v);
      if (jong > 0) {
        const j = JONGSEONG_LIST[jong];
        if (SPLIT_JONG_MAP[j]) stream.push(...SPLIT_JONG_MAP[j]);
        else stream.push(j);
      }
    } else if (ENG_TO_JAMO[ch]) {
      stream.push(ENG_TO_JAMO[ch]);
    } else if (ENG_TO_JAMO[ch.toLowerCase()]) {
      stream.push(ENG_TO_JAMO[ch.toLowerCase()]);
    } else if (SPLIT_VOWEL_MAP[ch]) {
      stream.push(...SPLIT_VOWEL_MAP[ch]);
    } else if (SPLIT_JONG_MAP[ch]) {
      stream.push(...SPLIT_JONG_MAP[ch]);
    } else {
      stream.push(ch);
    }
  }
  return stream;
}

function convertEngTypingToHangul(text) {
  const stream = decomposeToJamoStream(text);
  let out = '';
  let i = 0;

  while (i < stream.length) {
    const c = stream[i];
    if (isConsonantJamo(c) && i + 1 < stream.length && isVowelJamo(stream[i + 1])) {
      const choIdx = CHOSEONG_LIST.indexOf(c);
      i += 1;

      // 중성 (복합 모음 결합 확인)
      let vowel = stream[i];
      i += 1;
      if (i < stream.length && COMPLEX_VOWEL_MAP[vowel + stream[i]]) {
        vowel = COMPLEX_VOWEL_MAP[vowel + stream[i]];
        i += 1;
      }
      const jungIdx = JUNGSEONG_LIST.indexOf(vowel);

      // 종성 (다음 글자가 모음이면 초성으로 넘김)
      let jongIdx = 0;
      if (i < stream.length && isConsonantJamo(stream[i])) {
        const cand1 = stream[i];
        const next1IsVowel = i + 1 < stream.length && isVowelJamo(stream[i + 1]);
        const j1Idx = JONGSEONG_LIST.indexOf(cand1);

        if (!next1IsVowel && j1Idx > 0) {
          // 겹받침 가능 여부 확인 (그 다음 글자가 모음이면 두 번째 자음은 다음 초성으로)
          if (i + 1 < stream.length && isConsonantJamo(stream[i + 1])) {
            const combined = COMPLEX_JONG_MAP[cand1 + stream[i + 1]];
            const next2IsVowel = i + 2 < stream.length && isVowelJamo(stream[i + 2]);
            if (combined && !next2IsVowel) {
              jongIdx = JONGSEONG_LIST.indexOf(combined);
              i += 2;
            } else {
              jongIdx = j1Idx;
              i += 1;
            }
          } else {
            jongIdx = j1Idx;
            i += 1;
          }
        }
      }

      out += String.fromCharCode(0xac00 + choIdx * 588 + jungIdx * 28 + jongIdx);
    } else if (isVowelJamo(c) && i + 1 < stream.length && COMPLEX_VOWEL_MAP[c + stream[i + 1]]) {
      out += COMPLEX_VOWEL_MAP[c + stream[i + 1]];
      i += 2;
    } else {
      out += c;
      i += 1;
    }
  }

  return out;
}

/**
 * 이름 검증 (공백 제거 후 한글 완성형 2~5자, 3회 연속 반복 금지, 블랙리스트 차단)
 */
function validateKoreanName(rawName) {
  const cleaned = String(rawName || '').replace(/\s+/g, '');
  if (!cleaned) {
    return { valid: false, message: '이름을 입력해주세요.' };
  }
  if (!/^[가-힣]{2,5}$/.test(cleaned)) {
    return {
      valid: false,
      message: '이름은 한글 완성형 2~5글자만 입력할 수 있습니다.',
    };
  }
  if (/(.)\1{2,}/.test(cleaned)) {
    return {
      valid: false,
      message: '동일한 글자를 3회 이상 반복한 이름은 등록할 수 없습니다.',
    };
  }
  if (NAME_BLACKLIST.includes(cleaned)) {
    return {
      valid: false,
      message: `'${cleaned}'은(는) 사용할 수 없는 이름입니다. 올바른 실명을 입력해주세요.`,
    };
  }
  return { valid: true, cleanedName: cleaned };
}

/**
 * 4자리 숫자 담당자 확인 코드 랜덤 생성
 */
function generateManagerCode() {
  if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
    const arr = new Uint32Array(1);
    window.crypto.getRandomValues(arr);
    return String(1000 + (arr[0] % 9000));
  }
  return String(Math.floor(1000 + Math.random() * 9000));
}

/**
 * 고유 프로그램 코드 생성 (gjyouth- + 6자리 영문 대문자/숫자)
 */
function generateProgramCode(existingCodes = []) {
  const existingSet = new Set(existingCodes);

  for (let attempt = 0; attempt < 30; attempt++) {
    let suffix = '';
    if (window.crypto && typeof window.crypto.getRandomValues === 'function') {
      const randomBytes = new Uint32Array(CODE_LENGTH);
      window.crypto.getRandomValues(randomBytes);
      for (let i = 0; i < CODE_LENGTH; i++) {
        suffix += CODE_CHARSET[randomBytes[i] % CODE_CHARSET.length];
      }
    } else {
      for (let i = 0; i < CODE_LENGTH; i++) {
        suffix += CODE_CHARSET[Math.floor(Math.random() * CODE_CHARSET.length)];
      }
    }

    const code = `${CODE_PREFIX}${suffix}`;
    if (!existingSet.has(code)) {
      return code;
    }
  }

  return `${CODE_PREFIX}${Date.now().toString(36).toUpperCase().slice(-CODE_LENGTH)}`;
}

function buildAttendanceUrl(code) {
  const url = new URL('./index.html', window.location.href);
  url.search = '';
  url.hash = '';
  url.searchParams.set('code', code);
  return url.toString();
}

function getTodayIsoLocal() {
  return getKstDateParts().isoDate;
}

function formatLocalDateTime(dateObj = new Date()) {
  return getKstDateParts(dateObj).dateTime;
}

async function copyTextWithFeedback(text, buttonEl) {
  let copied = false;

  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      copied = true;
    } catch (err) {
      copied = false;
    }
  }

  if (!copied) {
    const tempTextarea = document.createElement('textarea');
    tempTextarea.value = text;
    tempTextarea.setAttribute('readonly', '');
    tempTextarea.style.position = 'fixed';
    tempTextarea.style.top = '-9999px';
    tempTextarea.style.left = '-9999px';
    document.body.appendChild(tempTextarea);
    tempTextarea.select();
    try {
      copied = document.execCommand('copy');
    } catch (err) {
      copied = false;
    }
    document.body.removeChild(tempTextarea);
  }

  if (!buttonEl) return copied;

  const originalText = buttonEl.dataset.originalText || buttonEl.textContent.trim();
  buttonEl.dataset.originalText = originalText;

  if (buttonEl._copyTimer) {
    clearTimeout(buttonEl._copyTimer);
  }

  if (copied) {
    buttonEl.textContent = '복사 완료!';
    buttonEl.classList.add('btn--copied');
    buttonEl._copyTimer = setTimeout(() => {
      buttonEl.textContent = originalText;
      buttonEl.classList.remove('btn--copied');
    }, 2000);
  } else {
    alert('자동 복사에 실패했습니다. 링크를 직접 선택해 복사해주세요.');
  }

  return copied;
}

// ============================================================================
// 데이터 레이어 (localStorage 테스트 모드 / GAS 실연동 모드)
// ============================================================================

function getLocalPrograms() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PROGRAMS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.map(normalizeProgramObject);
  } catch (err) {
    return [];
  }
}

function saveLocalPrograms(programs) {
  localStorage.setItem(STORAGE_KEY_PROGRAMS, JSON.stringify(programs));
}

async function verifyAdminPassword(password) {
  if (IS_TEST_MODE) {
    if (password === ADMIN_PASSWORD) {
      return { ok: true };
    }
    return { ok: false, message: '비밀번호가 일치하지 않습니다.' };
  }

  if (!GAS_WEB_APP_URL) {
    return {
      ok: false,
      message: 'GAS_WEB_APP_URL이 설정되지 않았습니다. config.js 설정을 확인해주세요.',
    };
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'verifyAdmin',
      adminPassword: password,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status === 'success') {
    return { ok: true };
  }

  return {
    ok: false,
    message: result.message || '비밀번호가 일치하지 않습니다.',
  };
}

async function fetchProgramList() {
  if (IS_TEST_MODE) {
    return getLocalPrograms();
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'listPrograms',
      adminPassword: adminSessionPassword,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '프로그램 목록을 불러오지 못했습니다.');
  }

  return Array.isArray(result.data) ? result.data.map(normalizeProgramObject) : [];
}

async function saveNewProgram(programData) {
  const sortedRoster = normalizeRosterList(programData.roster);
  const normalizedDates = parseProgramDates(
    Array.isArray(programData.dates) && programData.dates.length > 0
      ? programData.dates
      : programData.date
  );
  const payloadFields = {
    code: programData.code,
    name: programData.name,
    date: normalizedDates.join(', '),
    dates: normalizedDates,
    time: programData.time,
    instructor: programData.instructor,
    roster: sortedRoster,
    isMultiSession: Boolean(programData.isMultiSession),
    locationEnabled: Boolean(programData.locationEnabled),
    locationName: programData.locationEnabled ? String(programData.locationName || '').trim() : '',
    latitude: programData.locationEnabled ? String(programData.latitude || '').trim() : '',
    longitude: programData.locationEnabled ? String(programData.longitude || '').trim() : '',
    allowedRadius: programData.locationEnabled ? Number(programData.allowedRadius) || 300 : '',
    managerCode: String(programData.managerCode || '').trim(),
    materialConsentEnabled: Boolean(programData.materialConsentEnabled),
  };

  if (IS_TEST_MODE) {
    const list = getLocalPrograms();
    const record = normalizeProgramObject({
      createdAt: formatLocalDateTime(),
      ...payloadFields,
    });
    list.unshift(record);
    saveLocalPrograms(list);
    return record;
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'createProgram',
      adminPassword: adminSessionPassword,
      ...payloadFields,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '프로그램 생성에 실패했습니다.');
  }

  return normalizeProgramObject(result.data || payloadFields);
}

async function updateExistingProgram(programData) {
  const sortedRoster = normalizeRosterList(programData.roster);
  const normalizedDates = parseProgramDates(
    Array.isArray(programData.dates) && programData.dates.length > 0
      ? programData.dates
      : programData.date
  );
  const payloadFields = {
    code: programData.code,
    name: programData.name,
    date: normalizedDates.join(', '),
    dates: normalizedDates,
    time: programData.time,
    instructor: programData.instructor,
    roster: sortedRoster,
    isMultiSession: Boolean(programData.isMultiSession),
    locationEnabled: Boolean(programData.locationEnabled),
    locationName: programData.locationEnabled ? String(programData.locationName || '').trim() : '',
    latitude: programData.locationEnabled ? String(programData.latitude || '').trim() : '',
    longitude: programData.locationEnabled ? String(programData.longitude || '').trim() : '',
    allowedRadius: programData.locationEnabled ? Number(programData.allowedRadius) || 300 : '',
    managerCode: String(programData.managerCode || '').trim(),
    materialConsentEnabled: Boolean(programData.materialConsentEnabled),
  };

  if (IS_TEST_MODE) {
    const list = getLocalPrograms();
    const idx = list.findIndex((item) => item.code === programData.code);
    if (idx === -1) {
      throw new Error('수정할 프로그램을 찾을 수 없습니다.');
    }
    const updated = normalizeProgramObject({
      ...list[idx],
      ...payloadFields,
    });
    list[idx] = updated;
    saveLocalPrograms(list);
    return updated;
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'updateProgram',
      adminPassword: adminSessionPassword,
      ...payloadFields,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '프로그램 수정에 실패했습니다.');
  }

  return normalizeProgramObject(result.data || payloadFields);
}

function getLocalParticipants() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_PARTICIPANTS);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (err) {
    return [];
  }
}

function saveLocalParticipants(list) {
  localStorage.setItem(STORAGE_KEY_PARTICIPANTS, JSON.stringify(list));
}

function getEffectiveAttendanceStatus(record) {
  const status = String((record && record.attendanceStatus) || '').trim();
  if (status === '노쇼' || status === '지각') return status;
  return '';
}

function createStatusBadgeElement(record) {
  const status = getEffectiveAttendanceStatus(record);
  const badge = document.createElement('span');
  badge.className = 'remark-badge';
  if (status === '노쇼') {
    badge.classList.add('remark-badge--noshow');
    badge.textContent = '노쇼';
  } else if (status === '지각') {
    badge.classList.add('remark-badge--late');
    badge.textContent = '지각';
  } else {
    badge.classList.add('remark-badge--normal');
    badge.textContent = '정상';
  }
  return badge;
}

function createNoteBadgeElement(record) {
  const note = String((record && record.note) || '').trim();
  if (!note) {
    const dash = document.createElement('span');
    dash.style.color = '#94a3b8';
    dash.textContent = '-';
    return dash;
  }
  const badge = document.createElement('span');
  badge.className = 'remark-badge remark-badge--manual';
  badge.textContent = note;
  return badge;
}

function normalizeParticipantForPdf(row) {
  const regDate = normalizeDateToIso(row.regDate || row.attendanceDate) || '';
  const birthDateFull = normalizeBirthDateToIso(row.birthDateFull || row.birthDate || '');
  const ageGroup =
    String(row.ageGroup || '').trim() ||
    (birthDateFull ? calculateAgeGroup(birthDateFull, extractYearFromDateLike(regDate)) : '');
  const attendanceStatus = getEffectiveAttendanceStatus(row);
  const note = String(row.note || '').trim();
  return {
    rowIndex: Number(row.rowIndex) || 0,
    regDate,
    regTime: String(row.regTime || '').trim(),
    programCode: String(row.programCode || '').trim(),
    programName: String(row.programName || '').trim(),
    attendanceDate: regDate,
    displayAttendanceDate: regDate ? formatDateToShortKorean(regDate) : '-',
    participantName: String(row.participantName || '').trim(),
    birthDate: maskBirthDateToYearOnly(birthDateFull || row.birthDate),
    birthDateFull: /^\d{4}-\d{2}-\d{2}$/.test(birthDateFull) ? birthDateFull : '',
    ageGroup,
    youthTarget: normalizeYouthTarget(row.youthTarget),
    gender: normalizeGender(row.gender),
    privacyConsent: String(row.privacyConsent || '').trim(),
    materialConsent: String(row.materialConsent || '').trim(),
    note,
    attendanceStatus,
  };
}

// ============================================================================
// 출석부 명단 엑셀(.xlsx / .csv) C~F열 자동 인식 파서 (외부 라이브러리 없음)
// ============================================================================

function xmlUnescape(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/&amp;/g, '&');
}

function excelColLettersToIndex(letters) {
  let idx = 0;
  const up = String(letters || '').toUpperCase();
  for (let i = 0; i < up.length; i++) {
    idx = idx * 26 + (up.charCodeAt(i) - 64);
  }
  return idx;
}

async function inflateRawBytes(compressedBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new Error('이 브라우저는 압축된 .xlsx 파일 해제를 지원하지 않습니다. 최신 브라우저를 사용하거나 .csv로 업로드해주세요.');
  }
  const stream = new Blob([compressedBytes])
    .stream()
    .pipeThrough(new DecompressionStream('deflate-raw'));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

async function extractZipEntriesFromBuffer(arrayBuffer) {
  const bytes = new Uint8Array(arrayBuffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // End of Central Directory (0x06054b50) 탐색
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let pos = bytes.length - 22; pos >= minOffset; pos--) {
    if (view.getUint32(pos, true) === 0x06054b50) {
      eocdOffset = pos;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error('올바른 .xlsx 파일 형식이 아닙니다.');
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const centralDirOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder('utf-8');
  const fileMap = {};

  let cdPos = centralDirOffset;
  for (let i = 0; i < totalEntries; i++) {
    if (view.getUint32(cdPos, true) !== 0x02014b50) break;
    const method = view.getUint16(cdPos + 10, true);
    const compSize = view.getUint32(cdPos + 20, true);
    const nameLen = view.getUint16(cdPos + 28, true);
    const extraLen = view.getUint16(cdPos + 30, true);
    const commentLen = view.getUint16(cdPos + 32, true);
    const localHeaderOffset = view.getUint32(cdPos + 42, true);
    const fileName = decoder.decode(bytes.subarray(cdPos + 46, cdPos + 46 + nameLen));

    const localNameLen = view.getUint16(localHeaderOffset + 26, true);
    const localExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const rawSlice = bytes.subarray(dataStart, dataStart + compSize);

    if (
      fileName === 'xl/sharedStrings.xml' ||
      fileName === 'xl/workbook.xml' ||
      fileName === 'xl/_rels/workbook.xml.rels' ||
      fileName.startsWith('xl/worksheets/sheet')
    ) {
      if (method === 0) {
        fileMap[fileName] = decoder.decode(rawSlice);
      } else if (method === 8) {
        const inflated = await inflateRawBytes(rawSlice);
        fileMap[fileName] = decoder.decode(inflated);
      }
    }

    cdPos += 46 + nameLen + extraLen + commentLen;
  }

  return fileMap;
}

function parseSharedStringsXml(xmlText) {
  if (!xmlText) return [];
  const strings = [];
  const siRegex = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let siMatch;
  while ((siMatch = siRegex.exec(xmlText)) !== null) {
    const inner = siMatch[1];
    const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
    let tMatch;
    let combined = '';
    while ((tMatch = tRegex.exec(inner)) !== null) {
      combined += xmlUnescape(tMatch[1]);
    }
    strings.push(combined);
  }
  return strings;
}

function resolveFirstWorksheetPath(fileMap) {
  const wbXml = fileMap['xl/workbook.xml'] || '';
  const relsXml = fileMap['xl/_rels/workbook.xml.rels'] || '';
  const sheetMatch = wbXml.match(/<sheet\b[^>]*r:id="([^"]+)"/);
  if (sheetMatch && relsXml) {
    const rId = sheetMatch[1];
    const relRegex = /<Relationship\b[^>]*Id="([^"]+)"[^>]*Target="([^"]+)"/g;
    let relMatch;
    while ((relMatch = relRegex.exec(relsXml)) !== null) {
      if (relMatch[1] === rId) {
        const target = relMatch[2].replace(/^\/+/, '');
        const fullPath = target.startsWith('xl/') ? target : `xl/${target}`;
        if (fileMap[fullPath]) return fullPath;
      }
    }
  }
  if (fileMap['xl/worksheets/sheet1.xml']) return 'xl/worksheets/sheet1.xml';
  const keys = Object.keys(fileMap).filter((k) => k.startsWith('xl/worksheets/sheet'));
  keys.sort();
  return keys[0] || '';
}

function parseWorksheetXmlColumnsCtoF(sheetXml, sharedStrings) {
  if (!sheetXml) return [];
  const rows = [];
  const rowRegex = /<row\b[^>]*>([\s\S]*?)<\/row>/g;
  let rowMatch;

  while ((rowMatch = rowRegex.exec(sheetXml)) !== null) {
    const rowInner = rowMatch[1];
    const cToF = ['', '', '', '']; // index 0=C(3), 1=D(4), 2=E(5), 3=F(6)
    let hasAny = false;

    const cellRegex = /<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g;
    let cellMatch;
    while ((cellMatch = cellRegex.exec(rowInner)) !== null) {
      const attrs = cellMatch[1] || '';
      const content = cellMatch[2] || '';
      const refMatch = attrs.match(/\br="([A-Z]+)(\d+)"/i);
      if (!refMatch) continue;

      const colIdx = excelColLettersToIndex(refMatch[1]);
      if (colIdx < 3 || colIdx > 6) continue; // C열(3) ~ F열(6)만 인식

      const typeMatch = attrs.match(/\bt="([^"]+)"/);
      const cellType = typeMatch ? typeMatch[1] : '';
      let val = '';

      if (cellType === 's') {
        const vMatch = content.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        const sIdx = vMatch ? parseInt(vMatch[1], 10) : -1;
        val = sIdx >= 0 && sharedStrings[sIdx] !== undefined ? sharedStrings[sIdx] : '';
      } else if (cellType === 'inlineStr') {
        const tRegex = /<t\b[^>]*>([\s\S]*?)<\/t>/g;
        let tMatch;
        while ((tMatch = tRegex.exec(content)) !== null) {
          val += xmlUnescape(tMatch[1]);
        }
      } else {
        const vMatch = content.match(/<v\b[^>]*>([\s\S]*?)<\/v>/);
        val = vMatch ? xmlUnescape(vMatch[1]) : '';
      }

      const trimmed = String(val || '').trim();
      cToF[colIdx - 3] = trimmed;
      if (trimmed !== '') hasAny = true;
    }

    if (hasAny) {
      rows.push(cToF);
    }
  }

  return rows;
}

function parseCsvColumnsCtoF(csvText) {
  const lines = String(csvText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/);
  const rows = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cols.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cols.push(current.trim());

    const cToF = [
      cols[2] || '',
      cols[3] || '',
      cols[4] || '',
      cols[5] || '',
    ];
    if (cToF.some((v) => v !== '')) {
      rows.push(cToF);
    }
  }
  return rows;
}

function parseExcelBirthCellToIso(rawVal) {
  const raw = String(rawVal || '').trim();
  if (!raw) return '';

  // 1) YYYY-MM-DD / YYYY.MM.DD / YYYY/MM/DD
  const full = raw.match(/^(\d{4})[-/.]\s*(\d{1,2})[-/.]\s*(\d{1,2})\.?$/);
  if (full) {
    const y = Number(full[1]);
    const m = Number(full[2]);
    const d = Number(full[3]);
    if (y >= 1950 && y <= 2015 && isValidCalendarDate(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 2) YY.MM.DD / YY-MM-DD / YY/MM/DD
  const shortY = raw.match(/^(\d{2})[-/.]\s*(\d{1,2})[-/.]\s*(\d{1,2})\.?$/);
  if (shortY) {
    const digits6 =
      shortY[1] + String(Number(shortY[2])).padStart(2, '0') + String(Number(shortY[3])).padStart(2, '0');
    const parsed6 = parseBirthDate6(digits6);
    if (parsed6.valid) return parsed6.iso;
  }

  // 3) 8자리 숫자 YYYYMMDD
  const digits = raw.replace(/\D/g, '');
  if (/^\d{8}$/.test(digits)) {
    const y = Number(digits.slice(0, 4));
    const m = Number(digits.slice(4, 6));
    const d = Number(digits.slice(6, 8));
    if (y >= 1950 && y <= 2015 && isValidCalendarDate(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  // 4) 6자리 숫자 YYMMDD (앞 0이 빠진 5자리 10520 -> 010520 보정 포함)
  if (/^\d{5,6}$/.test(raw)) {
    const padded = raw.padStart(6, '0');
    const parsed6 = parseBirthDate6(padded);
    if (parsed6.valid) return parsed6.iso;
  }

  // 5) Excel 날짜 일련번호 (1955년~2015년 범위: 약 20090 ~ 42369)
  const num = Number(raw);
  if (Number.isFinite(num) && num >= 20000 && num <= 43000 && /^\d+(?:\.\d+)?$/.test(raw)) {
    const utcMs = Date.UTC(1899, 11, 30) + Math.floor(num) * 86400000;
    const dObj = new Date(utcMs);
    const y = dObj.getUTCFullYear();
    const m = dObj.getUTCMonth() + 1;
    const d = dObj.getUTCDate();
    if (y >= 1955 && y <= 2015 && isValidCalendarDate(y, m, d)) {
      return `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  }

  return '';
}

function parseExcelGenderCell(rawVal) {
  const s = String(rawVal || '').trim().toUpperCase();
  if (s === '남' || s === '남성' || s === '남자' || s === 'M' || s === 'MALE') return '남';
  if (s === '여' || s === '여성' || s === '여자' || s === 'F' || s === 'FEMALE') return '여';
  return '';
}

/**
 * C~F열(4개 열) 2차원 배열에서 출석부 명단(이름/생년월일/성별)을 자동 인식
 * - 헤더 행이 있으면 헤더명(이름/성명, 생년월일, 성별) 기준으로 매핑
 * - 헤더가 없거나 순서가 달라도 각 셀 값 패턴(한글 실명 / 6자리·날짜 / 남·여)으로 자동 판별
 */
function extractRosterEntriesFromRowsCtoF(cToFRows) {
  const entries = [];
  const skipped = [];
  if (!Array.isArray(cToFRows) || cToFRows.length === 0) {
    return { entries, skipped };
  }

  // 헤더 행 탐지
  let colMap = { name: -1, birth: -1, gender: -1 };
  let startRowIdx = 0;

  for (let r = 0; r < Math.min(cToFRows.length, 5); r++) {
    const row = cToFRows[r];
    let tempMap = { name: -1, birth: -1, gender: -1 };
    let headerHits = 0;
    for (let c = 0; c < 4; c++) {
      const cell = String(row[c] || '').replace(/\s+/g, '');
      if (!cell) continue;
      if (/^(이름|성명|참가자명|참여자명|신청자명)$/.test(cell)) {
        tempMap.name = c;
        headerHits++;
      } else if (/생년월일|생년|출생/.test(cell)) {
        tempMap.birth = c;
        headerHits++;
      } else if (/^성별/.test(cell)) {
        tempMap.gender = c;
        headerHits++;
      }
    }
    if (headerHits >= 2) {
      colMap = tempMap;
      startRowIdx = r + 1;
      break;
    }
  }

  const HEADER_STOPWORDS = new Set([
    '이름',
    '성명',
    '참가자명',
    '참여자명',
    '신청자명',
    '생년월일',
    '성별',
    '청년구분',
    '청년대상',
    '연락처',
    '전화번호',
    '비고',
    '구분',
    '거주',
    '재직',
    '재학',
    '활동',
  ]);

  for (let r = startRowIdx; r < cToFRows.length; r++) {
    const row = cToFRows[r];
    let name = '';
    let birthDate = '';
    let gender = '';

    // 1) 헤더 매핑 우선 시도
    if (colMap.name >= 0) {
      const cand = String(row[colMap.name] || '').replace(/\s+/g, '');
      if (cand && !HEADER_STOPWORDS.has(cand) && /^[가-힣]{2,5}$/.test(cand)) {
        name = cand;
      }
    }
    if (colMap.birth >= 0) {
      birthDate = parseExcelBirthCellToIso(row[colMap.birth]);
    }
    if (colMap.gender >= 0) {
      gender = parseExcelGenderCell(row[colMap.gender]);
    }

    // 2) 누락된 필드는 C~F열 전체 셀 패턴으로 자동 보완 인식
    for (let c = 0; c < 4; c++) {
      const raw = String(row[c] || '').trim();
      if (!raw) continue;

      if (!gender) {
        const g = parseExcelGenderCell(raw);
        if (g) {
          gender = g;
          continue;
        }
      }
      if (!birthDate) {
        const b = parseExcelBirthCellToIso(raw);
        if (b) {
          birthDate = b;
          continue;
        }
      }
      if (!name) {
        const cleaned = raw.replace(/\s+/g, '');
        if (!HEADER_STOPWORDS.has(cleaned) && validateKoreanName(cleaned).valid) {
          name = cleaned;
        }
      }
    }

    if (name && birthDate && gender) {
      entries.push({ name, birthDate, gender });
    } else if (row.some((v) => String(v || '').trim() !== '')) {
      // 순수 헤더/구분선 행은 건너뜀 카운트 제외
      const isPureHeader = row.every((v) => !v || HEADER_STOPWORDS.has(String(v).replace(/\s+/g, '')));
      if (!isPureHeader) {
        skipped.push(r + 1);
      }
    }
  }

  return {
    entries: normalizeRosterList(entries),
    skipped,
  };
}

async function parseRosterUploadFile(file) {
  const fileName = String((file && file.name) || '').toLowerCase();
  if (fileName.endsWith('.csv')) {
    const buffer = await file.arrayBuffer();
    let text = new TextDecoder('utf-8').decode(buffer);
    if (text.includes('\uFFFD')) {
      try {
        text = new TextDecoder('euc-kr').decode(buffer);
      } catch (err) {}
    }
    const rows = parseCsvColumnsCtoF(text);
    return extractRosterEntriesFromRowsCtoF(rows);
  }

  if (fileName.endsWith('.xlsx')) {
    const buffer = await file.arrayBuffer();
    const fileMap = await extractZipEntriesFromBuffer(buffer);
    const sharedStrings = parseSharedStringsXml(fileMap['xl/sharedStrings.xml']);
    const sheetPath = resolveFirstWorksheetPath(fileMap);
    if (!sheetPath || !fileMap[sheetPath]) {
      throw new Error('엑셀 시트 데이터를 찾을 수 없습니다.');
    }
    const rows = parseWorksheetXmlColumnsCtoF(fileMap[sheetPath], sharedStrings);
    return extractRosterEntriesFromRowsCtoF(rows);
  }

  throw new Error('.xlsx 또는 .csv 엑셀 파일만 업로드할 수 있습니다.');
}

// ============================================================================
// PDF와 동일한 양식·배경색의 순수 XLSX(OOXML) 생성기 (외부 라이브러리 없음)
// ============================================================================

function xmlEscape(raw) {
  return String(raw === null || raw === undefined ? '' : raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function toExcelColLetter(colIndex1Based) {
  let n = colIndex1Based;
  let col = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    col = String.fromCharCode(65 + rem) + col;
    n = Math.floor((n - 1) / 26);
  }
  return col;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function createStoredZipBytes(entries) {
  const encoder = new TextEncoder();
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  entries.forEach((entry) => {
    const nameBytes = encoder.encode(entry.name);
    const dataBytes =
      entry.data instanceof Uint8Array ? entry.data : encoder.encode(String(entry.data || ''));
    const crc = computeCrc32(dataBytes);
    const size = dataBytes.length;

    // Local file header (30 bytes + filename)
    const localHeader = new Uint8Array(30 + nameBytes.length);
    const lv = new DataView(localHeader.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true); // version needed
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, 0, true); // compression: store (0)
    lv.setUint16(10, 0, true); // mod time
    lv.setUint16(12, 0x5821, true); // mod date
    lv.setUint32(14, crc, true);
    lv.setUint32(18, size, true);
    lv.setUint32(22, size, true);
    lv.setUint16(26, nameBytes.length, true);
    lv.setUint16(28, 0, true);
    localHeader.set(nameBytes, 30);

    localParts.push(localHeader, dataBytes);

    // Central directory header (46 bytes + filename)
    const centralHeader = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(centralHeader.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true); // version made by
    cv.setUint16(6, 20, true); // version needed
    cv.setUint16(8, 0x0800, true); // UTF-8
    cv.setUint16(10, 0, true); // store
    cv.setUint16(12, 0, true);
    cv.setUint16(14, 0x5821, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, size, true);
    cv.setUint32(24, size, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint16(30, 0, true);
    cv.setUint16(32, 0, true);
    cv.setUint16(34, 0, true);
    cv.setUint16(36, 0, true);
    cv.setUint32(38, 0, true);
    cv.setUint32(42, offset, true);
    centralHeader.set(nameBytes, 46);

    centralParts.push(centralHeader);
    offset += localHeader.length + dataBytes.length;
  });

  let centralSize = 0;
  centralParts.forEach((p) => {
    centralSize += p.length;
  });

  // End of central directory record (22 bytes)
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  ev.setUint16(20, 0, true);

  const totalLength = offset + centralSize + eocd.length;
  const output = new Uint8Array(totalLength);
  let pos = 0;
  localParts.forEach((p) => {
    output.set(p, pos);
    pos += p.length;
  });
  centralParts.forEach((p) => {
    output.set(p, pos);
    pos += p.length;
  });
  output.set(eocd, pos);
  return output;
}

/**
 * 출석부 출력용 이름 가나다 오름차순 정렬 (ㄱ -> ㅎ, 동명이인/다회차는 날짜·시간순)
 */
function sortAttendanceRecordsByKoreanName(records) {
  return [...(records || [])].sort((a, b) => {
    const nameA = String((a && a.participantName) || '').trim();
    const nameB = String((b && b.participantName) || '').trim();
    const nameDiff = nameA.localeCompare(nameB, 'ko-KR');
    if (nameDiff !== 0) return nameDiff;
    const dateDiff = String((a && a.attendanceDate) || '').localeCompare(
      String((b && b.attendanceDate) || '')
    );
    if (dateDiff !== 0) return dateDiff;
    return String((a && a.regTime) || '').localeCompare(String((b && b.regTime) || ''));
  });
}

/**
 * PDF 출석부와 동일한 양식/배경색(#F1F5F9)/테두리(#CBD5E1)/서명란으로 XLSX 바이트 생성
 */
function buildAttendanceXlsxBytes(program, records, selectedDateFilter) {
  const sortedRecords = sortAttendanceRecordsByKoreanName(records);
  const showMaterialConsent =
    Boolean(program.materialConsentEnabled) ||
    sortedRecords.some((r) => Boolean(r.materialConsent));
  const distinctAttDates = Array.from(
    new Set(sortedRecords.map((r) => r.attendanceDate).filter(Boolean))
  );
  const showDateColumn =
    selectedDateFilter === 'ALL' &&
    (distinctAttDates.length > 1 || (Array.isArray(program.dates) && program.dates.length > 1));

  // 테이블 컬럼 정의 (PDF와 1:1 동일: 연번 / (출석일자) / 성별 / 생년월일 / 청년구분 / 이름 / 동의 여부)
  const columns = [{ header: '연번', width: 8 }];
  if (showDateColumn) columns.push({ header: '출석일자', width: 14 });
  columns.push(
    { header: '성별', width: 9 },
    { header: '생년월일', width: 17 },
    { header: '청년구분', width: 16 },
    { header: '이름', width: 14 },
    { header: '개인정보 동의', width: 15 }
  );
  if (showMaterialConsent) columns.push({ header: '재료수령 동의', width: 15 });

  const totalCols = columns.length;
  const lastColLetter = toExcelColLetter(totalCols);

  const dateDisplayLabel =
    selectedDateFilter && selectedDateFilter !== 'ALL'
      ? `${formatDateToShortKorean(selectedDateFilter)} (${selectedDateFilter})`
      : formatProgramDatesSummary(program);
  const printedAt = getKstDateParts().dateTime.slice(0, 16);

  const rowsXml = [];
  const merges = [];
  let rowNum = 0;

  function addMerge(r1, c1, r2, c2) {
    if (r1 === r2 && c1 === c2) return;
    merges.push(`${toExcelColLetter(c1)}${r1}:${toExcelColLetter(c2)}${r2}`);
  }

  function makeCellXml(r, c, value, styleId) {
    const ref = `${toExcelColLetter(c)}${r}`;
    const text = value === null || value === undefined ? '' : String(value);
    if (!text) {
      return `<c r="${ref}" s="${styleId}"/>`;
    }
    return `<c r="${ref}" s="${styleId}" t="inlineStr"><is><t xml:space="preserve">${xmlEscape(text)}</t></is></c>`;
  }

  function addFullMergedRow(value, styleId, heightPt) {
    rowNum += 1;
    const cells = [];
    for (let c = 1; c <= totalCols; c++) {
      cells.push(makeCellXml(rowNum, c, c === 1 ? value : '', styleId));
    }
    addMerge(rowNum, 1, rowNum, totalCols);
    rowsXml.push(`<row r="${rowNum}" ht="${heightPt}" customHeight="1">${cells.join('')}</row>`);
  }

  function addMetaFullRow(label, value, valueStyleId, heightPt = 24) {
    rowNum += 1;
    const cells = [makeCellXml(rowNum, 1, label, 4)];
    for (let c = 2; c <= totalCols; c++) {
      cells.push(makeCellXml(rowNum, c, c === 2 ? value : '', valueStyleId));
    }
    addMerge(rowNum, 2, rowNum, totalCols);
    rowsXml.push(`<row r="${rowNum}" ht="${heightPt}" customHeight="1">${cells.join('')}</row>`);
  }

  function addMetaPairRow(label1, val1, label2, val2, heightPt = 24) {
    rowNum += 1;
    // totalCols: 5 -> [1][2..3][4][5], 6 -> [1][2..3][4][5..6], 7 -> [1][2..4][5][6..7]
    const rightLabelCol = totalCols >= 7 ? 5 : 4;
    const leftValEnd = rightLabelCol - 1;
    const cells = [];
    for (let c = 1; c <= totalCols; c++) {
      if (c === 1) {
        cells.push(makeCellXml(rowNum, c, label1, 4));
      } else if (c <= leftValEnd) {
        cells.push(makeCellXml(rowNum, c, c === 2 ? val1 : '', 5));
      } else if (c === rightLabelCol) {
        cells.push(makeCellXml(rowNum, c, label2, 4));
      } else {
        cells.push(makeCellXml(rowNum, c, c === rightLabelCol + 1 ? val2 : '', 5));
      }
    }
    addMerge(rowNum, 2, rowNum, leftValEnd);
    addMerge(rowNum, rightLabelCol + 1, rowNum, totalCols);
    rowsXml.push(`<row r="${rowNum}" ht="${heightPt}" customHeight="1">${cells.join('')}</row>`);
  }

  // 1) 문서 상단 헤더 (광주시 청년지원센터 / 프로그램 출석부 / 출력일시 + 진한 하단선)
  addFullMergedRow('광주시 청년지원센터', 1, 20);
  addFullMergedRow('프로그램 출석부', 2, 32);
  addFullMergedRow(`출력일시: ${printedAt} (KST)`, 3, 20);
  addFullMergedRow('', 12, 10); // 여백 행

  // 2) 프로그램 메타 정보 표 (PDF와 동일한 #F1F5F9 헤더 배경색 + #CBD5E1 테두리)
  addMetaFullRow('프로그램명', `${program.name} (${program.code})`, 6, 26);
  addMetaPairRow('진행일자', dateDisplayLabel, '진행시간', program.time || '-', 24);
  addMetaPairRow('강사명', program.instructor || '-', '출석현황', `총 ${sortedRecords.length}명`, 24);
  if (program.locationName) {
    addMetaFullRow('진행장소', program.locationName, 5, 24);
  }
  addFullMergedRow('', 12, 12); // 메타표-출석표 간 여백 행

  // 3) 출석부 테이블 헤더 (#F1F5F9 배경, 굵은 글씨, 중앙 정렬)
  rowNum += 1;
  const headerCells = columns.map((col, idx) => makeCellXml(rowNum, idx + 1, col.header, 7));
  rowsXml.push(`<row r="${rowNum}" ht="26" customHeight="1">${headerCells.join('')}</row>`);

  // 4) 출석부 데이터 행 (이름 가나다순 ㄱ -> ㅎ)
  if (sortedRecords.length > 0) {
    sortedRecords.forEach((rec, idx) => {
      rowNum += 1;
      const values = [{ v: String(idx + 1), s: 8 }];
      if (showDateColumn) {
        values.push({
          v: rec.displayAttendanceDate || formatDateToShortKorean(rec.attendanceDate),
          s: 8,
        });
      }
      values.push(
        { v: rec.gender || '-', s: 8 },
        { v: maskBirthDateToYearOnly(rec.birthDate), s: 8 },
        { v: rec.youthTarget || '-', s: 8 },
        { v: rec.participantName || '-', s: 9 },
        { v: rec.privacyConsent || '-', s: 8 }
      );
      if (showMaterialConsent) {
        values.push({ v: rec.materialConsent || '-', s: 8 });
      }
      const dataCells = values.map((item, cIdx) => makeCellXml(rowNum, cIdx + 1, item.v, item.s));
      rowsXml.push(`<row r="${rowNum}" ht="23" customHeight="1">${dataCells.join('')}</row>`);
    });
  } else {
    addFullMergedRow('해당 조건에 등록된 출석 내역이 없습니다.', 8, 34);
  }

  // 5) 개인정보 안내 문구 + 여백 + 담당자 서명란
  addFullMergedRow(
    '※ 개인정보 보호를 위해 생년월일은 출생연도(yyyy-**-**)만 표시됩니다.',
    10,
    20
  );
  addFullMergedRow('', 12, 20); // 담당자 서명란 위 충분한 여백
  addFullMergedRow('담당자 :                    (인)', 11, 28);

  const colsXml = columns
    .map(
      (col, idx) =>
        `<col min="${idx + 1}" max="${idx + 1}" width="${col.width}" customWidth="1"/>`
    )
    .join('');

  const mergeCellsXml =
    merges.length > 0
      ? `<mergeCells count="${merges.length}">${merges
          .map((ref) => `<mergeCell ref="${ref}"/>`)
          .join('')}</mergeCells>`
      : '';

  const sheetXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<sheetPr><pageSetUpPr fitToPage="1"/></sheetPr>` +
    `<dimension ref="A1:${lastColLetter}${rowNum}"/>` +
    `<sheetViews><sheetView showGridLines="0" workbookViewId="0"/></sheetViews>` +
    `<sheetFormatPr defaultRowHeight="22"/>` +
    `<cols>${colsXml}</cols>` +
    `<sheetData>${rowsXml.join('')}</sheetData>` +
    `${mergeCellsXml}` +
    `<pageMargins left="0.47" right="0.47" top="0.47" bottom="0.47" header="0.2" footer="0.2"/>` +
    `<pageSetup paperSize="9" orientation="portrait" fitToWidth="1" fitToHeight="0"/>` +
    `</worksheet>`;

  const stylesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
    `<fonts count="6">` +
    `<font><sz val="10"/><color rgb="FF0F172A"/><name val="맑은 고딕"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="맑은 고딕"/></font>` +
    `<font><b/><sz val="16"/><color rgb="FF0F172A"/><name val="맑은 고딕"/></font>` +
    `<font><b/><sz val="9.5"/><color rgb="FF475569"/><name val="맑은 고딕"/></font>` +
    `<font><sz val="8.5"/><color rgb="FF64748B"/><name val="맑은 고딕"/></font>` +
    `<font><b/><sz val="10"/><color rgb="FF1E293B"/><name val="맑은 고딕"/></font>` +
    `</fonts>` +
    `<fills count="4">` +
    `<fill><patternFill patternType="none"/></fill>` +
    `<fill><patternFill patternType="gray125"/></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/><bgColor indexed="64"/></patternFill></fill>` +
    `<fill><patternFill patternType="solid"><fgColor rgb="FFFFFFFF"/><bgColor indexed="64"/></patternFill></fill>` +
    `</fills>` +
    `<borders count="3">` +
    `<border><left/><right/><top/><bottom/><diagonal/></border>` +
    `<border>` +
    `<left style="thin"><color rgb="FFCBD5E1"/></left>` +
    `<right style="thin"><color rgb="FFCBD5E1"/></right>` +
    `<top style="thin"><color rgb="FFCBD5E1"/></top>` +
    `<bottom style="thin"><color rgb="FFCBD5E1"/></bottom>` +
    `<diagonal/>` +
    `</border>` +
    `<border>` +
    `<left/><right/><top/>` +
    `<bottom style="medium"><color rgb="FF0F172A"/></bottom>` +
    `<diagonal/>` +
    `</border>` +
    `</borders>` +
    `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
    `<cellXfs count="13">` +
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="0" xfId="0"/>` +
    `<xf numFmtId="0" fontId="3" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="2" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="4" fillId="3" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="5" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>` +
    `<xf numFmtId="0" fontId="4" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="1" fillId="3" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>` +
    `<xf numFmtId="0" fontId="0" fillId="3" borderId="0" xfId="0" applyFill="1"/>` +
    `</cellXfs>` +
    `<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>` +
    `</styleSheet>`;

  const contentTypesXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
    `<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>` +
    `<Default Extension="xml" ContentType="application/xml"/>` +
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>` +
    `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>` +
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>` +
    `</Types>`;

  const rootRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>` +
    `</Relationships>`;

  const workbookXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">` +
    `<sheets><sheet name="출석부" sheetId="1" r:id="rId1"/></sheets>` +
    `</workbook>`;

  const workbookRelsXml =
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>` +
    `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">` +
    `<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>` +
    `<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `</Relationships>`;

  return createStoredZipBytes([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: stylesXml },
    { name: 'xl/worksheets/sheet1.xml', data: sheetXml },
  ]);
}

function downloadAttendanceXlsx(program, records, selectedDateFilter) {
  const bytes = buildAttendanceXlsxBytes(program, records, selectedDateFilter);
  const blob = new Blob([bytes], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const safeName = String(program.name || program.code)
    .replace(/[\\/:*?"<>|]/g, '_')
    .trim();
  const dateSuffix =
    selectedDateFilter && selectedDateFilter !== 'ALL'
      ? selectedDateFilter
      : getTodayIsoLocal();
  const fileName = `출석부_${safeName}_${dateSuffix}.xlsx`;

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1500);
}

async function fetchProgramParticipants(programCode, { includeEditable = false } = {}) {
  const targetCode = String(programCode || '').trim();
  if (!targetCode) return [];

  if (IS_TEST_MODE) {
    const allLocal = getLocalParticipants();
    const records = allLocal
      .map((row, idx) => ({ ...row, rowIndex: idx + 2 }))
      .filter((row) => String(row.programCode || '').trim() === targetCode)
      .map(normalizeParticipantForPdf);

    records.sort((a, b) => {
      if (a.attendanceDate !== b.attendanceDate) {
        return a.attendanceDate.localeCompare(b.attendanceDate);
      }
      if (a.regDate !== b.regDate) {
        return a.regDate.localeCompare(b.regDate);
      }
      return a.regTime.localeCompare(b.regTime);
    });
    return records;
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'listParticipants',
      adminPassword: adminSessionPassword,
      programCode: targetCode,
      includeEditable: Boolean(includeEditable),
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '출석 명단을 불러오지 못했습니다.');
  }

  return Array.isArray(result.data) ? result.data.map(normalizeParticipantForPdf) : [];
}

function findLocalParticipantIndex(list, match) {
  if (!match) return -1;
  const hintedIdx = Number(match.rowIndex) - 2;
  const matchesRow = (row) => {
    if (!row) return false;
    if (String(row.programCode || '').trim() !== String(match.programCode || '').trim()) return false;
    if (String(row.participantName || '').trim() !== String(match.participantName || '').trim()) return false;
    if (
      match.attendanceDate &&
      normalizeDateToIso(row.attendanceDate) !== normalizeDateToIso(match.attendanceDate)
    ) {
      return false;
    }
    if (match.regTime && String(row.regTime || '').trim() !== String(match.regTime || '').trim()) {
      return false;
    }
    return true;
  };
  if (hintedIdx >= 0 && hintedIdx < list.length && matchesRow(list[hintedIdx])) {
    return hintedIdx;
  }
  return list.findIndex(matchesRow);
}

async function addParticipantAsAdmin(payload) {
  if (IS_TEST_MODE) {
    const kst = getKstDateParts();
    const list = getLocalParticipants();
    const normalizedAttDate = normalizeDateToIso(payload.attendanceDate) || kst.isoDate;
    const dup = list.some(
      (r) =>
        r.programCode === payload.programCode &&
        normalizeDateToIso(r.attendanceDate) === normalizedAttDate &&
        r.participantName === payload.participantName &&
        normalizeBirthDateToIso(r.birthDate) === payload.birthDate
    );
    if (dup) {
      throw new Error('이미 출석 처리가 완료된 참가자입니다.');
    }
    const program = cachedPrograms.find((p) => p.code === payload.programCode);
    const attendanceStatus = getEffectiveAttendanceStatus(payload);
    const note = String(payload.note || '').trim();
    const record = {
      regDate: normalizedAttDate,
      regTime: kst.dateTime.slice(11),
      programCode: payload.programCode,
      programName: program ? program.name : '',
      attendanceDate: normalizedAttDate,
      participantName: payload.participantName,
      birthDate: payload.birthDate || '',
      ageGroup: payload.birthDate
        ? calculateAgeGroup(payload.birthDate, extractYearFromDateLike(normalizedAttDate))
        : '',
      youthTarget: normalizeYouthTarget(payload.youthTarget),
      gender: normalizeGender(payload.gender),
      privacyConsent: payload.privacyConsent !== undefined ? payload.privacyConsent : '동의함',
      materialConsent: payload.materialConsent || '',
      deviceId: '',
      deviceFingerprint: '',
      note,
      attendanceStatus,
    };
    list.push(record);
    saveLocalParticipants(list);
    return normalizeParticipantForPdf({ ...record, rowIndex: list.length + 1 });
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'addParticipantAdmin',
      adminPassword: adminSessionPassword,
      ...payload,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '출석인원 추가에 실패했습니다.');
  }
  return normalizeParticipantForPdf(result.data || payload);
}

async function updateParticipantAsAdmin(match, payload) {
  if (IS_TEST_MODE) {
    const list = getLocalParticipants();
    const idx = findLocalParticipantIndex(list, match);
    if (idx === -1) {
      throw new Error('수정할 출석 기록을 찾을 수 없습니다.');
    }
    const prev = list[idx];
    const normalizedAttDate =
      normalizeDateToIso(payload.attendanceDate) || normalizeDateToIso(prev.regDate || prev.attendanceDate);
    const nextStatus =
      payload.attendanceStatus !== undefined
        ? getEffectiveAttendanceStatus(payload)
        : getEffectiveAttendanceStatus(prev);
    const nextNote =
      payload.note !== undefined ? String(payload.note || '').trim() : String(prev.note || '').trim();
    const updated = {
      ...prev,
      regDate: normalizedAttDate,
      attendanceDate: normalizedAttDate,
      participantName: payload.participantName,
      birthDate: payload.birthDate || '',
      ageGroup: payload.birthDate
        ? calculateAgeGroup(payload.birthDate, extractYearFromDateLike(normalizedAttDate))
        : '',
      youthTarget: normalizeYouthTarget(payload.youthTarget),
      gender: normalizeGender(payload.gender),
      privacyConsent: payload.privacyConsent,
      materialConsent: payload.materialConsent,
      attendanceStatus: nextStatus,
      note: nextNote,
    };
    list[idx] = updated;
    saveLocalParticipants(list);
    return normalizeParticipantForPdf({ ...updated, rowIndex: idx + 2 });
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'updateParticipantAdmin',
      adminPassword: adminSessionPassword,
      match,
      ...payload,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '출석인원 수정에 실패했습니다.');
  }
  return normalizeParticipantForPdf(result.data || payload);
}

async function deleteParticipantAsAdmin(match) {
  if (IS_TEST_MODE) {
    const list = getLocalParticipants();
    const idx = findLocalParticipantIndex(list, match);
    if (idx === -1) {
      throw new Error('삭제할 출석 기록을 찾을 수 없습니다.');
    }
    list.splice(idx, 1);
    saveLocalParticipants(list);
    return true;
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'deleteParticipantAdmin',
      adminPassword: adminSessionPassword,
      match,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '출석인원 삭제에 실패했습니다.');
  }
  return true;
}

async function deleteProgramByCode(code) {
  if (IS_TEST_MODE) {
    const list = getLocalPrograms();
    const filtered = list.filter((item) => item.code !== code);
    if (filtered.length === list.length) {
      throw new Error('삭제할 프로그램을 찾을 수 없습니다.');
    }
    saveLocalPrograms(filtered);
    return { code };
  }

  if (!GAS_WEB_APP_URL) {
    throw new Error('GAS_WEB_APP_URL이 설정되지 않았습니다.');
  }

  const response = await fetch(GAS_WEB_APP_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({
      action: 'deleteProgram',
      adminPassword: adminSessionPassword,
      code,
    }),
  });

  if (!response.ok) {
    throw new Error(`서버 응답 오류 (HTTP ${response.status})`);
  }

  const result = await response.json();
  if (result.status !== 'success') {
    throw new Error(result.message || '프로그램 삭제에 실패했습니다.');
  }

  return result.data;
}

// ============================================================================
// UI 초기화 및 이벤트 바인딩
// ============================================================================

document.addEventListener('DOMContentLoaded', () => {
  // 테스트 모드 배지
  const authTestModeBadge = document.getElementById('authTestModeBadge');
  const testModeBadge = document.getElementById('testModeBadge');
  if (IS_TEST_MODE) {
    if (authTestModeBadge) authTestModeBadge.classList.remove('hidden');
    if (testModeBadge) testModeBadge.classList.remove('hidden');
  }

  // 인증 요소
  const authSection = document.getElementById('authSection');
  const authForm = document.getElementById('authForm');
  const adminPasswordInput = document.getElementById('adminPasswordInput');
  const authError = document.getElementById('authError');
  const authSubmitBtn = document.getElementById('authSubmitBtn');
  const adminDashboard = document.getElementById('adminDashboard');

  // 폼 카드 / 수정 모드 요소
  const programFormCard = document.getElementById('programFormCard');
  const editModeBanner = document.getElementById('editModeBanner');
  const editModeCodeLabel = document.getElementById('editModeCodeLabel');
  const cancelEditBtn = document.getElementById('cancelEditBtn');
  const cancelEditBottomBtn = document.getElementById('cancelEditBottomBtn');
  const programFormTitle = document.getElementById('programFormTitle');
  const programFormSubtitle = document.getElementById('programFormSubtitle');

  // 기본 입력 요소
  const createProgramForm = document.getElementById('createProgramForm');
  const inputProgramName = document.getElementById('inputProgramName');
  const inputIsMultiSession = document.getElementById('inputIsMultiSession');
  const inputProgramTime = document.getElementById('inputProgramTime');
  const inputInstructor = document.getElementById('inputInstructor');
  const createAlert = document.getElementById('createAlert');
  const createProgramBtn = document.getElementById('createProgramBtn');

  // 다중 날짜 체크 달력 요소
  const selectedDateCountPill = document.getElementById('selectedDateCountPill');
  const calPrevMonthBtn = document.getElementById('calPrevMonthBtn');
  const calNextMonthBtn = document.getElementById('calNextMonthBtn');
  const calMonthLabel = document.getElementById('calMonthLabel');
  const calTodayBtn = document.getElementById('calTodayBtn');
  const calClearDatesBtn = document.getElementById('calClearDatesBtn');
  const calWeekdays = document.getElementById('calWeekdays');
  const calDaysGrid = document.getElementById('calDaysGrid');
  const selectedDatesWrap = document.getElementById('selectedDatesWrap');

  // 위치 기반 제한 설정 요소
  const inputLocationEnabled = document.getElementById('inputLocationEnabled');
  const locationFieldsWrap = document.getElementById('locationFieldsWrap');
  const inputLocationName = document.getElementById('inputLocationName');
  const inputLatitude = document.getElementById('inputLatitude');
  const inputLongitude = document.getElementById('inputLongitude');
  const fetchMyLocationBtn = document.getElementById('fetchMyLocationBtn');
  const locationFetchStatus = document.getElementById('locationFetchStatus');
  const inputAllowedRadius = document.getElementById('inputAllowedRadius');
  const inputMaterialConsentEnabled = document.getElementById('inputMaterialConsentEnabled');
  const inputManagerCode = document.getElementById('inputManagerCode');
  const regenManagerCodeBtn = document.getElementById('regenManagerCodeBtn');

  // 출석부 명단 행 리스트 및 엑셀 업로드 요소
  const rosterCountPill = document.getElementById('rosterCountPill');
  const rosterRowsContainer = document.getElementById('rosterRowsContainer');
  const addRosterRowBtn = document.getElementById('addRosterRowBtn');
  const rosterExcelInput = document.getElementById('rosterExcelInput');
  const rosterExcelUploadBtn = document.getElementById('rosterExcelUploadBtn');
  const rosterExcelStatus = document.getElementById('rosterExcelStatus');

  // 생성 결과 카드 요소
  const createdResultSection = document.getElementById('createdResultSection');
  const resultTitleText = document.getElementById('resultTitleText');
  const resultCodeBadge = document.getElementById('resultCodeBadge');
  const resultProgramName = document.getElementById('resultProgramName');
  const resultDateTime = document.getElementById('resultDateTime');
  const resultInstructor = document.getElementById('resultInstructor');
  const resultRosterCount = document.getElementById('resultRosterCount');
  const resultLocationRow = document.getElementById('resultLocationRow');
  const resultLocationText = document.getElementById('resultLocationText');
  const resultConsentText = document.getElementById('resultConsentText');
  const resultManagerCodeRow = document.getElementById('resultManagerCodeRow');
  const resultManagerCodeText = document.getElementById('resultManagerCodeText');
  const resultUrlInput = document.getElementById('resultUrlInput');
  const copyResultUrlBtn = document.getElementById('copyResultUrlBtn');
  const openResultUrlLink = document.getElementById('openResultUrlLink');

  // 프로그램 목록 요소
  const refreshListBtn = document.getElementById('refreshListBtn');
  const programListLoading = document.getElementById('programListLoading');
  const programListError = document.getElementById('programListError');
  const programListContainer = document.getElementById('programListContainer');

  // 출석부 PDF 미리보기/출력 모달 요소
  const pdfPreviewModal = document.getElementById('pdfPreviewModal');
  const pdfModalTitle = document.getElementById('pdfModalTitle');
  const closePdfModalBtn = document.getElementById('closePdfModalBtn');
  const cancelPdfModalBtn = document.getElementById('cancelPdfModalBtn');
  const pdfDateFilterSelect = document.getElementById('pdfDateFilterSelect');
  const pdfExcludeNoShowCheckbox = document.getElementById('pdfExcludeNoShowCheckbox');
  const pdfSummaryBadge = document.getElementById('pdfSummaryBadge');
  const pdfManagerNameInput = document.getElementById('pdfManagerNameInput');
  const pdfManagerSignInput = document.getElementById('pdfManagerSignInput');
  const pdfManagerSignUploadBtn = document.getElementById('pdfManagerSignUploadBtn');
  const pdfManagerSignPreviewWrap = document.getElementById('pdfManagerSignPreviewWrap');
  const pdfManagerSignThumb = document.getElementById('pdfManagerSignThumb');
  const pdfManagerSignStatus = document.getElementById('pdfManagerSignStatus');
  const pdfManagerSignDeleteBtn = document.getElementById('pdfManagerSignDeleteBtn');
  const pdfManagerResetBtn = document.getElementById('pdfManagerResetBtn');
  const pdfPreviewLoading = document.getElementById('pdfPreviewLoading');
  const pdfPreviewError = document.getElementById('pdfPreviewError');
  const pdfPreviewPaper = document.getElementById('pdfPreviewPaper');
  const confirmExportExcelBtn = document.getElementById('confirmExportExcelBtn');
  const confirmPrintPdfBtn = document.getElementById('confirmPrintPdfBtn');
  const pdfPrintArea = document.getElementById('pdfPrintArea');

  // 상단 뷰 전환 탭 및 출석인원 관리/수정 페이지 요소
  const tabProgramsBtn = document.getElementById('tabProgramsBtn');
  const tabAttendanceBtn = document.getElementById('tabAttendanceBtn');
  const programsView = document.getElementById('programsView');
  const attendanceManagerView = document.getElementById('attendanceManagerView');
  const backToProgramsBtn = document.getElementById('backToProgramsBtn');
  const attMgrProgramSelect = document.getElementById('attMgrProgramSelect');
  const attMgrDateSelect = document.getElementById('attMgrDateSelect');
  const attMgrCountPill = document.getElementById('attMgrCountPill');
  const attMgrRefreshBtn = document.getElementById('attMgrRefreshBtn');
  const attMgrExportBtn = document.getElementById('attMgrExportBtn');
  const attMgrAddBtn = document.getElementById('attMgrAddBtn');
  const attMgrLoading = document.getElementById('attMgrLoading');
  const attMgrError = document.getElementById('attMgrError');
  const attMgrTableWrap = document.getElementById('attMgrTableWrap');
  const attMgrMaterialColHead = document.getElementById('attMgrMaterialColHead');
  const attMgrTableBody = document.getElementById('attMgrTableBody');

  // 출석인원 추가/수정 모달 요소
  const attendanceEditModal = document.getElementById('attendanceEditModal');
  const attEditModalTitle = document.getElementById('attEditModalTitle');
  const closeAttEditModalBtn = document.getElementById('closeAttEditModalBtn');
  const cancelAttEditBtn = document.getElementById('cancelAttEditBtn');
  const attEditForm = document.getElementById('attEditForm');
  const attEditDateInput = document.getElementById('attEditDateInput');
  const attEditNameInput = document.getElementById('attEditNameInput');
  const attEditBirthInput = document.getElementById('attEditBirthInput');
  const attEditGenderSegment = document.getElementById('attEditGenderSegment');
  const attEditGenderValue = document.getElementById('attEditGenderValue');
  const attEditStatusSegment = document.getElementById('attEditStatusSegment');
  const attEditStatusValue = document.getElementById('attEditStatusValue');
  const attEditYouthReqMark = document.getElementById('attEditYouthReqMark');
  const attEditYouthTargetSegment = document.getElementById('attEditYouthTargetSegment');
  const attEditYouthTargetValue = document.getElementById('attEditYouthTargetValue');
  const attEditPrivacySelect = document.getElementById('attEditPrivacySelect');
  const attEditMaterialGroup = document.getElementById('attEditMaterialGroup');
  const attEditMaterialSelect = document.getElementById('attEditMaterialSelect');
  const attEditAlert = document.getElementById('attEditAlert');
  const saveAttEditBtn = document.getElementById('saveAttEditBtn');

  // 실시간 출석 현황 모달 요소
  const liveStatusModal = document.getElementById('liveStatusModal');
  const liveStatusModalTitle = document.getElementById('liveStatusModalTitle');
  const liveStatusSubMeta = document.getElementById('liveStatusSubMeta');
  const closeLiveStatusModalBtn = document.getElementById('closeLiveStatusModalBtn');
  const cancelLiveStatusBtn = document.getElementById('cancelLiveStatusBtn');
  const liveStatusDateSelect = document.getElementById('liveStatusDateSelect');
  const liveStatusAutoRefresh = document.getElementById('liveStatusAutoRefresh');
  const liveStatusRefreshBtn = document.getElementById('liveStatusRefreshBtn');
  const liveStatusUpdatedAt = document.getElementById('liveStatusUpdatedAt');
  const liveKpiTotal = document.getElementById('liveKpiTotal');
  const liveKpiNormal = document.getElementById('liveKpiNormal');
  const liveKpiLate = document.getElementById('liveKpiLate');
  const liveKpiNoShow = document.getElementById('liveKpiNoShow');
  const liveStatusLoading = document.getElementById('liveStatusLoading');
  const liveStatusError = document.getElementById('liveStatusError');
  const liveStatusTableWrap = document.getElementById('liveStatusTableWrap');
  const liveStatusDateColHead = document.getElementById('liveStatusDateColHead');
  const liveStatusTableBody = document.getElementById('liveStatusTableBody');
  const liveUncheckedBox = document.getElementById('liveUncheckedBox');
  const liveUncheckedCount = document.getElementById('liveUncheckedCount');
  const liveUncheckedList = document.getElementById('liveUncheckedList');
  const goToAttMgrFromLiveBtn = document.getElementById('goToAttMgrFromLiveBtn');

  let activePdfProgram = null;
  let activePdfParticipants = [];
  let pdfManagerName = '';
  let pdfManagerSignDataUrl = '';
  let activeAttMgrProgramCode = '';
  let activeAttMgrRecords = [];
  let editingAttRecord = null; // null이면 추가 모드, 객체면 수정 모드
  let activeLiveProgram = null;
  let activeLiveRecords = [];
  let liveRefreshTimer = null;

  // 기본 담당자 확인 코드 자동 생성 & 다중 날짜 달력 초기화
  inputManagerCode.value = generateManagerCode();

  const todayKstParts = getKstDateParts();
  let calViewYear = todayKstParts.year;
  let calViewMonth = todayKstParts.month - 1;
  let selectedDates = new Set([todayKstParts.isoDate]);

  function getSortedSelectedDates() {
    return Array.from(selectedDates).sort();
  }

  function renderSelectedDateChips() {
    const sorted = getSortedSelectedDates();
    selectedDatesWrap.innerHTML = '';

    if (sorted.length === 0) {
      selectedDateCountPill.textContent = '날짜 미선택';
      selectedDateCountPill.classList.remove('has-names');
      calClearDatesBtn.disabled = true;

      const empty = document.createElement('span');
      empty.className = 'selected-dates-empty';
      empty.textContent = '달력에서 프로그램 진행 날짜를 클릭해 선택하세요.';
      selectedDatesWrap.appendChild(empty);
      return;
    }

    selectedDateCountPill.textContent = `${sorted.length}일 선택`;
    selectedDateCountPill.classList.add('has-names');
    calClearDatesBtn.disabled = false;

    sorted.forEach((dateStr) => {
      const chip = document.createElement('span');
      chip.className = 'date-chip';
      chip.dataset.date = dateStr;
      chip.title = dateStr;

      const text = document.createElement('span');
      text.textContent = formatDateToShortKorean(dateStr);

      const removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'date-chip-remove';
      removeBtn.setAttribute('aria-label', `${dateStr} 선택 해제`);
      removeBtn.textContent = '×';
      removeBtn.addEventListener('click', () => {
        selectedDates.delete(dateStr);
        renderCalendar();
        hideCreateAlert();
      });

      chip.appendChild(text);
      chip.appendChild(removeBtn);
      selectedDatesWrap.appendChild(chip);
    });
  }

  function toggleWeekdayInCurrentMonth(weekdayIndex) {
    const daysInMonth = new Date(calViewYear, calViewMonth + 1, 0).getDate();
    const matchingDates = [];
    for (let day = 1; day <= daysInMonth; day++) {
      if (new Date(calViewYear, calViewMonth, day).getDay() === weekdayIndex) {
        matchingDates.push(toIsoDate(calViewYear, calViewMonth, day));
      }
    }
    const allSelected = matchingDates.every((d) => selectedDates.has(d));
    matchingDates.forEach((d) => {
      if (allSelected) selectedDates.delete(d);
      else selectedDates.add(d);
    });
    renderCalendar();
    hideCreateAlert();
  }

  function renderCalendar() {
    calMonthLabel.textContent = `${calViewYear}년 ${calViewMonth + 1}월`;

    if (calWeekdays.children.length === 0) {
      WEEKDAY_LABELS.forEach((label, idx) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'calendar-weekday-btn';
        if (idx === 0) btn.classList.add('is-sun');
        if (idx === 6) btn.classList.add('is-sat');
        btn.textContent = label;
        btn.title = `${label}요일 전체 선택/해제`;
        btn.addEventListener('click', () => toggleWeekdayInCurrentMonth(idx));
        calWeekdays.appendChild(btn);
      });
    }

    calDaysGrid.innerHTML = '';
    const firstWeekday = new Date(calViewYear, calViewMonth, 1).getDay();
    const daysInMonth = new Date(calViewYear, calViewMonth + 1, 0).getDate();
    const todayIso = getTodayIsoLocal();

    for (let i = 0; i < firstWeekday; i++) {
      const emptyCell = document.createElement('div');
      emptyCell.className = 'calendar-day-empty';
      calDaysGrid.appendChild(emptyCell);
    }

    for (let day = 1; day <= daysInMonth; day++) {
      const iso = toIsoDate(calViewYear, calViewMonth, day);
      const weekday = new Date(calViewYear, calViewMonth, day).getDay();
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'calendar-day-btn';
      btn.dataset.date = iso;
      btn.textContent = String(day);

      if (weekday === 0) btn.classList.add('is-sun');
      if (weekday === 6) btn.classList.add('is-sat');
      if (iso === todayIso) btn.classList.add('is-today');
      if (selectedDates.has(iso)) btn.classList.add('is-selected');

      btn.addEventListener('click', () => {
        if (selectedDates.has(iso)) selectedDates.delete(iso);
        else selectedDates.add(iso);
        renderCalendar();
        hideCreateAlert();
      });

      calDaysGrid.appendChild(btn);
    }

    renderSelectedDateChips();
  }

  calPrevMonthBtn.addEventListener('click', () => {
    calViewMonth -= 1;
    if (calViewMonth < 0) {
      calViewMonth = 11;
      calViewYear -= 1;
    }
    renderCalendar();
  });

  calNextMonthBtn.addEventListener('click', () => {
    calViewMonth += 1;
    if (calViewMonth > 11) {
      calViewMonth = 0;
      calViewYear += 1;
    }
    renderCalendar();
  });

  calTodayBtn.addEventListener('click', () => {
    const kstNow = getKstDateParts();
    calViewYear = kstNow.year;
    calViewMonth = kstNow.month - 1;
    selectedDates.add(kstNow.isoDate);
    renderCalendar();
    hideCreateAlert();
  });

  calClearDatesBtn.addEventListener('click', () => {
    selectedDates.clear();
    renderCalendar();
    hideCreateAlert();
  });

  renderCalendar();

  // --------------------------------------------------------------------------
  // 1. 알림 및 위치 설정 UI 헬퍼
  // --------------------------------------------------------------------------
  function showCreateAlert(message) {
    createAlert.textContent = message;
    createAlert.classList.remove('hidden');
  }

  function hideCreateAlert() {
    createAlert.textContent = '';
    createAlert.classList.add('hidden');
  }

  function setLocationStatus(message, type = '') {
    locationFetchStatus.textContent = message;
    locationFetchStatus.classList.remove('is-success', 'is-error');
    if (type === 'success') locationFetchStatus.classList.add('is-success');
    if (type === 'error') locationFetchStatus.classList.add('is-error');
  }

  function syncLocationFieldsVisibility() {
    if (inputLocationEnabled.checked) {
      locationFieldsWrap.classList.remove('hidden');
    } else {
      locationFieldsWrap.classList.add('hidden');
      setLocationStatus('');
    }
  }

  inputLocationEnabled.addEventListener('change', () => {
    syncLocationFieldsVisibility();
    hideCreateAlert();
  });

  regenManagerCodeBtn.addEventListener('click', () => {
    inputManagerCode.value = generateManagerCode();
    hideCreateAlert();
  });

  fetchMyLocationBtn.addEventListener('click', () => {
    hideCreateAlert();
    if (!navigator.geolocation) {
      setLocationStatus('이 브라우저에서는 위치 정보 조회(GPS)를 지원하지 않습니다.', 'error');
      return;
    }

    fetchMyLocationBtn.disabled = true;
    fetchMyLocationBtn.textContent = '위치 불러오는 중...';
    setLocationStatus('현재 위치 좌표를 확인하는 중입니다...');

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const lat = Number(pos.coords.latitude).toFixed(6);
        const lng = Number(pos.coords.longitude).toFixed(6);
        inputLatitude.value = lat;
        inputLongitude.value = lng;
        const acc = Math.round(pos.coords.accuracy || 0);
        setLocationStatus(
          `현재 좌표가 입력되었습니다. (위도 ${lat}, 경도 ${lng}${acc ? ` · 오차 약 ${acc}m` : ''})`,
          'success'
        );
        fetchMyLocationBtn.disabled = false;
        fetchMyLocationBtn.textContent = '현재 내 위치 좌표 불러오기';
      },
      () => {
        setLocationStatus(
          '위치 정보를 불러올 수 없습니다. 브라우저의 위치 권한을 허용하거나 좌표를 직접 입력해주세요.',
          'error'
        );
        fetchMyLocationBtn.disabled = false;
        fetchMyLocationBtn.textContent = '현재 내 위치 좌표 불러오기';
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 0 }
    );
  });

  // --------------------------------------------------------------------------
  // 2. 출석부 1줄 가로 그리드 행 생성 / 삭제 / 갱신 (이름 | 생년월일 6자리 | 성별 | ×)
  // --------------------------------------------------------------------------
  function updateRosterSummaryUI() {
    const rows = Array.from(rosterRowsContainer.querySelectorAll('.roster-row'));

    // 첫 번째 행(index === 0)의 삭제 버튼은 숨기고, 2번째 행부터 우측 끝에 표시
    rows.forEach((row, index) => {
      const delBtn = row.querySelector('.roster-row-delete');
      if (!delBtn) return;
      if (index === 0) {
        delBtn.classList.add('is-hidden');
        delBtn.setAttribute('aria-hidden', 'true');
        delBtn.tabIndex = -1;
      } else {
        delBtn.classList.remove('is-hidden');
        delBtn.removeAttribute('aria-hidden');
        delBtn.tabIndex = 0;
      }
    });

    let filledCount = 0;
    rows.forEach((row) => {
      const nameVal = row.querySelector('.roster-name-input').value.replace(/\s+/g, '');
      if (nameVal.length > 0) filledCount++;
    });

    if (filledCount > 0) {
      rosterCountPill.textContent = `출석부 ${filledCount}명 입력`;
      rosterCountPill.classList.add('has-names');
    } else {
      rosterCountPill.textContent = '현장 등록 모드';
      rosterCountPill.classList.remove('has-names');
    }
  }

  function createRosterRow(initialData = null) {
    const row = document.createElement('div');
    row.className = 'roster-row';
    row.dataset.gender = '';

    // ① 이름 입력칸 (한글 최우선 입력 + 영타 자동 한글 조합)
    const nameInput = document.createElement('input');
    nameInput.type = 'text';
    nameInput.className = 'form-input roster-name-input';
    nameInput.placeholder = '이름';
    nameInput.maxLength = 10;
    nameInput.setAttribute('lang', 'ko');
    nameInput.setAttribute('inputmode', 'text');
    nameInput.setAttribute('autocomplete', 'off');
    nameInput.setAttribute('autocapitalize', 'off');
    nameInput.setAttribute('autocorrect', 'off');
    nameInput.setAttribute('spellcheck', 'false');
    nameInput.setAttribute('aria-label', '참가자 이름');
    if (initialData && initialData.name) {
      nameInput.value = initialData.name;
    }

    let isComposingName = false;
    nameInput.addEventListener('compositionstart', () => {
      isComposingName = true;
    });
    nameInput.addEventListener('compositionend', () => {
      isComposingName = false;
    });

    // ② 생년월일 6자리 숫자 직접 입력칸
    const birthInput = document.createElement('input');
    birthInput.type = 'text';
    birthInput.className = 'form-input roster-birth-input';
    birthInput.setAttribute('inputmode', 'numeric');
    birthInput.setAttribute('pattern', '[0-9]*');
    birthInput.maxLength = 6;
    birthInput.placeholder = '예: 960211';
    birthInput.setAttribute('autocomplete', 'off');
    birthInput.setAttribute('aria-label', '생년월일 6자리');
    if (initialData && initialData.birthDate) {
      birthInput.value = formatIsoToBirth6(initialData.birthDate);
    }

    birthInput.addEventListener('input', () => {
      const digitsOnly = birthInput.value.replace(/\D/g, '').slice(0, 6);
      if (birthInput.value !== digitsOnly) {
        birthInput.value = digitsOnly;
      }
      birthInput.classList.remove('is-invalid');
      hideCreateAlert();
    });

    // ③ 성별 토글 버튼 ([남] [여] 미니 세그먼트 버튼)
    const genderSegment = document.createElement('div');
    genderSegment.className = 'gender-segment';
    genderSegment.setAttribute('role', 'radiogroup');
    genderSegment.setAttribute('aria-label', '성별 선택');

    const initGender = initialData ? normalizeGender(initialData.gender) : '';
    row.dataset.gender = initGender;

    ['남', '여'].forEach((label) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'gender-segment-btn';
      btn.dataset.gender = label;
      btn.textContent = label;
      btn.setAttribute('role', 'radio');
      const isSelected = initGender === label;
      btn.setAttribute('aria-checked', String(isSelected));
      if (isSelected) btn.classList.add('is-active');

      btn.addEventListener('click', () => {
        const current = row.dataset.gender;
        const next = current === label ? '' : label;
        row.dataset.gender = next;
        genderSegment.classList.remove('is-invalid');
        genderSegment.querySelectorAll('.gender-segment-btn').forEach((b) => {
          const active = b.dataset.gender === next;
          b.classList.toggle('is-active', active);
          b.setAttribute('aria-checked', String(active));
        });
        hideCreateAlert();
      });

      genderSegment.appendChild(btn);
    });

    // ④ 행 삭제 버튼 (×)
    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'roster-row-delete';
    deleteBtn.setAttribute('aria-label', '참가자 행 삭제');
    deleteBtn.title = '행 삭제';
    deleteBtn.textContent = '×';
    deleteBtn.addEventListener('click', () => {
      row.remove();
      if (rosterRowsContainer.querySelectorAll('.roster-row').length === 0) {
        rosterRowsContainer.appendChild(createRosterRow());
      }
      updateRosterSummaryUI();
      hideCreateAlert();
    });

    nameInput.addEventListener('input', (e) => {
      if (!isComposingName && !(e && e.isComposing) && /[a-zA-Z]/.test(nameInput.value)) {
        const converted = convertEngTypingToHangul(nameInput.value);
        if (converted !== nameInput.value) {
          nameInput.value = converted;
        }
      }
      nameInput.classList.remove('is-invalid');
      updateRosterSummaryUI();
      hideCreateAlert();
    });

    row.appendChild(nameInput);
    row.appendChild(birthInput);
    row.appendChild(genderSegment);
    row.appendChild(deleteBtn);

    return row;
  }

  function resetRosterRows(entries = []) {
    rosterRowsContainer.innerHTML = '';
    if (Array.isArray(entries) && entries.length > 0) {
      entries.forEach((entry) => {
        rosterRowsContainer.appendChild(createRosterRow(entry));
      });
    } else {
      rosterRowsContainer.appendChild(createRosterRow());
    }
    updateRosterSummaryUI();
  }

  addRosterRowBtn.addEventListener('click', () => {
    const newRow = createRosterRow();
    rosterRowsContainer.appendChild(newRow);
    updateRosterSummaryUI();
    const input = newRow.querySelector('.roster-name-input');
    if (input) input.focus();
  });

  // 엑셀 파일 업로드 (C~F열 자동 인식 -> 출석부 명단 행 자동 작성)
  function setRosterExcelStatus(msg, type = '') {
    if (!rosterExcelStatus) return;
    if (!msg) {
      rosterExcelStatus.textContent = '';
      rosterExcelStatus.className = 'location-status hidden';
      return;
    }
    rosterExcelStatus.textContent = msg;
    rosterExcelStatus.className = 'location-status';
    if (type === 'success') rosterExcelStatus.classList.add('is-success');
    if (type === 'error') rosterExcelStatus.classList.add('is-error');
  }

  if (rosterExcelUploadBtn && rosterExcelInput) {
    rosterExcelUploadBtn.addEventListener('click', () => {
      rosterExcelInput.value = '';
      rosterExcelInput.click();
    });

    rosterExcelInput.addEventListener('change', async () => {
      const file = rosterExcelInput.files && rosterExcelInput.files[0];
      if (!file) return;

      hideCreateAlert();
      rosterExcelUploadBtn.disabled = true;
      rosterExcelUploadBtn.textContent = '엑셀 분석 중...';
      setRosterExcelStatus('엑셀 C~F열에서 명단을 분석하는 중입니다...');

      try {
        const { entries, skipped } = await parseRosterUploadFile(file);
        if (!entries || entries.length === 0) {
          setRosterExcelStatus(
            '엑셀 C~F열에서 유효한 명단(이름·생년월일·성별)을 찾지 못했습니다. 열 구성을 확인해주세요.',
            'error'
          );
          return;
        }

        resetRosterRows(entries);
        const skipMsg =
          skipped.length > 0 ? ` (형식 불완전 ${skipped.length}행 제외)` : '';
        setRosterExcelStatus(
          `[${file.name}] C~F열에서 ${entries.length}명 자동 인식 완료 (가나다순 정렬)${skipMsg}`,
          'success'
        );
      } catch (err) {
        setRosterExcelStatus(
          err.message || '엑셀 파일을 읽는 중 오류가 발생했습니다.',
          'error'
        );
      } finally {
        rosterExcelUploadBtn.disabled = false;
        rosterExcelUploadBtn.textContent = '엑셀 업로드 (C~F열)';
      }
    });
  }

  /**
   * 출석부 입력 행 전체 검증 및 한글 가나다순 자동 정렬
   */
  function collectAndValidateRosterRows() {
    const rows = Array.from(rosterRowsContainer.querySelectorAll('.roster-row'));
    const validEntries = [];
    const seenPersonKeys = new Set();

    rows.forEach((row) => {
      row.querySelector('.roster-name-input').classList.remove('is-invalid');
      row.querySelector('.roster-birth-input').classList.remove('is-invalid');
      row.querySelector('.gender-segment').classList.remove('is-invalid');
    });

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const rowNum = i + 1;
      const nameInput = row.querySelector('.roster-name-input');
      const birthInput = row.querySelector('.roster-birth-input');
      const genderSegment = row.querySelector('.gender-segment');

      const cleanedName = nameInput.value.replace(/\s+/g, '');
      const rawBirth = birthInput.value.replace(/\D/g, '');
      const gender = row.dataset.gender || '';

      // 완전히 비어있는 행은 무시
      if (!cleanedName && !rawBirth && !gender) {
        continue;
      }

      // 이름 누락 경고
      if (!cleanedName) {
        nameInput.classList.add('is-invalid');
        nameInput.focus();
        return {
          valid: false,
          message: `출석부 ${rowNum}번째 행의 이름을 입력해주세요. (사용하지 않는 행은 삭제해주세요)`,
        };
      }

      // 이름 검증
      const nameCheck = validateKoreanName(cleanedName);
      if (!nameCheck.valid) {
        nameInput.classList.add('is-invalid');
        nameInput.focus();
        return {
          valid: false,
          message: `출석부 ${rowNum}번째 행: ${nameCheck.message}`,
        };
      }

      // 생년월일 6자리 검증 및 YYYY-MM-DD 변환
      const birthCheck = parseBirthDate6(rawBirth);
      if (!birthCheck.valid) {
        birthInput.classList.add('is-invalid');
        birthInput.focus();
        return {
          valid: false,
          message: `출석부 ${rowNum}번째 행(${nameCheck.cleanedName}): ${birthCheck.message}`,
        };
      }

      // 성별 미선택 경고
      if (gender !== '남' && gender !== '여') {
        genderSegment.classList.add('is-invalid');
        const firstGenderBtn = genderSegment.querySelector('.gender-segment-btn');
        if (firstGenderBtn) firstGenderBtn.focus();
        return {
          valid: false,
          message: `출석부 ${rowNum}번째 행(${nameCheck.cleanedName})의 성별을 선택해주세요.`,
        };
      }

      // 중복 입력 차단 (이름 + 생년월일 기준)
      const personKey = `${nameCheck.cleanedName}|${birthCheck.iso}`;
      if (seenPersonKeys.has(personKey)) {
        nameInput.classList.add('is-invalid');
        nameInput.focus();
        return {
          valid: false,
          message: `출석부 ${rowNum}번째 행(${nameCheck.cleanedName}, ${birthCheck.iso})이 중복 입력되었습니다.`,
        };
      }

      seenPersonKeys.add(personKey);
      validEntries.push({
        name: nameCheck.cleanedName,
        birthDate: birthCheck.iso,
        gender,
      });
    }

    const sorted = sortRosterKorean(validEntries);
    return { valid: true, roster: sorted };
  }

  // 초기 빈 행 1개 생성
  resetRosterRows();

  // --------------------------------------------------------------------------
  // 3. 수정 모드 전환 / 초기화
  // --------------------------------------------------------------------------
  function resetFormToCreateMode() {
    editingProgramCode = null;
    editModeBanner.classList.add('hidden');
    cancelEditBottomBtn.classList.add('hidden');
    programFormTitle.textContent = '새 프로그램 생성';
    programFormSubtitle.textContent =
      '프로그램 정보와 출석부 명단을 입력해 참가자 출석 등록용 전용 링크를 발급합니다.';
    createProgramBtn.textContent = '프로그램 생성 및 저장';

    createProgramForm.reset();
    const kstNow = getKstDateParts();
    calViewYear = kstNow.year;
    calViewMonth = kstNow.month - 1;
    selectedDates = new Set([kstNow.isoDate]);
    renderCalendar();
    inputIsMultiSession.checked = false;
    inputLocationEnabled.checked = false;
    inputAllowedRadius.value = '300';
    if (inputMaterialConsentEnabled) inputMaterialConsentEnabled.checked = true;
    inputManagerCode.value = generateManagerCode();
    syncLocationFieldsVisibility();
    resetRosterRows();
    setRosterExcelStatus('');
    hideCreateAlert();
  }

  function enterEditMode(program) {
    editingProgramCode = program.code;
    editModeCodeLabel.textContent = program.code;
    editModeBanner.classList.remove('hidden');
    cancelEditBottomBtn.classList.remove('hidden');
    programFormTitle.textContent = '프로그램 정보 수정';
    programFormSubtitle.textContent =
      '수정 내용을 저장하면 새 출석 등록부터 반영되며, 기존 출석 기록은 유지됩니다.';
    createProgramBtn.textContent = '변경사항 저장';

    inputProgramName.value = program.name || '';
    const existingDates = parseProgramDates(
      Array.isArray(program.dates) && program.dates.length > 0 ? program.dates : program.date
    );
    selectedDates = new Set(existingDates);
    if (existingDates.length > 0) {
      const m = existingDates[0].match(/^(\d{4})-(\d{2})-\d{2}$/);
      if (m) {
        calViewYear = Number(m[1]);
        calViewMonth = Number(m[2]) - 1;
      }
    }
    renderCalendar();
    inputIsMultiSession.checked = Boolean(program.isMultiSession);
    inputProgramTime.value = program.time || '';
    inputInstructor.value = program.instructor || '';

    inputLocationEnabled.checked = Boolean(program.locationEnabled);
    inputLocationName.value = program.locationName || '';
    inputLatitude.value = program.latitude || '';
    inputLongitude.value = program.longitude || '';
    inputAllowedRadius.value = String(program.allowedRadius || 300);
    if (inputMaterialConsentEnabled) {
      inputMaterialConsentEnabled.checked = Boolean(program.materialConsentEnabled);
    }
    inputManagerCode.value = program.managerCode || '';
    syncLocationFieldsVisibility();
    setLocationStatus('');

    resetRosterRows(normalizeRosterList(program.roster || program.preRegisteredList));
    hideCreateAlert();

    programFormCard.scrollIntoView({ behavior: 'smooth', block: 'start' });
    inputProgramName.focus();
  }

  cancelEditBtn.addEventListener('click', resetFormToCreateMode);
  cancelEditBottomBtn.addEventListener('click', resetFormToCreateMode);

  // --------------------------------------------------------------------------
  // 4. 관리자 비밀번호 인증
  // --------------------------------------------------------------------------
  authForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const entered = adminPasswordInput.value.trim();

    authError.textContent = '';
    authError.classList.remove('visible');
    adminPasswordInput.classList.remove('is-invalid');

    if (!entered) {
      authError.textContent = '관리자 비밀번호를 입력해주세요.';
      authError.classList.add('visible');
      adminPasswordInput.classList.add('is-invalid');
      adminPasswordInput.focus();
      return;
    }

    authSubmitBtn.disabled = true;
    authSubmitBtn.textContent = '확인 중...';

    try {
      const result = await verifyAdminPassword(entered);
      if (result.ok) {
        adminSessionPassword = entered;
        adminPasswordInput.value = '';
        authSection.classList.add('hidden');
        adminDashboard.classList.remove('hidden');
        loadProgramList();
      } else {
        authError.textContent = result.message || '비밀번호가 일치하지 않습니다.';
        authError.classList.add('visible');
        adminPasswordInput.classList.add('is-invalid');
        adminPasswordInput.value = '';
        adminPasswordInput.focus();
      }
    } catch (err) {
      authError.textContent = err.message || '인증 확인 중 오류가 발생했습니다.';
      authError.classList.add('visible');
    } finally {
      authSubmitBtn.disabled = false;
      authSubmitBtn.textContent = '확인';
    }
  });

  adminPasswordInput.addEventListener('input', () => {
    authError.textContent = '';
    authError.classList.remove('visible');
    adminPasswordInput.classList.remove('is-invalid');
  });

  // --------------------------------------------------------------------------
  // 5. 생성 / 수정 결과 카드 표시
  // --------------------------------------------------------------------------
  function showResultCard(program, isEdit = false) {
    const attendanceUrl = buildAttendanceUrl(program.code);
    const roster = normalizeRosterList(program.roster || program.preRegisteredList);

    resultTitleText.textContent = isEdit
      ? '프로그램 정보가 수정되었습니다'
      : '프로그램이 생성되었습니다';
    resultCodeBadge.textContent = program.code;
    resultProgramName.textContent = program.name;
    resultDateTime.textContent =
      `${formatProgramDatesSummary(program)} · ${program.time}` +
      (program.isMultiSession ? ' (날짜 제한 해제)' : '');
    resultInstructor.textContent = program.instructor;
    resultRosterCount.textContent =
      roster.length > 0
        ? `출석부 ${roster.length}명 (가나다순 정렬 완료)`
        : '현장 등록 모드 (0명 / 인원 제한 없음)';

    if (program.locationEnabled) {
      const placeLabel = program.locationName ? `${program.locationName} · ` : '';
      resultLocationText.textContent = `${placeLabel}반경 ${program.allowedRadius}m 이내`;
      resultLocationRow.classList.remove('hidden');
    } else {
      resultLocationRow.classList.add('hidden');
    }

    if (resultConsentText) {
      resultConsentText.textContent = program.materialConsentEnabled
        ? '개인정보 수집·이용 동의, 프로그램 재료 수령 동의'
        : '개인정보 수집·이용 동의';
    }

    if (program.managerCode) {
      resultManagerCodeText.textContent = program.managerCode;
      resultManagerCodeRow.classList.remove('hidden');
    } else {
      resultManagerCodeRow.classList.add('hidden');
    }

    resultUrlInput.value = attendanceUrl;
    openResultUrlLink.href = attendanceUrl;

    createdResultSection.classList.remove('hidden');
    createdResultSection.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }

  copyResultUrlBtn.addEventListener('click', () => {
    if (!resultUrlInput.value) return;
    copyTextWithFeedback(resultUrlInput.value, copyResultUrlBtn);
  });

  // --------------------------------------------------------------------------
  // 6. 프로그램 생성 및 저장 제출
  // --------------------------------------------------------------------------
  createProgramForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    hideCreateAlert();

    const name = inputProgramName.value.trim();
    const dates = getSortedSelectedDates();
    const date = dates.join(', ');
    const isMultiSession = Boolean(inputIsMultiSession.checked);
    const time = inputProgramTime.value.trim();
    const instructor = inputInstructor.value.trim();

    if (!name) {
      showCreateAlert('프로그램명을 입력해주세요.');
      inputProgramName.focus();
      return;
    }
    if (dates.length === 0) {
      showCreateAlert('달력에서 프로그램 일자를 1개 이상 선택해주세요.');
      return;
    }
    if (!time) {
      showCreateAlert('프로그램 시간을 입력해주세요. (예: 14:00 ~ 16:00)');
      inputProgramTime.focus();
      return;
    }
    if (!instructor) {
      showCreateAlert('강사명을 입력해주세요.');
      inputInstructor.focus();
      return;
    }

    // 위치 기반 출석 제한 설정 검증
    const locationEnabled = Boolean(inputLocationEnabled.checked);
    let locationName = '';
    let latitude = '';
    let longitude = '';
    let allowedRadius = 300;
    const managerCode = inputManagerCode.value.trim();
    const materialConsentEnabled = inputMaterialConsentEnabled
      ? Boolean(inputMaterialConsentEnabled.checked)
      : true;

    if (locationEnabled) {
      locationName = inputLocationName.value.trim();
      latitude = inputLatitude.value.trim();
      longitude = inputLongitude.value.trim();
      allowedRadius = Number(inputAllowedRadius.value) || 300;

      const latNum = Number(latitude);
      const lngNum = Number(longitude);
      if (!latitude || isNaN(latNum) || latNum < -90 || latNum > 90) {
        showCreateAlert('올바른 기준 위도(Latitude, -90 ~ 90)를 입력하거나 현재 위치를 불러와주세요.');
        inputLatitude.focus();
        return;
      }
      if (!longitude || isNaN(lngNum) || lngNum < -180 || lngNum > 180) {
        showCreateAlert('올바른 기준 경도(Longitude, -180 ~ 180)를 입력하거나 현재 위치를 불러와주세요.');
        inputLongitude.focus();
        return;
      }
    }

    if (!managerCode) {
      showCreateAlert('현장 수동 출석 승인용 담당자 확인 코드를 입력해주세요.');
      inputManagerCode.focus();
      return;
    }

    const rosterValidation = collectAndValidateRosterRows();
    if (!rosterValidation.valid) {
      showCreateAlert(rosterValidation.message);
      return;
    }

    const isEditing = Boolean(editingProgramCode);
    const targetCode = isEditing
      ? editingProgramCode
      : generateProgramCode(cachedPrograms.map((p) => p.code));

    createProgramBtn.disabled = true;
    createProgramBtn.textContent = isEditing ? '수정 저장 중...' : '프로그램 저장 중...';

    try {
      const payload = {
        code: targetCode,
        name,
        date,
        dates,
        time,
        instructor,
        roster: rosterValidation.roster,
        isMultiSession,
        locationEnabled,
        locationName,
        latitude,
        longitude,
        allowedRadius,
        managerCode,
        materialConsentEnabled,
      };

      const savedProgram = isEditing
        ? await updateExistingProgram(payload)
        : await saveNewProgram(payload);

      showResultCard(savedProgram, isEditing);
      resetFormToCreateMode();
      await loadProgramList();
    } catch (err) {
      showCreateAlert(err.message || '프로그램 저장 중 오류가 발생했습니다.');
    } finally {
      createProgramBtn.disabled = false;
      createProgramBtn.textContent = editingProgramCode
        ? '변경사항 저장'
        : '프로그램 생성 및 저장';
    }
  });

  // --------------------------------------------------------------------------
  // 7. 기존 생성된 프로그램 목록 조회 및 렌더링
  // --------------------------------------------------------------------------
  function renderProgramList(programs) {
    programListContainer.innerHTML = '';

    if (!programs || programs.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'empty-state';
      empty.textContent = '아직 생성된 프로그램이 없습니다. 위 양식에서 첫 프로그램을 생성해보세요.';
      programListContainer.appendChild(empty);
      return;
    }

    programs.forEach((program) => {
      const attendanceUrl = buildAttendanceUrl(program.code);
      const roster = normalizeRosterList(program.roster || program.preRegisteredList);

      const item = document.createElement('article');
      item.className = 'program-item';

      // 상단: 프로그램명 + 배지
      const top = document.createElement('div');
      top.className = 'program-item-top';

      const nameEl = document.createElement('h3');
      nameEl.className = 'program-item-name';
      nameEl.textContent = program.name;

      const badges = document.createElement('div');
      badges.className = 'program-item-badges';

      const codeBadge = document.createElement('span');
      codeBadge.className = 'badge badge--code';
      codeBadge.textContent = program.code;
      badges.appendChild(codeBadge);

      if (program.isMultiSession) {
        const multiBadge = document.createElement('span');
        multiBadge.className = 'badge badge--test';
        multiBadge.textContent = '다회차';
        badges.appendChild(multiBadge);
      }

      if (program.locationEnabled) {
        const locBadge = document.createElement('span');
        locBadge.className = 'badge badge--primary';
        locBadge.textContent = `GPS ${program.allowedRadius}m`;
        badges.appendChild(locBadge);
      }

      if (program.materialConsentEnabled) {
        const matBadge = document.createElement('span');
        matBadge.className = 'badge badge--primary';
        matBadge.textContent = '재료수령동의';
        badges.appendChild(matBadge);
      }

      const modeBadge = document.createElement('span');
      if (roster.length > 0) {
        modeBadge.className = 'badge badge--primary';
        modeBadge.textContent = `출석부 ${roster.length}명`;
      } else {
        modeBadge.className = 'badge badge--open';
        modeBadge.textContent = '현장 등록';
      }
      badges.appendChild(modeBadge);

      top.appendChild(nameEl);
      top.appendChild(badges);

      // 메타: 일시, 강사명, 위치/담당자코드, 생성일시
      const meta = document.createElement('div');
      meta.className = 'program-item-meta';

      const dateSpan = document.createElement('span');
      dateSpan.textContent = `일시: ${formatProgramDatesSummary(program)} ${program.time}`;
      meta.appendChild(dateSpan);

      const instructorSpan = document.createElement('span');
      instructorSpan.textContent = `강사: ${program.instructor}`;
      meta.appendChild(instructorSpan);

      if (program.locationEnabled) {
        const locSpan = document.createElement('span');
        const placeText = program.locationName ? `${program.locationName} ` : '';
        locSpan.textContent = `위치: ${placeText}(반경 ${program.allowedRadius}m)`;
        meta.appendChild(locSpan);
      }

      if (program.managerCode) {
        const codeSpan = document.createElement('span');
        codeSpan.textContent = `확인코드: ${program.managerCode}`;
        meta.appendChild(codeSpan);
      }

      if (program.createdAt) {
        const createdSpan = document.createElement('span');
        createdSpan.textContent = `생성: ${program.createdAt}`;
        meta.appendChild(createdSpan);
      }

      // 링크 + 버튼
      const linkRow = document.createElement('div');
      linkRow.className = 'program-item-link-row';

      const linkAnchor = document.createElement('a');
      linkAnchor.className = 'program-item-url';
      linkAnchor.href = attendanceUrl;
      linkAnchor.target = '_blank';
      linkAnchor.rel = 'noopener noreferrer';
      linkAnchor.textContent = attendanceUrl;

      const actions = document.createElement('div');
      actions.className = 'program-item-actions';

      const copyBtn = document.createElement('button');
      copyBtn.type = 'button';
      copyBtn.className = 'btn btn--secondary btn--sm';
      copyBtn.textContent = '링크 복사';
      copyBtn.addEventListener('click', () => {
        copyTextWithFeedback(attendanceUrl, copyBtn);
      });

      const liveBtn = document.createElement('button');
      liveBtn.type = 'button';
      liveBtn.className = 'btn btn--live btn--sm';
      liveBtn.textContent = '출석 현황';
      liveBtn.addEventListener('click', () => {
        openLiveStatusModal(program);
      });

      const attMgrBtn = document.createElement('button');
      attMgrBtn.type = 'button';
      attMgrBtn.className = 'btn btn--secondary btn--sm';
      attMgrBtn.textContent = '출석인원 관리';
      attMgrBtn.addEventListener('click', () => {
        openAttendanceManagerView(program.code);
      });

      const exportBtn = document.createElement('button');
      exportBtn.type = 'button';
      exportBtn.className = 'btn btn--secondary btn--sm';
      exportBtn.textContent = '출력';
      exportBtn.addEventListener('click', () => {
        openPdfPreviewModal(program);
      });

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn--secondary btn--sm';
      editBtn.textContent = '수정';
      editBtn.addEventListener('click', () => {
        enterEditMode(program);
      });

      const deleteBtn = document.createElement('button');
      deleteBtn.type = 'button';
      deleteBtn.className = 'btn btn--danger-outline btn--sm';
      deleteBtn.textContent = '삭제';
      deleteBtn.addEventListener('click', async () => {
        const ok = window.confirm(
          `[${program.name}] (${program.code}) 프로그램을 삭제하시겠습니까?\n기존 출석 완료 기록은 유지됩니다.`
        );
        if (!ok) return;

        deleteBtn.disabled = true;
        deleteBtn.textContent = '삭제 중...';
        try {
          await deleteProgramByCode(program.code);
          if (editingProgramCode === program.code) {
            resetFormToCreateMode();
          }
          if (resultCodeBadge.textContent === program.code) {
            createdResultSection.classList.add('hidden');
          }
          await loadProgramList();
        } catch (err) {
          alert(err.message || '프로그램 삭제 중 오류가 발생했습니다.');
          deleteBtn.disabled = false;
          deleteBtn.textContent = '삭제';
        }
      });

      actions.appendChild(copyBtn);
      actions.appendChild(liveBtn);
      actions.appendChild(attMgrBtn);
      actions.appendChild(exportBtn);
      actions.appendChild(editBtn);
      actions.appendChild(deleteBtn);

      linkRow.appendChild(linkAnchor);
      linkRow.appendChild(actions);

      item.appendChild(top);
      item.appendChild(meta);
      item.appendChild(linkRow);
      programListContainer.appendChild(item);
    });
  }

  async function loadProgramList() {
    programListError.classList.add('hidden');
    programListLoading.classList.remove('hidden');
    programListContainer.innerHTML = '';

    try {
      const programs = await fetchProgramList();
      cachedPrograms = programs;
      renderProgramList(programs);
    } catch (err) {
      programListError.textContent = err.message || '프로그램 목록을 불러오지 못했습니다.';
      programListError.classList.remove('hidden');
    } finally {
      programListLoading.classList.add('hidden');
    }
  }

  refreshListBtn.addEventListener('click', loadProgramList);

  // --------------------------------------------------------------------------
  // 8. 출석부 PDF / EXCEL 미리보기 및 출력 (연번/이름/청년대상/생년월일 yyyy-**-**/동의여부)
  // --------------------------------------------------------------------------
  function loadPdfManagerFromStorage() {
    try {
      const savedName = localStorage.getItem(STORAGE_KEY_PDF_MANAGER_NAME);
      const savedSign = localStorage.getItem(STORAGE_KEY_PDF_MANAGER_SIGN);
      pdfManagerName = savedName ? String(savedName) : '';
      pdfManagerSignDataUrl =
        savedSign && /^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(savedSign) ? savedSign : '';
    } catch (err) {
      pdfManagerName = '';
      pdfManagerSignDataUrl = '';
    }
  }

  function savePdfManagerToStorage() {
    try {
      const trimmedName = String(pdfManagerName || '').trim();
      if (trimmedName) {
        localStorage.setItem(STORAGE_KEY_PDF_MANAGER_NAME, trimmedName);
      } else {
        localStorage.removeItem(STORAGE_KEY_PDF_MANAGER_NAME);
      }

      if (pdfManagerSignDataUrl) {
        localStorage.setItem(STORAGE_KEY_PDF_MANAGER_SIGN, pdfManagerSignDataUrl);
      } else {
        localStorage.removeItem(STORAGE_KEY_PDF_MANAGER_SIGN);
      }
    } catch (err) {
      // localStorage 용량 제한 또는 프라이빗 모드에서도 현재 세션 출력은 유지
    }
  }

  function readSignImageAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        const rawDataUrl = typeof reader.result === 'string' ? reader.result : '';
        if (!rawDataUrl) {
          reject(new Error('이미지 파일을 읽을 수 없습니다.'));
          return;
        }
        // 용량이 크지 않으면 원본 Base64 그대로 유지 (투명 배경 및 선명도 보존)
        if (rawDataUrl.length <= 350000) {
          resolve(rawDataUrl);
          return;
        }
        // 고해상도 이미지인 경우 투명 배경(PNG) 유지하며 적정 해상도로 리사이즈
        const img = new Image();
        img.onload = () => {
          try {
            const maxDim = 600;
            const scale = Math.min(1, maxDim / Math.max(img.width || 1, img.height || 1));
            const canvas = document.createElement('canvas');
            canvas.width = Math.max(1, Math.round((img.width || 1) * scale));
            canvas.height = Math.max(1, Math.round((img.height || 1) * scale));
            const ctx = canvas.getContext('2d');
            if (!ctx) {
              resolve(rawDataUrl);
              return;
            }
            ctx.clearRect(0, 0, canvas.width, canvas.height);
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            resolve(canvas.toDataURL('image/png'));
          } catch (e) {
            resolve(rawDataUrl);
          }
        };
        img.onerror = () => resolve(rawDataUrl);
        img.src = rawDataUrl;
      };
      reader.onerror = () => reject(new Error('이미지 파일을 읽는 중 오류가 발생했습니다.'));
      reader.readAsDataURL(file);
    });
  }

  function syncPdfManagerControlsUi() {
    if (pdfManagerNameInput && pdfManagerNameInput.value !== pdfManagerName) {
      pdfManagerNameInput.value = pdfManagerName;
    }
    const hasSign = Boolean(pdfManagerSignDataUrl);
    if (pdfManagerSignPreviewWrap) {
      pdfManagerSignPreviewWrap.classList.toggle('hidden', !hasSign);
    }
    if (pdfManagerSignThumb) {
      if (hasSign) {
        pdfManagerSignThumb.src = pdfManagerSignDataUrl;
      } else {
        pdfManagerSignThumb.removeAttribute('src');
      }
    }
    if (pdfManagerSignStatus) {
      pdfManagerSignStatus.textContent = hasSign ? '등록됨' : '미등록';
    }
    if (pdfManagerSignDeleteBtn) {
      pdfManagerSignDeleteBtn.classList.toggle('hidden', !hasSign);
    }
  }

  function buildPdfSignRowHtml() {
    const cleanName = String(pdfManagerName || '').trim();
    const hasSign = Boolean(pdfManagerSignDataUrl);
    return `
      <div class="pdf-sign-row">
        <span class="pdf-sign-label">담당자 :</span>
        <span class="pdf-sign-name">${cleanName ? escapeHtml(cleanName) : ''}</span>
        <span class="pdf-sign-stamp-box${hasSign ? ' has-sign-image' : ''}">
          <span class="pdf-sign-seal-text">(인)</span>
          ${
            hasSign
              ? `<img src="${escapeHtml(pdfManagerSignDataUrl)}" alt="담당자 서명" class="pdf-sign-image" />`
              : ''
          }
        </span>
      </div>
    `;
  }

  function syncPdfSignRowInPreview() {
    if (!activePdfProgram || !pdfPreviewPaper) return;
    const existingSignRow = pdfPreviewPaper.querySelector('.pdf-sign-row');
    if (existingSignRow) {
      existingSignRow.outerHTML = buildPdfSignRowHtml();
    } else {
      renderPdfPreview();
    }
  }

  loadPdfManagerFromStorage();
  syncPdfManagerControlsUi();

  function closePdfPreviewModal() {
    if (!pdfPreviewModal) return;
    pdfPreviewModal.classList.add('hidden');
    document.body.classList.remove('modal-open');
    activePdfProgram = null;
    activePdfParticipants = [];
  }

  function getFilteredPdfRecords() {
    const selectedDate = pdfDateFilterSelect ? pdfDateFilterSelect.value : 'ALL';
    const excludeNoShow = Boolean(pdfExcludeNoShowCheckbox && pdfExcludeNoShowCheckbox.checked);
    return activePdfParticipants.filter((rec) => {
      if (selectedDate && selectedDate !== 'ALL' && rec.attendanceDate !== selectedDate) {
        return false;
      }
      if (excludeNoShow && getEffectiveAttendanceStatus(rec) === '노쇼') {
        return false;
      }
      return true;
    });
  }

  function buildPdfDocumentHtml(program, records, selectedDateFilter) {
    const sortedRecords = sortAttendanceRecordsByKoreanName(records);
    const showMaterialConsent =
      Boolean(program.materialConsentEnabled) ||
      sortedRecords.some((r) => Boolean(r.materialConsent));
    const distinctAttDates = Array.from(
      new Set(sortedRecords.map((r) => r.attendanceDate).filter(Boolean))
    );
    const showDateColumn =
      selectedDateFilter === 'ALL' &&
      (distinctAttDates.length > 1 || (Array.isArray(program.dates) && program.dates.length > 1));

    const totalCount = sortedRecords.length;
    const totalColCount = 6 + (showDateColumn ? 1 : 0) + (showMaterialConsent ? 1 : 0);

    const dateDisplayLabel =
      selectedDateFilter && selectedDateFilter !== 'ALL'
        ? `${formatDateToShortKorean(selectedDateFilter)} (${selectedDateFilter})`
        : formatProgramDatesSummary(program);
    const printedAt = getKstDateParts().dateTime.slice(0, 16);

    const rowsHtml =
      sortedRecords.length > 0
        ? sortedRecords
            .map(
              (rec, idx) => `
                <tr>
                  <td class="pdf-cell-center">${idx + 1}</td>
                  ${
                    showDateColumn
                      ? `<td class="pdf-cell-center">${escapeHtml(
                          rec.displayAttendanceDate || formatDateToShortKorean(rec.attendanceDate)
                        )}</td>`
                      : ''
                  }
                  <td class="pdf-cell-center">${escapeHtml(rec.gender || '-')}</td>
                  <td class="pdf-cell-center pdf-cell-mono">${escapeHtml(
                    maskBirthDateToYearOnly(rec.birthDate)
                  )}</td>
                  <td class="pdf-cell-center">${escapeHtml(rec.youthTarget || '-')}</td>
                  <td class="pdf-cell-center pdf-cell-name">${escapeHtml(rec.participantName || '-')}</td>
                  <td class="pdf-cell-center">${escapeHtml(rec.privacyConsent || '-')}</td>
                  ${
                    showMaterialConsent
                      ? `<td class="pdf-cell-center">${escapeHtml(rec.materialConsent || '-')}</td>`
                      : ''
                  }
                </tr>
              `
            )
            .join('')
        : `
            <tr>
              <td colspan="${totalColCount}" class="pdf-empty-row">
                해당 조건에 등록된 출석 내역이 없습니다.
              </td>
            </tr>
          `;

    return `
      <div class="pdf-doc">
        <div class="pdf-doc-header">
          <div class="pdf-doc-org">광주시 청년지원센터</div>
          <h1 class="pdf-doc-title">프로그램 출석부</h1>
          <div class="pdf-doc-printed">출력일시: ${escapeHtml(printedAt)} (KST)</div>
        </div>

        <table class="pdf-meta-table">
          <tbody>
            <tr>
              <th>프로그램명</th>
              <td colspan="3"><strong>${escapeHtml(program.name)}</strong></td>
            </tr>
            <tr>
              <th>진행일자</th>
              <td>${escapeHtml(dateDisplayLabel)}</td>
              <th>진행시간</th>
              <td>${escapeHtml(program.time || '-')}</td>
            </tr>
            <tr>
              <th>강사명</th>
              <td>${escapeHtml(program.instructor || '-')}</td>
              <th>출석현황</th>
              <td>총 <strong>${totalCount}</strong>명</td>
            </tr>
            ${
              program.locationName
                ? `<tr><th>진행장소</th><td colspan="3">${escapeHtml(program.locationName)}</td></tr>`
                : ''
            }
          </tbody>
        </table>

        <table class="pdf-attendance-table">
          <thead>
            <tr>
              <th style="width: 7%;">연번</th>
              ${showDateColumn ? '<th style="width: 12%;">출석일자</th>' : ''}
              <th style="width: 8%;">성별</th>
              <th style="width: 17%;">생년월일</th>
              <th style="width: 12%;">청년구분</th>
              <th style="width: 14%;">이름</th>
              <th style="width: 15%;">개인정보 동의</th>
              ${showMaterialConsent ? '<th style="width: 15%;">재료수령 동의</th>' : ''}
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>

        <div class="pdf-doc-footer">
          ※ 개인정보 보호를 위해 생년월일은 출생연도(yyyy-**-**)만 표시됩니다.
        </div>

        ${buildPdfSignRowHtml()}
      </div>
    `;
  }

  function renderPdfPreview() {
    if (!activePdfProgram || !pdfPreviewPaper) return;
    const selectedDate = pdfDateFilterSelect ? pdfDateFilterSelect.value : 'ALL';
    const filtered = getFilteredPdfRecords();

    if (pdfSummaryBadge) {
      pdfSummaryBadge.textContent = `총 ${filtered.length}명`;
      pdfSummaryBadge.classList.toggle('has-names', filtered.length > 0);
    }

    pdfPreviewPaper.innerHTML = buildPdfDocumentHtml(activePdfProgram, filtered, selectedDate);
    if (confirmPrintPdfBtn) confirmPrintPdfBtn.disabled = false;
    if (confirmExportExcelBtn) confirmExportExcelBtn.disabled = false;
  }

  function populatePdfDateFilter(program, participants) {
    if (!pdfDateFilterSelect) return;
    const dateSet = new Set();
    if (Array.isArray(program.dates)) {
      program.dates.forEach((d) => {
        const iso = normalizeDateToIso(d);
        if (iso) dateSet.add(iso);
      });
    }
    participants.forEach((rec) => {
      if (rec.attendanceDate) dateSet.add(rec.attendanceDate);
    });

    const sortedDates = Array.from(dateSet).sort();
    pdfDateFilterSelect.innerHTML = '';

    const allOption = document.createElement('option');
    allOption.value = 'ALL';
    allOption.textContent =
      sortedDates.length > 1 ? `전체 일자 (${sortedDates.length}회기)` : '전체 일자';
    pdfDateFilterSelect.appendChild(allOption);

    sortedDates.forEach((isoDate) => {
      const count = participants.filter((r) => r.attendanceDate === isoDate).length;
      const opt = document.createElement('option');
      opt.value = isoDate;
      opt.textContent = `${formatDateToShortKorean(isoDate)} (${count}명)`;
      pdfDateFilterSelect.appendChild(opt);
    });

    pdfDateFilterSelect.value = 'ALL';
  }

  async function openPdfPreviewModal(program) {
    if (!pdfPreviewModal) return;
    activePdfProgram = program;
    activePdfParticipants = [];

    if (pdfModalTitle) {
      pdfModalTitle.textContent = `출석부 출력 - ${program.name}`;
    }
    if (pdfSummaryBadge) {
      pdfSummaryBadge.textContent = '조회 중...';
      pdfSummaryBadge.classList.remove('has-names');
    }
    if (pdfDateFilterSelect) {
      pdfDateFilterSelect.innerHTML = '<option value="ALL">불러오는 중...</option>';
      pdfDateFilterSelect.disabled = true;
    }
    if (pdfPreviewError) pdfPreviewError.classList.add('hidden');
    if (pdfPreviewPaper) pdfPreviewPaper.innerHTML = '';
    if (pdfPreviewLoading) pdfPreviewLoading.classList.remove('hidden');
    if (confirmPrintPdfBtn) confirmPrintPdfBtn.disabled = true;
    if (confirmExportExcelBtn) confirmExportExcelBtn.disabled = true;

    pdfPreviewModal.classList.remove('hidden');
    document.body.classList.add('modal-open');
    loadPdfManagerFromStorage();
    syncPdfManagerControlsUi();

    try {
      const participants = await fetchProgramParticipants(program.code);
      if (!activePdfProgram || activePdfProgram.code !== program.code) return;

      activePdfParticipants = participants;
      populatePdfDateFilter(program, participants);
      if (pdfDateFilterSelect) pdfDateFilterSelect.disabled = false;
      if (pdfPreviewLoading) pdfPreviewLoading.classList.add('hidden');
      renderPdfPreview();
    } catch (err) {
      if (pdfPreviewLoading) pdfPreviewLoading.classList.add('hidden');
      if (pdfPreviewError) {
        pdfPreviewError.textContent = err.message || '출석 명단을 불러오는 중 오류가 발생했습니다.';
        pdfPreviewError.classList.remove('hidden');
      }
      if (pdfSummaryBadge) pdfSummaryBadge.textContent = '조회 실패';
    }
  }

  function handlePrintPdf() {
    if (!activePdfProgram || !pdfPrintArea) return;
    const selectedDate = pdfDateFilterSelect ? pdfDateFilterSelect.value : 'ALL';
    const filtered = getFilteredPdfRecords();
    pdfPrintArea.innerHTML = buildPdfDocumentHtml(activePdfProgram, filtered, selectedDate);

    const originalTitle = document.title;
    const safeName = String(activePdfProgram.name || activePdfProgram.code)
      .replace(/[\\/:*?"<>|]/g, '_')
      .trim();
    const dateSuffix =
      selectedDate && selectedDate !== 'ALL' ? selectedDate : getTodayIsoLocal();
    document.title = `출석부_${safeName}_${dateSuffix}`;

    document.body.classList.add('is-printing-pdf');

    const cleanup = () => {
      document.body.classList.remove('is-printing-pdf');
      document.title = originalTitle;
      window.removeEventListener('afterprint', cleanup);
    };
    window.addEventListener('afterprint', cleanup);

    const triggerPrint = () => {
      window.print();
      // 일부 모바일 브라우저에서 afterprint 미발생 대비
      setTimeout(cleanup, 1000);
    };

    const signImg = pdfPrintArea.querySelector('.pdf-sign-image');
    if (signImg && !signImg.complete && typeof signImg.decode === 'function') {
      Promise.race([
        signImg.decode().catch(() => {}),
        new Promise((resolve) => setTimeout(resolve, 250)),
      ]).then(triggerPrint);
    } else {
      triggerPrint();
    }
  }

  function handleExportExcelFromModal() {
    if (!activePdfProgram) return;
    const selectedDate = pdfDateFilterSelect ? pdfDateFilterSelect.value : 'ALL';
    const filtered = getFilteredPdfRecords();
    downloadAttendanceXlsx(activePdfProgram, filtered, selectedDate);
  }

  if (pdfDateFilterSelect) {
    pdfDateFilterSelect.addEventListener('change', renderPdfPreview);
  }
  if (pdfExcludeNoShowCheckbox) {
    pdfExcludeNoShowCheckbox.addEventListener('change', renderPdfPreview);
  }
  if (pdfManagerNameInput) {
    pdfManagerNameInput.addEventListener('input', () => {
      pdfManagerName = pdfManagerNameInput.value;
      savePdfManagerToStorage();
      syncPdfSignRowInPreview();
    });
  }
  if (pdfManagerSignUploadBtn && pdfManagerSignInput) {
    pdfManagerSignUploadBtn.addEventListener('click', () => {
      pdfManagerSignInput.click();
    });
  }
  if (pdfManagerSignInput) {
    pdfManagerSignInput.addEventListener('change', async () => {
      const file = pdfManagerSignInput.files && pdfManagerSignInput.files[0];
      pdfManagerSignInput.value = '';
      if (!file) return;
      if (!file.type || !file.type.startsWith('image/')) {
        alert('이미지 파일(PNG, JPG 등)만 업로드할 수 있습니다.');
        return;
      }
      try {
        pdfManagerSignDataUrl = await readSignImageAsDataUrl(file);
        savePdfManagerToStorage();
        syncPdfManagerControlsUi();
        syncPdfSignRowInPreview();
      } catch (err) {
        alert(err.message || '서명/도장 이미지를 불러오는 중 오류가 발생했습니다.');
      }
    });
  }
  if (pdfManagerSignDeleteBtn) {
    pdfManagerSignDeleteBtn.addEventListener('click', () => {
      pdfManagerSignDataUrl = '';
      if (pdfManagerSignInput) pdfManagerSignInput.value = '';
      savePdfManagerToStorage();
      syncPdfManagerControlsUi();
      syncPdfSignRowInPreview();
    });
  }
  if (pdfManagerResetBtn) {
    pdfManagerResetBtn.addEventListener('click', () => {
      pdfManagerName = '';
      pdfManagerSignDataUrl = '';
      if (pdfManagerNameInput) pdfManagerNameInput.value = '';
      if (pdfManagerSignInput) pdfManagerSignInput.value = '';
      savePdfManagerToStorage();
      syncPdfManagerControlsUi();
      syncPdfSignRowInPreview();
    });
  }
  if (closePdfModalBtn) {
    closePdfModalBtn.addEventListener('click', closePdfPreviewModal);
  }
  if (cancelPdfModalBtn) {
    cancelPdfModalBtn.addEventListener('click', closePdfPreviewModal);
  }
  if (confirmPrintPdfBtn) {
    confirmPrintPdfBtn.addEventListener('click', handlePrintPdf);
  }
  if (confirmExportExcelBtn) {
    confirmExportExcelBtn.addEventListener('click', handleExportExcelFromModal);
  }
  if (pdfPreviewModal) {
    pdfPreviewModal.addEventListener('click', (e) => {
      if (e.target === pdfPreviewModal) closePdfPreviewModal();
    });
  }
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (attendanceEditModal && !attendanceEditModal.classList.contains('hidden')) {
        closeAttendanceEditModal();
      } else if (liveStatusModal && !liveStatusModal.classList.contains('hidden')) {
        closeLiveStatusModal();
      } else if (pdfPreviewModal && !pdfPreviewModal.classList.contains('hidden')) {
        closePdfPreviewModal();
      }
    }
  });

  // --------------------------------------------------------------------------
  // 9. 출석인원 관리 / 수정 페이지 (목록 조회 · 추가 · 수정 · 삭제)
  // --------------------------------------------------------------------------
  function switchAdminView(viewName) {
    const isAttendance = viewName === 'attendance';
    if (programsView) programsView.classList.toggle('hidden', isAttendance);
    if (attendanceManagerView) attendanceManagerView.classList.toggle('hidden', !isAttendance);
    if (tabProgramsBtn) {
      tabProgramsBtn.classList.toggle('is-active', !isAttendance);
      tabProgramsBtn.setAttribute('aria-selected', String(!isAttendance));
    }
    if (tabAttendanceBtn) {
      tabAttendanceBtn.classList.toggle('is-active', isAttendance);
      tabAttendanceBtn.setAttribute('aria-selected', String(isAttendance));
    }
  }

  function getActiveAttMgrProgram() {
    return cachedPrograms.find((p) => p.code === activeAttMgrProgramCode) || null;
  }

  function populateAttMgrProgramSelect(preferredCode = '') {
    if (!attMgrProgramSelect) return;
    attMgrProgramSelect.innerHTML = '';

    if (cachedPrograms.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '생성된 프로그램이 없습니다';
      attMgrProgramSelect.appendChild(opt);
      activeAttMgrProgramCode = '';
      return;
    }

    cachedPrograms.forEach((p) => {
      const opt = document.createElement('option');
      opt.value = p.code;
      opt.textContent = `${p.name} (${formatProgramDatesSummary(p)})`;
      attMgrProgramSelect.appendChild(opt);
    });

    const target =
      (preferredCode && cachedPrograms.some((p) => p.code === preferredCode) && preferredCode) ||
      (activeAttMgrProgramCode &&
        cachedPrograms.some((p) => p.code === activeAttMgrProgramCode) &&
        activeAttMgrProgramCode) ||
      cachedPrograms[0].code;

    activeAttMgrProgramCode = target;
    attMgrProgramSelect.value = target;
  }

  function populateAttMgrDateFilter(program, records) {
    if (!attMgrDateSelect) return;
    const prevValue = attMgrDateSelect.value;
    const dateSet = new Set();
    if (program && Array.isArray(program.dates)) {
      program.dates.forEach((d) => {
        const iso = normalizeDateToIso(d);
        if (iso) dateSet.add(iso);
      });
    }
    records.forEach((r) => {
      if (r.attendanceDate) dateSet.add(r.attendanceDate);
    });
    const sorted = Array.from(dateSet).sort();

    attMgrDateSelect.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = 'ALL';
    allOpt.textContent = sorted.length > 1 ? `전체 일자 (${sorted.length}회기)` : '전체 일자';
    attMgrDateSelect.appendChild(allOpt);

    sorted.forEach((iso) => {
      const count = records.filter((r) => r.attendanceDate === iso).length;
      const opt = document.createElement('option');
      opt.value = iso;
      opt.textContent = `${formatDateToShortKorean(iso)} (${count}명)`;
      attMgrDateSelect.appendChild(opt);
    });

    if (prevValue && (prevValue === 'ALL' || sorted.includes(prevValue))) {
      attMgrDateSelect.value = prevValue;
    } else {
      attMgrDateSelect.value = 'ALL';
    }
  }

  function getFilteredAttMgrRecords() {
    const selectedDate = attMgrDateSelect ? attMgrDateSelect.value : 'ALL';
    if (!selectedDate || selectedDate === 'ALL') return activeAttMgrRecords;
    return activeAttMgrRecords.filter((r) => r.attendanceDate === selectedDate);
  }

  function renderAttMgrTable() {
    if (!attMgrTableBody) return;
    const program = getActiveAttMgrProgram();
    const filtered = getFilteredAttMgrRecords();
    const showMaterial =
      (program && program.materialConsentEnabled) ||
      activeAttMgrRecords.some((r) => Boolean(r.materialConsent));

    if (attMgrMaterialColHead) {
      attMgrMaterialColHead.classList.toggle('hidden', !showMaterial);
    }

    if (attMgrCountPill) {
      attMgrCountPill.textContent = `총 ${filtered.length}명`;
      attMgrCountPill.classList.toggle('has-names', filtered.length > 0);
    }

    attMgrTableBody.innerHTML = '';

    if (!program) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td colspan="${showMaterial ? 11 : 10}" class="pdf-empty-row">먼저 프로그램을 생성해주세요.</td>`;
      attMgrTableBody.appendChild(tr);
      return;
    }

    if (filtered.length === 0) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td colspan="${showMaterial ? 11 : 10}" class="pdf-empty-row">등록된 출석인원이 없습니다. [+ 출석인원 추가] 버튼으로 직접 추가할 수 있습니다.</td>`;
      attMgrTableBody.appendChild(tr);
      return;
    }

    filtered.forEach((rec, idx) => {
      const tr = document.createElement('tr');

      const tdIdx = document.createElement('td');
      tdIdx.textContent = String(idx + 1);

      const tdDate = document.createElement('td');
      tdDate.textContent = rec.displayAttendanceDate || formatDateToShortKorean(rec.attendanceDate);
      tdDate.title = rec.attendanceDate;

      const tdName = document.createElement('td');
      tdName.className = 'pdf-cell-name';
      tdName.textContent = rec.participantName || '-';

      const tdYouth = document.createElement('td');
      tdYouth.textContent = rec.youthTarget || '-';

      const tdBirth = document.createElement('td');
      tdBirth.className = 'pdf-cell-mono';
      tdBirth.textContent = rec.birthDateFull || rec.birthDate || '-';

      const tdGender = document.createElement('td');
      tdGender.textContent = rec.gender || '-';

      const tdPrivacy = document.createElement('td');
      tdPrivacy.textContent = rec.privacyConsent || '-';

      tr.appendChild(tdIdx);
      tr.appendChild(tdDate);
      tr.appendChild(tdName);
      tr.appendChild(tdYouth);
      tr.appendChild(tdBirth);
      tr.appendChild(tdGender);
      tr.appendChild(tdPrivacy);

      if (showMaterial) {
        const tdMat = document.createElement('td');
        tdMat.textContent = rec.materialConsent || '-';
        tr.appendChild(tdMat);
      }

      const tdStatus = document.createElement('td');
      tdStatus.appendChild(createStatusBadgeElement(rec));
      tr.appendChild(tdStatus);

      const tdNote = document.createElement('td');
      tdNote.appendChild(createNoteBadgeElement(rec));
      tr.appendChild(tdNote);

      const tdActions = document.createElement('td');
      const actWrap = document.createElement('div');
      actWrap.className = 'att-mgr-row-actions';

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn btn--secondary btn--sm';
      editBtn.textContent = '수정';
      editBtn.addEventListener('click', () => openAttendanceEditModal(rec));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn btn--danger-outline btn--sm';
      delBtn.textContent = '삭제';
      delBtn.addEventListener('click', async () => {
        const ok = window.confirm(
          `[${rec.participantName}] (${rec.displayAttendanceDate || rec.attendanceDate}) 출석 기록을 삭제하시겠습니까?`
        );
        if (!ok) return;

        delBtn.disabled = true;
        delBtn.textContent = '삭제 중...';
        try {
          await deleteParticipantAsAdmin({
            rowIndex: rec.rowIndex,
            programCode: rec.programCode,
            regDate: rec.regDate,
            regTime: rec.regTime,
            attendanceDate: rec.attendanceDate,
            participantName: rec.participantName,
          });
          await loadAttendanceManagerRecords();
        } catch (err) {
          alert(err.message || '출석 기록 삭제 중 오류가 발생했습니다.');
          delBtn.disabled = false;
          delBtn.textContent = '삭제';
        }
      });

      actWrap.appendChild(editBtn);
      actWrap.appendChild(delBtn);
      tdActions.appendChild(actWrap);
      tr.appendChild(tdActions);

      attMgrTableBody.appendChild(tr);
    });
  }

  async function loadAttendanceManagerRecords() {
    const program = getActiveAttMgrProgram();
    if (!program) {
      activeAttMgrRecords = [];
      if (attMgrDateSelect) attMgrDateSelect.innerHTML = '<option value="ALL">전체 일자</option>';
      renderAttMgrTable();
      return;
    }

    if (attMgrError) attMgrError.classList.add('hidden');
    if (attMgrLoading) attMgrLoading.classList.remove('hidden');
    if (attMgrTableWrap) attMgrTableWrap.classList.add('hidden');

    try {
      const records = await fetchProgramParticipants(program.code, { includeEditable: true });
      if (activeAttMgrProgramCode !== program.code) return;
      activeAttMgrRecords = records;
      populateAttMgrDateFilter(program, records);
      renderAttMgrTable();
      if (attMgrTableWrap) attMgrTableWrap.classList.remove('hidden');
    } catch (err) {
      if (attMgrError) {
        attMgrError.textContent = err.message || '출석인원 목록을 불러오지 못했습니다.';
        attMgrError.classList.remove('hidden');
      }
    } finally {
      if (attMgrLoading) attMgrLoading.classList.add('hidden');
    }
  }

  async function openAttendanceManagerView(preferredProgramCode = '') {
    switchAdminView('attendance');
    if (cachedPrograms.length === 0) {
      try {
        cachedPrograms = await fetchProgramList();
      } catch (err) {}
    }
    populateAttMgrProgramSelect(preferredProgramCode);
    await loadAttendanceManagerRecords();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  // 출석인원 추가/수정 모달 제어
  function setAttEditGender(genderVal) {
    if (attEditGenderValue) attEditGenderValue.value = genderVal || '';
    if (attEditGenderSegment) {
      attEditGenderSegment.classList.remove('is-invalid');
      attEditGenderSegment.querySelectorAll('.gender-segment-btn').forEach((btn) => {
        const active = btn.dataset.gender === genderVal;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-checked', String(active));
      });
    }
  }

  function setAttEditStatus(statusVal, { autoAdjustConsent = false } = {}) {
    const normalized = statusVal === '지각' || statusVal === '노쇼' ? statusVal : '';
    if (attEditStatusValue) attEditStatusValue.value = normalized;
    if (attEditStatusSegment) {
      attEditStatusSegment.querySelectorAll('.status-segment-btn').forEach((btn) => {
        const active = btn.dataset.status === normalized;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-checked', String(active));
      });
    }
    const isNoShow = normalized === '노쇼';
    if (attEditYouthReqMark) {
      attEditYouthReqMark.classList.toggle('hidden', isNoShow);
    }
    if (autoAdjustConsent) {
      if (isNoShow) {
        if (attEditPrivacySelect) attEditPrivacySelect.value = '';
        if (attEditMaterialSelect) attEditMaterialSelect.value = '';
      } else {
        if (attEditPrivacySelect && !attEditPrivacySelect.value) {
          attEditPrivacySelect.value = '동의함';
        }
        if (
          attEditMaterialGroup &&
          !attEditMaterialGroup.classList.contains('hidden') &&
          attEditMaterialSelect &&
          !attEditMaterialSelect.value
        ) {
          attEditMaterialSelect.value = '동의함';
        }
      }
    }
  }

  function setAttEditYouthTarget(targetVal) {
    const selectedList = parseYouthTargets(targetVal);
    const selectedSet = new Set(selectedList);
    if (attEditYouthTargetValue) attEditYouthTargetValue.value = selectedList.join(', ');
    if (attEditYouthTargetSegment) {
      attEditYouthTargetSegment.classList.remove('is-invalid');
      attEditYouthTargetSegment.querySelectorAll('.youth-target-btn').forEach((btn) => {
        const active = selectedSet.has(btn.dataset.youthTarget);
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-pressed', String(active));
      });
    }
  }

  function showAttEditAlert(msg) {
    if (!attEditAlert) return;
    attEditAlert.textContent = msg;
    attEditAlert.classList.remove('hidden');
  }

  function hideAttEditAlert() {
    if (!attEditAlert) return;
    attEditAlert.textContent = '';
    attEditAlert.classList.add('hidden');
  }

  function openAttendanceEditModal(record = null) {
    const program = getActiveAttMgrProgram();
    if (!program || !attendanceEditModal) return;

    editingAttRecord = record;
    hideAttEditAlert();

    const selectedFilterDate =
      attMgrDateSelect && attMgrDateSelect.value !== 'ALL' ? attMgrDateSelect.value : '';
    const defaultDate =
      (record && record.attendanceDate) ||
      selectedFilterDate ||
      (Array.isArray(program.dates) && program.dates[0]) ||
      getTodayIsoLocal();

    if (attEditModalTitle) {
      attEditModalTitle.textContent = record ? '출석인원 정보 수정' : '출석인원 추가';
    }
    if (saveAttEditBtn) {
      saveAttEditBtn.textContent = record ? '변경사항 저장' : '출석인원 추가';
    }

    if (attEditDateInput) attEditDateInput.value = defaultDate;
    if (attEditNameInput) attEditNameInput.value = record ? record.participantName || '' : '';
    if (attEditBirthInput) {
      attEditBirthInput.value = record ? formatIsoToBirth6(record.birthDateFull || '') : '';
    }
    setAttEditGender(record ? record.gender || '' : '');
    setAttEditYouthTarget(record ? record.youthTarget || '' : '');
    setAttEditStatus(record ? getEffectiveAttendanceStatus(record) : '');

    if (attEditPrivacySelect) {
      attEditPrivacySelect.value = record ? record.privacyConsent || '' : '동의함';
    }
    if (attEditMaterialGroup && attEditMaterialSelect) {
      const showMat = Boolean(program.materialConsentEnabled) || Boolean(record && record.materialConsent);
      attEditMaterialGroup.classList.toggle('hidden', !showMat);
      attEditMaterialSelect.value = record
        ? record.materialConsent || ''
        : showMat
          ? '동의함'
          : '';
    }

    attendanceEditModal.classList.remove('hidden');
    document.body.classList.add('modal-open');
    if (attEditNameInput) attEditNameInput.focus();
  }

  function closeAttendanceEditModal() {
    if (!attendanceEditModal) return;
    attendanceEditModal.classList.add('hidden');
    document.body.classList.remove('modal-open');
    editingAttRecord = null;
    hideAttEditAlert();
  }

  if (attEditGenderSegment) {
    attEditGenderSegment.querySelectorAll('.gender-segment-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        setAttEditGender(btn.dataset.gender);
        hideAttEditAlert();
      });
    });
  }

  if (attEditYouthTargetSegment) {
    attEditYouthTargetSegment.querySelectorAll('.youth-target-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        const currentSet = new Set(
          parseYouthTargets(attEditYouthTargetValue ? attEditYouthTargetValue.value : '')
        );
        const val = btn.dataset.youthTarget;
        if (currentSet.has(val)) currentSet.delete(val);
        else currentSet.add(val);
        setAttEditYouthTarget(Array.from(currentSet));
        hideAttEditAlert();
      });
    });
  }

  if (attEditStatusSegment) {
    attEditStatusSegment.querySelectorAll('.status-segment-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        setAttEditStatus(btn.dataset.status, { autoAdjustConsent: !editingAttRecord });
        hideAttEditAlert();
      });
    });
  }

  if (attEditBirthInput) {
    attEditBirthInput.addEventListener('input', () => {
      attEditBirthInput.value = attEditBirthInput.value.replace(/\D/g, '').slice(0, 6);
      hideAttEditAlert();
    });
  }

  if (attEditNameInput) {
    let isComposingAttName = false;
    attEditNameInput.addEventListener('compositionstart', () => {
      isComposingAttName = true;
    });
    attEditNameInput.addEventListener('compositionend', () => {
      isComposingAttName = false;
    });
    attEditNameInput.addEventListener('input', (e) => {
      if (!isComposingAttName && !(e && e.isComposing) && /[a-zA-Z]/.test(attEditNameInput.value)) {
        const converted = convertEngTypingToHangul(attEditNameInput.value);
        if (converted !== attEditNameInput.value) attEditNameInput.value = converted;
      }
      hideAttEditAlert();
    });
  }

  if (attEditForm) {
    attEditForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      hideAttEditAlert();

      const program = getActiveAttMgrProgram();
      if (!program) return;

      const attendanceDate = normalizeDateToIso(attEditDateInput ? attEditDateInput.value : '');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(attendanceDate)) {
        showAttEditAlert('올바른 출석일자를 선택해주세요.');
        return;
      }

      const attendanceStatus = attEditStatusValue ? attEditStatusValue.value : '';
      const isNoShow = attendanceStatus === '노쇼';

      const nameCheck = validateKoreanName(attEditNameInput ? attEditNameInput.value : '');
      if (!nameCheck.valid) {
        showAttEditAlert(nameCheck.message);
        if (attEditNameInput) attEditNameInput.focus();
        return;
      }

      const rawBirthInput = attEditBirthInput ? attEditBirthInput.value.trim() : '';
      let birthIso = '';
      if (rawBirthInput) {
        const birthCheck = parseBirthDate6(rawBirthInput);
        if (!birthCheck.valid) {
          showAttEditAlert(birthCheck.message);
          if (attEditBirthInput) attEditBirthInput.focus();
          return;
        }
        birthIso = birthCheck.iso;
      } else if (!isNoShow) {
        showAttEditAlert(ERROR_MSG_INVALID_BIRTH6);
        if (attEditBirthInput) attEditBirthInput.focus();
        return;
      }

      const gender = attEditGenderValue ? attEditGenderValue.value : '';
      if (!isNoShow && gender !== '남' && gender !== '여') {
        showAttEditAlert('성별을 선택해주세요.');
        return;
      }

      const youthTarget = normalizeYouthTarget(
        attEditYouthTargetValue ? attEditYouthTargetValue.value : ''
      );
      if (!isNoShow && !youthTarget) {
        showAttEditAlert('청년구분(거주/재직/재학/활동)을 선택해주세요.');
        return;
      }

      const privacyConsent = attEditPrivacySelect ? attEditPrivacySelect.value : '';
      const materialConsent =
        attEditMaterialGroup && !attEditMaterialGroup.classList.contains('hidden') && attEditMaterialSelect
          ? attEditMaterialSelect.value
          : '';

      const payload = {
        programCode: program.code,
        attendanceDate,
        participantName: nameCheck.cleanedName,
        birthDate: birthIso,
        gender,
        youthTarget,
        privacyConsent,
        materialConsent,
        attendanceStatus,
      };

      const isEdit = Boolean(editingAttRecord);
      if (saveAttEditBtn) {
        saveAttEditBtn.disabled = true;
        saveAttEditBtn.textContent = '저장 중...';
      }

      try {
        if (isEdit) {
          await updateParticipantAsAdmin(
            {
              rowIndex: editingAttRecord.rowIndex,
              programCode: editingAttRecord.programCode,
              regDate: editingAttRecord.regDate,
              regTime: editingAttRecord.regTime,
              attendanceDate: editingAttRecord.attendanceDate,
              participantName: editingAttRecord.participantName,
            },
            payload
          );
        } else {
          await addParticipantAsAdmin(payload);
        }
        closeAttendanceEditModal();
        await loadAttendanceManagerRecords();
      } catch (err) {
        showAttEditAlert(err.message || '저장 중 오류가 발생했습니다.');
      } finally {
        if (saveAttEditBtn) {
          saveAttEditBtn.disabled = false;
          saveAttEditBtn.textContent = editingAttRecord ? '변경사항 저장' : '출석인원 추가';
        }
      }
    });
  }

  if (tabProgramsBtn) {
    tabProgramsBtn.addEventListener('click', () => switchAdminView('programs'));
  }
  if (tabAttendanceBtn) {
    tabAttendanceBtn.addEventListener('click', () => openAttendanceManagerView());
  }
  if (backToProgramsBtn) {
    backToProgramsBtn.addEventListener('click', () => switchAdminView('programs'));
  }
  if (attMgrProgramSelect) {
    attMgrProgramSelect.addEventListener('change', () => {
      activeAttMgrProgramCode = attMgrProgramSelect.value;
      if (attMgrDateSelect) attMgrDateSelect.value = 'ALL';
      loadAttendanceManagerRecords();
    });
  }
  if (attMgrDateSelect) {
    attMgrDateSelect.addEventListener('change', renderAttMgrTable);
  }
  if (attMgrRefreshBtn) {
    attMgrRefreshBtn.addEventListener('click', loadAttendanceManagerRecords);
  }
  if (attMgrAddBtn) {
    attMgrAddBtn.addEventListener('click', () => openAttendanceEditModal(null));
  }
  if (attMgrExportBtn) {
    attMgrExportBtn.addEventListener('click', () => {
      const program = getActiveAttMgrProgram();
      if (!program) return;
      openPdfPreviewModal(program);
    });
  }
  if (closeAttEditModalBtn) {
    closeAttEditModalBtn.addEventListener('click', closeAttendanceEditModal);
  }
  if (cancelAttEditBtn) {
    cancelAttEditBtn.addEventListener('click', closeAttendanceEditModal);
  }
  if (attendanceEditModal) {
    attendanceEditModal.addEventListener('click', (e) => {
      if (e.target === attendanceEditModal) closeAttendanceEditModal();
    });
  }

  // --------------------------------------------------------------------------
  // 10. 실시간 출석 현황 모달 (지각/노쇼 비고 노출 + 10초 자동 갱신)
  // --------------------------------------------------------------------------
  function stopLiveStatusAutoRefresh() {
    if (liveRefreshTimer) {
      clearInterval(liveRefreshTimer);
      liveRefreshTimer = null;
    }
  }

  function startLiveStatusAutoRefresh() {
    stopLiveStatusAutoRefresh();
    if (!activeLiveProgram || !liveStatusAutoRefresh || !liveStatusAutoRefresh.checked) return;
    liveRefreshTimer = setInterval(() => {
      if (activeLiveProgram && liveStatusModal && !liveStatusModal.classList.contains('hidden')) {
        refreshLiveStatusData({ silent: true });
      }
    }, 10000);
  }

  function closeLiveStatusModal() {
    stopLiveStatusAutoRefresh();
    if (liveStatusModal) liveStatusModal.classList.add('hidden');
    document.body.classList.remove('modal-open');
    activeLiveProgram = null;
    activeLiveRecords = [];
  }

  function populateLiveStatusDateSelect(program, records, preferToday = false) {
    if (!liveStatusDateSelect) return;
    const prevVal = liveStatusDateSelect.value;
    const dateSet = new Set();
    if (Array.isArray(program.dates)) {
      program.dates.forEach((d) => {
        const iso = normalizeDateToIso(d);
        if (iso) dateSet.add(iso);
      });
    }
    records.forEach((r) => {
      if (r.attendanceDate) dateSet.add(r.attendanceDate);
    });
    const sorted = Array.from(dateSet).sort();

    liveStatusDateSelect.innerHTML = '';
    const allOpt = document.createElement('option');
    allOpt.value = 'ALL';
    allOpt.textContent = sorted.length > 1 ? `전체 일자 (${sorted.length}회기)` : '전체 일자';
    liveStatusDateSelect.appendChild(allOpt);

    sorted.forEach((iso) => {
      const count = records.filter((r) => r.attendanceDate === iso).length;
      const opt = document.createElement('option');
      opt.value = iso;
      opt.textContent = `${formatDateToShortKorean(iso)} (${count}명)`;
      liveStatusDateSelect.appendChild(opt);
    });

    const todayIso = getTodayIsoLocal();
    if (preferToday && sorted.includes(todayIso)) {
      liveStatusDateSelect.value = todayIso;
    } else if (prevVal && (prevVal === 'ALL' || sorted.includes(prevVal))) {
      liveStatusDateSelect.value = prevVal;
    } else {
      liveStatusDateSelect.value = 'ALL';
    }
  }

  function renderLiveStatusTable() {
    if (!activeLiveProgram || !liveStatusTableBody) return;
    const selectedDate = liveStatusDateSelect ? liveStatusDateSelect.value : 'ALL';
    const filtered =
      !selectedDate || selectedDate === 'ALL'
        ? activeLiveRecords
        : activeLiveRecords.filter((r) => r.attendanceDate === selectedDate);

    const lateCount = filtered.filter((r) => getEffectiveAttendanceStatus(r) === '지각').length;
    const noShowCount = filtered.filter((r) => getEffectiveAttendanceStatus(r) === '노쇼').length;
    const attendedCount = filtered.length - noShowCount;
    const normalCount = attendedCount - lateCount;

    const roster = normalizeRosterList(
      activeLiveProgram.roster || activeLiveProgram.preRegisteredList
    );

    if (liveKpiTotal) {
      liveKpiTotal.textContent =
        roster.length > 0 && selectedDate !== 'ALL'
          ? `${attendedCount} / ${roster.length}명`
          : `${attendedCount}명`;
    }
    if (liveKpiNormal) liveKpiNormal.textContent = `${normalCount}명`;
    if (liveKpiLate) liveKpiLate.textContent = `${lateCount}명`;
    if (liveKpiNoShow) liveKpiNoShow.textContent = `${noShowCount}명`;

    const showDateCol =
      selectedDate === 'ALL' &&
      (Array.isArray(activeLiveProgram.dates) && activeLiveProgram.dates.length > 1);
    if (liveStatusDateColHead) {
      liveStatusDateColHead.classList.toggle('hidden', !showDateCol);
    }

    liveStatusTableBody.innerHTML = '';

    if (filtered.length === 0) {
      const tr = document.createElement('tr');
      tr.innerHTML = `<td colspan="${showDateCol ? 9 : 8}" class="pdf-empty-row">아직 등록된 출석 내역이 없습니다.</td>`;
      liveStatusTableBody.appendChild(tr);
    } else {
      filtered.forEach((rec, idx) => {
        const tr = document.createElement('tr');

        const tdIdx = document.createElement('td');
        tdIdx.textContent = String(idx + 1);
        tr.appendChild(tdIdx);

        if (showDateCol) {
          const tdDate = document.createElement('td');
          tdDate.textContent =
            rec.displayAttendanceDate || formatDateToShortKorean(rec.attendanceDate);
          tr.appendChild(tdDate);
        }

        const tdTime = document.createElement('td');
        tdTime.className = 'pdf-cell-mono';
        tdTime.textContent = rec.regTime ? rec.regTime.slice(0, 5) : '-';

        const tdName = document.createElement('td');
        tdName.className = 'pdf-cell-name';
        tdName.textContent = rec.participantName || '-';

        const tdYouth = document.createElement('td');
        tdYouth.textContent = rec.youthTarget || '-';

        const tdBirth = document.createElement('td');
        tdBirth.className = 'pdf-cell-mono';
        tdBirth.textContent = maskBirthDateToYearOnly(rec.birthDate);

        const tdConsent = document.createElement('td');
        const consentParts = [];
        if (rec.privacyConsent) consentParts.push(`개인:${rec.privacyConsent === '동의함' ? 'O' : 'X'}`);
        if (activeLiveProgram.materialConsentEnabled && rec.materialConsent) {
          consentParts.push(`재료:${rec.materialConsent === '동의함' ? 'O' : 'X'}`);
        }
        tdConsent.textContent = consentParts.length > 0 ? consentParts.join(' / ') : '-';

        const tdStatus = document.createElement('td');
        tdStatus.appendChild(createStatusBadgeElement(rec));

        const tdNote = document.createElement('td');
        tdNote.appendChild(createNoteBadgeElement(rec));

        tr.appendChild(tdTime);
        tr.appendChild(tdName);
        tr.appendChild(tdYouth);
        tr.appendChild(tdBirth);
        tr.appendChild(tdConsent);
        tr.appendChild(tdStatus);
        tr.appendChild(tdNote);
        liveStatusTableBody.appendChild(tr);
      });
    }

    // 출석부 명단이 있는 프로그램인 경우 미출석 인원 표시
    if (liveUncheckedBox && liveUncheckedList && liveUncheckedCount) {
      if (roster.length > 0 && (selectedDate !== 'ALL' || (activeLiveProgram.dates || []).length <= 1)) {
        const checkedNames = new Set(
          filtered.map((r) => `${r.participantName}|${maskBirthDateToYearOnly(r.birthDate)}`)
        );
        const unchecked = roster.filter(
          (entry) => !checkedNames.has(`${entry.name}|${maskBirthDateToYearOnly(entry.birthDate)}`)
        );
        liveUncheckedCount.textContent = String(unchecked.length);
        liveUncheckedList.innerHTML = '';
        if (unchecked.length > 0) {
          unchecked.forEach((entry) => {
            const pill = document.createElement('span');
            pill.className = 'live-unchecked-pill';
            pill.textContent = `${entry.name} (${formatIsoToBirth6(entry.birthDate).slice(0, 2)}년생·${entry.gender})`;
            liveUncheckedList.appendChild(pill);
          });
          liveUncheckedBox.classList.remove('hidden');
        } else {
          liveUncheckedBox.classList.add('hidden');
        }
      } else {
        liveUncheckedBox.classList.add('hidden');
      }
    }
  }

  async function refreshLiveStatusData({ silent = false, preferToday = false } = {}) {
    if (!activeLiveProgram) return;
    const targetCode = activeLiveProgram.code;

    if (!silent) {
      if (liveStatusError) liveStatusError.classList.add('hidden');
      if (liveStatusLoading) liveStatusLoading.classList.remove('hidden');
      if (liveStatusTableWrap) liveStatusTableWrap.classList.add('hidden');
    }

    try {
      const records = await fetchProgramParticipants(targetCode);
      if (!activeLiveProgram || activeLiveProgram.code !== targetCode) return;
      activeLiveRecords = records;
      populateLiveStatusDateSelect(activeLiveProgram, records, preferToday);
      renderLiveStatusTable();
      if (liveStatusTableWrap) liveStatusTableWrap.classList.remove('hidden');
      if (liveStatusUpdatedAt) {
        liveStatusUpdatedAt.textContent = `갱신 ${getKstDateParts().dateTime.slice(11)}`;
      }
    } catch (err) {
      if (!silent && liveStatusError) {
        liveStatusError.textContent = err.message || '실시간 출석 현황을 불러오지 못했습니다.';
        liveStatusError.classList.remove('hidden');
      }
    } finally {
      if (liveStatusLoading) liveStatusLoading.classList.add('hidden');
    }
  }

  async function openLiveStatusModal(program) {
    if (!liveStatusModal) return;
    activeLiveProgram = program;
    activeLiveRecords = [];

    if (liveStatusModalTitle) {
      liveStatusModalTitle.textContent = `실시간 출석 현황 - ${program.name}`;
    }
    if (liveStatusSubMeta) {
      liveStatusSubMeta.textContent = `${formatProgramDatesSummary(program)} · ${program.time} · 강사 ${program.instructor}`;
    }
    if (liveStatusUpdatedAt) liveStatusUpdatedAt.textContent = '';

    liveStatusModal.classList.remove('hidden');
    document.body.classList.add('modal-open');

    await refreshLiveStatusData({ silent: false, preferToday: true });
    startLiveStatusAutoRefresh();
  }

  if (liveStatusDateSelect) {
    liveStatusDateSelect.addEventListener('change', renderLiveStatusTable);
  }
  if (liveStatusRefreshBtn) {
    liveStatusRefreshBtn.addEventListener('click', () => refreshLiveStatusData({ silent: false }));
  }
  if (liveStatusAutoRefresh) {
    liveStatusAutoRefresh.addEventListener('change', () => {
      if (liveStatusAutoRefresh.checked) startLiveStatusAutoRefresh();
      else stopLiveStatusAutoRefresh();
    });
  }
  if (closeLiveStatusModalBtn) {
    closeLiveStatusModalBtn.addEventListener('click', closeLiveStatusModal);
  }
  if (cancelLiveStatusBtn) {
    cancelLiveStatusBtn.addEventListener('click', closeLiveStatusModal);
  }
  if (liveStatusModal) {
    liveStatusModal.addEventListener('click', (e) => {
      if (e.target === liveStatusModal) closeLiveStatusModal();
    });
  }
  if (goToAttMgrFromLiveBtn) {
    goToAttMgrFromLiveBtn.addEventListener('click', () => {
      const targetCode = activeLiveProgram ? activeLiveProgram.code : '';
      closeLiveStatusModal();
      openAttendanceManagerView(targetCode);
    });
  }
});

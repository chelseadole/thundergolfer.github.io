/**
 * print.js — port of PostgreSQL 19's src/fe_utils/print.c (and the parts of
 * fe_utils/mbprint.c and common/wchar.c it depends on) for the home-page psql
 * terminal.  Every function returns the exact bytes psql would write to stdout,
 * as a JS string.
 *
 * Contract (see README.md):
 *   printQuery(result, popt, { title, footers, defaultFooter,
 *                              startTable, stopTable, priorRecords, isPager }) -> string
 *     (the last four reproduce FETCH_COUNT chunked output: common.c prints each
 *      chunk with start_table only on the first, stop_table only on the final
 *      empty result, prior_records = rows already printed, and is_pager = true)
 *   printTable(content, popt) -> string
 *   defaultPrintOptions() -> popt
 *   columnTypeAlignment(typeOid) -> 'l' | 'r'
 *
 * Width handling: `popt.columns` is "\pset columns".  When it is 0, psql uses
 * the terminal width if stdout is a tty; pass that as `popt.termColumns`
 * (0/undefined = not a tty, as when psql's output is redirected).
 *
 * No pager: PageOutput() is never needed in the browser; is_pager is always false.
 */

/* ------------------------------------------------------------------ */
/* Display width: ucs_wcwidth() from src/common/wchar.c (Unicode 17.0) */
/* ------------------------------------------------------------------ */

// src/include/common/unicode_nonspacing_table.h, as [first, last, first, last, ...]
const NONSPACING = [
  0x00AD,0x00AD,0x0300,0x036F,0x0483,0x0489,0x0591,0x05BD,0x05BF,0x05BF,0x05C1,0x05C2,
  0x05C4,0x05C5,0x05C7,0x05C7,0x0600,0x0605,0x0610,0x061A,0x061C,0x061C,0x064B,0x065F,
  0x0670,0x0670,0x06D6,0x06DD,0x06DF,0x06E4,0x06E7,0x06E8,0x06EA,0x06ED,0x070F,0x070F,
  0x0711,0x0711,0x0730,0x074A,0x07A6,0x07B0,0x07EB,0x07F3,0x07FD,0x07FD,0x0816,0x0819,
  0x081B,0x0823,0x0825,0x0827,0x0829,0x082D,0x0859,0x085B,0x0890,0x089F,0x08CA,0x0902,
  0x093A,0x093A,0x093C,0x093C,0x0941,0x0948,0x094D,0x094D,0x0951,0x0957,0x0962,0x0963,
  0x0981,0x0981,0x09BC,0x09BC,0x09C1,0x09C4,0x09CD,0x09CD,0x09E2,0x09E3,0x09FE,0x0A02,
  0x0A3C,0x0A3C,0x0A41,0x0A51,0x0A70,0x0A71,0x0A75,0x0A75,0x0A81,0x0A82,0x0ABC,0x0ABC,
  0x0AC1,0x0AC8,0x0ACD,0x0ACD,0x0AE2,0x0AE3,0x0AFA,0x0B01,0x0B3C,0x0B3C,0x0B3F,0x0B3F,
  0x0B41,0x0B44,0x0B4D,0x0B56,0x0B62,0x0B63,0x0B82,0x0B82,0x0BC0,0x0BC0,0x0BCD,0x0BCD,
  0x0C00,0x0C00,0x0C04,0x0C04,0x0C3C,0x0C3C,0x0C3E,0x0C40,0x0C46,0x0C56,0x0C62,0x0C63,
  0x0C81,0x0C81,0x0CBC,0x0CBC,0x0CBF,0x0CBF,0x0CC6,0x0CC6,0x0CCC,0x0CCD,0x0CE2,0x0CE3,
  0x0D00,0x0D01,0x0D3B,0x0D3C,0x0D41,0x0D44,0x0D4D,0x0D4D,0x0D62,0x0D63,0x0D81,0x0D81,
  0x0DCA,0x0DCA,0x0DD2,0x0DD6,0x0E31,0x0E31,0x0E34,0x0E3A,0x0E47,0x0E4E,0x0EB1,0x0EB1,
  0x0EB4,0x0EBC,0x0EC8,0x0ECE,0x0F18,0x0F19,0x0F35,0x0F35,0x0F37,0x0F37,0x0F39,0x0F39,
  0x0F71,0x0F7E,0x0F80,0x0F84,0x0F86,0x0F87,0x0F8D,0x0FBC,0x0FC6,0x0FC6,0x102D,0x1030,
  0x1032,0x1037,0x1039,0x103A,0x103D,0x103E,0x1058,0x1059,0x105E,0x1060,0x1071,0x1074,
  0x1082,0x1082,0x1085,0x1086,0x108D,0x108D,0x109D,0x109D,0x135D,0x135F,0x1712,0x1714,
  0x1732,0x1733,0x1752,0x1753,0x1772,0x1773,0x17B4,0x17B5,0x17B7,0x17BD,0x17C6,0x17C6,
  0x17C9,0x17D3,0x17DD,0x17DD,0x180B,0x180F,0x1885,0x1886,0x18A9,0x18A9,0x1920,0x1922,
  0x1927,0x1928,0x1932,0x1932,0x1939,0x193B,0x1A17,0x1A18,0x1A1B,0x1A1B,0x1A56,0x1A56,
  0x1A58,0x1A60,0x1A62,0x1A62,0x1A65,0x1A6C,0x1A73,0x1A7F,0x1AB0,0x1B03,0x1B34,0x1B34,
  0x1B36,0x1B3A,0x1B3C,0x1B3C,0x1B42,0x1B42,0x1B6B,0x1B73,0x1B80,0x1B81,0x1BA2,0x1BA5,
  0x1BA8,0x1BA9,0x1BAB,0x1BAD,0x1BE6,0x1BE6,0x1BE8,0x1BE9,0x1BED,0x1BED,0x1BEF,0x1BF1,
  0x1C2C,0x1C33,0x1C36,0x1C37,0x1CD0,0x1CD2,0x1CD4,0x1CE0,0x1CE2,0x1CE8,0x1CED,0x1CED,
  0x1CF4,0x1CF4,0x1CF8,0x1CF9,0x1DC0,0x1DFF,0x200B,0x200F,0x202A,0x202E,0x2060,0x206F,
  0x20D0,0x20F0,0x2CEF,0x2CF1,0x2D7F,0x2D7F,0x2DE0,0x2DFF,0x302A,0x302D,0x3099,0x309A,
  0xA66F,0xA672,0xA674,0xA67D,0xA69E,0xA69F,0xA6F0,0xA6F1,0xA802,0xA802,0xA806,0xA806,
  0xA80B,0xA80B,0xA825,0xA826,0xA82C,0xA82C,0xA8C4,0xA8C5,0xA8E0,0xA8F1,0xA8FF,0xA8FF,
  0xA926,0xA92D,0xA947,0xA951,0xA980,0xA982,0xA9B3,0xA9B3,0xA9B6,0xA9B9,0xA9BC,0xA9BD,
  0xA9E5,0xA9E5,0xAA29,0xAA2E,0xAA31,0xAA32,0xAA35,0xAA36,0xAA43,0xAA43,0xAA4C,0xAA4C,
  0xAA7C,0xAA7C,0xAAB0,0xAAB0,0xAAB2,0xAAB4,0xAAB7,0xAAB8,0xAABE,0xAABF,0xAAC1,0xAAC1,
  0xAAEC,0xAAED,0xAAF6,0xAAF6,0xABE5,0xABE5,0xABE8,0xABE8,0xABED,0xABED,0xFB1E,0xFB1E,
  0xFE00,0xFE0F,0xFE20,0xFE2F,0xFEFF,0xFEFF,0xFFF9,0xFFFB,0x101FD,0x101FD,0x102E0,0x102E0,
  0x10376,0x1037A,0x10A01,0x10A0F,0x10A38,0x10A3F,0x10AE5,0x10AE6,0x10D24,0x10D27,0x10D69,0x10D6D,
  0x10EAB,0x10EAC,0x10EFA,0x10EFF,0x10F46,0x10F50,0x10F82,0x10F85,0x11001,0x11001,0x11038,0x11046,
  0x11070,0x11070,0x11073,0x11074,0x1107F,0x11081,0x110B3,0x110B6,0x110B9,0x110BA,0x110BD,0x110BD,
  0x110C2,0x110CD,0x11100,0x11102,0x11127,0x1112B,0x1112D,0x11134,0x11173,0x11173,0x11180,0x11181,
  0x111B6,0x111BE,0x111C9,0x111CC,0x111CF,0x111CF,0x1122F,0x11231,0x11234,0x11234,0x11236,0x11237,
  0x1123E,0x1123E,0x11241,0x11241,0x112DF,0x112DF,0x112E3,0x112EA,0x11300,0x11301,0x1133B,0x1133C,
  0x11340,0x11340,0x11366,0x11374,0x113BB,0x113C0,0x113CE,0x113CE,0x113D0,0x113D0,0x113D2,0x113D2,
  0x113E1,0x113E2,0x11438,0x1143F,0x11442,0x11444,0x11446,0x11446,0x1145E,0x1145E,0x114B3,0x114B8,
  0x114BA,0x114BA,0x114BF,0x114C0,0x114C2,0x114C3,0x115B2,0x115B5,0x115BC,0x115BD,0x115BF,0x115C0,
  0x115DC,0x115DD,0x11633,0x1163A,0x1163D,0x1163D,0x1163F,0x11640,0x116AB,0x116AB,0x116AD,0x116AD,
  0x116B0,0x116B5,0x116B7,0x116B7,0x1171D,0x1171D,0x1171F,0x1171F,0x11722,0x11725,0x11727,0x1172B,
  0x1182F,0x11837,0x11839,0x1183A,0x1193B,0x1193C,0x1193E,0x1193E,0x11943,0x11943,0x119D4,0x119DB,
  0x119E0,0x119E0,0x11A01,0x11A0A,0x11A33,0x11A38,0x11A3B,0x11A3E,0x11A47,0x11A47,0x11A51,0x11A56,
  0x11A59,0x11A5B,0x11A8A,0x11A96,0x11A98,0x11A99,0x11B60,0x11B60,0x11B62,0x11B64,0x11B66,0x11B66,
  0x11C30,0x11C3D,0x11C3F,0x11C3F,0x11C92,0x11CA7,0x11CAA,0x11CB0,0x11CB2,0x11CB3,0x11CB5,0x11CB6,
  0x11D31,0x11D45,0x11D47,0x11D47,0x11D90,0x11D91,0x11D95,0x11D95,0x11D97,0x11D97,0x11EF3,0x11EF4,
  0x11F00,0x11F01,0x11F36,0x11F3A,0x11F40,0x11F40,0x11F42,0x11F42,0x11F5A,0x11F5A,0x13430,0x13440,
  0x13447,0x13455,0x1611E,0x16129,0x1612D,0x1612F,0x16AF0,0x16AF4,0x16B30,0x16B36,0x16F4F,0x16F4F,
  0x16F8F,0x16F92,0x16FE4,0x16FE4,0x1BC9D,0x1BC9E,0x1BCA0,0x1BCA3,0x1CF00,0x1CF46,0x1D167,0x1D169,
  0x1D173,0x1D182,0x1D185,0x1D18B,0x1D1AA,0x1D1AD,0x1D242,0x1D244,0x1DA00,0x1DA36,0x1DA3B,0x1DA6C,
  0x1DA75,0x1DA75,0x1DA84,0x1DA84,0x1DA9B,0x1DAAF,0x1E000,0x1E02A,0x1E08F,0x1E08F,0x1E130,0x1E136,
  0x1E2AE,0x1E2AE,0x1E2EC,0x1E2EF,0x1E4EC,0x1E4EF,0x1E5EE,0x1E5EF,0x1E6E3,0x1E6E3,0x1E6E6,0x1E6E6,
  0x1E6EE,0x1E6EF,0x1E6F5,0x1E6F5,0x1E8D0,0x1E8D6,0x1E944,0x1E94A,0xE0001,0xE01EF,
];

// src/include/common/unicode_east_asian_fw_table.h
const EAST_ASIAN_FW = [
  0x1100,0x115F,0x231A,0x231B,0x2329,0x232A,0x23E9,0x23EC,0x23F0,0x23F0,0x23F3,0x23F3,
  0x25FD,0x25FE,0x2614,0x2615,0x2630,0x2637,0x2648,0x2653,0x267F,0x267F,0x268A,0x268F,
  0x2693,0x2693,0x26A1,0x26A1,0x26AA,0x26AB,0x26BD,0x26BE,0x26C4,0x26C5,0x26CE,0x26CE,
  0x26D4,0x26D4,0x26EA,0x26EA,0x26F2,0x26F3,0x26F5,0x26F5,0x26FA,0x26FA,0x26FD,0x26FD,
  0x2705,0x2705,0x270A,0x270B,0x2728,0x2728,0x274C,0x274C,0x274E,0x274E,0x2753,0x2755,
  0x2757,0x2757,0x2795,0x2797,0x27B0,0x27B0,0x27BF,0x27BF,0x2B1B,0x2B1C,0x2B50,0x2B50,
  0x2B55,0x2B55,0x2E80,0x2E99,0x2E9B,0x2EF3,0x2F00,0x2FD5,0x2FF0,0x303E,0x3041,0x3096,
  0x3099,0x30FF,0x3105,0x312F,0x3131,0x318E,0x3190,0x31E5,0x31EF,0x321E,0x3220,0x3247,
  0x3250,0xA48C,0xA490,0xA4C6,0xA960,0xA97C,0xAC00,0xD7A3,0xF900,0xFAFF,0xFE10,0xFE19,
  0xFE30,0xFE52,0xFE54,0xFE66,0xFE68,0xFE6B,0xFF01,0xFF60,0xFFE0,0xFFE6,0x16FE0,0x16FE4,
  0x16FF0,0x16FF6,0x17000,0x18CD5,0x18CFF,0x18D1E,0x18D80,0x18DF2,0x1AFF0,0x1AFF3,0x1AFF5,0x1AFFB,
  0x1AFFD,0x1AFFE,0x1B000,0x1B122,0x1B132,0x1B132,0x1B150,0x1B152,0x1B155,0x1B155,0x1B164,0x1B167,
  0x1B170,0x1B2FB,0x1D300,0x1D356,0x1D360,0x1D376,0x1F004,0x1F004,0x1F0CF,0x1F0CF,0x1F18E,0x1F18E,
  0x1F191,0x1F19A,0x1F200,0x1F202,0x1F210,0x1F23B,0x1F240,0x1F248,0x1F250,0x1F251,0x1F260,0x1F265,
  0x1F300,0x1F320,0x1F32D,0x1F335,0x1F337,0x1F37C,0x1F37E,0x1F393,0x1F3A0,0x1F3CA,0x1F3CF,0x1F3D3,
  0x1F3E0,0x1F3F0,0x1F3F4,0x1F3F4,0x1F3F8,0x1F43E,0x1F440,0x1F440,0x1F442,0x1F4FC,0x1F4FF,0x1F53D,
  0x1F54B,0x1F54E,0x1F550,0x1F567,0x1F57A,0x1F57A,0x1F595,0x1F596,0x1F5A4,0x1F5A4,0x1F5FB,0x1F64F,
  0x1F680,0x1F6C5,0x1F6CC,0x1F6CC,0x1F6D0,0x1F6D2,0x1F6D5,0x1F6D8,0x1F6DC,0x1F6DF,0x1F6EB,0x1F6EC,
  0x1F6F4,0x1F6FC,0x1F7E0,0x1F7EB,0x1F7F0,0x1F7F0,0x1F90C,0x1F93A,0x1F93C,0x1F945,0x1F947,0x1F9FF,
  0x1FA70,0x1FA7C,0x1FA80,0x1FA8A,0x1FA8E,0x1FAC6,0x1FAC8,0x1FAC8,0x1FACD,0x1FADC,0x1FADF,0x1FAEA,
  0x1FAEF,0x1FAF8,0x20000,0x2FFFD,0x30000,0x3FFFD,
];

function mbbisearch(ucs, table) {
  let min = 0;
  let max = table.length / 2 - 1;
  if (ucs < table[0] || ucs > table[max * 2 + 1]) return 0;
  while (max >= min) {
    const mid = (min + max) >> 1;
    if (ucs > table[mid * 2 + 1]) min = mid + 1;
    else if (ucs < table[mid * 2]) max = mid - 1;
    else return 1;
  }
  return 0;
}

/** ucs_wcwidth(): 0 for NUL and non-spacing, -1 for controls, 2 for wide, else 1. */
export function ucsWcwidth(ucs) {
  if (ucs === 0) return 0;
  if (ucs < 0x20 || (ucs >= 0x7f && ucs < 0xa0) || ucs > 0x0010ffff) return -1;
  if (mbbisearch(ucs, NONSPACING)) return 0;
  if (mbbisearch(ucs, EAST_ASIAN_FW)) return 2;
  return 1;
}

/** pg_wcswidth(): sum of positive display widths, assuming one line. */
export function pgWcswidth(s) {
  let width = 0;
  for (const ch of s) {
    const w = ucsWcwidth(ch.codePointAt(0));
    if (w > 0) width += w;
  }
  return width;
}

/* ------------------------------------------------------------------ */
/* fe_utils/mbprint.c                                                  */
/* ------------------------------------------------------------------ */

/** mbvalidate() for UTF-8: drop characters that cannot be encoded (lone surrogates). */
function mbvalidate(s) {
  return /[\uD800-\uDFFF]/.test(s) ? s.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '') : s;
}

/**
 * pg_wcssize(): { width (longest line), height (number of lines) }.
 * Must stay in sync with wcsformat().
 */
function wcssize(s) {
  let width = 0;
  let height = 1;
  let linewidth = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    const w = ucsWcwidth(cp);
    if (cp < 0x80) {
      if (cp === 0x0a) {
        if (linewidth > width) width = linewidth;
        linewidth = 0;
        height += 1;
      } else if (cp === 0x0d) {
        linewidth += 2;
      } else if (cp === 0x09) {
        do { linewidth++; } while (linewidth % 8 !== 0);
      } else if (w < 0) {
        linewidth += 4;
      } else {
        linewidth += w;
      }
    } else if (w < 0) {
      linewidth += 6;
    } else {
      linewidth += w;
    }
  }
  if (linewidth > width) width = linewidth;
  return { width, height };
}

function hex(n, digits) {
  return n.toString(16).toUpperCase().padStart(digits, '0');
}

/**
 * pg_wcsformat(): split into display lines, expanding tabs and escaping
 * control characters.  Returns [{ ptr, width }, ...].
 */
function wcsformat(s) {
  const lines = [];
  let buf = '';
  let linewidth = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    const w = ucsWcwidth(cp);
    if (cp < 0x80) {
      if (cp === 0x0a) {
        lines.push({ ptr: buf, width: linewidth });
        buf = '';
        linewidth = 0;
      } else if (cp === 0x0d) {
        buf += '\\r';
        linewidth += 2;
      } else if (cp === 0x09) {
        do { buf += ' '; linewidth++; } while (linewidth % 8 !== 0);
      } else if (w < 0) {
        buf += '\\x' + hex(cp, 2);
        linewidth += 4;
      } else {
        buf += ch;
        linewidth += w;
      }
    } else if (w < 0) {
      buf += '\\u' + hex(cp, 4);
      linewidth += 6;
    } else {
      buf += ch;
      linewidth += w;
    }
  }
  lines.push({ ptr: buf, width: linewidth });
  return lines;
}

/**
 * strlen_max_width(): starting at `offset` (UTF-16 index) of a formatted line,
 * how many code units fit in `target` display columns.  The first character is
 * always accepted.  Returns { len, width }.
 */
function strlenMaxWidth(str, offset, target) {
  let i = offset;
  let curr = 0;
  while (i < str.length) {
    const cp = str.codePointAt(i);
    const w = ucsWcwidth(cp);
    if (target < curr + w && curr !== 0) break;
    curr += w;
    i += cp > 0xffff ? 2 : 1;
  }
  return { len: i - offset, width: curr };
}

/**
 * Site-specific extension (not in psql): with popt.wordWrap, break wrapped
 * lines at the last space that fits instead of mid-word. Falls back to the
 * psql break when a single word is wider than the column.
 */
function wrapBreak(str, offset, target, wordWrap) {
  const res = strlenMaxWidth(str, offset, target);
  res.skip = 0;
  if (!wordWrap || offset + res.len >= str.length) return res;
  // Break falls on a space: don't start the next line with it.
  if (str[offset + res.len] === ' ') { res.skip = 1; return res; }
  const sp = str.lastIndexOf(' ', offset + res.len - 1);
  if (sp < offset) return res;
  const len = sp - offset;
  return { len, width: pgWcswidth(str.substr(offset, len)), skip: 1 };
}

/* ------------------------------------------------------------------ */
/* Line styles                                                         */
/* ------------------------------------------------------------------ */

const RULE_TOP = 0;
const RULE_MIDDLE = 1;
const RULE_BOTTOM = 2;
const RULE_DATA = 3;

const WRAP_NONE = 0;
const WRAP_WRAP = 1;
const WRAP_NEWLINE = 2;

function lrule(hrule, leftvrule, midvrule, rightvrule) {
  return { hrule, leftvrule, midvrule, rightvrule };
}

const ASCII_FORMAT = {
  name: 'ascii',
  lrule: [lrule('-', '+', '+', '+'), lrule('-', '+', '+', '+'), lrule('-', '+', '+', '+'), lrule('', '|', '|', '|')],
  midvrule_nl: '|',
  midvrule_wrap: '|',
  midvrule_blank: '|',
  header_nl_left: ' ',
  header_nl_right: '+',
  nl_left: ' ',
  nl_right: '+',
  wrap_left: '.',
  wrap_right: '.',
  wrap_right_border: true,
};

const OLD_ASCII_FORMAT = {
  name: 'old-ascii',
  lrule: [lrule('-', '+', '+', '+'), lrule('-', '+', '+', '+'), lrule('-', '+', '+', '+'), lrule('', '|', '|', '|')],
  midvrule_nl: ':',
  midvrule_wrap: ';',
  midvrule_blank: ' ',
  header_nl_left: '+',
  header_nl_right: ' ',
  nl_left: ' ',
  nl_right: ' ',
  wrap_left: ' ',
  wrap_right: ' ',
  wrap_right_border: false,
};

// unicode_style from print.c; index 0 = single, 1 = double
const UNICODE_STYLE = {
  row_style: [
    { horizontal: '\u2500', vertical_and_right: ['\u251c', '\u255f'], vertical_and_left: ['\u2524', '\u2562'] },
    { horizontal: '\u2550', vertical_and_right: ['\u255e', '\u2560'], vertical_and_left: ['\u2561', '\u2563'] },
  ],
  column_style: [
    {
      vertical: '\u2502',
      vertical_and_horizontal: ['\u253c', '\u256a'],
      up_and_horizontal: ['\u2534', '\u2567'],
      down_and_horizontal: ['\u252c', '\u2564'],
    },
    {
      vertical: '\u2551',
      vertical_and_horizontal: ['\u256b', '\u256c'],
      up_and_horizontal: ['\u2568', '\u2569'],
      down_and_horizontal: ['\u2565', '\u2566'],
    },
  ],
  border_style: [
    { up_and_right: '\u2514', vertical: '\u2502', down_and_right: '\u250c', horizontal: '\u2500', down_and_left: '\u2510', left_and_right: '\u2518' },
    { up_and_right: '\u255a', vertical: '\u2551', down_and_right: '\u2554', horizontal: '\u2550', down_and_left: '\u2557', left_and_right: '\u255d' },
  ],
  header_nl_left: ' ',
  header_nl_right: '\u21b5',
  nl_left: ' ',
  nl_right: '\u21b5',
  wrap_left: '\u2026',
  wrap_right: '\u2026',
  wrap_right_border: true,
};

function linestyleIndex(v) {
  return v === 'double' || v === 1 ? 1 : 0;
}

/** refresh_utf8format() */
function utf8Format(opt) {
  const b = linestyleIndex(opt.unicodeBorderLinestyle);
  const h = linestyleIndex(opt.unicodeHeaderLinestyle);
  const c = linestyleIndex(opt.unicodeColumnLinestyle);
  const border = UNICODE_STYLE.border_style[b];
  const header = UNICODE_STYLE.row_style[h];
  const column = UNICODE_STYLE.column_style[c];
  return {
    name: 'unicode',
    lrule: [
      lrule(border.horizontal, border.down_and_right, column.down_and_horizontal[b], border.down_and_left),
      lrule(header.horizontal, header.vertical_and_right[b], column.vertical_and_horizontal[h], header.vertical_and_left[b]),
      lrule(border.horizontal, border.up_and_right, column.up_and_horizontal[b], border.left_and_right),
      lrule('', border.vertical, column.vertical, border.vertical),
    ],
    midvrule_nl: column.vertical,
    midvrule_wrap: column.vertical,
    midvrule_blank: column.vertical,
    header_nl_left: UNICODE_STYLE.header_nl_left,
    header_nl_right: UNICODE_STYLE.header_nl_right,
    nl_left: UNICODE_STYLE.nl_left,
    nl_right: UNICODE_STYLE.nl_right,
    wrap_left: UNICODE_STYLE.wrap_left,
    wrap_right: UNICODE_STYLE.wrap_right,
    wrap_right_border: UNICODE_STYLE.wrap_right_border,
  };
}

/** get_line_style() */
function getLineStyle(opt) {
  if (opt.linestyle === 'unicode') return utf8Format(opt);
  if (opt.linestyle === 'old-ascii') return OLD_ASCII_FORMAT;
  return ASCII_FORMAT;
}

/* ------------------------------------------------------------------ */
/* Options                                                             */
/* ------------------------------------------------------------------ */

/** psql 19's defaults (startup.c) for an interactive session. */
export function defaultPrintOptions() {
  return {
    format: 'aligned',
    border: 1,
    expanded: 'off',
    nullPrint: '',
    truePrint: null,
    falsePrint: null,
    tuplesOnly: false,
    footer: true,
    title: null,
    fieldSep: '|',
    fieldSepZero: false,
    recordSep: '\n',
    recordSepZero: false,
    csvFieldSep: ',',
    linestyle: 'ascii',
    unicodeBorderLinestyle: 'single',
    unicodeColumnLinestyle: 'single',
    unicodeHeaderLinestyle: 'single',
    numericLocale: false,
    columns: 0,         // \pset columns
    termColumns: 80,    // terminal width (psql's ioctl/$COLUMNS); 0 = not a tty
    xheaderWidth: 'full',
    tableAttr: null,
    pager: 1,
    pagerMinLines: 0,
  };
}

function expandedValue(e) {
  if (e === 'on' || e === true || e === 1) return 1;
  if (e === 'auto' || e === 2) return 2;
  return 0;
}

/** Build the internal printTableOpt equivalent. */
function tableOpt(popt, overrides = {}) {
  const d = defaultPrintOptions();
  const p = { ...d, ...(popt || {}) };
  let xtype = 'full';
  let xwidth = 0;
  const xw = p.xheaderWidth;
  if (typeof xw === 'number') {
    xtype = 'exact';
    xwidth = xw;
  } else if (xw === 'column' || xw === 'page' || xw === 'full') {
    xtype = xw;
  } else if (typeof xw === 'string' && /^\d+$/.test(xw)) {
    xtype = 'exact';
    xwidth = parseInt(xw, 10);
  }
  return {
    format: p.format || 'aligned',
    expanded: expandedValue(p.expanded),
    xheaderType: xtype,
    xheaderWidth: xwidth,
    border: p.border == null ? 1 : Number(p.border),
    tuplesOnly: !!p.tuplesOnly,
    startTable: overrides.startTable ?? p.startTable ?? true,
    stopTable: overrides.stopTable ?? p.stopTable ?? true,
    defaultFooter: overrides.defaultFooter ?? (p.footer !== false),
    priorRecords: overrides.priorRecords ?? p.priorRecords ?? 0,
    isPager: !!(overrides.isPager ?? p.isPager),
    linestyle: p.linestyle,
    unicodeBorderLinestyle: p.unicodeBorderLinestyle,
    unicodeColumnLinestyle: p.unicodeColumnLinestyle,
    unicodeHeaderLinestyle: p.unicodeHeaderLinestyle,
    fieldSep: { separator: p.fieldSep, zero: !!p.fieldSepZero },
    recordSep: { separator: p.recordSep, zero: !!p.recordSepZero },
    csvFieldSep: (p.csvFieldSep || ',')[0],
    numericLocale: !!p.numericLocale,
    tableAttr: p.tableAttr ?? null,
    columns: Number(p.columns) || 0,
    termColumns: Number(p.termColumns) || 0,
    wordWrap: !!p.wordWrap,
  };
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function spaces(n) {
  return n > 0 ? ' '.repeat(n) : '';
}

/** printf("%*s", width, s) / "%-*s": width counts bytes, as in C. */
function padStr(s, width) {
  const left = width < 0;
  const w = Math.abs(width);
  const len = byteLength(s);
  if (len >= w) return s;
  return left ? s + spaces(w - len) : spaces(w - len) + s;
}

function byteLength(s) {
  let n = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0);
    n += cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
  }
  return n;
}

function sep(s) {
  if (s.zero) return '\0';
  return s.separator == null ? '' : s.separator;
}

/** footers_with_default() */
function footersWithDefault(cont) {
  if (cont.footers == null && cont.opt.defaultFooter) {
    const total = cont.opt.priorRecords + cont.nrows;
    return [total === 1 ? `(${total} row)` : `(${total} rows)`];
  }
  return cont.footers;
}

/* ------------------------------------------------------------------ */
/* Numeric locale                                                      */
/* ------------------------------------------------------------------ */

// setDecimalLocale(): psql takes these from localeconv().  In the C/en_US locales
// they come out as ".", 3 and ",".
const DECIMAL_POINT = '.';
const GROUP_DIGITS = 3;
const THOUSANDS_SEP = ',';

function integerDigits(s) {
  let i = s[0] === '-' || s[0] === '+' ? 1 : 0;
  let n = 0;
  while (i < s.length && s[i] >= '0' && s[i] <= '9') { i++; n++; }
  return n;
}

/** format_numeric_locale() */
function formatNumericLocale(str) {
  if (!/^[0-9+\-.eE]*$/.test(str)) return str;
  const intLen = integerDigits(str);
  let leading = intLen % GROUP_DIGITS;
  if (leading === 0) leading = GROUP_DIGITS;
  let out = '';
  let s = str;
  if (s[0] === '-' || s[0] === '+') {
    out += s[0];
    s = s.slice(1);
  }
  let i;
  for (i = 0; i < intLen; i++) {
    if (i > 0 && --leading === 0) {
      out += THOUSANDS_SEP;
      leading = GROUP_DIGITS;
    }
    out += s[i];
  }
  if (s[i] === '.') {
    out += DECIMAL_POINT;
    i++;
  }
  return out + s.slice(i);
}

/* ------------------------------------------------------------------ */
/* Unaligned                                                           */
/* ------------------------------------------------------------------ */

function printUnalignedText(cont, out) {
  const opt = cont.opt;
  let needRecordsep = false;
  if (opt.startTable) {
    if (!opt.tuplesOnly && cont.title) {
      out.push(cont.title, sep(opt.recordSep));
    }
    if (!opt.tuplesOnly) {
      for (let i = 0; i < cont.headers.length; i++) {
        if (i > 0) out.push(sep(opt.fieldSep));
        out.push(cont.headers[i]);
      }
      needRecordsep = true;
    }
  } else {
    needRecordsep = true;
  }

  for (let i = 0; i < cont.cells.length; i++) {
    if (needRecordsep) {
      out.push(sep(opt.recordSep));
      needRecordsep = false;
    }
    out.push(cont.cells[i]);
    if ((i + 1) % cont.ncolumns) out.push(sep(opt.fieldSep));
    else needRecordsep = true;
  }

  if (opt.stopTable) {
    const footers = footersWithDefault(cont);
    if (!opt.tuplesOnly && footers != null) {
      for (const f of footers) {
        if (needRecordsep) {
          out.push(sep(opt.recordSep));
          needRecordsep = false;
        }
        out.push(f);
        needRecordsep = true;
      }
    }
    if (needRecordsep) {
      if (opt.recordSep.zero) out.push(sep(opt.recordSep));
      else out.push('\n');
    }
  }
}

function printUnalignedVertical(cont, out) {
  const opt = cont.opt;
  let needRecordsep = false;
  if (opt.startTable) {
    if (!opt.tuplesOnly && cont.title) {
      out.push(cont.title);
      needRecordsep = true;
    }
  } else {
    needRecordsep = true;
  }

  for (let i = 0; i < cont.cells.length; i++) {
    if (needRecordsep) {
      out.push(sep(opt.recordSep), sep(opt.recordSep));
      needRecordsep = false;
    }
    out.push(cont.headers[i % cont.ncolumns], sep(opt.fieldSep), cont.cells[i]);
    if ((i + 1) % cont.ncolumns) out.push(sep(opt.recordSep));
    else needRecordsep = true;
  }

  if (opt.stopTable) {
    if (!opt.tuplesOnly && cont.footers != null) {
      out.push(sep(opt.recordSep));
      for (const f of cont.footers) out.push(sep(opt.recordSep), f);
    }
    if (needRecordsep) {
      if (opt.recordSep.zero) out.push(sep(opt.recordSep));
      else out.push('\n');
    }
  }
}

/* ------------------------------------------------------------------ */
/* Aligned                                                             */
/* ------------------------------------------------------------------ */

/** _print_horizontal_line() */
function printHorizontalLine(ncolumns, widths, border, pos, format, out) {
  const lf = format.lrule[pos];
  if (border === 1) out.push(lf.hrule);
  else if (border === 2) out.push(lf.leftvrule, lf.hrule);
  for (let i = 0; i < ncolumns; i++) {
    out.push(lf.hrule.repeat(widths[i]));
    if (i < ncolumns - 1) {
      if (border === 0) out.push(' ');
      else out.push(lf.hrule, lf.midvrule, lf.hrule);
    }
  }
  if (border === 2) out.push(lf.hrule, lf.rightvrule);
  else if (border === 1) out.push(lf.hrule);
  out.push('\n');
}

/** Output width psql would target: \pset columns, else the tty width. */
function outputColumns(opt) {
  if (opt.columns > 0) return opt.columns;
  return opt.termColumns > 0 ? opt.termColumns : 0;
}

function printAlignedText(cont, out) {
  const opt = cont.opt;
  const tuplesOnly = opt.tuplesOnly;
  let border = opt.border;
  const format = opt.wordWrap ? { ...getLineStyle(opt), wrap_left: ' ', wrap_right: ' ' } : getLineStyle(opt);
  const dformat = format.lrule[RULE_DATA];
  if (border > 2) border = 2;

  const colCount = cont.ncolumns;
  const widthHeader = new Array(colCount).fill(0);
  const widthAverage = new Array(colCount).fill(0);
  const maxWidth = new Array(colCount).fill(0);
  const widthWrap = new Array(colCount).fill(0);
  const currNlLine = new Array(colCount).fill(0);
  const headerDone = new Array(colCount).fill(false);
  const bytesOutput = new Array(colCount).fill(0);
  const wrap = new Array(colCount).fill(WRAP_NONE);
  const colLines = new Array(colCount);

  for (let i = 0; i < colCount; i++) {
    const { width } = wcssize(cont.headers[i]);
    if (width > maxWidth[i]) maxWidth[i] = width;
    widthHeader[i] = width;
  }

  let cellCount = 0;
  for (let k = 0, i = 0; k < cont.cells.length; k++, cellCount++) {
    const { width } = wcssize(cont.cells[k]);
    if (width > maxWidth[i]) maxWidth[i] = width;
    widthAverage[i] += width;
    if (++i >= colCount) i = 0;
  }

  if (colCount !== 0 && cellCount !== 0) {
    const rows = Math.floor(cellCount / colCount);
    for (let i = 0; i < colCount; i++) widthAverage[i] = Math.floor(widthAverage[i] / rows);
  }

  let widthTotal;
  if (border === 0) widthTotal = colCount;
  else if (border === 1) widthTotal = colCount * 3 - (colCount > 0 ? 1 : 0);
  else widthTotal = colCount * 3 + 1;
  let totalHeaderWidth = widthTotal;
  for (let i = 0; i < colCount; i++) {
    widthTotal += maxWidth[i];
    totalHeaderWidth += widthHeader[i];
  }

  for (let i = 0; i < colCount; i++) widthWrap[i] = maxWidth[i];

  const outCols = outputColumns(opt);

  if (opt.format === 'wrapped') {
    if (outCols > 0 && outCols >= totalHeaderWidth) {
      while (widthTotal > outCols) {
        let maxRatio = 0;
        let worstCol = -1;
        for (let i = 0; i < colCount; i++) {
          if (widthAverage[i] && widthWrap[i] > widthHeader[i]) {
            const ratio = widthWrap[i] / widthAverage[i] + maxWidth[i] * 0.01;
            if (ratio > maxRatio) {
              maxRatio = ratio;
              worstCol = i;
            }
          }
        }
        if (worstCol === -1) break;
        widthWrap[worstCol]--;
        widthTotal--;
      }
    }
  }

  if (opt.expanded === 2 && outCols > 0 && cont.ncolumns > 1 &&
      (outCols < totalHeaderWidth || outCols < widthTotal)) {
    printAlignedVertical(cont, out);
    return;
  }

  if (opt.startTable) {
    if (cont.title && !tuplesOnly) {
      const { width } = wcssize(cont.title);
      if (width >= widthTotal) out.push(cont.title, '\n');
      else out.push(spaces(Math.floor((widthTotal - width) / 2)), cont.title, '\n');
    }

    if (!tuplesOnly) {
      if (border === 2) printHorizontalLine(colCount, widthWrap, border, RULE_TOP, format, out);

      for (let i = 0; i < colCount; i++) colLines[i] = wcsformat(cont.headers[i]);

      let moreColWrapping = colCount;
      let currLine = 0;
      headerDone.fill(false);
      while (moreColWrapping) {
        if (border === 2) out.push(dformat.leftvrule);
        for (let i = 0; i < colCount; i++) {
          const thisLine = colLines[i][currLine];
          if (border !== 0 || (!format.wrap_right_border && i > 0)) {
            out.push(currLine ? format.header_nl_left : ' ');
          }
          if (!headerDone[i]) {
            const nbspace = widthWrap[i] - thisLine.width;
            out.push(spaces(Math.floor(nbspace / 2)), thisLine.ptr, spaces(Math.floor((nbspace + 1) / 2)));
            if (currLine + 1 >= colLines[i].length) {
              moreColWrapping--;
              headerDone[i] = true;
            }
          } else {
            out.push(spaces(widthWrap[i]));
          }
          if (border !== 0 || format.wrap_right_border) {
            out.push(!headerDone[i] ? format.header_nl_right : ' ');
          }
          if (border !== 0 && colCount > 0 && i < colCount - 1) out.push(dformat.midvrule);
        }
        currLine++;
        if (border === 2) out.push(dformat.rightvrule);
        out.push('\n');
      }

      printHorizontalLine(colCount, widthWrap, border, RULE_MIDDLE, format, out);
    }
  }

  // helper: is line `n` of column j present?
  const has = (j, n) => n < colLines[j].length;

  for (let r = 0; r < cont.nrows && colCount > 0; r++) {
    const base = r * colCount;
    for (let j = 0; j < colCount; j++) {
      colLines[j] = wcsformat(cont.cells[base + j]);
      currNlLine[j] = 0;
    }
    bytesOutput.fill(0);

    let moreLines;
    do {
      moreLines = false;
      if (border === 2) out.push(dformat.leftvrule);

      for (let j = 0; j < colCount; j++) {
        const thisLine = colLines[j][currNlLine[j]];
        let charsToOutput = widthWrap[j];
        const finalspaces = border === 2 || (colCount > 0 && j < colCount - 1);

        if (border !== 0) {
          if (wrap[j] === WRAP_WRAP) out.push(format.wrap_left);
          else if (wrap[j] === WRAP_NEWLINE) out.push(format.nl_left);
          else out.push(' ');
        }

        if (!thisLine) {
          if (finalspaces) out.push(spaces(charsToOutput));
        } else {
          const res = wrapBreak(thisLine.ptr, bytesOutput[j], charsToOutput, opt.wordWrap);
          const bytesToOutput = res.len;
          charsToOutput = res.width;
          if (charsToOutput > widthWrap[j]) charsToOutput = widthWrap[j];

          const chunk = thisLine.ptr.substr(bytesOutput[j], bytesToOutput);
          if (cont.aligns[j] === 'r') out.push(spaces(widthWrap[j] - charsToOutput), chunk);
          else out.push(chunk);

          bytesOutput[j] += bytesToOutput + res.skip;

          if (bytesOutput[j] < thisLine.ptr.length) {
            moreLines = true;
          } else {
            currNlLine[j]++;
            if (has(j, currNlLine[j])) moreLines = true;
            bytesOutput[j] = 0;
          }
        }

        wrap[j] = WRAP_NONE;
        if (has(j, currNlLine[j])) {
          if (bytesOutput[j] !== 0) wrap[j] = WRAP_WRAP;
          else if (currNlLine[j] !== 0) wrap[j] = WRAP_NEWLINE;
        }

        if (cont.aligns[j] !== 'r') {
          if (finalspaces || wrap[j] === WRAP_WRAP || wrap[j] === WRAP_NEWLINE) {
            out.push(spaces(widthWrap[j] - charsToOutput));
          }
        }

        if (wrap[j] === WRAP_WRAP) out.push(format.wrap_right);
        else if (wrap[j] === WRAP_NEWLINE) out.push(format.nl_right);
        else if (border === 2 || (colCount > 0 && j < colCount - 1)) out.push(' ');

        if (border !== 0 && colCount > 0 && j < colCount - 1) {
          if (wrap[j + 1] === WRAP_WRAP) out.push(format.midvrule_wrap);
          else if (wrap[j + 1] === WRAP_NEWLINE) out.push(format.midvrule_nl);
          else if (!has(j + 1, currNlLine[j + 1])) out.push(format.midvrule_blank);
          else out.push(dformat.midvrule);
        }
      }

      if (border === 2) out.push(dformat.rightvrule);
      out.push('\n');
    } while (moreLines);
  }

  if (opt.stopTable) {
    const footers = footersWithDefault(cont);
    if (border === 2) printHorizontalLine(colCount, widthWrap, border, RULE_BOTTOM, format, out);
    if (footers && !tuplesOnly) {
      for (const f of footers) out.push(f, '\n');
    }
    out.push('\n');
  }
}

/** print_aligned_vertical_line() — note: uses the unclamped border, as in C. */
function printAlignedVerticalLine(opt, record, hwidth, dwidth, outCols, pos, out) {
  const lf = getLineStyle(opt).lrule[pos];
  const border = opt.border;
  let reclen = 0;

  if (border === 2) out.push(lf.leftvrule, lf.hrule);
  else if (border === 1) out.push(lf.hrule);

  if (record) {
    const s = border === 0 ? `* Record ${record}` : `[ RECORD ${record} ]`;
    out.push(s);
    reclen = s.length;
  }
  if (border !== 2) reclen++;
  if (reclen < 0) reclen = 0;
  for (let i = reclen; i < hwidth; i++) out.push(border > 0 ? lf.hrule : ' ');
  reclen -= hwidth;

  if (border > 0) {
    if (reclen-- <= 0) out.push(lf.hrule);
    if (reclen-- <= 0) {
      out.push(opt.xheaderType === 'column' ? lf.rightvrule : lf.midvrule);
    }
    if (reclen-- <= 0 && opt.xheaderType !== 'column') out.push(lf.hrule);
  } else {
    if (reclen-- <= 0) out.push(' ');
  }

  if (opt.xheaderType !== 'column') {
    if (opt.xheaderType === 'page' || opt.xheaderType === 'exact') {
      if (opt.xheaderType === 'exact') outCols = opt.xheaderWidth;
      if (outCols > 0) {
        if (border === 0) dwidth = Math.min(dwidth, Math.max(0, outCols - hwidth));
        if (border === 1) dwidth = Math.min(dwidth, Math.max(0, outCols - hwidth - 3));
        if (border === 2) dwidth = Math.min(dwidth, Math.max(0, outCols - hwidth - 7));
      }
    }
    if (reclen < 0) reclen = 0;
    if (dwidth < reclen) dwidth = reclen;
    for (let i = reclen; i < dwidth; i++) out.push(border > 0 ? lf.hrule : ' ');
    if (border === 2) out.push(lf.hrule, lf.rightvrule);
  }
  out.push('\n');
}

function printAlignedVertical(cont, out) {
  const opt = cont.opt;
  const tuplesOnly = opt.tuplesOnly;
  let border = opt.border;
  const format = opt.wordWrap ? { ...getLineStyle(opt), wrap_left: ' ', wrap_right: ' ' } : getLineStyle(opt);
  const isOldAscii = format.name === 'old-ascii';
  const dformat = format.lrule[RULE_DATA];
  let record = opt.priorRecords + 1;
  let hwidth = 0;
  let dwidth = 0;
  let hmultiline = false;
  let dmultiline = false;

  if (border > 2) border = 2;

  if (cont.cells.length === 0 && opt.startTable && opt.stopTable) {
    const footers = footersWithDefault(cont);
    if (!tuplesOnly && footers) {
      for (const f of footers) out.push(f, '\n');
    }
    out.push('\n');
    return;
  }

  for (let i = 0; i < cont.ncolumns; i++) {
    const { width, height } = wcssize(cont.headers[i]);
    if (width > hwidth) hwidth = width;
    if (height > 1) hmultiline = true;
  }
  for (const c of cont.cells) {
    const { width, height } = wcssize(c);
    if (width > dwidth) dwidth = width;
    if (height > 1) dmultiline = true;
  }

  const outCols = outputColumns(opt);

  if (opt.format === 'wrapped' || opt.format === 'aligned') {
    let swidth;
    let rwidth = 0;
    let newdwidth;

    if (border === 0) {
      swidth = 1;
      if (hmultiline) swidth++;
    } else if (border === 1) {
      swidth = 3;
      if (hmultiline && isOldAscii) swidth++;
    } else {
      swidth = 7;
    }

    if (dmultiline && border < 2 && !isOldAscii) swidth++;

    if (!tuplesOnly) {
      if (cont.nrows > 0) rwidth = String(cont.nrows).length;
      if (border === 0) rwidth += 9;
      else if (border === 1) rwidth += 12;
      else rwidth += 15;
    }

    for (;;) {
      let width = hwidth + swidth + dwidth;
      if (width < rwidth) width = rwidth;

      if (opt.format === 'wrapped' && outCols > 0) {
        let minWidth = hwidth + swidth + 3;
        if (minWidth < rwidth) minWidth = rwidth;
        if (outCols >= width) newdwidth = width - hwidth - swidth;
        else if (outCols < minWidth) newdwidth = minWidth - hwidth - swidth;
        else newdwidth = outCols - hwidth - swidth;
      } else {
        newdwidth = width - hwidth - swidth;
      }

      if (newdwidth < dwidth && !dmultiline && border < 2 && !isOldAscii) {
        dmultiline = true;
        swidth++;
      } else {
        break;
      }
    }
    dwidth = newdwidth;
  }

  if (opt.startTable) {
    if (!tuplesOnly && cont.title) out.push(cont.title, '\n');
  }

  for (let i = 0; i < cont.cells.length; i++) {
    const pos = i === 0 ? RULE_TOP : RULE_MIDDLE;

    if (i % cont.ncolumns === 0) {
      let lhwidth = hwidth;
      if (border < 2 && hmultiline && isOldAscii) lhwidth++;
      if (!tuplesOnly) {
        printAlignedVerticalLine(opt, record++, lhwidth, dwidth, outCols, pos, out);
      } else if (i !== 0 || !opt.startTable || border === 2) {
        printAlignedVerticalLine(opt, 0, lhwidth, dwidth, outCols, pos, out);
      }
    }

    const hlines = wcsformat(cont.headers[i % cont.ncolumns]);
    const dlines = wcsformat(cont.cells[i]);

    let dline = 0;
    let hline = 0;
    let dcomplete = false;
    let hcomplete = false;
    let offset = 0;
    let charsToOutput = dlines[dline].width;

    while (!dcomplete || !hcomplete) {
      if (border === 2) out.push(dformat.leftvrule);

      if (!hcomplete) {
        let sw = hwidth;
        if (border === 2 || (hmultiline && isOldAscii)) out.push(hline ? format.header_nl_left : ' ');
        const tw = strlenMaxWidth(hlines[hline].ptr, 0, hwidth).width;
        out.push(hlines[hline].ptr);
        sw -= tw;
        if (sw > 0) out.push(padStr(' ', sw));
        if (hline + 1 < hlines.length) {
          if (border > 0 || (hmultiline && !isOldAscii)) out.push(format.header_nl_right);
          hline++;
        } else {
          if (border > 0 || (hmultiline && !isOldAscii)) out.push(' ');
          hcomplete = true;
        }
      } else {
        let sw = hwidth + border;
        if (border < 2 && hmultiline && isOldAscii) sw++;
        if (border === 0 && !isOldAscii && hmultiline) sw++;
        out.push(padStr(' ', sw));
      }

      if (border > 0) {
        if (offset) out.push(opt.wordWrap ? ' ' : format.midvrule_wrap);  // site-only: no | on wrapped continuation lines
        else if (dline === 0) out.push(dformat.midvrule);
        else out.push(format.midvrule_nl);
      }

      if (!dcomplete) {
        let sw = dwidth;
        out.push(offset === 0 ? ' ' : format.wrap_left);
        const res = wrapBreak(dlines[dline].ptr, offset, dwidth, opt.wordWrap);
        out.push(dlines[dline].ptr.substr(offset, res.len));
        charsToOutput -= res.width + res.skip;
        offset += res.len + res.skip;
        sw -= res.width;

        if (charsToOutput) {
          if (border > 1 || (dmultiline && !isOldAscii)) {
            if (sw > 0) out.push(padStr(' ', sw));
            out.push(format.wrap_right);
          }
        } else if (dline + 1 < dlines.length) {
          if (border > 1 || (dmultiline && !isOldAscii)) {
            if (sw > 0) out.push(padStr(' ', sw));
            out.push(format.nl_right);
          }
          dline++;
          offset = 0;
          charsToOutput = dlines[dline].width;
        } else {
          if (border > 1) {
            if (sw > 0) out.push(padStr(' ', sw));
            out.push(' ');
          }
          dcomplete = true;
        }

        if (border === 2) out.push(dformat.rightvrule);
        out.push('\n');
      } else {
        if (border < 2) out.push('\n');
        else out.push(spaces(dwidth), '  ', dformat.rightvrule, '\n');
      }
    }
  }

  if (opt.stopTable) {
    if (border === 2) printAlignedVerticalLine(opt, 0, hwidth, dwidth, outCols, RULE_BOTTOM, out);
    if (!tuplesOnly && cont.footers != null) {
      if (border < 2) out.push('\n');
      for (const f of cont.footers) out.push(f, '\n');
    }
    out.push('\n');
  }
}

/* ------------------------------------------------------------------ */
/* CSV                                                                 */
/* ------------------------------------------------------------------ */

function csvPrintField(str, sepc) {
  if (str.includes(sepc) || /[\r\n"]/.test(str) || str === '\\.' || sepc === '\\' || sepc === '.') {
    return '"' + str.replace(/"/g, '""') + '"';
  }
  return str;
}

function printCsvText(cont, out) {
  const opt = cont.opt;
  const s = opt.csvFieldSep;
  if (opt.startTable && !opt.tuplesOnly) {
    out.push(cont.headers.map((h) => csvPrintField(h, s)).join(s), '\n');
  }
  for (let i = 0; i < cont.cells.length; i++) {
    out.push(csvPrintField(cont.cells[i], s));
    out.push((i + 1) % cont.ncolumns ? s : '\n');
  }
}

function printCsvVertical(cont, out) {
  const s = cont.opt.csvFieldSep;
  for (let i = 0; i < cont.cells.length; i++) {
    out.push(csvPrintField(cont.headers[i % cont.ncolumns], s), s, csvPrintField(cont.cells[i], s), '\n');
  }
}

/* ------------------------------------------------------------------ */
/* HTML                                                                */
/* ------------------------------------------------------------------ */

function htmlEscaped(s) {
  let r = '';
  let leadingSpace = true;
  for (const ch of s) {
    switch (ch) {
      case '&': r += '&amp;'; break;
      case '<': r += '&lt;'; break;
      case '>': r += '&gt;'; break;
      case '\n': r += '<br />\n'; break;
      case '"': r += '&quot;'; break;
      case ' ': r += leadingSpace ? '&nbsp;' : ' '; break;
      default: r += ch;
    }
    if (ch !== ' ') leadingSpace = false;
  }
  return r;
}

const onlyWhitespace = (s) => /^[ \t]*$/.test(s);

function printHtmlText(cont, out) {
  const opt = cont.opt;
  if (opt.startTable) {
    out.push(`<table border="${opt.border}"`);
    if (opt.tableAttr) out.push(' ' + opt.tableAttr);
    out.push('>\n');
    if (!opt.tuplesOnly && cont.title) out.push('  <caption>', htmlEscaped(cont.title), '</caption>\n');
    if (!opt.tuplesOnly) {
      out.push('  <tr>\n');
      for (const h of cont.headers) out.push('    <th align="center">', htmlEscaped(h), '</th>\n');
      out.push('  </tr>\n');
    }
  }
  for (let i = 0; i < cont.cells.length; i++) {
    if (i % cont.ncolumns === 0) out.push('  <tr valign="top">\n');
    out.push(`    <td align="${cont.aligns[i % cont.ncolumns] === 'r' ? 'right' : 'left'}">`);
    const c = cont.cells[i];
    out.push(onlyWhitespace(c) ? '&nbsp; ' : htmlEscaped(c));
    out.push('</td>\n');
    if ((i + 1) % cont.ncolumns === 0) out.push('  </tr>\n');
  }
  if (opt.stopTable) {
    const footers = footersWithDefault(cont);
    out.push('</table>\n');
    if (!opt.tuplesOnly && footers != null) {
      out.push('<p>');
      for (const f of footers) out.push(htmlEscaped(f), '<br />\n');
      out.push('</p>');
    }
    out.push('\n');
  }
}

function printHtmlVertical(cont, out) {
  const opt = cont.opt;
  let record = opt.priorRecords + 1;
  if (opt.startTable) {
    out.push(`<table border="${opt.border}"`);
    if (opt.tableAttr) out.push(' ' + opt.tableAttr);
    out.push('>\n');
    if (!opt.tuplesOnly && cont.title) out.push('  <caption>', htmlEscaped(cont.title), '</caption>\n');
  }
  for (let i = 0; i < cont.cells.length; i++) {
    if (i % cont.ncolumns === 0) {
      if (!opt.tuplesOnly) out.push(`\n  <tr><td colspan="2" align="center">Record ${record++}</td></tr>\n`);
      else out.push('\n  <tr><td colspan="2">&nbsp;</td></tr>\n');
    }
    out.push('  <tr valign="top">\n    <th>', htmlEscaped(cont.headers[i % cont.ncolumns]), '</th>\n');
    out.push(`    <td align="${cont.aligns[i % cont.ncolumns] === 'r' ? 'right' : 'left'}">`);
    const c = cont.cells[i];
    out.push(onlyWhitespace(c) ? '&nbsp; ' : htmlEscaped(c));
    out.push('</td>\n  </tr>\n');
  }
  if (opt.stopTable) {
    out.push('</table>\n');
    if (!opt.tuplesOnly && cont.footers != null) {
      out.push('<p>');
      for (const f of cont.footers) out.push(htmlEscaped(f), '<br />\n');
      out.push('</p>');
    }
    out.push('\n');
  }
}

/* ------------------------------------------------------------------ */
/* AsciiDoc                                                            */
/* ------------------------------------------------------------------ */

const asciidocEscaped = (s) => s.replace(/\|/g, '\\|');

function asciidocFrame(border) {
  switch (border) {
    case 0: return ',frame="none",grid="none"';
    case 1: return ',frame="none"';
    case 2: return ',frame="all",grid="all"';
    default: return '';
  }
}

function printAsciidocText(cont, out) {
  const opt = cont.opt;
  if (opt.startTable) {
    out.push('\n');
    if (!opt.tuplesOnly && cont.title) out.push('.', cont.title, '\n');
    out.push(`[${!opt.tuplesOnly ? 'options="header",' : ''}cols="`);
    for (let i = 0; i < cont.ncolumns; i++) {
      if (i !== 0) out.push(',');
      out.push(cont.aligns[i] === 'r' ? '>l' : '<l');
    }
    out.push('"', asciidocFrame(opt.border), ']\n', '|====\n');
    if (!opt.tuplesOnly) {
      cont.headers.forEach((h, k) => {
        if (k > 0) out.push(' ');
        out.push('^l|', asciidocEscaped(h));
      });
      out.push('\n');
    }
  }
  for (let i = 0; i < cont.cells.length; i++) {
    if (i % cont.ncolumns !== 0) out.push(' ');
    out.push('|');
    const c = cont.cells[i];
    if (onlyWhitespace(c)) {
      if ((i + 1) % cont.ncolumns !== 0) out.push(' ');
    } else {
      out.push(asciidocEscaped(c));
    }
    if ((i + 1) % cont.ncolumns === 0) out.push('\n');
  }
  out.push('|====\n');
  if (opt.stopTable) {
    const footers = footersWithDefault(cont);
    if (!opt.tuplesOnly && footers != null) {
      out.push('\n....\n');
      for (const f of footers) out.push(f, '\n');
      out.push('....\n');
    }
  }
}

function printAsciidocVertical(cont, out) {
  const opt = cont.opt;
  let record = opt.priorRecords + 1;
  if (opt.startTable) {
    out.push('\n');
    if (!opt.tuplesOnly && cont.title) out.push('.', cont.title, '\n');
    out.push('[cols="h,l"', asciidocFrame(opt.border), ']\n', '|====\n');
  }
  for (let i = 0; i < cont.cells.length; i++) {
    if (i % cont.ncolumns === 0) {
      if (!opt.tuplesOnly) out.push(`2+^|Record ${record++}\n`);
      else out.push('2+|\n');
    }
    out.push('<l|', asciidocEscaped(cont.headers[i % cont.ncolumns]));
    out.push(` ${cont.aligns[i % cont.ncolumns] === 'r' ? '>l' : '<l'}|`);
    const c = cont.cells[i];
    out.push(onlyWhitespace(c) ? ' ' : asciidocEscaped(c));
    out.push('\n');
  }
  out.push('|====\n');
  if (opt.stopTable) {
    if (!opt.tuplesOnly && cont.footers != null) {
      out.push('\n....\n');
      for (const f of cont.footers) out.push(f, '\n');
      out.push('....\n');
    }
  }
}

/* ------------------------------------------------------------------ */
/* LaTeX                                                               */
/* ------------------------------------------------------------------ */

const LATEX_ESC = {
  '#': '\\#', $: '\\$', '%': '\\%', '&': '\\&', '<': '\\textless{}', '>': '\\textgreater{}',
  '\\': '\\textbackslash{}', '^': '\\^{}', _: '\\_', '{': '\\{', '|': '\\textbar{}', '}': '\\}',
  '~': '\\~{}', '\n': '\\\\',
};
const latexEscaped = (s) => s.replace(/[#$%&<>\\^_{|}~\n]/g, (c) => LATEX_ESC[c]);

function printLatexText(cont, out) {
  const opt = cont.opt;
  let border = opt.border;
  if (border > 3) border = 3;
  if (opt.startTable) {
    if (!opt.tuplesOnly && cont.title) out.push('\\begin{center}\n', latexEscaped(cont.title), '\n\\end{center}\n\n');
    out.push('\\begin{tabular}{');
    if (border >= 2) out.push('| ');
    for (let i = 0; i < cont.ncolumns; i++) {
      out.push(cont.aligns[i]);
      if (border !== 0 && i < cont.ncolumns - 1) out.push(' | ');
    }
    if (border >= 2) out.push(' |');
    out.push('}\n');
    if (!opt.tuplesOnly && border >= 2) out.push('\\hline\n');
    if (!opt.tuplesOnly) {
      cont.headers.forEach((h, i) => {
        if (i !== 0) out.push(' & ');
        out.push('\\textit{', latexEscaped(h), '}');
      });
      out.push(' \\\\\n', '\\hline\n');
    }
  }
  for (let i = 0; i < cont.cells.length; i++) {
    out.push(latexEscaped(cont.cells[i]));
    if ((i + 1) % cont.ncolumns === 0) {
      out.push(' \\\\\n');
      if (border === 3) out.push('\\hline\n');
    } else {
      out.push(' & ');
    }
  }
  if (opt.stopTable) {
    const footers = footersWithDefault(cont);
    if (border === 2) out.push('\\hline\n');
    out.push('\\end{tabular}\n\n\\noindent ');
    if (footers && !opt.tuplesOnly) {
      for (const f of footers) out.push(latexEscaped(f), ' \\\\\n');
    }
    out.push('\n');
  }
}

function printLatexLongtableText(cont, out) {
  const opt = cont.opt;
  let border = opt.border;
  if (border > 3) border = 3;
  const attr = opt.tableAttr;
  const WS = /[ \t\n]/;
  let next = 0;
  let last = null;
  const spanEnd = (k) => { let e = k; while (e < attr.length && !WS.test(attr[e])) e++; return e; };

  if (opt.startTable) {
    out.push('\\begin{longtable}{');
    if (border >= 2) out.push('| ');
    for (let i = 0; i < cont.ncolumns; i++) {
      if (cont.aligns[i] === 'l' && attr) {
        while (next < attr.length && WS.test(attr[next])) next++;
        if (next < attr.length) {
          const e = spanEnd(next);
          out.push('p{', attr.slice(next, e), '\\textwidth}');
          last = next;
          next = e;
        } else if (last != null) {
          out.push('p{', attr.slice(last, spanEnd(last)), '\\textwidth}');
        } else {
          out.push('l');
        }
      } else {
        out.push(cont.aligns[i]);
      }
      if (border !== 0 && i < cont.ncolumns - 1) out.push(' | ');
    }
    if (border >= 2) out.push(' |');
    out.push('}\n');

    if (!opt.tuplesOnly) {
      const heads = () => {
        cont.headers.forEach((h, i) => {
          if (i !== 0) out.push(' & ');
          out.push('\\small\\textbf{\\textit{', latexEscaped(h), '}}');
        });
        out.push(' \\\\\n');
      };
      if (border >= 2) out.push('\\toprule\n');
      heads();
      out.push('\\midrule\n\\endfirsthead\n');
      if (border >= 2) out.push('\\toprule\n');
      heads();
      if (border !== 3) out.push('\\midrule\n');
      out.push('\\endhead\n');
      if (!opt.tuplesOnly && cont.title) {
        const t = latexEscaped(cont.title);
        if (border === 2) out.push('\\bottomrule\n');
        out.push('\\caption[', t, ' (Continued)]{', t, '}\n\\endfoot\n');
        if (border === 2) out.push('\\bottomrule\n');
        out.push('\\caption[', t, ']{', t, '}\n\\endlastfoot\n');
      } else if (border >= 2) {
        out.push('\\bottomrule\n\\endfoot\n', '\\bottomrule\n\\endlastfoot\n');
      }
    }
  }
  for (let i = 0; i < cont.cells.length; i++) {
    if (i !== 0 && i % cont.ncolumns !== 0) out.push('\n&\n');
    out.push('\\raggedright{', latexEscaped(cont.cells[i]), '}');
    if ((i + 1) % cont.ncolumns === 0) {
      out.push(' \\tabularnewline\n');
      if (border === 3) out.push(' \\hline\n');
    }
  }
  if (opt.stopTable) out.push('\\end{longtable}\n');
}

function printLatexVertical(cont, out) {
  const opt = cont.opt;
  let border = opt.border;
  let record = opt.priorRecords + 1;
  if (border > 2) border = 2;
  if (opt.startTable) {
    if (!opt.tuplesOnly && cont.title) out.push('\\begin{center}\n', latexEscaped(cont.title), '\n\\end{center}\n\n');
    out.push('\\begin{tabular}{');
    if (border === 0) out.push('cl');
    else if (border === 1) out.push('c|l');
    else if (border === 2) out.push('|c|l|');
    out.push('}\n');
  }
  for (let i = 0; i < cont.cells.length; i++) {
    if (i % cont.ncolumns === 0) {
      if (!opt.tuplesOnly) {
        if (border === 2) {
          out.push('\\hline\n');
          out.push(`\\multicolumn{2}{|c|}{\\textit{Record ${record++}}} \\\\\n`);
        } else {
          out.push(`\\multicolumn{2}{c}{\\textit{Record ${record++}}} \\\\\n`);
        }
      }
      if (border >= 1) out.push('\\hline\n');
    }
    out.push(latexEscaped(cont.headers[i % cont.ncolumns]), ' & ', latexEscaped(cont.cells[i]), ' \\\\\n');
  }
  if (opt.stopTable) {
    if (border === 2) out.push('\\hline\n');
    out.push('\\end{tabular}\n\n\\noindent ');
    if (cont.footers && !opt.tuplesOnly) {
      for (const f of cont.footers) out.push(latexEscaped(f), ' \\\\\n');
    }
    out.push('\n');
  }
}

/* ------------------------------------------------------------------ */
/* troff -ms                                                           */
/* ------------------------------------------------------------------ */

const troffEscaped = (s) => s.replace(/\\/g, '\\(rs');

function printTroffMsText(cont, out) {
  const opt = cont.opt;
  let border = opt.border;
  if (border > 2) border = 2;
  if (opt.startTable) {
    if (!opt.tuplesOnly && cont.title) out.push('.LP\n.DS C\n', troffEscaped(cont.title), '\n.DE\n');
    out.push('.LP\n.TS\n', border === 2 ? 'center box;\n' : 'center;\n');
    for (let i = 0; i < cont.ncolumns; i++) {
      out.push(cont.aligns[i]);
      if (border > 0 && i < cont.ncolumns - 1) out.push(' | ');
    }
    out.push('.\n');
    if (!opt.tuplesOnly) {
      cont.headers.forEach((h, i) => {
        if (i !== 0) out.push('\t');
        out.push('\\fI', troffEscaped(h), '\\fP');
      });
      out.push('\n_\n');
    }
  }
  for (let i = 0; i < cont.cells.length; i++) {
    out.push(troffEscaped(cont.cells[i]));
    out.push((i + 1) % cont.ncolumns === 0 ? '\n' : '\t');
  }
  if (opt.stopTable) {
    const footers = footersWithDefault(cont);
    out.push('.TE\n.DS L\n');
    if (footers && !opt.tuplesOnly) {
      for (const f of footers) out.push(troffEscaped(f), '\n');
    }
    out.push('.DE\n');
  }
}

function printTroffMsVertical(cont, out) {
  const opt = cont.opt;
  let border = opt.border;
  let record = opt.priorRecords + 1;
  let currentFormat = 0;
  if (border > 2) border = 2;
  if (opt.startTable) {
    if (!opt.tuplesOnly && cont.title) out.push('.LP\n.DS C\n', troffEscaped(cont.title), '\n.DE\n');
    out.push('.LP\n.TS\n', border === 2 ? 'center box;\n' : 'center;\n');
    if (opt.tuplesOnly) out.push('c l;\n');
  } else {
    currentFormat = 2;
  }
  for (let i = 0; i < cont.cells.length; i++) {
    if (i % cont.ncolumns === 0) {
      if (!opt.tuplesOnly) {
        if (currentFormat !== 1) {
          if (border === 2 && record > 1) out.push('_\n');
          if (currentFormat !== 0) out.push('.T&\n');
          out.push('c s.\n');
          currentFormat = 1;
        }
        out.push(`\\fIRecord ${record++}\\fP\n`);
      }
      if (border >= 1) out.push('_\n');
    }
    if (!opt.tuplesOnly) {
      if (currentFormat !== 2) {
        if (currentFormat !== 0) out.push('.T&\n');
        out.push(border !== 1 ? 'c l.\n' : 'c | l.\n');
        currentFormat = 2;
      }
    }
    out.push(troffEscaped(cont.headers[i % cont.ncolumns]), '\t', troffEscaped(cont.cells[i]), '\n');
  }
  if (opt.stopTable) {
    out.push('.TE\n.DS L\n');
    if (cont.footers && !opt.tuplesOnly) {
      for (const f of cont.footers) out.push(troffEscaped(f), '\n');
    }
    out.push('.DE\n');
  }
}

/* ------------------------------------------------------------------ */
/* Public entry points                                                 */
/* ------------------------------------------------------------------ */

/** printTable() on an internal content struct. */
function printTableInternal(cont) {
  const out = [];
  const opt = cont.opt;
  const vertical = opt.expanded === 1;
  switch (opt.format) {
    case 'unaligned':
      if (vertical) printUnalignedVertical(cont, out);
      else printUnalignedText(cont, out);
      break;
    case 'aligned':
    case 'wrapped':
      // In expanded-auto mode, force vertical if a pager is passed in (FETCH_COUNT chunks).
      if (vertical || (opt.expanded === 2 && opt.isPager)) printAlignedVertical(cont, out);
      else printAlignedText(cont, out);
      break;
    case 'csv':
      if (vertical) printCsvVertical(cont, out);
      else printCsvText(cont, out);
      break;
    case 'html':
      if (vertical) printHtmlVertical(cont, out);
      else printHtmlText(cont, out);
      break;
    case 'asciidoc':
      if (vertical) printAsciidocVertical(cont, out);
      else printAsciidocText(cont, out);
      break;
    case 'latex':
      if (vertical) printLatexVertical(cont, out);
      else printLatexText(cont, out);
      break;
    case 'latex-longtable':
      if (vertical) printLatexVertical(cont, out);
      else printLatexLongtableText(cont, out);
      break;
    case 'troff-ms':
      if (vertical) printTroffMsVertical(cont, out);
      else printTroffMsText(cont, out);
      break;
    default:
      return '';
  }
  return out.join('');
}

function normFooters(f) {
  if (f == null) return null;
  const arr = Array.isArray(f) ? f : [f];
  return arr.length ? arr.map(String) : null;
}

/**
 * printTable(content, popt)
 * content = { title, headers, aligns, cells: rows of (string|null), footers, defaultFooter }
 */
export function printTable(content, popt) {
  const headers = (content.headers || []).map((h) => mbvalidate(String(h)));
  const ncolumns = headers.length;
  const rows = content.cells || [];
  const cells = [];
  for (const row of rows) {
    for (let c = 0; c < ncolumns; c++) {
      const v = row[c];
      cells.push(v == null ? '' : mbvalidate(String(v)));
    }
  }
  const aligns = headers.map((_, i) => (content.aligns && content.aligns[i]) || 'l');
  const overrides = {};
  if (content.defaultFooter === false) overrides.defaultFooter = false;
  const opt = tableOpt(popt, overrides);
  const title = content.title !== undefined ? content.title : null;
  return printTableInternal({
    opt,
    title: title || null,
    ncolumns,
    nrows: rows.length,
    headers,
    cells,
    aligns,
    footers: normFooters(content.footers),
  });
}

/**
 * printQuery(result, popt, { title, footers, defaultFooter, startTable, stopTable, priorRecords, isPager })
 * result = { kind: 'tuples', fields: [{ name, typeOid }], rows: (string|null)[][] }
 */
export function printQuery(result, popt, extra = {}) {
  const p = { ...defaultPrintOptions(), ...(popt || {}) };
  const fields = result.fields || [];
  const headers = fields.map((f) => mbvalidate(String(f.name)));
  const aligns = fields.map((f) => columnTypeAlignment(f.typeOid));
  const ncolumns = headers.length;
  const rows = result.rows || [];
  const ov = {};
  if (extra.defaultFooter === false) ov.defaultFooter = false;
  for (const k of ['startTable', 'stopTable', 'priorRecords', 'isPager']) if (extra[k] !== undefined) ov[k] = extra[k];
  const opt = tableOpt(p, ov);
  const cells = [];
  for (const row of rows) {
    for (let c = 0; c < ncolumns; c++) {
      const v = row[c];
      let cell;
      if (v == null) cell = p.nullPrint == null ? '' : p.nullPrint;
      else if (Number(fields[c].typeOid) === BOOLOID) {
        cell = v[0] === 't' ? (p.truePrint == null ? 't' : p.truePrint) : (p.falsePrint == null ? 'f' : p.falsePrint);
      } else {
        cell = v;
        if (aligns[c] === 'r' && opt.numericLocale) cell = formatNumericLocale(cell);
      }
      cells.push(mbvalidate(cell));
    }
  }
  const title = extra.title !== undefined ? extra.title : p.title;
  const footers = extra.footers !== undefined ? extra.footers : p.footers;
  return printTableInternal({
    opt,
    title: title || null,
    ncolumns,
    nrows: rows.length,
    headers,
    cells,
    aligns,
    footers: normFooters(footers),
  });
}

/* ------------------------------------------------------------------ */
/* column_type_alignment()                                             */
/* ------------------------------------------------------------------ */

const BOOLOID = 16;
// INT2, INT4, INT8, FLOAT4, FLOAT8, NUMERIC, OID, OID8, XID, XID8, CID, MONEY
const RIGHT_ALIGNED_OIDS = new Set([21, 23, 20, 700, 701, 1700, 26, 6437, 28, 5069, 29, 790]);

export function columnTypeAlignment(typeOid) {
  return RIGHT_ALIGNED_OIDS.has(Number(typeOid)) ? 'r' : 'l';
}

export { wcssize as pgWcssize, wcsformat as pgWcsformat, formatNumericLocale };

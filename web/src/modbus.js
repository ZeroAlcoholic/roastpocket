// EL600 read-only Modbus RTU layer.
// Only one fixed command exists: Station 1, FC03, Register 257, Count 1.
// No write function code or arbitrary frame construction is exposed.

const QUERY_BYTES = Object.freeze([0x01, 0x03, 0x01, 0x01, 0x00, 0x01, 0xd4, 0x36]);

export const FIXED_QUERY = new Uint8Array(QUERY_BYTES);

export function fixedQuery() {
  return new Uint8Array(QUERY_BYTES);
}

export function crc16(bytes, length = bytes.length) {
  let crc = 0xffff;
  for (let i = 0; i < length; i++) {
    crc ^= bytes[i] & 0xff;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 1) ? ((crc >>> 1) ^ 0xa001) : (crc >>> 1);
    }
  }
  return crc & 0xffff;
}

export function expectedReplyLength(bytes) {
  if (!bytes || bytes.length < 2) return 7;
  return bytes[1] === 0x83 ? 5 : 7;
}

export function parseReply(bytes) {
  if (!bytes || bytes.length === 0) {
    return { status: 'timeout', raw257: null, tempC: null, reason: '無回應' };
  }
  const len = bytes.length;
  if (len !== 7 && len !== 5) {
    return { status: 'bad', raw257: null, tempC: null, reason: `長度錯誤(${len})` };
  }
  if (bytes[0] !== 0x01) {
    return { status: 'bad', raw257: null, tempC: null, reason: `站號不符(${bytes[0]})` };
  }
  if (crc16(bytes, len) !== 0) {
    return { status: 'bad', raw257: null, tempC: null, reason: 'CRC 錯誤' };
  }
  if (len === 5 && bytes[1] === 0x83) {
    return { status: 'exception', raw257: null, tempC: null, reason: `例外碼 ${bytes[2]}` };
  }
  if (len === 7 && bytes[1] === 0x03 && bytes[2] === 0x02) {
    let raw = ((bytes[3] & 0xff) << 8) | (bytes[4] & 0xff);
    if (raw & 0x8000) raw -= 0x10000;
    return { status: 'ok', raw257: raw, tempC: raw / 10, reason: '' };
  }
  return { status: 'bad', raw257: null, tempC: null, reason: '封包格式不符' };
}

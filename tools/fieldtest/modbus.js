// Modbus RTU：EL600 只允許一條固定讀取指令（站號 1、FC03、起址 257、數量 1）。
// 本模組只負責 CRC 與回應解析，不碰 USB。

export function crc16(bytes, len = bytes.length) {
  let crc = 0xffff;
  for (let i = 0; i < len; i++) {
    crc ^= bytes[i];
    for (let b = 0; b < 8; b++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc;
}

export const READ_TEMP = Uint8Array.from([0x01, 0x03, 0x01, 0x01, 0x00, 0x01, 0xd4, 0x36]);

// 固定指令本身的 CRC 若對不上，代表程式被改壞：直接拒絕載入，不送出任何封包。
{
  const c = crc16(READ_TEMP, 6);
  if ((c & 0xff) !== READ_TEMP[6] || c >> 8 !== READ_TEMP[7]) {
    throw new Error('READ_TEMP 的 CRC 不符，拒絕載入');
  }
}

function crcOk(buf, n) {
  const c = crc16(buf, n);
  return buf[n] === (c & 0xff) && buf[n + 1] === c >> 8;
}

// 回傳 status：incomplete（還沒收齊）／ok／exception／bad（附 reason）。
export function parseReply(buf) {
  const n = buf.length;
  if (n === 0) return { status: 'incomplete' };
  if (buf[0] !== 0x01) return { status: 'bad', reason: 'station' };
  if (n < 2) return { status: 'incomplete' };
  if (buf[1] === 0x83) {
    if (n < 5) return { status: 'incomplete' };
    if (n > 5) return { status: 'bad', reason: 'length' };
    if (!crcOk(buf, 3)) return { status: 'bad', reason: 'crc' };
    return { status: 'exception', code: buf[2] };
  }
  if (buf[1] !== 0x03) return { status: 'bad', reason: 'function' };
  if (n < 3) return { status: 'incomplete' };
  if (buf[2] !== 0x02) return { status: 'bad', reason: 'bytecount' };
  if (n < 7) return { status: 'incomplete' };
  if (n > 7) return { status: 'bad', reason: 'length' };
  if (!crcOk(buf, 5)) return { status: 'bad', reason: 'crc' };
  let raw = (buf[3] << 8) | buf[4];
  if (raw >= 0x8000) raw -= 0x10000;
  return { status: 'ok', raw, tempC: raw / 10 };
}

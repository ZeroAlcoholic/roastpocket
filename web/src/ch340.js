// WCH CH340 (VID 0x1A86 / PID 0x7523) WebUSB initialization for 19200 8N1.
// Follows usb-serial-for-android Ch34xSerialDriver sequence, verified on EL600 (chip 0x30).

export const CH340_VENDOR_ID = 0x1a86;
export const CH340_PRODUCT_ID = 0x7523;
export const BAUD_RATE = 19200;

export function baudRegisters(baud = BAUD_RATE) {
  let factor = Math.floor(1532620800 / baud);
  let divisor = 3;
  while (factor > 0xfff0 && divisor > 0) {
    factor >>= 3;
    divisor -= 1;
  }
  factor = 0x10000 - factor;
  const reg1312 = (factor & 0xff00) | divisor | 0x80;
  const reg0f2c = factor & 0x00ff;
  return { reg1312, reg0f2c, divisor };
}

async function ctrlOut(device, request, value, index) {
  const res = await device.controlTransferOut({
    requestType: 'vendor',
    recipient: 'device',
    request,
    value,
    index
  });
  if (res.status !== 'ok') {
    throw new Error(`CH340 控制傳輸失敗 (0x${request.toString(16)}: ${res.status})`);
  }
}

async function ctrlIn(device, request, value, index, length = 2) {
  const res = await device.controlTransferIn({
    requestType: 'vendor',
    recipient: 'device',
    request,
    value,
    index
  }, length);
  if (res.status !== 'ok' || !res.data) {
    throw new Error(`CH340 讀取失敗 (0x${request.toString(16)}: ${res.status})`);
  }
  return Array.from(new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength));
}

export async function initCh340(device) {
  const version = await ctrlIn(device, 0x5f, 0, 0, 2);
  await ctrlOut(device, 0xa1, 0, 0);
  // Disable hardware flow control (DTR/RTS independent, verified on EL600)
  await ctrlOut(device, 0x9a, 0x2727, 0x0000);

  const { reg1312, reg0f2c } = baudRegisters(BAUD_RATE);
  await ctrlOut(device, 0x9a, 0x1312, reg1312);
  await ctrlOut(device, 0x9a, 0x0f2c, reg0f2c);

  // Enable RX + TX, 8 data bits, no parity, 1 stop bit (0x00C3)
  await ctrlOut(device, 0x9a, 0x2518, 0x00c3);
  const lcrAfter = await ctrlIn(device, 0x95, 0x2518, 0, 2);
  await ctrlOut(device, 0xa4, 0xff9f, 0x0000);

  return {
    chipVersion: version,
    lcrAfter,
    reg1312,
    reg0f2c
  };
}

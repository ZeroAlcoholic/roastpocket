// CH340 初始化：序列照 usb-serial-for-android Ch34xSerialDriver（MIT），不自創。
// 這裡只做初始化，沒有任何寫入 EL600 控制器的功能。

export const CH340 = { vendorId: 0x1a86, productId: 0x7523 };

const VENDOR = { requestType: 'vendor', recipient: 'device' };
const hex = (v) => '0x' + v.toString(16).padStart(4, '0');

async function out(dev, request, value, index = 0) {
  const r = await dev.controlTransferOut({ ...VENDOR, request, value, index });
  if (r.status !== 'ok') throw new Error(`CH340 控制寫入失敗 req=${hex(request)} val=${hex(value)} status=${r.status}`);
}

async function inp(dev, request, value, length = 2) {
  const r = await dev.controlTransferIn({ ...VENDOR, request, value, index: 0 }, length);
  if (r.status !== 'ok' || !r.data) throw new Error(`CH340 控制讀取失敗 req=${hex(request)} val=${hex(value)} status=${r.status}`);
  return Array.from(new Uint8Array(r.data.buffer, r.data.byteOffset, r.data.byteLength));
}

// 與 Ch34xSerialDriver.setBaudRate 相同的換算（一般鮑率分支）。
export function baudRegs(baud) {
  let factor = Math.floor(1532620800 / baud);
  let divisor = 3;
  while (factor > 0xfff0 && divisor > 0) {
    factor >>= 3;
    divisor--;
  }
  if (factor > 0xfff0) throw new Error(`不支援的鮑率 ${baud}`);
  factor = 0x10000 - factor;
  divisor |= 0x80;
  return [(factor & 0xff00) | divisor, factor & 0xff];
}

async function setBaud(dev, baud) {
  const [v1, v2] = baudRegs(baud);
  await out(dev, 0x9a, 0x1312, v1);
  await out(dev, 0x9a, 0x0f2c, v2);
}

// DTR、RTS 都拉高：與 Windows 端 pyserial 開埠的預設相同，那是已實測可讀的條件。
const SCL_DTR = 0x20;
const SCL_RTS = 0x40;

export async function initCh340(dev, baud, log) {
  log(`晶片版本 ${await inp(dev, 0x5f, 0)}`);
  await out(dev, 0xa1, 0, 0);
  await setBaud(dev, baud);
  log(`LCR 讀回 ${await inp(dev, 0x95, 0x2518)}`);
  await out(dev, 0x9a, 0x2518, 0x80 | 0x40 | 0x03); // 收、送、8 位元，無同位、1 停止位
  log(`LCR 寫入後讀回 ${await inp(dev, 0x95, 0x2518)}`);
  log(`狀態 #6 ${await inp(dev, 0x95, 0x0706)}`);
  await out(dev, 0xa1, 0x501f, 0xd90a);
  await setBaud(dev, baud);
  await out(dev, 0xa4, ~(SCL_DTR | SCL_RTS) & 0xffff, 0);
  await out(dev, 0x9a, 0x2727, 0x0000); // 明確關閉流量控制
  log(`狀態 #10 ${await inp(dev, 0x95, 0x0706)}`);
}

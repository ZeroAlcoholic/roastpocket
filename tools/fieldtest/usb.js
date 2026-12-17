// USB 連線層：開啟 CH340、背景接收、有時限的送出。不含畫面與取樣排程。
import { CH340, initCh340 } from './ch340.js';
import { parseReply } from './modbus.js';

export function withTimeout(promise, ms, label) {
  let t;
  const timer = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`${label} 逾時 ${ms} ms`)), ms);
  });
  return Promise.race([promise, timer]).finally(() => clearTimeout(t));
}

export function isCh340(dev) {
  return dev.vendorId === CH340.vendorId && dev.productId === CH340.productId;
}

export function describe(dev) {
  const id = `${dev.vendorId.toString(16).padStart(4, '0')}:${dev.productId.toString(16).padStart(4, '0')}`;
  return {
    id,
    serial: dev.serialNumber || '',
    product: `${dev.manufacturerName || ''} ${dev.productName || ''}`.trim(),
  };
}

// 開啟並初始化；任何一步失敗都關閉裝置再拋錯，避免下次因「已開啟」而打不開。
export async function openCh340(dev, baud, log) {
  if (!isCh340(dev)) throw new Error(`裝置 ${describe(dev).id} 不是 CH340（1a86:7523），拒絕開啟`);
  try {
    if (dev.opened) await dev.close();
    await withTimeout(dev.open(), 3000, '開啟裝置');
    if (dev.configuration === null) await dev.selectConfiguration(1);
    await dev.claimInterface(0);
    const eps = dev.configuration.interfaces[0].alternate.endpoints;
    const bin = eps.find((e) => e.type === 'bulk' && e.direction === 'in');
    const bout = eps.find((e) => e.type === 'bulk' && e.direction === 'out');
    if (!bin || !bout) throw new Error('找不到 CH340 的 bulk 端點');
    await withTimeout(initCh340(dev, baud, log), 3000, 'CH340 初始化');
    return { inEp: bin.endpointNumber, outEp: bout.endpointNumber };
  } catch (e) {
    try { await dev.close(); } catch (_) { /* 已斷線時 close 也會失敗，原錯誤才是要回報的 */ }
    throw e;
  }
}

export async function closeQuietly(dev) {
  try { await dev.close(); } catch (_) { /* 裝置已消失時必然失敗，呼叫端已記錄斷線原因 */ }
}

// 等一筆回應：逾時前反覆解析；最後一定再解析一次。
// 頁面在背景時 sleep 可能被拉長到約 1 秒，若只在迴圈內解析，已到的回應會被誤判為逾時。
export async function awaitReply(getBuf, t1, timeoutMs, now, sleep) {
  let res = parseReply(getBuf());
  while (res.status === 'incomplete' && now() - t1 < timeoutMs) {
    await sleep(5);
    res = parseReply(getBuf());
  }
  return res;
}

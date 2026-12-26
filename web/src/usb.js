// WebUSB CH340 transport with:
// 1. Single connecting mutex (no racing open/close between connect events & manual click)
// 2. Single persistent RX reader loop (prevents overlapping transferIn promises on timeout)
// 3. Final buffer parse check after deadline (prevents false timeout under Chrome timer throttling)

import { CH340_VENDOR_ID, CH340_PRODUCT_ID, initCh340 } from './ch340.js';
import { fixedQuery, expectedReplyLength, parseReply } from './modbus.js';

export async function awaitReply({ getBytes, getLastRxAt, isDisconnected, deadlineMs, now = () => performance.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  while (!isDisconnected()) {
    const cur = getBytes();
    if (cur.length >= 2 && cur.length >= expectedReplyLength(cur)) {
      return { bytes: cur, lastRxAt: getLastRxAt(), disconnected: false };
    }
    const left = deadlineMs - now();
    if (left <= 0) break;
    await sleep(Math.min(12, Math.max(1, left)));
  }
  // Always inspect buffer one final time after exiting the deadline loop.
  const finalBytes = getBytes();
  return { bytes: finalBytes, lastRxAt: getLastRxAt(), disconnected: isDisconnected() };
}

// One reading per second, two chances to get it. A reply lost to electrical noise (no answer,
// or a frame that fails its check) is asked for again inside the same second: the first try
// may use 400 ms and a healthy answer takes about 30 ms, so a second try still fits.
// 'no device', a Modbus exception and a busy line are not retried: asking again cannot help.
// read(timeoutMs) resolves to a queryOnce() result. Returns it with tries: 1 | 2.
const RETRY_STATUSES = new Set(['timeout', 'bad']);
export async function readWithRetry(read, { firstMs = 400, retryMs = 300, pauseMs = 30, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const first = await read(firstMs);
  if (!RETRY_STATUSES.has(first.status)) return { ...first, tries: 1 };
  // Let a late or broken frame finish arriving; the next query clears it.
  await sleep(pauseMs);
  return { ...(await read(retryMs)), tries: 2 };
}

// A USB transfer has no time limit of its own: with a wedged adapter it never settles, and the
// sampling loop (or the connect button) would wait behind it for good.
export const USB_LIMITS_MS = Object.freeze({ send: 800, open: 5000, close: 1500 });
export function within(promise, ms, what) {
  let timer;
  const limit = new Promise((_ok, no) => { timer = setTimeout(() => no(new Error(`${what}逾時`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

export class El600UsbClient {
  constructor({ onStatus, onDisconnect, limits = USB_LIMITS_MS } = {}) {
    this.limits = limits;
    this.onStatus = onStatus || (() => {});
    this.onDisconnect = onDisconnect || (() => {});
    this.device = null;
    this.interfaceNumber = null;
    this.inEp = null;
    this.outEp = null;
    this.connecting = false;
    this.connected = false;
    this.inFlight = false;
    this.initInfo = null;
    this._rxBuf = [];
    this._lastRxAt = 0;
    this._rxGen = 0;
    this._boundDisconnect = (ev) => {
      if (this.device && ev.device === this.device) {
        this._handleLost('USB 已拔除');
      }
    };
    if (typeof navigator !== 'undefined' && navigator.usb) {
      navigator.usb.addEventListener('disconnect', this._boundDisconnect);
    }
  }

  static isSupported() {
    return typeof navigator !== 'undefined' && !!navigator.usb;
  }

  async connectInteractive() {
    if (!El600UsbClient.isSupported()) {
      throw new Error('此瀏覽器不支援 WebUSB，請使用 Chrome 101+');
    }
    // An adapter Chrome still allows opens without the chooser. If it will not open (a stale
    // entry), the chooser follows.
    try {
      const info = await this._openPermitted();
      if (info) return info;
    } catch (_err) {}
    const dev = await navigator.usb.requestDevice({
      filters: [{ vendorId: CH340_VENDOR_ID, productId: CH340_PRODUCT_ID }]
    });
    return this._openDevice(dev);
  }

  async tryAutoReconnect() {
    if (!El600UsbClient.isSupported() || this.connected || this.connecting) return false;
    return !!(await this._openPermitted());
  }

  // Connected but silent (the chip lost its settings in a power dip, a jammed transfer): open
  // the same adapter again. A failure leaves it disconnected, and tryAutoReconnect takes over.
  async reopen() {
    if (!this.connected || this.connecting) return false;
    return !!(await this._openDevice(this.device));
  }

  // Opens the adapter Chrome already allows. null: there is none, or a connect was already
  // in progress (it reports for itself).
  async _openPermitted() {
    const devices = await navigator.usb.getDevices();
    const match = devices.find((d) => d.vendorId === CH340_VENDOR_ID && d.productId === CH340_PRODUCT_ID);
    return match ? this._openDevice(match) : null;
  }

  async _openDevice(dev) {
    if (this.connecting) return null;
    this.connecting = true;
    try {
      await this.close();
      const { chosenIf, inEp, outEp, info } = await within(this._prepare(dev), this.limits.open, 'USB 開啟');

      this.device = dev;
      this.interfaceNumber = chosenIf.num;
      this.inEp = inEp;
      this.outEp = outEp;
      this.initInfo = {
        ...info,
        productName: dev.productName || '',
        serialNumber: dev.serialNumber || ''
      };
      this._rxBuf = [];
      this.connected = true;
      const gen = ++this._rxGen;
      this._startRxLoop(dev, inEp, gen);
      this.onStatus('已連線 CH340', this.initInfo);
      return this.initInfo;
    } catch (err) {
      // this.device is not set yet: close the adapter itself, which also ends a hung transfer.
      await this._closeDevice(dev, null);
      throw err;
    } finally {
      this.connecting = false;
    }
  }

  // Opens and sets up the adapter; touches no state of this object, so an attempt that was
  // given up on cannot come back later and overwrite a newer connection.
  async _prepare(dev) {
    await dev.open();
    if (!dev.configuration) {
      await dev.selectConfiguration(1);
    }
    let chosenIf = null;
    let inEp = null;
    let outEp = null;
    for (const iface of dev.configuration.interfaces) {
      for (const alt of iface.alternates) {
        if (alt.interfaceClass !== 0xff) continue;
        let candidateIn = null;
        let candidateOut = null;
        for (const ep of alt.endpoints) {
          if (ep.type !== 'bulk') continue;
          if (ep.direction === 'in') candidateIn = ep.endpointNumber;
          else if (ep.direction === 'out') candidateOut = ep.endpointNumber;
        }
        if (candidateIn !== null && candidateOut !== null) {
          chosenIf = { num: iface.interfaceNumber, alt: alt.alternateSetting };
          inEp = candidateIn;
          outEp = candidateOut;
          break;
        }
      }
      if (chosenIf) break;
    }
    if (!chosenIf) throw new Error('找不到 CH340 串列端點');

    await dev.claimInterface(chosenIf.num);
    if (chosenIf.alt !== 0) {
      await dev.selectAlternateInterface(chosenIf.num, chosenIf.alt);
    }
    return { chosenIf, inEp, outEp, info: await initCh340(dev) };
  }

  _startRxLoop(dev, inEp, gen) {
    (async () => {
      while (this._rxGen === gen && this.device === dev && this.connected) {
        try {
          const res = await dev.transferIn(inEp, 64);
          if (this._rxGen !== gen) break;
          if (res.status === 'ok' && res.data && res.data.byteLength > 0) {
            const chunk = new Uint8Array(res.data.buffer, res.data.byteOffset, res.data.byteLength);
            this._lastRxAt = performance.now();
            for (let i = 0; i < chunk.length; i++) {
              if (this._rxBuf.length < 64) this._rxBuf.push(chunk[i]);
            }
          } else if (res.status === 'stall') {
            await dev.clearHalt('in', inEp);
          }
        } catch (_err) {
          if (this._rxGen === gen && this.connected) {
            this._handleLost('USB 讀取中斷');
          }
          break;
        }
      }
    })();
  }

  async queryOnce(timeoutMs = 400) {
    if (!this.connected || !this.device) {
      return { status: 'no_device', raw257: null, tempC: null, rttMs: null, reason: '未連線' };
    }
    if (this.inFlight) {
      return { status: 'missed', raw257: null, tempC: null, rttMs: null, reason: '前筆尚未結束' };
    }
    this.inFlight = true;
    const gen = this._rxGen;
    try {
      // Discard any stale/late bytes before transmitting a fresh read.
      this._rxBuf.length = 0;
      const sentAt = performance.now();
      const out = await within(this.device.transferOut(this.outEp, fixedQuery()), this.limits.send, 'USB 送出');
      if (out.status !== 'ok') {
        throw new Error(`送出失敗(${out.status})`);
      }
      const { bytes, lastRxAt, disconnected } = await awaitReply({
        getBytes: () => new Uint8Array(this._rxBuf),
        getLastRxAt: () => this._lastRxAt,
        isDisconnected: () => !this.connected,
        deadlineMs: sentAt + timeoutMs
      });
      if (disconnected) {
        return { status: 'no_device', raw257: null, tempC: null, rttMs: null, reason: '連線中斷' };
      }
      const parsed = parseReply(bytes);
      const rttMs = parsed.status === 'ok' && lastRxAt >= sentAt
        ? Math.round(lastRxAt - sentAt)
        : null;
      // Clear consumed bytes.
      this._rxBuf.length = 0;
      return { ...parsed, rttMs };
    } catch (err) {
      // Only this connection's own failure: the link may have been reopened meanwhile.
      if (this._rxGen === gen) this._handleLost(err.message || 'USB 傳輸失敗');
      return { status: 'write_fail', raw257: null, tempC: null, rttMs: null, reason: err.message || '傳輸失敗' };
    } finally {
      this.inFlight = false;
    }
  }

  _handleLost(reason) {
    const wasConnected = this.connected;
    this.connected = false;
    this._rxGen++;
    const dev = this.device;
    this.device = null;
    this.interfaceNumber = null;
    this.inEp = null;
    this.outEp = null;
    this._rxBuf = [];
    if (dev) {
      dev.close().catch(() => {});
    }
    if (wasConnected) {
      this.onDisconnect(reason);
    }
  }

  async close() {
    this._rxGen++;
    this.connected = false;
    const dev = this.device;
    const ifNum = this.interfaceNumber;
    this.device = null;
    this.interfaceNumber = null;
    this.inEp = null;
    this.outEp = null;
    this._rxBuf = [];
    if (dev) await this._closeDevice(dev, ifNum);
  }

  async _closeDevice(dev, ifNum) {
    try {
      if (ifNum !== null) await within(dev.releaseInterface(ifNum), this.limits.close, 'USB 釋放');
    } catch (_e) {}
    try {
      await within(dev.close(), this.limits.close, 'USB 關閉');
    } catch (_e) {}
  }
}

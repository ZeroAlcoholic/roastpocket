// Moving the Google link setup from a computer to the phone without typing:
//   computer: showSetupQr() draws the setup link (setup.js) as a QR
//   phone:    scanSetupQr() reads it with the camera (BarcodeDetector, Chrome 83+ on Android)
// DOM and camera only; what a setup link contains and how it is checked is in setup.js.

import qrcode from '../vendor/qrcode.mjs';
import { parseSetup } from './setup.js';

// SVG QR: dark modules on white, 4-module quiet zone (scanners need it). Error level L keeps
// the code coarse for an old phone camera; a screen shows it clean, so little repair is needed.
export function setupQrSvg(link) {
  const qr = qrcode(0, 'L');
  qr.addData(link, 'Byte');
  qr.make();
  const n = qr.getModuleCount();
  const q = 4;
  let path = '';
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) path += `M${c + q} ${r + q}h1v1h-1z`;
  const size = n + 2 * q;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="手機設定 QR"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}

export function scannerSupported() {
  return typeof window !== 'undefined' && 'BarcodeDetector' in window && !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

// Opens the camera in `box` (contains a <video>), resolves with { url, secret } from the
// first QR that carries a setup, or null when cancelled. A QR without a setup is skipped;
// a damaged setup rejects with its reason. The camera is always released.
export async function scanSetupQr(box, { onCancelBind }) {
  const video = box.querySelector('video');
  const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  let stopped = false;
  const stop = () => {
    stopped = true;
    stream.getTracks().forEach((t) => t.stop());
    video.srcObject = null;
    box.classList.add('hidden');
  };
  try {
    video.srcObject = stream;
    box.classList.remove('hidden');
    await video.play();
    return await new Promise((resolve, reject) => {
      const cancel = () => { window.removeEventListener('pagehide', cancel); stop(); resolve(null); };
      onCancelBind(cancel);
      // Leaving the app (home button, screen off) ends the scan and frees the camera.
      window.addEventListener('pagehide', cancel);
      document.addEventListener('visibilitychange', () => { if (document.hidden && !stopped) cancel(); }, { once: true });
      const tick = async () => {
        if (stopped) return;
        try {
          for (const code of await detector.detect(video)) {
            const cfg = parseSetup(code.rawValue);
            if (cfg) { stop(); resolve(cfg); return; }
          }
        } catch (err) {
          stop();
          reject(err);
          return;
        }
        setTimeout(tick, 250);
      };
      tick();
    });
  } finally {
    if (!stopped) stop();
  }
}

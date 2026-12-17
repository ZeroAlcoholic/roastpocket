# EL600 烘焙紀錄系統工作區

> **目前進度（2026-12-17）**：**第一階段「Chrome 101 離線網頁版 PWA（`web/`）＋ Google Drive／試算表連動端點（`apps-script/`）」已實作完成並通過全套自動化與實機資料驗證。**
> **後續保留（第二階段）**：原生 Android APK（`android/` 留存待命）、NAS 備份排程與進階擴充，待第一階段實烘回饋後決定。

---

## 快速上手（3 步驟實測連動 Google Drive 與 EL600）

1. **部署 Google Drive 專屬入口（5 分鐘，一次完成）**：
   照 **[apps-script/DEPLOY.md](apps-script/DEPLOY.md)** 把 [apps-script/Code.gs](apps-script/Code.gs) 貼上你的 Google Apps Script，設定 `SECRET`、`FOLDER_ID`、`SHEET_ID` 並發布為 Web App。
2. **啟動本機網頁伺服器（或將 `web/` 直接部署至 GitHub Pages）**：
   ```powershell
   python -B web/dev_server.py 8600
   ```
   - 電腦開 `http://127.0.0.1:8600/`（可直接用設定內的「模擬訊號演練」先測試完整錄鍋、`.alog` 匯出與真實上傳 Google Drive）。
   - Xperia X 開 `http://<電腦區網 IP>:8600/`（搭配 `chrome://flags` 開啟該網址為安全來源；放上 GitHub Pages HTTPS 後免設 flag 並可離線冷啟）。
3. **一鍵驗證 Google Drive 連動與上機**：
   點網頁右上角 **「設定」** → 貼上 Apps Script 網址與 `SECRET` → 按 **「測試 Drive 連線與寫入」** 看到綠燈 **PASS**，即可接上 EL600 實測與烘豆。

---

## 專案目錄結構

```text
D:\Develop\coffee\
├── README.md                              # 本總覽與啟動入口
├── start-el600.cmd                        # Windows 一鍵啟動 EL600 Modbus TCP 閘道＋Artisan
├── EL600-Archive.cmd                      # Windows 離線歸檔工具入口
│
├── web/                                   # ★ 第一階段：機旁採集 PWA（純 ES2020，相容 Chrome 101，零外部依賴）
│   ├── index.html                         #   單頁極簡機旁介面（首屏大字溫度/OLS RoR/發展比 + 設定與 Drive 自檢）
│   ├── styles.css / sw.js / manifest.webmanifest
│   ├── dev_server.py                      #   零依賴本機／區網測試伺服器
│   ├── src/                               #   modbus, ch340, usb, roast, alog, storage, sync, app
│   │                                      #   detect（入豆/下豆/回溫點偵測，移植 Artisan）、profile（每鍋指標/WCRC）
│   │                                      #   chart/roastview/livepanel/assist（曲線與機旁畫面）、ror、knobs（火力/風門）
│   │                                      #   simulate（77 條曲線）、plant（虛擬烘豆機＋故障注入）、plausibility（讀值合理性）
│   │                                      #   weather（入豆時室外溫濕度，Open-Meteo）
│   └── tests/                             #   el600 / analysis / ui / faults / ambient 五組測試
│
├── apps-script/                           # ★ 第一階段：個人 Google Drive ＋「最新豆」試算表專屬入口
│   ├── Code.gs                            #   ping / test_write / catalog / upload（HMAC 驗證＋冪等去重）
│   └── DEPLOY.md                          #   5 分鐘部署步驟與 10 秒金鑰撤銷 SOP
│
├── docs/                                  # 文件中心
│   ├── EL600-主計畫與實測裁定方案.md        #   現行基準文件（實測證據、裁定規則與操作卡）
│   └── history/                           #   v1.0／v1.1 與 2026-12-16 診斷原稿封存
│
├── data/                                  # 實測原始證據（唯讀留存）
│   ├── 20261214-windows-el600/            #   Windows 掃描、升溫 CSV、檢測報告、CH340 3.5.2019.1 驅動
│   └── 20261216-xperia-x/                 #   Xperia X 實機 R1／R2 原始檔（SHA-256 已驗證）
│
├── android/                               # 第二階段保留：Android 原生 0.2 候選源碼與建置工具
├── tools/                                 # Windows 電腦端工具（gateway / artisan-settings / archive）
│   ├── sim-report/build.mjs               #   產生模擬驗證報告 docs/simulation/（不進版控）
│   └── fieldtest/                         #   V1–V4 手機實測頁（R1/R2 資料即由此產生）
└── prototypes/                            # 早期 HTML 原型頁（含離線手記救援頁）與測試
```

---

## 本機回歸測試（專案根目錄執行）

```powershell
node --test web/tests/el600.test.mjs web/tests/analysis.test.mjs web/tests/ui.test.mjs web/tests/faults.test.mjs web/tests/ambient.test.mjs
node --test tools/fieldtest/core.test.js
node tools/sim-report/build.mjs
node prototypes/tests/test_architecture.mjs
node prototypes/tests/test_handlog.mjs
node prototypes/tests/test_planner.mjs
node prototypes/tests/test_replay.mjs
node android/tests/portable.mjs
python -B android/tests/test_ledger.py
python -B tools/archive/test_archive.py
python -B -m unittest tools.gateway.test_gateway
```

## 授權狀態（自用）
- 本 repo 為私人、僅自用，不對外散布。
- `web/src/detect.js` 的 `checkTop`、`btBreak` 與 `ARTISAN_BTBREAK` 移植自 Artisan（GPL-3.0）。
- `data/` 內含 WCH CH341 驅動程式檔案（廠商版權）。
- 若改為公開或架成他人可用的網址：先加 GPL-3.0 `LICENSE` 檔，並移除 `data/` 內的驅動程式檔案。

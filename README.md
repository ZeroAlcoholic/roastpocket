# EL600 烘焙紀錄系統工作區

> **目前進度（2026-12-18）**：**第一階段「Chrome 101 離線網頁版 PWA（`web/`）＋ Google Drive／試算表連動端點（`apps-script/`）」已實作完成並通過全套自動化與實機資料驗證。**
> **後續保留（第二階段）**：原生 Android APK（`android/` 留存待命）、NAS 備份排程與進階擴充，待第一階段實烘回饋後決定。

---

## 快速上手（3 步驟實測連動 Google Drive 與 EL600）

1. **部署 Google Drive 專屬入口（5 分鐘，一次完成）**：
   照 **[apps-script/DEPLOY.md](apps-script/DEPLOY.md)** 把 [apps-script/Code.gs](apps-script/Code.gs) 貼上你的 Google Apps Script，設定 `SECRET`、`FOLDER_ID`、`BEAN_SHEET_ID`（豆單，唯讀）、`LOG_SHEET_ID`（紀錄，可寫）並發布為 Web App。
2. **手機開網頁並套用設定（免打字）**：電腦開網頁 → 設定 → 貼上 `/exec` 網址與金鑰 → 「顯示手機設定 QR」→ 手機相機掃描，即開啟網頁、套用設定並自動測試連線。詳見 [apps-script/DEPLOY.md](apps-script/DEPLOY.md) 步驟 4。
   - 網址格式 `https://zeroalcoholic.github.io/roastpocket/<PAGE_SLUG>.html`；`PAGE_SLUG` 是 repo 的 Actions secret，不寫在 repo 裡。根目錄與其他路徑都是 404，不知道網址的人不會連上。
   - `main` 分支的 `web/` 一更新，GitHub Actions 先跑全部測試，通過才用 `tools/pages/build.mjs` 建站並部署（`.github/workflows/pages.yml`）。每次部署換新的離線快取，手機下次開啟就是新版。
   - 開過一次後可離線冷啟。
   - 收場後自動上傳；離線時留在手機，下次開啟網頁或恢復連線時補傳。手機保留最近 20 場已上傳場次，更舊的已上傳場次自動從手機移除（Drive 上仍在）；未上傳的場次不會被移除。
   - 烘到一半網頁被關掉或重新載入：再開啟會接續同一場，離開的時間在曲線上是缺口，鍋內時間照實際時間走。
   - 忘了按「結束」：網頁開著時，烘豆機關機（讀到 100°C 以下，或連續 10 分鐘讀不到）且 60 分鐘沒有任何操作，就自動收場並上傳。鍋子還熱時（預熱、休息）不會收場。網頁被關掉的話，隔天再開會直接收場上傳，同一天再開則接續。`session.json` 的 `closed_by` 記錄收場方式（`end`／`idle`／`new-day`）；沒下豆就收場的那鍋，RoastLog 的 `shape_flags` 標 `no_drop`。
   - 開發時可在電腦跑 `python -B web/dev_server.py 8600`，開 `http://127.0.0.1:8600/app.html`。
3. **不接烘豆機先測**：手機 → 設定 →「開啟模擬訊號演練」→ 開場，跑一鍋模擬並上傳，確認 Drive 與試算表都有資料。

---

## 專案目錄結構

```text
roastpocket/
├── README.md                              # 本總覽與啟動入口
├── start-el600.cmd                        # Windows 一鍵啟動 EL600 Modbus TCP 閘道＋Artisan
├── EL600-Archive.cmd                      # Windows 離線歸檔工具入口
│
├── web/                                   # ★ 第一階段：機旁採集 PWA（純 ES2020，相容 Chrome 101，零外部依賴）
│   ├── app.html                           #   單頁極簡機旁介面（首屏大字溫度/OLS RoR/發展比 + 設定與 Drive 自檢）
│   ├── styles.css / sw.js / manifest.webmanifest
│   ├── dev_server.py                      #   零依賴本機／區網測試伺服器
│   ├── src/                               #   modbus, ch340, usb, roast, alog, storage, sync, app
│   │                                      #   recovery（重新載入後接續時間軸）、outbox（上傳佇列與本機保留上限）、autoclose（忘按結束時自動收場）
│   │                                      #   detect（入豆/下豆/回溫點偵測，移植 Artisan）、profile（每鍋指標/WCRC）
│   │                                      #   chart/roastview/livepanel/assist（曲線與機旁畫面）、ror、knobs（火力/風門）
│   │                                      #   simulate（77 條曲線）、plant（虛擬烘豆機＋故障注入）、plausibility（讀值合理性）
│   │                                      #   weather（入豆時室外溫濕度，Open-Meteo）
│   └── tests/                             #   *.test.mjs 全部都是部署閘（任何一個失敗就不部署）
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
node --test web/tests/*.test.mjs tools/pages/build.test.mjs   # 與部署閘相同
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

## 授權
- GPL-3.0-or-later，全文見 [LICENSE](LICENSE)。
- `web/src/detect.js` 的 `checkTop`、`btBreak` 與 `ARTISAN_BTBREAK` 移植自 Artisan（GPL-3.0）。
- `data/` 內的 WCH CH341 驅動程式為廠商原檔，不屬本專案授權範圍。

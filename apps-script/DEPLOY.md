# Google Drive ＋「最新豆」試算表連動部署指南（5 分鐘）

本程式跑在你自己的 Google 帳號內。Xperia X 舊手機**完全不需要登入 Google 帳號**，卻能安全地：
1. 唯讀「最新豆」試算表的豆款清單。
2. 將每次烘焙的 `session.json`、`samples.csv`、`events.json` 與每鍋 Artisan `.alog` 寫入指定單一資料夾 `EL600/sessions/`。
3. 在同一份試算表自動建立 `RoastLog` 頁籤並追加每鍋摘要列（不會動到你原本的「最新豆」頁籤）。

---

## 步驟 1：取得兩個 ID

1. **Google Drive 資料夾 ID（`FOLDER_ID`）**：
   - 在你的 Google Drive 建立一個資料夾 `EL600`。
   - 點進該資料夾，瀏覽器網址最後一段就是 ID，例如 `https://drive.google.com/drive/folders/`**`1AbC2dEf3GhI...`**。
2. **Google 試算表 ID（`SHEET_ID`）**：
   - 打開你的「最新豆」Google 試算表，網址 `/d/` 和 `/edit` 中間那段就是 ID，例如 `https://docs.google.com/spreadsheets/d/`**`1XyZ9wVu8TsR...`**`/edit`。

---

## 步驟 2：建立與設定 Apps Script

1. 用你的 Google 帳號開啟 <https://script.google.com>，按左上角 **「新專案」**，命名為 `EL600-Bridge`。
2. 把編輯器內預設的 `Code.gs` 內容全選刪除，貼上本目錄下的 [Code.gs](Code.gs) 全文並按儲存（Ctrl+S）。
3. 點左側齒輪 **「專案設定」** → 捲到底部 **「指令碼屬性」** → 按 **「編輯指令碼屬性」**，新增 3 筆：
   - `SECRET`：自己產一組 32 字元以上的隨機英數金鑰（可在電腦 PowerShell 執行 `-join ((1..32) | % { '{0:x2}' -f (Get-Random -Max 256) })` 產生）。
   - `FOLDER_ID`：步驟 1 的 `EL600` 資料夾 ID。
   - `SHEET_ID`：步驟 1 的試算表 ID。
   - *(選填)* 若你的豆單頁籤名稱不是 `最新豆`，可加一筆 `BEAN_TAB` 填入實際頁籤名稱。

---

## 步驟 3：部署為網頁應用程式

1. 按右上角 **「部署」→「新增部署作業」**。
2. 類型齒輪選擇 **「網頁應用程式」**。
3. 設定兩項：
   - **執行身分**：`我`（你的 Google 帳號）
   - **誰可以存取**：`所有人`（因安全驗證已由請求內容的 `HMAC-SHA256` 金鑰與時間戳把關）
4. 按 **「部署」**，首次會跳一次你自己帳號的授權視窗（按進階 → 前往 `EL600-Bridge` → 允許）。
5. 複製產生的 **網頁應用程式網址**（結尾為 `/exec`）。

---

## 步驟 4：在 EL600 網頁內一鍵驗證連動

1. 開啟 EL600 網頁 → 點右上角 **「設定」**。
2. 貼上 **Apps Script 網址** 與你剛設的 **`SECRET` 金鑰**，按 **「儲存設定」**（只存在該手機瀏覽器本機 `localStorage`，絕不會上傳到 GitHub）。
3. 按 **「測試 Google Drive 連線與寫入」**：
   - 系統會自動執行 `ping`（確認讀到 `EL600` 資料夾與「最新豆」筆數）與 `test_write`（實際在 Drive 寫檔、回讀驗 SHA-256 後自動清理）。
   - 看到綠燈 **PASS** 即代表 100% 確實連動成功。

---

## 安全撤銷 SOP（10 秒作廢舊手機）

若舊手機遺失或不再使用，只需回到 `script.google.com` → 專案設定 → 指令碼屬性，**修改 `SECRET` 為一組新字串並儲存**（連重新部署都不用），舊手機權限在 1 秒內立即完全失效。

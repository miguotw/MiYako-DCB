# MiYako-DCB 發布規範

目前採人工發布。GitHub Actions 僅執行 CI，推送標籤不會自動打包或建立 Release。分支與驗證規則見 [AGENTS.md](../AGENTS.md)。

## 版本與標籤

採語意化版本。以使用者和部署者需要做的調整判斷升版幅度。

| 變更 | 自 4.1.0 起的範例 |
| --- | --- |
| 相容的錯誤修復 | `v4.1.1` |
| 相容的新功能 | `v4.2.0` |
| 不相容的設定、資料格式或操作介面變更 | `v5.0.0` |
| 選用的候選版 | `v4.2.0-rc.1` |

正式版在 `main` 發布提交建立附註標籤（annotated tag）。候選版如需標記，指向已驗證的 `pre-release` 提交並標示為預發布。標籤去掉開頭的 `v` 後，須與 `package.json` 的 `version`、`package-lock.json` 的 `version` 及 `packages[""].version` 完全相符，含候選版後綴。

## 版本說明

每版建立 `docs/releases/<標籤>.md`，並更新[文件索引](README.md)。首行一級標題用作 Release 標題，其餘內容用作正文。以 [v4.1.0](releases/v4.1.0.md) 為範例。

1. 對照上一正式版與待發布版本，確認已交付的功能。首版註明比較基準。
2. 用繁體中文概述本版重點，再依需要列出新增功能、介面改善、效能與穩定性、問題修復。說明誰會受到影響、操作有何變化。
3. 有不相容變更時置頂提醒。列出設定檔、鍵名、預設值、舊值處理方式、停機或人工遷移步驟及已知限制。
4. 省略空分類、內部工作編號和未交付計畫。不得直接貼上 commit、PR 標題或自動產生的變更清單。

## 部署包白名單

從標籤指向的 Git 樹取出下列受追蹤檔案，保留相對路徑及隱藏檔。ZIP 根目錄直接放置 `index.js`，不加版本資料夾。

| 用途 | 路徑 |
| --- | --- |
| 啟動與依賴 | `index.js`、`package.json`、`package-lock.json`、`.npmrc`、`.nvmrc` |
| 程式 | `core/`、`src/`、`util/` 下全部受追蹤檔案 |
| 靜態圖片 | `assets/gameCheckIn/banner.png`、`assets/minecraft/default_icon.png` |
| 設定範例 | `config_example/config.yml`、`config_example/configCommands.yml`、`config_example/configModules.yml` |
| 指令管理 | `scripts/commandDeployment.js`、`scripts/deployGlobalCommands.js`、`scripts/deployGuildCommands.js`、`scripts/undeployGlobalCommands.js`、`scripts/undeployGuildCommands.js` |
| 授權 | `LICENSE` |

白名單以外一律排除，尤其是 `config/`、`runtime/`、舊版使用者資產、`node_modules/`、測試、文件與開發工具。新增執行期資源時同步修訂清單。保留 `.npmrc` 的 `omit=peer`。主機安裝依賴時取得 FFmpeg，音樂功能首次需要時另行下載 yt-dlp。

## 正式發布檢查清單

- [ ] 在 `pre-release` 核對版本、版本說明、設定差異與實機驗收結果。複查[依賴安全](DEPENDENCY-SECURITY.md)及適用的遷移清單。
- [ ] 對整合版本執行 `npm run check`，確認全部測試及覆蓋率門檻通過。依 [AGENTS.md](../AGENTS.md) 補做適用的 smoke、依賴與差異檢查。
- [ ] 經授權以 merge commit 合入 `main`，核對發布提交內容與驗證版本一致。若整合結果改變，重新驗證。緊急修復依 `hotfix/*` 流程直接驗證並合入 `main`。
- [ ] 確認本機及遠端標籤未被使用，取得明確授權後建立並推送該附註標籤，核對遠端指向。
- [ ] 依白名單產生 `MiYako-DCB-vX.Y.Z.zip`，逐項比對解壓後的檔案清單及內容。在乾淨的 Linux 環境驗證正式依賴安裝，不登入 Discord。
- [ ] 對最終 ZIP 計算 SHA256，將雜湊與 ZIP 檔名寫入 `MiYako-DCB-vX.Y.Z.zip.sha256`。核對 Release 草稿的版本說明、標籤及兩份附件。
- [ ] 經明確授權後發布。重新下載兩份附件驗證校驗值，確認頁面顯示正確，再將 `main` 同步回 `pre-release`。

任一步驟失敗即暫停發布。若只有上傳失敗，可沿用同一標籤及已驗證附件重試。已發布的標籤及部署包不可覆寫，程式或包內容需要修正時另發新版。未來導入自動化時仍須保留版本、說明、測試、白名單、校驗及發布授權檢查。

## 更新與回退

1. 確認主機具備[執行環境](../README.md#執行環境與安裝)及安裝依賴的能力。下載同版 ZIP 和校驗檔，比對 SHA256，解壓到空目錄，避免殘留舊程式。
2. 在新版目錄執行 `npm ci --omit=dev`，保留安裝腳本。依版本說明比對設定範例，不以範例覆蓋正式設定。
3. 停止舊程序，確認已退出，備份實際設定目錄與 `runtime/data/` 並確認可還原。保留舊程式版本及原 `runtime/`，切換時確認外部設定路徑與三份 YAML 的 `0600` 權限。
4. 僅啟動一個新版程序。核對登入、功能面板、背景工作與既有資料。Slash 結構或啟用項目有變更時，另經授權在正確範圍重新發布指令。
5. 回退時先停新版，另存最新資料，核對舊版能否讀取現有設定與資料。相容時切回舊程式及對應依賴。不相容時先評估備份後新增的資料及 Discord 端變更，經確認後才人工還原相符備份。啟動後重新核對指令、面板與排程。

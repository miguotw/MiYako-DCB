# MiYako-DCB 發布規範

維護者決定版本、撰寫說明並推送正式版標籤。GitHub Actions 驗證後建立 **Release 草稿**，由維護者最後確認並公開。流程不連線至正式伺服器、不登入 Discord，也不發布 Slash Commands。分支與驗證規則見 [AGENTS.md](../AGENTS.md)。

## 版本與標籤

以語意化版本為基礎，依使用者和部署者需要做的調整判斷升版幅度。設定結構變更適用下列專案例外。

| 變更 | 自 4.1.0 起的範例 |
| --- | --- |
| 相容的錯誤修復 | `v4.1.1` |
| 相容的新功能 | `v4.2.0` |
| 需人工遷移的設定結構變更，附明確遷移說明時可採次版本 | `v4.2.0` → `v4.3.0` |
| 不符合上述例外的不相容設定變更，或不相容的持久資料格式、操作介面變更 | `v5.0.0` |
| 選用的候選版 | `v4.2.0-rc.1` |

**設定結構例外**僅適用於不相容的範圍限於部署設定時。即使舊設定無法直接啟動新版，只要依下方「版本說明」第 3 點置頂提醒，並列出新舊檔案與欄位對照、舊值的保留或移除方式及具體升級步驟，即可採用次版本。例如 `v4.3.0` 將憑證移至 `secrets.yml`，部署者須沿用原遊戲簽到主金鑰，既有簽到資料可直接沿用。

正式版在 `main` 發布提交建立附註標籤（annotated tag）。候選版如需標記，指向已驗證的 `pre-release` 提交並標示為預發布。標籤去掉開頭的 `v` 後，須與 `package.json` 的 `version`、`package-lock.json` 的 `version` 及 `packages[""].version` 完全相符，含候選版後綴。

## 版本說明

每版建立 `docs/releases/<標籤>.md`，並更新[文件索引](README.md)。首行須為 `# MiYako-DCB vX.Y.Z`，取下標題後的正文不得為空。草稿採用首行標題及其餘正文。以 [v4.1.0](releases/v4.1.0.md) 為範例。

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
| 設定範例 | `config_example/config.yml`、`config_example/configCommands.yml`、`config_example/configModules.yml`、`config_example/secrets.yml` |
| AI 還原核對 | `scripts/checkAiRestore.js`、`scripts/setAiGrant.js` |
| 指令管理 | `scripts/commandDeployment.js`、`scripts/deployGlobalCommands.js`、`scripts/deployGuildCommands.js`、`scripts/undeployGlobalCommands.js`、`scripts/undeployGuildCommands.js` |
| 授權 | `LICENSE` |

白名單以外一律排除，尤其是 `config/`、`runtime/`、舊版使用者資產、`node_modules/`、測試、文件與開發工具。新增執行期資源時同步修訂清單。保留 `.npmrc` 的 `omit=peer`。主機安裝依賴時取得 FFmpeg，音樂功能首次需要時另行下載 yt-dlp。

## 本機試打包

在 Linux 專案根目錄使用 Node.js、Git 和 unzip。執行 `node scripts/packageRelease.js v4.1.0 /tmp/miyako-release-preview`，版本請換成待驗證版本，輸出目錄必須尚未存在。腳本只讀取目前 `HEAD` 的 Git 樹及版本說明，忽略未提交內容。參數是版本字串，不會建立標籤或呼叫 GitHub。

輸出含 ZIP、同名 `.sha256`、`title.txt`、`notes.md` 及解壓驗證目錄 `unpacked/`。只有前兩項是公開附件。可在輸出目錄執行 `sha256sum -c *.zip.sha256`。試打包不檢查遠端分支或標籤。

## 正式發布檢查清單

- [ ] 在 `pre-release` 核對版本、版本說明、設定差異與實機驗收結果。複查[依賴安全](DEPENDENCY-SECURITY.md)及適用的遷移清單。
- [ ] 對整合版本執行 `npm run check`，確認全部測試及覆蓋率門檻通過。依 [AGENTS.md](../AGENTS.md) 補做適用的 smoke、依賴與差異檢查。
- [ ] 經授權以 merge commit 合入 `main`，核對發布提交內容與驗證版本一致。若整合結果改變，重新驗證。緊急修復依 `hotfix/*` 流程直接驗證並合入 `main`。
- [ ] 確認本機及遠端標籤未被使用，取得明確授權後建立並推送該附註標籤，核對遠端指向。
- [ ] 等待 Actions 的 **Release draft** 成功。確認草稿標籤、標題、繁體中文說明、升級注意事項，以及 `MiYako-DCB-vX.Y.Z.zip` 與 `MiYako-DCB-vX.Y.Z.zip.sha256` 兩份附件。
- [ ] 經明確授權後發布。重新下載兩份附件驗證校驗值，確認頁面顯示正確，再將 `main` 同步回 `pre-release`。

## 自動檢查與失敗處理

[Release draft](../.github/workflows/release.yml) 只處理新推送的正式版標籤。分支推送、候選版、刪除或強制更新標籤都不會建立草稿。既有 CI 獨立執行。

1. `verify` 僅有讀取權限。確認附註標籤、事件提交與遠端 `main` 頂端一致。[打包腳本](../scripts/packageRelease.js) 核對版本及說明，拒絕缺檔、符號連結與額外 ZIP 項目，逐檔比對 Git 內容後產生 SHA256。
2. 在完整原始碼執行 `npm ci`、`npm run check`、`npm run test:smoke`。解壓目錄另行執行 `npm ci --omit=dev --omit=peer` 和 `npm audit --omit=dev --omit=peer --audit-level=low`。稽核失敗或出現低風險以上警示即停止。確認入口可載入、FFmpeg 可執行，並沿著 `@discordjs/voice` 的實際解析路徑確認 `prism-media` 找不到原生 `@discordjs/opus`，建立編碼器後使用的是 `opusscript`。四份交接檔案在 Actions 保留一天。
3. 只有 `draft` 取得 `contents: write`，使用內建 GitHub Token，不執行部署包內程式。建立前重新核對校驗值、標題、遠端標籤物件與 `main`。若同標籤已有草稿或公開版本便停止。GitHub CLI 使用 `--draft --verify-tag`，不自動補建標籤或公開。

失敗時先檢查 Actions 日誌及 Releases 頁面。暫時性失敗且尚無草稿時，可重跑失敗的工作。交接檔案過期時重跑全部工作。若已留下不完整草稿，先比對版本與附件，經授權後人工補齊缺件，避免重複建立。若標籤與 `main` 已不同，先停止並核對發布提交。已發布的標籤及部署包不可覆寫，程式或包內容需要修正時另發新版。

## 更新與回退

1. 確認主機具備[執行環境](../README.md#執行環境與安裝)及安裝依賴的能力。下載同版 ZIP 和校驗檔，比對 SHA256，解壓到空目錄，避免殘留舊程式。
2. 在新版目錄執行 `npm ci --omit=dev --omit=peer`，保留安裝腳本與平台選用依賴。核對[正式部署包複查](DEPENDENCY-SECURITY.md#正式部署包複查)及版本說明，不以設定範例覆蓋正式設定。
3. 停止舊程序，確認已退出，分開備份 `secrets.yml`、一般設定與 `runtime/data/` 並確認可還原。保留舊程式版本及原 `runtime/`，切換時確認設定目錄路徑與 `0700` 權限，並核對四份 YAML 的 `0600` 權限。
4. 僅啟動一個新版程序。核對登入、功能面板、背景工作與既有資料。Slash 結構或啟用項目有變更時，另經授權在正確範圍重新發布指令。
5. 回退時先停新版，另存最新資料，核對舊版能否讀取現有設定與資料。相容時切回舊程式及對應依賴。不相容時先評估備份後新增的資料及 Discord 端變更，經確認後才人工還原相符備份。啟動後重新核對指令、面板與排程。

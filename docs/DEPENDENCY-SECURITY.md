# npm 依賴安全稽核與更新計畫

**狀態：本機驗證與測試 Bot 實機驗收通過。** 2026-12-19 從 `pre-release` 的 `cd98f89` 建立 `chore/dependency-security`，在獨立目錄以 Node.js 22.12.0、npm 10.9.0 重測。合併前以 GitHub Actions 對應提交的 CI 結果為準，正式發布前仍須複查 peer 風險。

## 正式部署包複查

v4.1.0 在 Linux、Node.js 22.12.0、npm 10.9.0 的乾淨解壓目錄重測。只傳 `--omit=dev` 時，npm 的有效排除清單為 `dev`，覆蓋了 `.npmrc` 的 `peer`。先前試裝因此引入原生 Opus 與 tar，含 peer 稽核仍有 1 項 Critical、4 項 High、2 項 Moderate。

部署統一使用 `npm ci --omit=dev --omit=peer`。同範圍的 `npm audit --omit=dev --omit=peer --audit-level=low` 回報 0 項，實際安裝樹沒有 `@discordjs/opus` 或 `tar`，語音編碼器載入 `opusscript`。這項處理排除了上述安裝路徑，鎖檔仍保留選用 peer 的版本，日後改變安裝策略須重新稽核。

### 四個 extraneous 套件

使用 `npm ls --package-lock-only --all --include=peer minimatch` 可核對兩條來源。開發工具 ESLint 和選用的原生 Opus 安裝鏈（經 rimraf、glob）共用 `minimatch@3.1.5`，其下為 `brace-expansion@1.1.22`，再引入 `balanced-match@1.0.2` 與 `concat-map@0.0.1`。

四者在鎖檔均標記為 `devOptional`。npm 10.9.0 對此標記的排除條件是同時省略 dev 與 optional。省略 dev 與 peer 後，上游已移除，四者仍留在磁碟，因此 `npm ls --omit=dev --omit=peer --all` 顯示這四項 `extraneous`。乾淨安裝也能重現。若未指定部署排除範圍，`npm ls` 還會將刻意省略的 ESLint 和 globals 列為缺件。

保留 npm 產生的安裝樹，不手動刪除或加入直接依賴。避免為清除提示而排除所有 optional，語音功能的 `@snazzah/davey` 平台二進位檔也使用選用依賴。升級 npm 或變更鎖檔後重新核對，其他新增的多餘套件須另查來源。

## 更新結果

更新前重現下方 E 批次三組統計。下表依序列出 Critical / High / Moderate。

| 稽核方式 | 更新前 | 更新後 |
| --- | --- | --- |
| `npm audit` | 1 / 7 / 2 | 0 / 0 / 0 |
| `npm audit --omit=peer --omit=dev` | 0 / 6 / 2 | 0 / 0 / 0 |
| `npm audit --omit=dev` | 1 / 10 / 5 | 1 / 4 / 2 |

| 來源與功能 | 鎖定版本變更 | 風險與處置 |
| --- | --- | --- |
| 共用 HTTP 直接使用 axios | 1.18.1 → 1.22.0 | [重新導向與代理判斷](https://github.com/advisories/GHSA-mghh-pgcx-3jjj)等公告自 1.20.0 修補。新版移除 proxy-from-env，使用代理的部署須驗證外部查詢。 |
| axios → follow-redirects | 1.16.0 → 1.16.3 | [跨來源敏感標頭](https://github.com/advisories/GHSA-mrwp-f3q8-3g9p)修補需至少 1.16.2。 |
| discord.js 14.26.5、@discordjs/rest 2.6.1 → undici | 6.27.0 → 6.29.2 | [TLS 選項](https://github.com/advisories/GHSA-2m5v-pch6-74hx)等公告需至少 6.29.1。保留 override，兩者共用同一版本，支援 Node ≥18.17。上游兩項連帶警示消失。 |
| @discordjs/ws、@discordjs/voice → ws | 8.21.0 → 8.23.4 | [自動 Pong 緩衝](https://github.com/advisories/GHSA-37g9-w4hg-h9qr)自 8.23.0 修補，涉及 Gateway 與語音。 |
| 設定驗證直接使用 zod | 4.4.3 → 4.6.7 | [大型集合耗用記憶體](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)自 4.6.6 修補，輸入為本機 YAML。 |
| ESLint → cross-spawn | 7.0.6 → 7.1.2 | Windows 批次檔與參數處理需至少 7.1.1。Linux CI 和 Bot 不走 Windows 批次檔路徑。 |
| ESLint → @eslint/eslintrc → js-yaml | 4.3.0 → 4.3.3 | [解析成本](https://github.com/advisories/GHSA-5p4m-2wfm-xmqj)等公告需至少 4.3.2。Bot 設定使用 yaml。 |
| minimatch → brace-expansion | 1.1.16 → 1.1.22 | 巢狀樣式展開耗盡資源，需至少 1.1.21。安裝樹由 ESLint 引入，鎖檔亦有 peer 路徑。 |
| native Opus 安裝工具與 make-dir → semver | 7.8.5 → 7.8.6、6.3.1 → 6.3.2 | 修補兩條版本解析路徑，預設安裝未載入。 |

直接依賴沿用原有相容範圍，部署使用鎖檔。npm 同步修正鎖檔根版本 1.0.0 → 4.0.0-rc.2。未新增套件。

### 剩餘 peer 風險

含 peer 的七項警示來自同一條鏈。@discordjs/voice 0.19.2 → prism-media 1.3.5 → 選用的 @discordjs/opus 0.10.0 → @discordjs/node-pre-gyp 0.4.5，以上四項為連帶 High。末端包含下列三項。

- tar 6.2.1（Critical）解壓原生套件時有檔案覆寫等風險，本次公告須升至至少 8.0.2。
- rimraf 3.0.2（Moderate）引入 glob 7.2.3（Moderate），[特定路徑下忽略規則失效](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g)。公告涵蓋至 14.0.5。

兩條末端修補均跨主版，強制替換可能破壞解壓或清理介面。保留 omit=peer 和 opusscript 0.0.8。隔離安裝的 npm ls 未列出 native Opus、tar、rimraf 或 glob。建議僅允許相同安裝策略的部署。發布負責人於合併前、正式發布前及變更語音依賴或 peer 策略時複查上游與實際安裝樹。若引入上述鏈，暫停發布並重新評估。

## 問題與影響

以下是 E 批次基準 `968de10` 的稽核紀錄，使用 Node.js 22.12.0、npm 10.9.0。公告及修補版本會變動，開工時須重新量測。各列涵蓋的依賴重疊，不能相加。

| 稽核方式 | Critical | High | Moderate | 判讀 |
| --- | ---: | ---: | ---: | --- |
| `npm audit` | 1 | 7 | 2 | 沿用專案 `.npmrc`，包含開發工具。Critical 來自 ESLint 引入的 `cross-spawn@7.0.6`。 |
| `npm audit --omit=peer --omit=dev` | 0 | 6 | 2 | 排除開發及 peer 依賴，優先評估這組套件在 Bot 的使用路徑。 |
| `npm audit --omit=dev` | 1 | 10 | 5 | 另涵蓋 peer 依賴鏈。Critical 為 `tar@6.2.1`，當時 lockfile 有記錄，但本機 `npm ls tar --all` 未列出。 |

- [cross-spawn 公告](https://github.com/advisories/GHSA-ghv9-86vm-4v8m) 涉及 Windows 啟動批次檔。分開評估 Windows 開發工具、Linux CI 與 Bot 程序的使用情境。
- [tar 公告](https://github.com/advisories/GHSA-23hp-3jrh-7fpw) 需比對實際安裝樹。保留 `.npmrc` 的 `omit=peer` 與直接依賴 `opusscript`，避免意外引入 native Opus 安裝鏈。
- 正式依賴範圍當時列出 `axios`、`follow-redirects`、`undici`、`ws`、`zod`、`brace-expansion`、`discord.js`、`@discordjs/rest`。部分項目來自相同的間接依賴，需逐一確認使用條件與修補版本。

## 處理順序

1. 在獨立工作目錄用專案 Node 版本執行 `npm ci`、`npm ls --depth=0` 及表中三組稽核。用 `npm explain <套件名>` 核對引入來源。記錄公告、安裝版本、直接上游、受影響功能、修復版本及剩餘風險。
2. 優先處理實際使用且可觸發的高風險項目。先更新現有版本範圍允許的間接依賴，再評估直接依賴的相容修補版或次版本。將開發工具與執行期依賴分批提交，方便回退。
3. 單獨評估 `package.json` 固定的 `undici@6.27.0`。若須調整 override，先說明對 Discord REST、Node 版本及共用依賴的影響，再驗證解析出的版本。不要直接移除 override、改動 peer 策略或執行 `npm audit fix --force`。
4. 核對 `package.json` 與 `package-lock.json` 的差異。若只能跨主版本修復，另列相容性、替代措施、負責追蹤項目及下次複查時點，避免混入無關升級。

## 驗收與回退

- [x] 更新後執行 npm ci、npm ls --depth=0、三組稽核及鎖檔差異檢查。
- [x] 隔離目錄執行 npm run check、npm run test:smoke 通過。工作樹 git diff --check 通過。
- [x] 實機驗收前在專案工作目錄執行 `npm ci`，安裝 161 個套件，預設稽核為 0。確認 Discord REST 共用 undici 6.29.2，未安裝 @discordjs/opus 或 tar。
- [x] 使用者確認測試 Bot 實機驗收通過。驗收範圍包含登入、Gateway 重連、Slash 指令、按鈕與表單、外部查詢、音樂語音、Twitch 通知及正常關機重啟。
- [ ] 未修補項目逐一記錄暴露條件、暫時措施與發布決策。若出現退化，回退對應依賴提交並還原配套 lockfile，重新執行 `npm ci` 和驗證，不變更 `runtime/` 資料。

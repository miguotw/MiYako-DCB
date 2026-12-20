# 測試簡化盤點（批次 1）

基準為 pre-release@148cf6f，WSL、Node.js 22.12.0。以下基準為批次 1 的歷史量測。

**先降低失敗輸出與文案維護成本，保留資料安全與生命週期測試。** 目前沒有足夠理由刪除整個案例或降低覆蓋率。

## 單次實測

| 命令 | 牆鐘時間 | 合併輸出 | 通過 / 執行 |
| --- | ---: | ---: | ---: |
| npm test | 4.85 秒 | 1,460 行、57,305 bytes | 270 / 273 |
| npm run check | 7.80 秒 | 1,589 行、68,385 bytes | 270 / 273 |
| 下方兩檔定向測試 | 1.02 秒 | 242 行、8,565 bytes | 32 / 35 |

```bash
node --require ./test/setupConfig.js --test test/commandLifecycle.test.js test/musicHelpers.test.js
```

三次皆以狀態碼 1 結束，失敗相同。範圍不同，不能推算完整驗證加速比或節省的 token。完整測試中 JSON 並行更新約 3.04 秒、CLI 參數拒絕約 1.50 秒、臨時語音分頁約 0.84 秒。檔案平行執行，時間不可加總。保留真實暫存檔與程序邊界測試。

ESLint 通過。整體行、函式、分支覆蓋率依序為 90.50%、85.39%、77.02%。[驗證腳本](../../../scripts/verifyCoverage.js) 在第一輪失敗即停止，四個核心個別門檻尚未執行。成功時已只輸出摘要，失敗時才展開整輪輸出。修復後需重新量測成功路徑。

## 逐檔盤點

37 檔、271 個頂層測試及 2 個子測試。已比對 TAP 頂層名稱。子測試位於 musicHelpers.test.js 第 133、143 行，防止請求外部目的地及拒絕異常轉址。表中含子測試。建議依風險分類，未做逐項刪除實驗。

| 測試檔 | 項數 | 建議與保留重點 |
| --- | ---: | --- |
| [adminFeatureLifecycle](../../../test/adminFeatureLifecycle.test.js) | 2 | 共用回覆紀錄器，保留白名單、加入退出與私訊 |
| [commandLifecycle](../../../test/commandLifecycle.test.js) | 13 | 拆開關於與 IP 等查詢，逐項定位失敗，保留附件與私密旗標 |
| [config](../../../test/config.test.js) | 16 | 保留 strict、權限與遮罩，同類非法值可用具名案例表 |
| [dataCollectionCommand](../../../test/dataCollectionCommand.test.js) | 11 | 放寬底欄裝飾，保留逸出、附件、舊分頁和提及 |
| [dataCollectionStore](../../../test/dataCollectionStore.test.js) | 1 | 保留 runtime 資料邊界 |
| [deadlineFeatures](../../../test/deadlineFeatures.test.js) | 3 | 保留截止持久化與重啟補償 |
| [deployCommands](../../../test/deployCommands.test.js) | 9 | 保留 CLI 子程序退出碼與 REST scope，日常按需執行 |
| [discordCommandInput](../../../test/discordCommandInput.test.js) | 5 | 保留外部網域及跨伺服器拒絕 |
| [eventLifecycle](../../../test/eventLifecycle.test.js) | 7 | 放寬入退群排版，保留 listener 解除與通知對象 |
| [featureConcurrency](../../../test/featureConcurrency.test.js) | 3 | 保留同 guild 競態與暫時錯誤 |
| [gameCheckInAdapters](../../../test/gameCheckInAdapters.test.js) | 10 | 保留平台差異、憑證錯誤和簽章向量 |
| [gameCheckInCredentialCodec](../../../test/gameCheckInCredentialCodec.test.js) | 3 | 保留加解密、驗證失敗與相容案例 |
| [gameCheckInFeature](../../../test/gameCheckInFeature.test.js) | 19 | 簡化面板標題與通知文案，保留憑證隔離、狀態與取消 |
| [gameCheckInRepository](../../../test/gameCheckInRepository.test.js) | 13 | 保留 reservation、revision、outbox 與重試 |
| [globalAnnouncement](../../../test/globalAnnouncement.test.js) | 9 | 共用互動紀錄，保留預覽一致性、權限、併發與防重 |
| [http](../../../test/http.test.js) | 8 | 保留 timeout、取消、重試與 Retry-After |
| [indexLifecycle](../../../test/indexLifecycle.test.js) | 2 | 保留 signal 流程 |
| [ipQuerySecurity](../../../test/ipQuerySecurity.test.js) | 2 | 保留 IP 遮罩與並行限制 |
| [jsonRepository](../../../test/jsonRepository.test.js) | 4 | 保留真實暫存目錄、並行寫入、原子性與隔離 |
| [logger](../../../test/logger.test.js) | 3 | 保留遮罩與控制字元檢查 |
| [manifest](../../../test/manifest.test.js) | 10 | 保留 catalog、停用行為與 intents |
| [musicHelpers](../../../test/musicHelpers.test.js) | 22 | 分層驗證 412，保留轉址防護、快照與程序上限 |
| [musicLifecycle](../../../test/musicLifecycle.test.js) | 8 | 直播三態改用具名案例表，保留連結、點播者與狀態切換 |
| [packageCommandLifecycle](../../../test/packageCommandLifecycle.test.js) | 4 | 保留 owner、分頁、物流商 session 和新舊面板，僅共用紀錄 |
| [packageRepository](../../../test/packageRepository.test.js) | 8 | 保留 reservation、outbox 與通知順序 |
| [packageSecurity](../../../test/packageSecurity.test.js) | 3 | 保留非本人及舊按鈕拒絕 |
| [processManager](../../../test/processManager.test.js) | 10 | 保留程序樹、輸出上限、逾時與取消 |
| [raffleCommand](../../../test/raffleCommand.test.js) | 10 | 放寬裝飾，保留截止、停用、名單與提及白名單 |
| [raffleStore](../../../test/raffleStore.test.js) | 2 | 保留抽選與 guild 隔離 |
| [reply](../../../test/reply.test.js) | 10 | 保留回覆分派、隱私、事件 ID、遮罩和單次記錄 |
| [requireAll](../../../test/requireAll.test.js) | 1 | 保留無外部副作用的載入測試 |
| [router](../../../test/router.test.js) | 9 | 保留 namespace 衝突、admin gate 與錯誤分派 |
| [runtime](../../../test/runtime.test.js) | 10 | 保留啟動回滾、關機順序、期限與冪等 |
| [scheduledJobs](../../../test/scheduledJobs.test.js) | 4 | 保留背景錯誤與通知，文案只核對必要資料 |
| [scheduler](../../../test/scheduler.test.js) | 10 | 保留計時、退避、取消與 single-flight |
| [storeRefactor](../../../test/storeRefactor.test.js) | 3 | 保留儲存路徑、舊資料隔離與 CWD |
| [twitchPhase3](../../../test/twitchPhase3.test.js) | 6 | 保留 OAuth、批次、提及白名單及通知相容，放寬裝飾 |

## 批次 2　先修三項失敗

1. [關於指令](../../../test/commandLifecycle.test.js#L106) 第 124 行遇到粗體就停止，第 126 行的成員統計也依賴舊格式。將關於、長文附件與後續 IP 等獨立流程分開，避免遮蔽後段。只對統計標題忽略粗體，擷取完整數字並比對 2 條指令、1 個伺服器、12 位成員。比對完整指令名稱集合及數量，驗證兩種 ID 顯示模式，避免「12 條」誤過「2 條」。
2. [Bilibili 412](../../../test/musicHelpers.test.js#L232) 兩例都綁定舊文案。[實作](../../../util/ytDlpManager.js#L243) 回傳簡短拒絕提示。若維持現行文案，單元測試驗證 MUSIC_VALIDATION、Bilibili、拒絕及重試或替代來源的含義，保留 YouTube 反例。抽取測試透過假程序驗證分類與提示傳遞，避免重複整段正規式。若產品要求明示風控或 HTTP 412，應修正文案並保留該要求。
3. 再檢視 [簽到](../../../test/gameCheckInFeature.test.js#L163) 與 [音樂](../../../test/musicLifecycle.test.js#L170) 的圖示、分隔符和固定索引。按元件類型、customId 或用途定位。明確約定的標題層級保留代表性檢查。避免「未啟用」誤過「啟用」。保留私密性、提及、長度上限及新舊格式。
4. 驗收時用臨時反例確認錯誤數量、ID 外洩及來源誤分類仍會被攔下。先跑定向測試，再跑完整檢查，確認原三項及先前被中斷的斷言通過。

## 批次 3　限縮共用 helper

8 檔各有 createInteraction。先比較 adminFeatureLifecycle 與 gameCheckInFeature 的 reply、editReply、deferReply、followUp，僅抽出相同的呼叫紀錄與狀態更新。每例新建 calls，保留各檔自訂回傳值、DM 失敗與按鈕行為。commandLifecycle 的 editReply 另回傳 progress ID，router、reply 的分派測試也不宜強制套用。先遷移兩檔，若需大量選項或無法減少重複就停止。沿用 test/setupConfig.js 與 test/helpers/configFixture.js 的臨時設定及清理。

## 批次 4　減少重複執行及輸出

- 開發迭代先跑相關檔，用 Node 的 `--test-name-pattern` 縮小除錯範圍。完整檢查已含全部測試，通常不用另跑 npm test。入口與依賴載入仍按規範明確跑 smoke。
- 本機優先只回傳失敗名稱、檔案行號、首個差異與統計，保留原始退出碼。需要時展開單項內容。CI 保留完整診斷，避免用管線掩蓋失敗。
- 批次 4 已將本機分級、摘要命令與完整驗證時機寫入 [AGENTS.md](../../../AGENTS.md#本機分級驗證)。CI 保留完整診斷。
- 每批比較相同環境下的失敗項、執行範圍、輸出行數及耗時。拆分後項數可能增加，維持整體行、函式、分支 80/80/70% 與四個核心檔案行覆蓋率 90%，不新增排除。

# MiYako-DCB 全專案審查與重構路線圖

審查基準為本機 `pre-release` 的 `cc1a70f`（`4.0.0-rc.2`）。**A～E 全專案重構已結案。** 本文件保留原始計畫與各批驗收紀錄，沒有授權部署、資料遷移或功能變更。

**先保護快照、日誌與使用者輸入，再整理背景工作的生命週期，最後按量測結果決定效能改造。** 目前沒有足夠證據支持重寫核心、替換 JSON 儲存、引入新框架或整批移除舊面板。

## 1. 範圍與判讀

- `src/features/index.js` 註冊 24 個 feature。基準版的 `core/`、`src/`、`util/` 合計 93 個受追蹤 JS 檔、13,785 行，另有入口、部署與驗證腳本、37 個測試檔。規模只用來定位，不作拆檔目標。
- 由入口、設定、manifest、Router 追到 command、事件、外部服務、repository 和測試，交叉搜尋日誌、提及、例外、計時器、狀態表、重試和關機路徑。重點路徑有逐段檢查，未逐行證明所有分支正確。
- 審查時的物流試點保留於本機 stash `8b507c89`。C1 從已含 A4 和 B 批次的版本重新抽出介面，舊試點不需再套用。兩份未追蹤 AI Chat 草稿不納入現行功能。
- 前一輪基準和試點均通過 `npm run check`，試點另通過 28 項定向測試及 smoke。本輪只做靜態審查、隔離式故障重現與文件驗證。未連線 Discord、第三方 API、讀取部署設定或正式資料，未做線上負載、依賴漏洞或實機驗收。
- **重現**表示用假依賴觀察到結果。**確認**表示原始碼可直接確認該行為，不代表正式環境已發生事故。**驗證**表示有具體風險，先補測，若現有保障已足夠便結案。**整理**表示可維護性改善。**量測**表示需先取得數據。

## 2. 執行順序

| 順序 | 範圍 | 啟動條件與交付結果 |
| --- | --- | --- |
| 0 | 基準與分支 | 保留試點差異，記錄測試與現有行為。獨立修復不夾帶搬檔 |
| 1 | A1–A5 可靠性、隱私與輸入 | A1 優先。A2–A4 可獨立交付。A5 先確認日誌需求。每項以失敗案例開工 |
| 2 | B1–B5 取消、清理與補償 | B1 接 A1。B2、B3 分別驗證 deadline 和一般互動。完成後再調整背景併發 |
| 3 | C1–C6 模組邊界 | C1 接 A4，C2 接 B1，C3 接 B4，C4 接 B5。每次只搬一個責任並比對輸出 |
| 4 | D1–D4 容量與效能 | 可提早採集基準。只有重現瓶頸才調整，變更後重跑同一批資料 |
| 5 | E1–E4 整合與發布準備 | 測試與文件隨各批更新，最後驗收整合版本。發布另行決定 |

A1–A4 已由使用者確認 Discord 實機驗收通過，修復 `b436e46` 與路線圖 `5e42496` 已合併並推送至 `pre-release`。[修復分支 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50451585241) 與 [整合分支 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50451670196) 均通過。A5 維持原樣。

## 3. A 批次 · 優先修復

### A1　音樂快照前次寫入失敗使後續等待停滯〔已修復〕

- `src/commands/music.js` 的 `snapshotWriter.flush` 遇到進行中寫入時只在成功的 `.then` 繼續處理 dirty。舊版寫入失敗只拒絕該版以前的等待者。新的 immediate 請求沒有另設計時器。
- Node 22.12.0，清除外部設定覆寫，預載 `test/setupConfig.js`，使用 command 的 `_test.snapshotWriter` 與記憶體 fake store。同一 guild 連續兩次 immediate，先讓第一筆懸置，第二筆排入後拒絕第一筆。350 ms 後 write 只呼叫一次，第二筆仍 pending。手動 `flushAll()` 後才發生第二次寫入並完成。未寫正式快照。
- 修復目標為前一筆成功或失敗後都能繼續處理較新版本。保留單一寫入、合併最新值及各 revision 的錯誤歸屬，避免無限重試同一筆。
- 在 `test/musicLifecycle.test.js` 用可控 Promise 覆蓋成功、拒絕、刪除快照、跨 guild、連續三版及 shutdown。無需第三次操作，所有等待者都完成或明確失敗，舊值不能覆蓋新值。

### A2　Minecraft 查詢位址進入日誌〔已修復〕

- `src/commands/minecraft.js` 的 INFO、WARN 直接插入 serverIP。`core/sendLog.js` 依呼叫端傳入的 sensitiveValues 遮罩，`src/commands/ipQuery.js` 已有範例。`util/getServerStatus.js` 的診斷資料另含原始值、正規化位址與 URL，需追蹤實際輸出路徑。
- 優先移除日誌內不必要的位址，必要診斷套用遮罩。保留使用者查詢結果。用假 HTTP、終端與日誌頻道攔截成功、未回應、錯誤三條路徑，檢查主機名、IP、含埠及 URL 編碼形式。驗證錯誤不產生事件 ID，未知錯誤只記一次。參照 `test/logger.test.js`、`test/ipQuerySecurity.test.js`。

### A3　關鍵字回覆缺少提及限制〔已修復〕

- `src/modules/event/keywords.js` 使用 `message.channel.send(response)`，response 取自設定。落點未指定 allowedMentions，`core/runtime.js` 建立 client 時只傳 intents。實際通知取決於內容與權限。
- 比照成員通知預設禁止解析提及。測試一般字串、角色、使用者與全體提及，確認頻道名單、同組並發、反應及冷卻行為不變。保留公告與 Twitch 原有明確白名單。

### A4　物流備註新增與編輯統一上限 100 字〔已修復〕

- 基準版 `src/commands/packageTracking.js` 的新增與編輯欄位允許 200 字，`createNoteModal` 只預填前 100 字。`handleNoteModalSubmit` 以提交值覆寫資料。開啟表單本身不寫入，直接送出可能丟失尾段。試點中預填邏輯已移至 `util/packageTrackingViews.js`。
- 新增與編輯共用 100 字上限，表單與提交端一致。超過上限時提示縮短，不截斷寫入。保留既有 trim、owner 與 active 限制。
- 超過 100 字的既有備註保留原文，表單提示重新輸入，取消或提交空白均不覆寫。只有使用者明確送出符合上限的非空內容才覆寫。
- 於 `test/packageCommandLifecycle.test.js` 驗證新增與編輯的空值、100 字原樣重送、101 字拒絕、Emoji 邊界及舊 200 字備註取消後仍完整。整合試點時同步核對兩個表單。

### A5　訊息日誌的內容範圍〔暫緩，維持原樣〕

`src/modules/logger/message.js` 在相應開關啟用時記錄建立、更新前後及刪除內容。`core/sendLog.js` 先輸出至終端再截短 Discord 版本。先確認哪些事件確實需要原文、存取對象和保留期限。評估僅記摘要或讓原文獨立選用。不得直接取消既有稽核功能。測試關閉開關、缺少作者或內容、長文與敏感樣本。若新增設定，同步 strict schema、範例與 README。

## 4. B 批次 · 背景工作與資料一致性

### 本機開發紀錄

分支 `fix/background-lifecycle` 以 `pre-release` 的 `5e42496` 為基準。以下為本輪實作，後面的審查條目保留原始問題和驗收方向。

| 編號 | 本輪改動與本機驗證 | 實機驗收重點 |
| --- | --- | --- |
| B1 | 凍結時停止進度、重連和閒置計時器。各 guild 快照都結束後彙整錯誤，寫入失敗仍釋放播放器與連線。保留兩次保存，讓最後階段也能保存啟動收尾時建立的播放器 | 播放中關機、重啟還原、直播連線停止 |
| B2 | 新增選用的 `onComplete`，抽選、資料收集和臨時語音只在成功且沒有改期或待執行觸發時釋放兩層登記。假時鐘測試重用同名工作 1,000 次，最後無剩餘計時器。簽到仍使用可重新排程的 handle | 截止前改期、重啟、到期後只執行一次。尚未量測正式環境的記憶體與關機耗時 |
| B3 | 逐則刪除支援中斷等待，批量採用 Discord 回傳集合大小，取消或錯誤顯示已完成筆數。保留 Router 行為 | 在隔離頻道核對私密結果、14 天邊界與取消。已送出的刪除要求無法撤回 |
| B4 | 物流和簽到在同一程序中保留待提交結果，重試本機寫入。抽選與資料收集新增公告或分頁寫入失敗時嘗試撤回。Twitch 以故障測試確認原有編輯工作可補存通知位置 | 測試通知只發一次、舊通知替換時機、公告回收及重啟後定位 |
| B5 | `util/discordResource.js` 將已不存在的頻道或訊息與其他錯誤區分。保留同步失敗的分頁 ID、讓管理員可重試刪除，臨時語音清理失敗後保留追蹤。音樂與簽到面板暫時性錯誤可在日誌追查 | 權限暫時移除再恢復、管理面板分頁、語音移動失敗後重新加入 |

**限制**：本輪未變更持久格式。遠端成功到本機提交之間若程序停止，記憶體中的待提交資料會遺失，仍可能重送或遺留訊息。遠端撤回也失敗時需人工核對。測試使用假 Discord、假平台與暫存儲存層，未對正式資料注入故障。

### B1　關機與音樂清理〔確認＋驗證〕

- **規範已校正**：AGENTS.md 現與 `core/runtime.js`、`util/musicPlayer.js` 及 `test/runtime.test.js` 一致，先凍結並保存，再中止 HTTP，避免取消程序引發 Idle 換曲。
- 保留實際順序：Router 停收 → musicPrepare → HTTP abort → scheduler → process → 等待啟動中 feature → 反序停止 → musicPlayers → Router detach → destroy。後段 shutdownAllPlayers 再次呼叫 prepare。先追蹤兩次快照的版本與用途，再判斷是否可合併。
- `cleanupState` 直接呼叫 persistSnapshot 清空快照，該處未接收拒絕。測試儲存失敗能否阻斷後續 player、timer、連線清理。驗收包含失敗仍釋放資源、無未處理拒絕、重複關機、啟動回滾和 20 秒總期限。

### B2　已完成 deadline 的登記回收〔確認＋量測〕

`src/modules/event/raffle.js` 與 `src/modules/event/data_collection.js` 將 handle 存入 Map，stop 才整批清空。`core/scheduler.js` 的成功 deadline 解除 armed，jobs 登記仍保留至 stop。這與持續觸發計時器是不同問題。

先以 fake clock 執行大量一次性任務，觀察完成後的登記數和 shutdown 耗時。若要回收，需在真正終態且沒有 reschedule 時才釋放兩層引用。不可在 run 內等待自身 stop。以 `test/scheduler.test.js`、`test/deadlineFeatures.test.js` 覆蓋執行中改期、退避、取消、stuck、重啟不重抽、管理面板待同步和重複停止。

### B3　長時間互動與取消〔確認＋驗證〕

`core/router.js` 的 close 停止接收新互動。`src/commands/admin/messageDelete.js` 逐則刪除間隔一秒，未檢查 signal，批次成功數採請求筆數。`src/commands/globalAnnouncement.js` 的 worker 已在每個目標前檢查取消。

先用 fake Discord 在第二次刪除前關機，確認是否仍發出新刪除。釐清批次結果、部分成功與中途失敗的回覆。先做命令端取消及可中斷等待，需要時再評估 Router 追蹤進行中的互動。避免先等待依賴 root abort 的工作而造成關機互等。測試 14 天邊界、部分失敗、私密回覆與權限。

### B4　遠端成功、本機紀錄失敗〔驗證〕

| 流程與位置 | 故障注入 | 驗收與界線 |
| --- | --- | --- |
| 物流 `src/modules/event/package_tracking.js` | send 成功，markOutboxDelivered 失敗或 signature 已更新，再重啟 | 分開驗證送出失敗和提交失敗。保留原 locator 到成功提交，過時通知走補償。記錄無法判定是否送達的時間窗 |
| Twitch `src/modules/event/twitch_stream.js` | notifyTargets 已把 message 加入陣列，saveNotification 才失敗 | 同時測部分頻道失敗、下一輪補缺、編輯重存與重啟。已發送但未保存的目標不能直接當成未發送。保留 OAuth 更新與角色白名單 |
| 簽到 `src/modules/event/game_check_in.js`、`util/gameCheckInRepository.js` | 平台成功後持久化失敗、通知失敗、換憑證或跨日 | 區分平台操作、結果提交及通知重試。舊 revision 不覆寫新憑證，重送通知不重做簽到 |
| 資料收集、抽選的 command 與 deadline | 公告送出後寫入失敗、重建時回滾失敗、同步面板暫時不可用 | 缺失與暫時錯誤分開。保留既有 winners、截止時間、白名單與補償順序，不將 Discord I/O 放進 JSON mutex |

每個功能先驗證既有補償，再決定是否要改狀態模型。不承諾跨 Discord 與 JSON 的原子提交。若需更動持久格式，另列相容與人工復原方案。

### B5　錯誤分類與重試責任〔整理＋驗證〕

- 對照 `src/modules/event/raffle.js` 的 fetchMessage，盤點 `src/commands/gameCheckIn.js`、`src/commands/music.js`、`src/commands/admin/dataCollection.js` 中把 fetch 失敗轉成 null 或忽略 edit 失敗的位置。區分確定不存在、權限、暫時故障與取消。裝飾性更新可降級，必要同步需留下可重試狀態。
- `src/modules/event/temporary_voice.js` 建立失敗後的清理也需測部分失敗。保留 generation、重新加入取消刪除、鎖與 stop 等待。禁止以通用 catch 將暫時故障判成已刪除。
- 用 `test/featureConcurrency.test.js`、`test/twitchPhase3.test.js`、`test/gameCheckInFeature.test.js`、`test/scheduledJobs.test.js` 和各功能測試確認重試只有一個負責者，背景錯誤可追查，互動未知錯誤只經 errorReply 記錄。

## 5. C 批次 · 拆分與共用能力

### C1 本機開發紀錄

使用者已確認 B 批次實機必測通過，B4 持續觀察。程式 `0fa2704` 和文件 `61dce96` 經 [修復分支 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50452789526) 通過後合併至 `pre-release`，[整合分支 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50452893619) 亦通過。

`refactor/package-tracking-views` 從 `61dce96` 接續開發。物流表單、選單與按鈕移至 `util/packageTrackingViews.js`，指令和背景通知共用的卡片移至 `util/packageTrackingCards.js`。`util/getPackageTracking.js` 保留原有介面，貨態顯示與簽章共用同一個排序函式。指令仍負責回覆、owner 驗證、session、匯入提交與失敗補償。沒有更動 reservation、outbox、路由或資料格式。

本機定向測試 33 項、完整檢查與 smoke 通過。25、26、50、51 個物流商候選及越界選擇已用假 API 驗證。C 批次必測已由使用者驗收通過。以下保留測試步驟，條件式項目未逐項確認。

- 開啟 `/物流追蹤`，確認追蹤中與封存選單可用，重新整理只更新選取的包裹。
- 從既有包裹面板按「新增包裹」，確認另開私密流程且原面板不變。遇到多物流商或補填需求時，確認選擇與表單正確。
- 新增與編輯的備註上限均為 100 字，取消編輯不改原文。若已有超長舊備註，確認表單提示重新輸入。
- 查看封存刪除選單及確認表單後取消，不刪測試資料。若仍有舊版面板，確認原地更新時保留舊格式。

### C2–C6 開發紀錄與統一驗收

C1–C6 以 `61dce96` 為基準，逐批合入 `refactor/module-architecture`。使用者確認 `b1936b7` 必測通過，已於 `1e9cf96` 合入 `pre-release`。測試帳號及頻道請與正式環境分開，回報時省略憑證、單號及個資。

| 批次 | 已完成的邊界 | 實機步驟與預期結果 |
| --- | --- | --- |
| C2 | `util/musicSnapshotWriter.js` 管理快照寫入，`util/musicViews.js` 建立面板、序列、進度和表單。播放 generation、直播重試及快取保留原邏輯 | 點播兩首歌、插播、暫停及移除待播歌曲。操作後只更新目前面板。正常關機再啟動，確認序列和進度恢復。另測直播暫停及繼續，應重新接上直播 |
| C3 | 簽到指引、憑證表單、遊戲設定和成功回覆集中至 `util/gameCheckInViews.js`。保留平台 adapter、密文及交易流程 | 開啟 HoYoLAB 與 SKPORT 表單後取消，原設定不變。切換單一遊戲並重開，設定應保留，另一人看不到私密回覆 |
| C4 | `util/discordPanel.js` 共用訊息旗標判斷，字數、停用按鈕及私密性仍由各功能決定 | 用測試抽選與資料收集面板參加或提交，結束後按鈕停用。比對可用的新舊面板，舊 Embed 不升級、V2 保留版面、不增加提及 |
| C5 | HTTP 由 context 傳給查詢、物流、Twitch 和音樂，程序經 process manager，關機釋放 guild 狀態。獨立測試仍可注入預設 fake | 查詢測試 IP、Minecraft 伺服器、重新整理物流並點播。正常關機後重啟再做一次，應無舊取消錯誤、殘留程序或凍結的播放器。Twitch 通知延續 B4 觀察 |
| C6 | 四種 logger、成員通知與臨時語音明確清理 listener。factory 僅補清同步註冊，跨 await 由 initializer 管理。路由與權限不變 | 用測試成員加入、離開及進出臨時語音，重啟後再測。每個已啟用事件只處理一次。一般成員可用公開按鈕，不能操作管理或服務提供者功能 |

- [x] C1–C6 必測通過。舊面板等條件式項目未逐項確認。

### 各項拆分範圍

| 編號 | 目前責任與建議邊界 | 驗收 |
| --- | --- | --- |
| C1 物流試點 | 命令保留 interaction、ack、owner 驗證與 session。先驗收 9 個 view 函式。再檢視 `util/getPackageTracking.js` 的 API、payload、record 建構及命令內 importAndStorePackage | 比對 V2 與既有訊息、detached、候選 25/26/50、分頁、額外欄位和重放。reservation 與 outbox 不跟搬檔一起改 |
| C2 音樂 | `src/commands/music.js` 先隔離 snapshotWriter，再拆面板與操作。其後才檢視 `util/musicPlayer.js` 的播放、直播恢復及 timer，與 `util/ytDlpManager.js` 的更新、抽取、快取 | 分別驗證舊面板、同 guild 操作、跨 guild 隔離、generation、直播不持久化敏感 URL、快取引用與重啟恢復 |
| C3 遊戲簽到 | `src/commands/gameCheckIn.js` 的 guide、modal、設定選單可移至既有 `util/gameCheckInViews.js`。再按平台檢視 `util/gameCheckInAdapters.js`，保留共用 catalog、codec 與 repository 交易邊界 | 逐平台 fake 回應、憑證無效、換綁、取消、批次與私密性。維持舊資料可讀，不改密文格式 |
| C4 面板共用 | 比對 `util/dataCollectionViews.js`、`util/raffleViews.js`、簽到及物流的旗標、字數與停用元件。只抽取相同規則，先用兩個呼叫端證明需求 | 保留標題層級、舊訊息編輯、私密旗標、allowedMentions 與 customId。不得順便升級正式面板 |
| C5 依賴生命週期 | `core/runtime.js` 設置預設 HTTP，`src/modules/event/music_dependencies.js` 設置程序管理器，ytDlpManager 仍有直接 spawn 後備路徑。先列呼叫者，辨別正式與測試用途，再逐步注入 | 同程序依序建兩個 fake runtime，確認舊 signal、HTTP、程序與播放器狀態不串用。確認 timeout、輸出上限、程序樹停止後才考慮移除後備 |
| C6 路由與 listener | `src/features/factory.js` 集中管理 PREFIX_ROUTES、EXACT_VARIANTS，且以 listener 差集補清理。為新舊 ID 加入對照測試，逐步讓 initializer 明確回傳 cleanup | `test/manifest.test.js`、`test/router.test.js`、`test/eventLifecycle.test.js` 驗證 public/admin/provider、空 payload、衝突、停用後零殘留、部分啟動失敗與外部 listener 保留 |

## 6. D 批次 · 量測後才優化

以下是建議實驗，尚無正式環境耗時或記憶體基準。在相同 Node 版本以固定假資料重複執行，記錄筆數、冷暖啟動、中位數、p95、峰值並發、記憶體和取消時間。若差異落在測量波動內，保留較簡單的實作。

| 編號 | 觀察 | 實驗與決策 |
| --- | --- | --- |
| D1 owner 掃描 | `util/packageTrackingRepository.js` 全域 listPackages 一次 Promise.all 讀取所有 owner，listDueOutbox 則逐一讀取。簽到多個流程逐一讀取使用者 | 以 10、100、1,000 個暫存 owner 比較讀取數、同時開檔、輪詢耗時與取消延遲。先試有限並發，再考慮合併同輪讀取。保留 owner 隔離、壞檔封鎖與最新狀態複查 |
| D2 檔案與事件迴圈 | `util/getServerStatus.js` 同步建立圖示檔，Minecraft 命令同步檢查與刪除。yt-dlp 亦有同步 metadata 存取 | 假圖示並行查詢，量測事件迴圈延遲、失敗後暫存殘留與附件大小。評估有大小上限的 Buffer 或非同步 I/O，保留預設圖示與清理 |
| D3 長期狀態 | 關鍵字 cooldown 非零時過期鍵留至停止，音樂 writer 保留每個 guild 的 entry。IP 查詢已有清理模式 | fake clock 模擬大量短期頻道和 guild。觀察閒置後鍵數、等待者、timer。只回收無進行中工作的項目，不用新永久輪詢器 |
| D4 背景更新 | 音樂進度以 setInterval 觸發，面板已有 editSingleFlight。Twitch 以 allSettled 更新直播，簽到已有分批 | 模擬慢 Discord、限流、取消及多 guild。記錄實際 edit 次數、重疊數、落後時間與 shutdown。確認瓶頸後才合併更新或調整併發，保留最後狀態與既有退避 |

### D 批次量測紀錄

基準為 `1e9cf96`，WSL、Node 22.12.0。以下為暫存資料或 fake 的本機觀測，時間會受快取和排程影響，不當作 CI 速度門檻。

| D1 工作 | 10 筆（ms） | 100 筆（ms） | 1,000 筆（ms） |
| --- | --- | --- | --- |
| 物流全域查詢 | 2 → 2 | 39 → 10 | 251 → 96 |
| 物流待通知 | 3 → 1 | 20 → 10 | 174 → 93 |
| 簽到待通知 | 2 → 2 | 19 → 10 | 174 → 94 |

- D1 每個 owner 一份空 packages/outbox JSON，每輪各讀一次。量測的是未完成的 repository.read 數，並非 OS 檔案描述符。全域查詢尖峰由 N、待通知由 1 改為每輪最多 8。簽到待執行平台沿用同一掃描器。取消時測得首批 8 筆結束即停止。未合併不同輪的讀取，以保留狀態複查。
- D2 並行 200 次假查詢，每張 16 KiB，三輪 setImmediate 等待中位數由 8.56 降至 2.07 ms。圖示改用 Buffer，無暫存檔，解碼上限 256 KiB，超限用預設圖。200 次 yt-dlp 更新紀錄讀取約 0.48 ms，未改動。
- D3 模擬 10,000 個頻道與 guild，冷卻 1 秒，完成寫入並推進 2 秒後，兩種閒置鍵分別由 10,000 降至 0。冷卻只保留一個到期計時器，pending 仍獨立保護。
- D4 10 位主播各 10 則通知，每次 fake edit 等待 10 ms。100 次編輯的並發峰值由 100 降至 8，整輪由 17 增至 138 ms。換取較低瞬間負載，慢速環境需觀察是否超過排程期限。另測單次 429、取消及離線收尾。音樂同一面板突發 100 次更新只實際編輯 2 次，峰值 1，保留原邏輯。簽到既有分批與等待策略不變。

### D 批次統一實機驗收

使用者已確認 `perf/runtime-optimization` 的 `46e3931` 實機必測通過。[驗收版 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50455916905) 通過。多帳號隔離等條件式項目未逐項確認。

- [x] D1 物流查詢、備註保存、封存與恢復、簽到設定讀取。
- [x] D2 Minecraft 自訂及預設圖示、連續查詢與暫存檔檢查。
- [x] D3 關鍵字觸發與冷卻、音樂快照反覆寫入、清空後重新點播及重啟恢復。
- [x] D4 音樂面板更新、多功能並行、正常關機及重新啟動。

持續觀察

- [ ] B4 物流、遊戲簽到及 Twitch 通知是否漏送或重複。
- [ ] D4 Twitch 多頻道長時間更新、停止追蹤及直播結束。確認舊更新不覆蓋最後狀態，無新增提及或持續逾時。

## 7. E 批次 · 整合與驗收

### E1　功能覆蓋清單

| feature（共 24） | 主要驗收點 |
| --- | --- |
| about、hitokoto、ipQuery、minecraft、ping、unixTimestamp | 選填資訊、外部字串長度、IP 限流與遮罩、圖示 fallback、回覆延遲、時間邊界。沒有證據要求統一改寫簡單指令 |
| announcement、globalAnnouncement、messageDelete、userInfo | 管理員與 provider 不互通，確認 token、逾時、取消、部分送達、權限與私密回覆 |
| music、packageTracking、gameCheckIn | A1、A4、B1、B4、C1–C3，含舊面板與重啟 |
| dataCollection、raffle、temporaryVoice、twitchStream | B2、B4、B5，含重複事件、補償與重啟 |
| keywords、memberLifecycle、presence | 冷卻、提及、缺少系統頻道、啟停後排程與 listener 數量 |
| memberLogger、messageLogger、roleLogger、voiceLogger | 開關、缺失欄位、隱私、遮罩、停止後不重複記錄 |

### E2　核心與交付工具

- `index.js`、runtime、scheduler、`core/processManager.js` 維持單程序與可取消工作。HTTP 保留 GET-only retry、Retry-After、timeout 及 abort，不能讓非冪等寫入自動重送。
- `core/config.js`、`core/storeRegistry.js`、`core/jsonRepository.js` 保留 strict YAML、設定檔 0600、資料目錄 0700、檔案 0600、同步 updater、atomic write、blocked marker 及 quarantine。用暫存 fixture 測試損壞、並發、rollback，不讀或遷移 legacy assets。
- `core/commandCatalog.js`、`core/commandPolicy.js`、`scripts/commandDeployment.js` 以 fake REST 比對 enabled catalog、admin 聚合與 global/guild scope。禁止以實際 deploy 或 undeploy 驗證。
- `.github/workflows/ci.yml` 使用鎖定安裝與完整檢查。`scripts/verifyCoverage.js` 目前只探索 test 直屬的 .test.js。若未來測試分目錄，先同步更新發現方式與 npm test，確認未漏跑。`test/requireAll.test.js` 已在完整測試集合中，入口或載入變更仍依專案規範獨立執行 smoke。
- 保留現有 npm peer 與 override 策略。依賴更新另開任務，核對 lockfile，執行 `npm ci`、`npm ls --depth=0` 和可連線時的 `npm audit`，不自動套用大版本更新。

### E3　分批驗收與回退

1. 開工先確認分支、基準和未交付差異。獨立修復由 main 建立，依賴已整合 V2 或新測試工具時由 pre-release 建立。試點留原分支。每批記錄對應編號、重現條件、修改範圍、測試結果和待驗收項。
2. Node 22.12.0，清除外部 MIYAKO_CONFIG_DIR 覆寫，保留 fixture preload。單功能執行受影響完整測試檔和修改檔 ESLint。跨功能、核心、高風險及整合前執行 `npm run check`。全部 production 的 line/function/branch 至少 80/80/70%，config、Router、Reply、JSON repository 各自 line 至少 90%。所有批次檢查差異與新檔空白。
3. 經授權的測試 Bot 才做客戶端驗收。逐項核對舊面板、新面板、按鈕權限、逾時、私密結果和實際通知。未實測項目保持待驗收。
4. 若出現資料遺失、重複通知、權限擴張、殘留工作或驗證退化，停止整合該批，保留可重現案例。以獨立提交為回退單位，不覆寫使用者工作樹，不自動還原 runtime 資料。涉及持久格式時須先設計向後相容與復原演練。

### E4　既有追蹤文件與範圍

- [BUGS.md](../../BUGS.md) 的 BUG-001 是 Minecraft Hero 圖問題，根因待確認，與 A2 及 D2 分開驗收。
- [FEATURES.md](../../FEATURES.md) 的 FEAT-001 私密預覽、FEAT-002 新物流面板可見性屬功能變更。後續可沿用重構成果，不能在搬移函式時改變發布或隱私語意。
- [Discord Components V2](../../DISCORD-COMPONENTS-V2.md) 保留遷移與客戶端驗收紀錄。移除舊格式前先盤點仍需編輯的歷史訊息及回退方式。
- [測試簡化](TEST-SIMPLIFICATION.md) 作為測試粒度參考。保留資料、權限、生命週期及必要呈現斷言，避免以整段文案快照取代行為測試。

### E 批次驗證紀錄

基準為 `pre-release` 的 `968de10`。本輪僅補測與校正文件，沒有修改 production、指令結構、依賴或持久格式。各階段可按提交獨立回退，不需還原執行資料。

| 項目 | 已驗證範圍 | 結果 |
| --- | --- | --- |
| [E1](https://github.com/miguotw/MiYako-DCB/actions/runs/50478260392) | 核對上表 24 個 manifest、17 個指令及所有註冊的互動權限。涵蓋管理功能開放給成員的抽選與資料收集操作 | `2312c55`，manifest 與 Router 21 項通過 |
| [E2](https://github.com/miguotw/MiYako-DCB/actions/runs/50478391360) | 暫存 repository 模擬 rename 遇到 ENOSPC，確認原值、同鍵下一次更新及暫存清理。37 個測試檔均在 test 直屬目錄 | `f9288db`，JSON repository 5 項通過 |
| [E3](https://github.com/miguotw/MiYako-DCB/actions/runs/50478518633) | 實際 scheduler 與 HTTP client 配合 fake transport。慢請求期間另一工作完成，關機取消在途請求及合併中的下一輪 | `f674937`，runtime 12 項通過 |
| E4 | 核對 README、AGENTS、既有問題、需求與 V2 驗收紀錄。校正靜態圖片和圖示暫存說明 | Node 22.12.0 完整檢查、五個 coverage 門檻與 smoke 通過 |

**交付風險**

- [BUG-002](../../BUGS.md#bug-002) 記錄兩種日誌缺欄位錯誤。使用假事件重現，正式環境觸發頻率未知。另案處理，不改 A5 的日誌內容政策。
- npm 10.9.0 的 `npm ls --depth=0` 通過。預設 `npm audit` 回報 10 項（1 critical、7 high、2 moderate），critical 為 ESLint 相依的 `cross-spawn`。只指定 `--omit=dev` 時回報 16 項，包含 lockfile 中的 `tar`，本機 `npm ls tar --all` 未列出它。保留現行 peer 排除策略的 `npm audit --omit=peer --omit=dev` 回報 8 項（6 high、2 moderate）。以上範圍重疊，不相加。發布前另案確認影響與更新方案，未執行自動修復。

### E 統一實機驗收紀錄

使用者確認 `test/integration-validation` 的 `7a689cb` 必測項目通過。[驗收版 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50478689283) 通過。

- [x] 啟動、活動狀態、一般查詢及錯誤輸入提示。
- [x] 管理權限、公告、用戶資料、訊息刪除、抽選及資料收集。
- [x] 音樂控制與序列、物流資料、遊戲簽到偏好、關鍵字、事件日誌與臨時語音。
- [x] 跨功能並行、失敗隔離、正常關機、快照與設定恢復、重啟後事件回歸。

條件式項目未逐項確認，包括全域消息預覽取消、跨帳號隔離、舊面板、截止排程重啟、直播及其他音樂來源。未將這些情境列為已通過。

## 8. 全專案重構結案

A～E 本輪範圍已完成，涵蓋可靠性修復、背景工作生命週期、模組拆分、容量與效能優化及整合驗收。結案不包含正式發布。後續保留以下事項。

| 項目 | 狀態與追蹤重點 |
| --- | --- |
| A5 | 暫緩，維持既有訊息日誌內容政策 |
| B4 | 持續觀察物流、遊戲簽到及 Twitch 通知是否漏送或重複 |
| D4 | 持續觀察 Twitch 多頻道長時間更新、停止追蹤與離線後的最終狀態、提及及逾時 |
| BUG-001、BUG-002 | Minecraft Hero 圖與事件日誌缺欄位問題依 [BUGS.md](../../BUGS.md) 獨立追蹤 |
| npm 依賴 | 稽核風險未解除，發布前另案評估及處理 |
| FEAT-001、FEAT-002 | 保留於 [FEATURES.md](../../FEATURES.md)，另案開發 |

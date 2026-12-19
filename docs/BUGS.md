# BUG 紀錄

## BUG-001｜Minecraft 玩家外觀的 Hero 全身圖載入失敗

- 狀態：待確認
- 發現日期：2026-12-12
- 影響功能與版本：`/麥塊 玩家外觀資訊` 的 Hero 全身圖，在 `refactor/discord-components-v2` 分支的批次 1.1 測試版發現。舊版 Embed 的實際受影響情況待確認。
- 重現步驟：用測試 Bot 執行 `/麥塊 玩家外觀資訊`，將玩家名稱填為 `MiGuo`，分別在 Discord 桌面版及手機版查看回覆。
- 預期結果：圖庫載入並顯示玩家的 Hero 全身圖。
- 實際結果：桌面版顯示「載入圖片失敗」，手機版顯示失敗佔位圖及替代文字。兩端的 Minotar 頭像皆有顯示。
- 修正與驗證紀錄：已比對遷移前基準 `b358cfd` 的 Embed 與批次 1.1 的實作，兩者皆使用同一個 StarLight Skins 端點 `https://starlightskins.lunareclipse.studio/render/default/{playerName}/full`。初步判斷疑似為 API 或圖片來源問題。待以相同玩家名稱比較舊版 Embed、V2 圖庫與端點回應，以確認原因。尚未修正，待補 Discord 客戶端驗證。

## BUG-002｜事件資料缺欄位時日誌處理失敗

- 狀態：已結案。自動化測試與 Discord 實機驗收均通過。基準 `968de10` 與 `main` 的 `b358cfd` 均有相同欄位存取方式。
- 重現：啟用 fixture 的 voice 和 message.delete 日誌，將兩個 initializer 掛到假 EventEmitter。直接呼叫 voiceStateUpdate listener，傳入舊頻道物件與 member 為 null 的新狀態。另以 author 為 null 的訊息呼叫 messageDelete listener 並等待結果。
- 結果：`src/modules/logger/voice.js` 讀取 user 時同步拋出 TypeError，`src/modules/logger/message.js` 讀取 bot 時回傳 rejected Promise。未確認真實 Discord 事件是否會提供這兩種輸入。
- 預期：資料不足時安全略過該筆日誌，後續正常事件仍能記錄。補測時一併檢查訊息編輯及成員缺失情境，維持 A5 現有範圍。

### 修復方案

已在 `fix/logger-missing-event-data` 完成修復。

| 事件 | 處理方式 |
| --- | --- |
| `voiceStateUpdate` | 先取 `newState.member?.user`，缺失時再取同一成員的 `oldState.member?.user`。兩者皆不可用就略過。保留加入、離開、切換頻道的原判斷，單側頻道為空是正常情況。 |
| `messageCreate`、`messageDelete` | 先確認作者存在，再判斷是否為 Bot。作者缺失或為 Bot 時略過，避免把未知作者當成一般使用者。 |
| `messageUpdate` | 檢查同一訊息的新舊作者資料。有可靠作者且非 Bot 才比較內容，無法確認時略過。維持內容未變時不記錄。 |

假事件另重現成員日誌誤記 ERROR 與身分組日誌缺少快取時拒絕 Promise。已在成員名稱、伺服器名稱或身分組比較所需資料不足時略過對應日誌。不要為補欄位發送額外 API 請求、輸出整個事件或用空白 catch 隱藏其他錯誤。正常日誌沿用 `sendLog` 的遮罩與提及設定。

### 驗收條件

- [x] 在 `test/eventLifecycle.test.js` 加入上述缺欄位案例。同步 listener 不拋錯，非同步 listener 必須等待完成且不拒絕。
- [x] 語音新狀態缺少成員、舊狀態可用時仍正確記錄離開事件。兩側均缺失時不產生誤報。
- [x] 略過異常事件後再送正常事件，確認只記錄一次。Bot 訊息及內容未變的編輯仍略過，停止功能後不再記錄。
- [x] 執行修改檔案的 ESLint、完整 `test/eventLifecycle.test.js` 與 `test/logger.test.js`。
- [x] `npm run check` 通過，整體與四項核心覆蓋率均達門檻。
- [x] 使用者確認 Discord 測試伺服器實機驗收通過，涵蓋語音進出及訊息建立、編輯、刪除。

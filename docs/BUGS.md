# BUG 紀錄

## BUG-001｜Minecraft 玩家外觀的 Hero 全身圖載入失敗

- 狀態：已結案。`fix/minecraft-hero-image` 已通過自動化測試與 Discord 實機驗收。
- 發現日期：2026-12-12
- 影響功能與版本：`/麥塊 玩家外觀資訊` 的 Hero 全身圖，在 `refactor/discord-components-v2` 分支的批次 1.1 測試版發現。舊版 Embed 的實際受影響情況待確認。
- 重現步驟：用測試 Bot 執行 `/麥塊 玩家外觀資訊`，將玩家名稱填為 `MiGuo`，分別在 Discord 桌面版及手機版查看回覆。
- 預期結果：圖庫載入並顯示玩家的 Hero 全身圖。
- 實際結果：桌面版顯示「載入圖片失敗」，手機版顯示失敗佔位圖及替代文字。兩端的 Minotar 頭像皆有顯示。
- 調查：`b358cfd` 的 Embed 與 `7a9c298` 的 V2 圖庫均直接引用同一個 StarLight Skins 網址。2026-12-19 直接查詢 `/render/default/MiGuo/full` 得到 HTTP 404 與 HTML「Cannot GET」。舊 Embed 尚未實測，無法回溯最初故障時的回應。
- [官方渲染文件](https://docs.lunareclipse.studio/assets/markdown/starlight-skinapi/render_types.md)仍列出相同路徑。[default 設定](https://starlightskins.lunareclipse.studio/info/render/default/properties)可讀取且支援 full，但官方範例 SSF.Aster、MiGuo 改用 walking 或指定相機尺寸也都回傳 404。尚無法確認永久停用或已遷移。
- 初版實機截圖：MiGuo 的全身圖由 MCHeads 備援成功顯示，Minotar 頭像與全身圖外觀不一致。
- 修正：頭像、全身圖及外觀下載統一使用 [MCHeads](https://mc-heads.net/)，不再請求 StarLight Skins 或 Minotar。Bot 透過共用 HTTP 取得全身圖，限制 4 秒及 2 MiB，不跟隨重新導向。檢查 PNG 檔頭與結尾後以記憶體附件提供給 V2 圖庫。取圖失敗時顯示提示並保留頭像及下載按鈕。
- 本機驗證：ESLint、`git diff --check` 與完整 `test/commandLifecycle.test.js` 通過（20/20）。假 HTTP 涵蓋成功、404、非圖片、過大回應、輸入驗證、取消及 Discord 回覆失敗。
- 完整驗證：`npm run check` 通過，整體與四項核心覆蓋率均達門檻。
- 實機驗收：使用者確認通過。以 MiGuo 在 Discord 桌面版及手機版驗證頭像與全身圖一致、底欄僅顯示 MCHeads，並確認下載的外觀檔正確。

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

## BUG-003｜直播結束測試提前清除音樂面板暫存目錄

- 狀態：`fix/music-lifecycle-race` 已修正測試清理順序，本機驗證通過，待遠端 CI。
- 發現日期：2026-12-19
- 影響範圍：`pre-release` 的 `9b1ca95`，[首次 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50484050033/attempts/1) 在 `test/musicLifecycle.test.js` 的 YouTube 直播暫停與續播案例結束後出現未處理的 Promise 拒絕。面板暫存檔執行 chmod 時回報 ENOENT。
- 原因：`finishLiveCurrent()` 清空 `state.current` 後才通知頻道並等待 `playNext()` 更新空序列面板。原測試只等曲目清空，後續的快照 flush 不涵蓋面板寫入。若先清理播放器及測試目錄，尚未完成的面板寫入就會失敗。
- 重現：在隔離目錄將最後一次 `replacePanel()` 延遲 80 毫秒。曲目清空時仍有一筆直播中斷處理，測試結束後開啟面板暫存檔重現 ENOENT。
- 修正：用可手動放行的 Promise 暫停最後一次面板更新，確認曲目清空時仍有工作進行。放行後等 `liveHandlingKeys` 清空，核對新面板與持久化的訊息 ID，再清理播放器、快照與目錄。未變更正式播放器或儲存邏輯。
- 另行觀察：[第二次 CI](https://github.com/miguotw/MiYako-DCB/actions/runs/50484050033/job/155772435596) 是 Node 測試執行器反序列化失敗，未確認與 ENOENT 同源。測試沿用既有 `muteConsole()` 減少輸出，未重現此錯誤，仍須觀察遠端結果。
- 本機驗證：Node.js 22.12.0 隔離安裝，ESLint、完整音樂測試檔連跑 10 次（每次 10/10）、`npm run check` 及 `git diff --check` 均通過。

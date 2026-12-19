# BUG 紀錄

## BUG-001｜Minecraft 玩家外觀的 Hero 全身圖載入失敗

- 狀態：待確認
- 發現日期：2026-12-12
- 影響功能與版本：`/麥塊 玩家外觀資訊` 的 Hero 全身圖，在 `refactor/discord-components-v2` 分支的批次 1.1 測試版發現。舊版 Embed 的實際受影響情況待確認。
- 重現步驟：用測試 Bot 執行 `/麥塊 玩家外觀資訊`，將玩家名稱填為 `MiGuo`，分別在 Discord 桌面版及手機版查看回覆。
- 預期結果：圖庫載入並顯示玩家的 Hero 全身圖。
- 實際結果：桌面版顯示「載入圖片失敗」，手機版顯示失敗佔位圖及替代文字。兩端的 Minotar 頭像皆有顯示。
- 修正與驗證紀錄：已比對遷移前基準 `b358cfd` 的 Embed 與批次 1.1 的實作，兩者皆使用同一個 StarLight Skins 端點 `https://starlightskins.lunareclipse.studio/render/default/{playerName}/full`。初步判斷疑似為 API 或圖片來源問題。待以相同玩家名稱比較舊版 Embed、V2 圖庫與端點回應，以確認原因。尚未修正，待補 Discord 客戶端驗證。

# MiYako-DCB

MiYako-DCB 是以 discord.js 建立的繁體中文 Discord Bot。現行版本將設定驗證、互動路由、排程、程序生命週期與 JSON 持久層拆成可獨立測試的元件，並以單一 Node.js 程序執行。

## 功能概覽

公開 Slash Commands：

- `/關於みやこ`、`/一言`、`/網際協定位址資訊`、`/麥塊`、`/延遲`、`/時間戳`
- `/音樂`：YouTube／Bilibili 點播、YouTube 公開直播、插播、暫停、跳過、召喚、序列管理及重啟快照恢復
- `/物流追蹤`：新增、查詢、更新、封存、喚醒，以及以分頁選單確認刪除封存包裹
- `/遊戲簽到`：管理 HoYoLAB／SKPORT 憑證、每日自動簽到與私人通知

管理功能集中在設定的管理指令名稱下，包含公告、訊息刪除、用戶資料、資料收集、抽選、臨時語音與 Twitch 通知。移除臨時語音入口時會以私密 Embed 下拉選單列出已設定頻道。另有關鍵字回應、成員生命週期、活動狀態與四種 Discord 事件 logger。

管理員執行「發送公告」、「抽選系統」或「資料收集」時，先收到僅自己可見的預覽。請核對內容、頻道與通知對象，在 10 分鐘內按「確認發布」。取消、逾時或 Bot 重啟後須重新執行指令。抽選及資料收集會在確認時重新檢查截止時間，已截止就不發布。長文或過長的通知名單會以私密附件供核對。

服務提供者可使用獨立的 `/發送全域消息`，預覽並確認後將 Bot 最新消息發到各 Guild 的系統訊息頻道；系統頻道不可用時，只會選擇非 NSFW 且具備檢視、發送及嵌入權限的一般文字頻道。此指令由 Router 依 `about.provider` 集中驗證，不要求服務提供者同時具有 Guild 管理員權限。

## 下載與更新

正式版發布後，請從 GitHub Releases 下載同一版本的 `MiYako-DCB-vX.Y.Z.zip` 與同名 `.zip.sha256`，核對 SHA256 後解壓至空目錄。部署包的根目錄直接包含 `index.js`。首次安裝請依下方說明建立設定，部署包安裝依賴時使用 `npm ci --omit=dev --omit=peer`。

請保留兩個 `--omit` 參數。單獨指定 `--omit=dev` 會覆蓋專案的 `omit=peer` 設定，可能裝入原生 Opus 安裝工具。正式環境使用 `opusscript`，詳見[依賴稽核](docs/DEPENDENCY-SECURITY.md#正式部署包複查)。

更新前先閱讀目標版本的說明（例如 [v4.1.0](docs/releases/v4.1.0.md)），停機並備份 `config/`（或外部設定目錄）及 `runtime/data/`。保留原設定與執行資料，依[更新與回退步驟](docs/RELEASE.md#更新與回退)切換版本。

## 執行環境與安裝

- Linux/POSIX
- Node.js `22.12.0`；版本固定於 `.nvmrc`
- 單一 Node.js 程序；不支援 PM2 cluster、多程序或多主機共同寫入
- Discord Application 的 Bot Token、Application ID 與所需 Gateway Intents

安裝時使用 lockfile 重現相同依賴：

```bash
nvm use
npm ci
```

`ffmpeg-static` 會透過 dependency install script 下載目前平台適用的 FFmpeg；`package.json` 只批准 lockfile 鎖定的 `ffmpeg-static@5.3.0` 執行該腳本，以相容預設封鎖 dependency install scripts 的 npm 版本。若主機曾在未批准腳本時安裝依賴，套件目錄會存在但缺少執行檔，部署新版後需在主機執行一次 `npm rebuild ffmpeg-static`（或重新執行乾淨的 `npm ci`）。不要使用 `--ignore-scripts`，它會覆蓋 allowlist 並再次略過 binary 下載。

yt-dlp 不由 npm 管理；音樂功能首次需要時會下載 Linux binary 至 `runtime/bin/yt-dlp`，之後依設定週期檢查更新。`music.ytDlpPath` 已移除，若設定檔仍含此舊鍵，strict schema 會拒絕啟動。

## 設定檔

首次安裝時從範例建立四份設定：

```bash
cp -R config_example config
chmod 700 config
chmod 600 config/config.yml config/configCommands.yml config/configModules.yml config/secrets.yml
```

填入部署環境的 Token、Discord ID、頻道與功能設定後再啟動。四份 YAML 都採 strict schema；未知鍵、舊式大小寫鍵、錯誤 Snowflake、URL、色碼、Discord enum、長度、範圍或跨欄位關係都會使啟動失敗。POSIX 上須使用一般目錄與檔案，設定目錄權限為 `0700`，四份實際設定必須精確為 `0600`，程式不會自動修改權限。

**從三份設定升級**：先停機，將原設定與執行資料分開安全備份。只將 [secrets.yml 範例](config_example/secrets.yml) 複製到實際設定目錄，先依上方指令限制權限再填值。依下表移動欄位，從原檔刪除舊鍵，包含留空的欄位。舊鍵或缺檔會阻止啟動與指令部署。若要回退舊版，須一併還原該版設定。

| 原檔 | 原欄位 | `secrets.yml` 欄位 |
| --- | --- | --- |
| `config.yml` | `startup.token` | `discord.token`（必填） |
| `config.yml` | `backup.r2` 下的 `accountId`、`accessKeyId`、`secretAccessKey` | `r2` 下同名欄位，啟用備份時必填 |
| `configCommands.yml` | `stream.twitchClientId`、`stream.twitchClientSecret` | `twitch.clientId`、`twitch.clientSecret`（同填或同留空） |
| `configCommands.yml` | `packageTracking.trackTwToken` | `trackTw.token`（可留空） |
| `configCommands.yml` | `gameCheckIn.credentialEncryptionKey` | `gameCheckIn.credentialEncryptionKey`（啟用時必填） |

`secrets.yml` 是明文檔，請單獨安全保存，不要分享、提交或放入執行資料目錄。**已有簽到資料時務必沿用原金鑰**，否則無法解密。請保留 YAML 字串引號。

**AI 群友**　使用 [configModules.yml 範例](config_example/configModules.yml) 的 `aiChat`，預設停用。金鑰只放 secrets.yml。啟用後已指定的 AI 頻道排除關鍵字回應，即使暫停亦同。

AI 群友日誌使用 `aiChat.emoji`（預設 🤖），修改後重啟生效。

**從開發版升級**　先停機並備份設定與資料。從 config.yml 移除 aiChat，依模組範例重建，勿直接搬移舊區塊。舊位置、舊模式、驗收名單與驗收預算均拒絕載入。費率按模型別名整合，核對每月上限與未結帳。未取得正式授權時維持停用。回退時同步還原程式與兩份設定。

**管理員自主啟用**　管理員先取得本服現有及新成員的適用同意，涵蓋聊天、主備模型、附件、教導、學習、向量、群體語氣及重啟定位。建立 AI 群友管理面板後直接選擇文字頻道，每服最多 3 個。無須逐一登錄成員、修改 YAML 或重啟，不另發公告。新成員預設完全參與，已有的「即時對話」及「完全退出」優先。可隨時用 `/ai` 管理。未取得同意的伺服器請勿啟用，範圍變動時先暫停。

**開發版舊頻道**　未升級的舊頻道沿用原有限制。若已確認全員適用且要保留原設定，停機備份後以服務帳號執行 `node scripts/setAiGrant.js < /private/upgrade.json`，檔案權限 0600，內容為字串 guild 及字串陣列 managedChannels，僅列本服已啟用且確認過的頻道。只更新啟用時間標記，保留個人選擇、記憶及原名單。舊名單指令不可覆寫已升級的伺服器。新服不需執行此操作。

**重啟恢復**　conversation 和 auto 只在 `runtime/cache/ai-context/` 暫存必要 ID、發言時間、最後對象與期限，不存原文或附件，不納入 R2。恢復時按定位讀取仍可見且未修改的文字，重新檢查授權、成員、頻道與隱私。「僅即時」不保存定位。讀取失敗時從新訊息開始。停機時間計入原期限與 30 秒延續窗口，冷卻重置。恢復不重送、不重學、不單獨呼叫模型。還原舊資料前應另行隔離舊主機快取。

**接話模式**　管理員按「接話模式設定」，在私密面板選擇頻道，再按模式按鈕。綠色為目前模式，灰色可切換。變更僅取消該頻道的工作並清空短期上下文。切到僅限提及 時清除該頻道待學習定位，暫停學習與上下文恢復，保留已收錄記憶及來源偏好。原有頻道未個別設定時沿用舊版分服模式，新頻道預設自主接話。由舊配置升級時移除 `aiChat.chat.trigger`，保留 `chat.auto` 的送判機率及冷卻秒數。

| 面板接話模式 | 接話範圍 |
|---|---|
| 僅限提及（mention） | 直接提及才收取，最近五則各前 450 字元，僅文字工具 |
| 對話延續（conversation） | 直接提及、回覆 Bot、同人 30 秒內以「所以」「那」「還有」等開頭的延續對話 |
| 自主接話（auto，預設） | 加入一般自主接話候選。每批一般訊息的送判機率由 `aiChat.chat.auto.triggerPercent` 設定（整數 0～100，預設 50），仍受預算節流限制，一般接話冷卻由 `aiChat.chat.auto.cooldownSeconds` 設定（0～2147483 秒，預設 60，0 關閉），自該頻道最後一段文字送達起算。模型可沉默 |

為支援各服隨時切換，啟用即時聊天需 Message Content Intent。後兩種模式中，授權成員未提及的普通訊息亦可進入短期上下文，與暱稱、頻道名稱、主題及引用一起提供給已授權的模型。預設 30 則，閒置 30 分鐘清空。每批等候 3 秒、最長 10 秒。

**學習**

升級時移除 aiChat 下的 providers.deepseek.offPeakDates（及空的 deepseek 區塊）、memory.learning.channels 與 memory.learning.media。舊頻道只延續已存在的 active 文字批次，其他預設關閉。請在面板核對各頻道設定，舊頻道的文字類別關閉後重開即可納入預覽。

1. 先取得本服學習同意。使用 conversation 或 auto，開啟 memory.enabled，在管理面板啟用文字頻道。全域學習開啟時，新增 AI 頻道預設開啟學習，管理員可選擇頻道個別關閉。
2. memory.learning.enabled 預設 false。啟用須指定已授權的 models.fallback。舊測試收集定位不轉作正式學習。
3. 在「學習設定」選擇頻道可查看待學習訊息數、門檻及狀態。每頻道累積 memory.learning.trigger.messageCount 則（預設 100），或啟用／上次成功後經過 memory.learning.trigger.intervalMinutes 分鐘（預設 1440）且至少有 memory.learning.trigger.minMessages 則（預設 20），下一輪檢查可執行。只改門檻並重啟會沿用原有定位及起算時間。每頻道上限 300 個定位，滿時停止新增。每次最多處理 100 則，文字合計上限 24,000 位元組。學習配額全服每日 3 次、每月 75 次。
4. 只保留定位、作者及必要權限旗標。按定位逐則取回並重驗，不讀取歷史列表。編輯、刪除、退出學習、移除或失權會使相應定位失效。切換隱私模式不會自行刪除已收錄的知識。學習完成不向聊天頻道發言。
5. 管理員在「學習設定」選擇頻道，直接調整三類來源。三項全關即停止該頻道學習，舊總開關停用者沿用全關。一般文字、自訂表情名稱、貼圖名稱及網址預覽標題與描述為一類，預設開啟。圖片、文字附件、影片縮圖依是否提及 Bot 分兩類，提及預設開啟，未提及預設關閉。變更設定會清除該頻道待學習定位，保留已收錄記憶。即時聊天的附件規則不變。
6. 背景模型故障保留進度，五分鐘後再檢查，仍受供應商退避及額度控制。未知支出保留預扣，須先人工核帳才可恢復。停止學習可暫停 learn，改為 false 並在群聊記憶仍啟用時重啟則清除本服待處理定位。

**群體語氣設定**　管理員可在私密面板分頻道切換、查看摘要及重置。預設開啟，須同時啟用學習與「文字與預覽」，只採用已確認授權且完全參與的成員新訊息。與群體知識共用批次。停用保留資料，切換個人模式離開完全參與則移除該成員的語氣來源。重置不影響群體知識，清空頻道記憶或移除 AI 頻道會一併清除語氣。還原時須核對最新授權、重置與撤銷紀錄。

**AI 還原隔離**　`aiChat.maintenance.recoveryHold` 預設 false。設為 true 並重啟後保留指令目錄，AI 操作回覆隔離提示，不開啟 AI 監聽、面板刷新、向量重建或學習。隔離期間也無法透過面板退出或刪除，擁有者須另行受理並在解封前處理。此設定不會停止整個 Bot、關鍵字模組或 R2 備份。

1. 還原前停止寫入及備份。將快照解至與正式資料分離的私人目錄，另備可信且最新的靜止資料副本。不得拿快照的複本充當基準。
2. 在離線環境執行 `node scripts/checkAiRestore.js /isolated/candidate/ai-chat /isolated/latest/ai-chat`。只讀比較兩邊所有 JSON 的 data，忽略更新時間差異。相同路徑、連結、封鎖或隔離殘留、缺帳本或分服資料、待學定位、未結帳及任何內容差異均不通過。非零退出時保持隔離，不自動合併、重送或補扣。
3. 缺可信基準時禁止啟用舊副本。優先保留最新退出、刪除、來源、向量、暫停與帳務狀態。人工核對供應商未結費用、外部清除回執及 R2 到期規則，完成後重新比對。工具不驗證基準真偽、完整業務格式或外部刪除。只在單一 writer 停止時替換資料，核准後解除隔離並重啟。

擁有者面板分列主、備與向量模型。費用明細可交叉篩選伺服器及工作類別，每頁最多五筆，前期未結不列入本月小計。伺服器管理選定目標後須另按暫停或恢復。工作類別管理的七個開關作用於所有伺服器，綠色代表該類別已啟用，其他層級限制仍有效。

費用明細按服、頻道、供應商、工作和模型列出估算費用與輸入、輸出、快取 token，快取已包含於輸入。預留立即入帳，滿三分鐘仍未結算才警示。關閉記憶仍會清理歷史帳務，當期與未結保留。

**主動教導與記憶**　aiChat.memory.enabled 預設 false。確認本服成員同意保存摘要與必要來源後，搭配 conversation 或 auto 開啟，重啟並重新發布對應範圍的指令。確認同意範圍涵蓋新成員。關閉開關不會抹除已保存的記憶。

- 管理面板的啟用與移除選單會顯示受限頻道名稱，請將面板放在僅管理員可見的頻道。
- `/ai-teach` 可選擇已啟用且可讀寫的頻道，私密輸入最多 240 字，與右鍵教導共用額度。審核通過後，摘要供所選頻道使用。
- `/ai` 可依已啟用頻道分別切換「完全參與」「即時對話」「完全退出」，從「我的教導」撤銷個別貢獻。刪除本頻道或本伺服器資料均須再次確認，不會改變隱私模式。
- 完全參與者可說「請記住，雨傘日是週三」或在本人近期文字訊息的應用程式選單選「教導 AI」。來源須仍在有效的短期上下文，限 240 字內，已編輯、已刪除、完全退出或無法核對時拒絕。「即時對話」模式須在 60 秒內本人私密確認一次。
- 兩入口每服每人合計每日 5 次，台灣時間 04:00 重置。意圖辨識另計模型費用，正式審核未收錄仍算一次。右鍵教導使用私密結果面板。自然教導與撤銷靜默處理，不發送通知，以「我的教導」核對入庫結果。查詢使用關鍵字，撤銷可說「請撤銷我教的雨傘日」。
- 「群體記憶設定」預選首個可管理的頻道，可切換頻道、搜尋、分頁下拉選取（每頁最多 25 筆）、編輯及保護。刪除單筆和清空本頻道均需確認。文化與迷因也只限原頻道，舊版混合來源摘要隔離，不自動拆分。個人資料刪除與撤銷會保留其他獨立來源。
- 每頻道 300 筆，memory.pinPercent 預設 30%，memory.cleanupDays 預設 7 天。每日整理已結算且非當月的過期帳目，billing.detailDays 預設 90 天，billing.reportMonths 預設 12 個月，未結及歷史帳務累計保留。資料存於 runtime/data/ai-chat，納入現有備份。還原前依 [資料保護規格](docs/AI-CHAT.md) 核對最新刪除、退出及帳務，無法核對時保持隔離。

群聊沿用統一的[貓又宮子人格](util/aiChat/persona.js)。如需撤回，請本人在五分鐘內直接回覆 Bot 的該則訊息「請收回這則」。沒有可用預算或定位時無法保證撤回。

在 conversation 或 auto 中明確 @Bot 才能請它讀本則或直接引用一層的附件。請先確認原作者同意傳送至模型，勿用私人資料驗收。每批 aiChat.chat.attachments.documentLimit 預設 5000 個字元（1～10000），限 UTF-8 文字。aiChat.chat.attachments.imageLimit 預設 3 張（1～10），圖片、GIF 靜態畫面和影片縮圖共用。只接受 Discord 圖片代理回傳的靜態 PNG（最大 512×512、512 KiB），預覽不可用就略過。網址只讀 Discord 已提供的標題和描述。每個 aiChat.models.catalog 項目可設 vision，省略時關閉，只有確認支援圖片的模型才應開啟。為每張圖片估列 1024 輸入 Token，最終依回傳用量計費。

主備供應商都必須在 providers.allowed 並有對應 models.catalog，tools 必須為 true。費率按每百萬 Token 美元填寫，SDK 請求以文字大小及 512 輸出上限估算，按較高費率為 mention 預留兩輪，群聊另含觀察與重生。以請求開始時間估算 DeepSeek 尖離峰，平日 UTC 01–04、06–10 為尖峰，其他時段按 pricing.offPeakFactor 計價。未結項目保留預扣，跨月在擁有者費用明細核對，不自動退款或重送。實際費用以供應商帳單為準。

**統一 AI SDK**　Vercel AI SDK 直連各供應商，無需 Vercel 帳號。SDK 不重試、不執行工具，Bot 透過共用 HTTP 管理取消和逾時。每個 provider 在 secrets.yml 有同名的 apiKey 區塊。切換時請同步設定 providers.allowed、模型 ID、費率及資料傳輸授權，重啟後生效。

| provider | 服務 | 聊天 | Embedding |
|---|---|---|---|
| openai | OpenAI | 支援 | 支援 |
| deepseek | DeepSeek | 非思考模式 | 未接入 |
| anthropic | Anthropic Claude | 支援 | 未接入 |
| google | Google Gemini | 支援 | 支援 |
| compatible | OpenAI 相容 HTTPS，向量另可用本機服務 | 支援 | 支援 |

遠端相容服務填寫 providers.compatible.baseUrl，例如 `https://api.example.org/v1`，不含 /chat/completions。僅使用信任且支援強制工具呼叫、Bearer 金鑰及完整用量的服務，端點由部署者審核。切換端點須一併更換專用金鑰、授權及價格。禁止重導。

Claude 的快取讀取計入 cached；若有快取寫入，另填 cacheWrite 每百萬 Token 費率，缺價時保留預扣。Gemini 的推理計入輸出一次。向量模型使用獨立 models.catalog 項目，tools 填 false、output 填 0。Gemini 向量缺少用量時以 UTF-8 位元組數估算輸入，費用明細標註估算。群體記憶預設使用關鍵字檢索。

**主備模型**　models.catalog 每個別名只定義一個供應商與模型，pricing 填該模型費率。models.primary 與 models.fallback 引用別名，兩者可共用同一項。備用留空表示沒有備援。使用遠端服務須在 secrets.yml 設定相應的金鑰。

**語意檢索（H）**

1. 先確認已保存摘要及新搜尋詞可傳給選定的向量供應商。開啟 memory.enabled，使用 conversation 或 auto，memory.embedding.model 引用模型別名，將供應商加入 providers.allowed，配置獨立費率。
2. memory.embedding.dimensions 預設 0，確認授權後填寫模型實際回傳的維度（1～4096）。此值只檢查回傳資料，不要求供應商縮短向量。memory.embedding.version 預設 1，同名模型變更時請遞增。重啟後生效，單獨修改向量設定不需重發 Discord 指令。
3. 啟動後每分鐘最多重建一筆合格摘要，300 筆約需 5 小時或更久。只使用現有已核准的記憶，跳過無權或非完全參與的來源。停機後可續建。查詢及重建均計入既有預算，查詢向量不落盤。
4. 搜尋先篩選可見範圍，再合併關鍵字和餘弦相似度，最多回傳 5 筆。查無結果時模型可核對近期對話。故障、超額、維度或版本不符時仍可使用關鍵字。設回 0 會停止建立與使用向量，既有向量隨記憶更新或刪除清除。

**H.1 OpenAI 相容向量部署**

模型及推論服務獨立於 Bot。先部署支援 POST /v1/embeddings 的服務，請求包含 model 和單筆字串陣列 input，回傳 data[0].embedding 浮點陣列及 usage.prompt_tokens。遠端沿用 providers.compatible.baseUrl 和 compatible.apiKey，填正數輸入費率，留空 memory.embedding.localBaseUrl。不要將同一組金鑰轉送給其他主機。

本機可用 ONNX Runtime CPU 搭配 [量化權重與 tokenizer](https://huggingface.co/Xenova/bge-small-zh-v1.5/tree/75c43b069aac4d136ba6bc1122f995fedcfd2781)。取最後隱藏層首個 token，做 L2 正規化。服務只監聽 127.0.0.1，單執行緒，限制一核心及 512 MiB。用以下設定合併至 aiChat，保留聊天費率及供應商。

- 在 providers.allowed 加入 compatible，在 models.catalog 新增 bgeSmall，provider 填 compatible，model 填 bge-small-zh-v1.5。tools、vision 為 false，pricing 內 input、cached、output 均為 0。memory.embedding.model 填 bgeSmall。
- memory.embedding.localBaseUrl 填 http://127.0.0.1:8081/v1，省略 /embeddings。只接受明確的 IPv4 回環位址與連接埠。本機不送金鑰，不走代理或重導。這個設定不影響 compatible 聊天端點。
- memory.embedding.dimensions 填 512，memory.embedding.queryPrefix 填「为这个句子生成表示以用于检索相关文章：」（不含引號），memory.embedding.documentPrefix 留空。替換端點、權重或文件前綴時遞增 memory.embedding.version。memory.embedding.threshold 預設 0.70，可按語料調整，測試服暫用 0.50。
- 重啟後確認索引及帳本。向量請求仍受暫停、頻率與預算政策控制，本機記錄零美元。召回摘要仍可能隨聊天上下文送到聊天供應商。若需停用向量，設 memory.embedding.dimensions 為 0 並重啟。

- 啟停 AI 後需重新部署對應範圍的指令。管理員用 `/admin ai-chat setup 頻道` 建立或重建常駐面板，`admin` 依實際管理指令名稱替換。建議選擇管理員專用文字頻道，Bot 需檢視、發送及讀取訊息歷史權限。啟用與移除選單分別列出可新增及已啟用的頻道。為避免公開受限頻道名稱，常駐選單對這類頻道只列 ID。按「學習設定」後，在私密選單切換頻道與調整來源。
- 群友用 `/ai` 私密管理隱私及確認刪除。私密操作五分鐘內有效，操作後可再次使用指令。記憶開啟時，可在「我的教導」撤銷本人貢獻。
- 選填 `aiChat.ownerChannelId` 指向獨立私人文字頻道，操作人沿用 `configCommands.yml` 的 `about.provider`。頻道須明確拒絕 everyone 檢視，只允許指定擁有者與 Bot 的個別檢視覆寫，避免其他角色的允許覆寫。請選擇信任所有管理員的私人伺服器，管理員權限仍可看見頻道。未設定或不符合檢查時不發布擁有者面板與通知。費用為估算，未知支出保留預留額。

`runtime/data/ai-chat/` 隨完整資料備份，包含分服隱私選擇及全域帳本。還原前隔離快照，核對最新退出、刪除、未結預留和實際支出。沒有獨立證據時保持停用。詳見[開發與驗收紀錄](docs/AI-CHAT-ROADMAP.md)。

**M1 離線驗證**　使用專案 Node 版本，在專案根目錄執行 `node --require ./test/setupConfig.js --test test/aiLiveChat.test.js`。測試注入模擬 Discord、授權判斷、模型價格、回應及時間，無須真實金鑰。正式多人資料用途授權需另行確認。詳見[第三階段驗收範圍](docs/AI-CHAT-ROADMAP.md)。

設定路徑預設為專案根目錄的 `config/`。可用 `MIYAKO_CONFIG_DIR` 指定其他目錄；相對路徑仍以專案根目錄解析，不受啟動 CWD 影響。

`config.yml` 的 `embed.showStatusAccentColor` 預設為 `false`。設為 `true` 並重啟 Bot 後，共用成功卡片使用 `embed.color.success`，驗證失敗與系統錯誤卡片使用 `embed.color.error`。

Bot 啟動時會取得一次隨機一言作為 Discord 活動狀態。預設每 60 分鐘更新，重複內容會略過，取得失敗時保留原活動並於下次排程重試。在 `config.yml` 的 `startup.hitokotoRefresh` 下可設定 `intervalMinutes`（1 至 1440 的整數），或將 `enabled` 設為 `false` 只在啟動時更新。舊設定可省略整段，修改後重啟即可。

`startup.guildId` 是選填的測試伺服器 ID，只有 `deploy:guild` 與 `undeploy:guild` 會使用；只操作全域指令的正式環境可以省略。若有填寫，必須是有效的 Discord Snowflake。

重要容量設定：

- `packageTracking.maxActivePackages`：每位使用者 active 加 reserved 包裹上限，預設 20，範圍 1–100。
- `gameCheckIn.checkInTime`：每日簽到的 `HH:mm` 時間；時區校正沿用 `config.yml` 的 `log.timezone`，語意與自動抽選相同：`0` 代表主機本機時間，其他數值是在主機時間上人工校正的小時數。
- `gameCheckIn.userDelayMinMs/userDelayMaxMs`：同一批第二位使用者相對第一位的隨機啟動間隔，預設 500–2500ms，允許 0–10000ms。
- `gameCheckIn.batchDelayMinMs/batchDelayMaxMs`：前一批完成至下一批開始的隨機間隔，預設 5000–15000ms，允許 0–60000ms。
- `secrets.yml` 的 `gameCheckIn.credentialEncryptionKey`：遊戲簽到憑證的 AES-256-GCM 主金鑰。功能啟用時必須填入 64 字元十六進位字串，首次建立時可用 `openssl rand -hex 32` 產生；不得提交或傳送給他人。
- `gameCheckIn.resultEmojis`：分別設定簽到成功、重複簽到、未綁定遊戲與錯誤的結果標題 Emoji。
- `gameCheckIn.toggleEmojis`：設定啟用/停用簽到 Embed 圖例中「啟用」與「停用」狀態的 Emoji；遊戲按鈕固定以綠色表示啟用、紅色表示停用。
- `music.maxQueueTracks`：每個 Guild 的序列上限。
- `music.maxFileSizeMiB`：單一下載檔案上限。
- `music.maxCacheSizeMiB`：整體音樂 cache 上限，必須不小於單檔上限。

每個 Slash Command 區段都有 `enable: true|false`。公開與管理指令位於 `configCommands.yml`；臨時語音沿用 `configModules.yml` 的 `temporaryVoice.enable`。缺省值為 `true`，設為 `false` 會停用整個 feature，包括 Slash／元件路由、listener、scheduler、背景輪詢與該 feature 所需的 Gateway Intents。全部管理指令停用時不會發布管理 aggregate。

`globalAnnouncement.enable` 控制服務提供者全域消息；舊設定檔尚未加入此區段時會以啟用及 `📢` emoji 作為相容預設。消息中的「新增應用程式」按鈕使用 Discord Provided Link，因此仍需在 Discord Developer Portal 的 Installation 頁設定安裝情境、預設 scopes 與 Bot 權限。

Twitch Client ID／Secret 必須同時有值或同時空白。兩者全空時只停用 Twitch 輪詢；Track.TW token 空白時只停用物流背景輪詢，對應指令會回報尚未設定。

## 啟動與指令部署

Bot runtime 與 Application Commands 發布是兩個獨立流程：

```bash
# 只建立 runtime 並登入 Bot，不發布指令
npm start

# 發布全域指令
npm run deploy:global

# 發布 startup.guildId 指定的測試伺服器指令
npm run deploy:guild

# 撤銷全部全域指令
npm run undeploy:global

# 撤銷 startup.guildId 指定伺服器的全部指令
npm run undeploy:guild
```

四個 CLI 都不接受參數；global 入口不需要 `startup.guildId`，guild 入口缺少該設定時會直接失敗。部署以單次 PUT 原子取代固定 scope 的 catalog，因此會移除該 scope 的過時指令；撤銷則 PUT 空 catalog。global 與 guild 不會互相清除，兩者同時發布時 Discord 可能顯示重複指令，應先明確撤銷不需要的 scope。所有流程都不建立 Discord Client、不登入、不啟動 feature 或 scheduler；REST 失敗會以非零狀態結束。

新增或調整 Slash Command（包含 `/遊戲簽到`、`/發送全域消息`）後，必須由部署者重新執行所需 scope 的 deploy 指令；runtime 不會自行發布，請勿把 deploy 當作一般驗證命令。

## 專案結構

```text
.
├── index.js                     # runtime 入口與 signal lifecycle
├── core/
│   ├── config.js                # YAML 載入、strict schema 與專案固定路徑
│   ├── router.js                # Slash／Button／Modal／Select exact/prefix 路由
│   ├── scheduler.js             # interval 與 deadline scheduler
│   ├── runtime.js               # 啟動 rollback 與 graceful shutdown
│   ├── http.js                  # timeout、retry、Retry-After 與 AbortSignal
│   ├── processManager.js        # 子程序與 POSIX process group 終止
│   ├── jsonRepository.js        # 原子 JSON repository
│   ├── storeRegistry.js         # 所有 runtime repository 的唯一入口
│   └── Reply.js                 # 統一成功、驗證與未知錯誤回覆
├── src/
│   ├── features/                # manifest、command、interaction 與 feature lifecycle
│   ├── commands/                # Slash Command controller 與 views
│   └── modules/                 # event controller、scheduler job 與 logger
├── util/                        # 功能 repository、service、view、player 與 adapter
├── scripts/
│   ├── commandDeployment.js     # global/guild deploy/undeploy 共用核心
│   ├── deployGlobalCommands.js  # 無參數全域發布 CLI
│   ├── deployGuildCommands.js   # 無參數 Guild 發布 CLI
│   ├── undeployGlobalCommands.js # 無參數全域撤銷 CLI
│   ├── undeployGuildCommands.js # 無參數 Guild 撤銷 CLI
│   └── verifyCoverage.js        # 完整 coverage gate
├── test/                        # node:test 單元、整合、smoke 與 lifecycle 測試
├── assets/                      # 受版本控制的 production 靜態圖片
├── config_example/              # 無 secret 的 strict 設定範例
└── runtime/                     # 執行期資料；完全忽略於 Git
```

## 架構與不變量

### Config、Manifest 與 Router

`loadConfig()` 一次載入四份 YAML，回傳 `{ startup, log, embed, emoji, commands, modules }`。runtime 與 deploy 都使用 enabled feature manifests 產生相同 command catalog；manifest 的 `start(context)`／`stop(context)` 擁有自己的 controller 與週期工作。

固定 context 為：

```text
{ client, config, logger, router, http, store, scheduler, processManager, signal }
```

Router 對 Slash、Modal、Button 與所有 Select 分別維護 exact/prefix Map。prefix 只匹配 `prefix:<非空 payload>`；啟動時會拒絕重複 route、namespace 覆蓋與不同 access 的覆蓋。管理員與 `about.provider` 服務提供者權限均由 Router 統一檢查，Discord default permissions 只作管理指令的介面 gate。未知、過期或關機中的互動會立即收到私密的 Components V2 驗證回覆。

互動系統錯誤由 `errorReply()` 單點記錄，終端與 Discord 日誌各只送一次。使用者回覆只包含經 secret/control-character／路徑遮罩及截斷的錯誤第一行與事件 ID，不包含 stack 或 debug details；可預期的 Discord 輸入錯誤使用 validation 回覆且不寫 ERROR 日誌。

### JSON repository

`core/jsonRepository.js` 提供非同步 `read`、`write`、`update`、`listKeys`：

- 每個 key 使用獨立 mutex，並行更新不會遺失。
- envelope 固定為 `{ schemaVersion, updatedAt, data }`。
- 寫入同目錄 UUID 暫存檔，flush、close 後 atomic rename；目錄與檔案權限分別為 `0700`、`0600`。
- key 只能是安全的單一路徑片段。
- 壞 JSON、錯誤 envelope 或版本不符會先建立 blocked marker，再移至 `.quarantine/`。
- blocked key 的所有讀寫都會拋出 `RepositoryBlockedError`，不會自動遷移或解除封鎖。

Store registry 的資料位置：

```text
runtime/data/package-tracking/<ownerId>.json
runtime/data/game-check-in/<ownerId>.json
runtime/data/twitch/<guildId>.json
runtime/data/raffle/<guildId>.json
runtime/data/data-collection/<guildId>.json
runtime/data/temporary-voice/<guildId>.json
runtime/data/music/queues/<guildId>.json
runtime/data/music/panels/<guildId>.json
```

### Scheduler、HTTP 與 shutdown

Interval scheduler 每輪 awaited 完成後才排下一輪，手動 trigger 在工作中只合併一個 pending run。失敗由 5 秒開始倍增退避，成功重設；timeout 使用 AbortSignal。不合作的工作在取消寬限後標記 stuck 並停用，舊工作未結束前不會啟動新工作。

Deadline scheduler 用於抽選、資料收集、遊戲簽到、臨時語音刪除及其他持久截止狀態。抽選會先原子保存固定 winners；資料收集會先保存 pending-sync，再更新 Discord。遊戲簽到依設定的 UTC 偏移補跑當日未完成平台，暫時錯誤最多嘗試三次。重啟只恢復持久狀態，不重新產生已提交結果。

SIGINT 與 SIGTERM 共用一個冪等 shutdown promise，依序停止 Router、凍結播放器並 flush 音樂快照、取消 HTTP、停止 scheduler、終止程序樹、反向停止 features 與播放器，最後 destroy Discord Client。總期限 20 秒；第二次 signal 或逾時會以失敗狀態強制結束。

### 音樂

- 點播接受 YouTube、Bilibili 公開影片、YouTube 公開直播連結及 `b23.tv` 官方短網址；純文字仍只使用 YouTube 搜尋。音樂播放不使用 cookie 或 YouTube API key，需登入、會員限定或地區限制內容不支援。
- `music.allowPlaylists` 同時控制 YouTube 播放清單與未指定分 P 的 Bilibili 多 P；`music.maxPlaylistTracks` 限制單次展開數量。帶有 `?p=N` 的 Bilibili 連結只加入指定分 P。
- 一般媒體先下載至 cache；直播則以 `yt-dlp stdout → FFmpeg Ogg Opus → Discord voice` 即時播放。直播固定從 live edge 開始，搜尋與播放清單不會隱式加入直播。
- `music.allowLiveStreams` 控制直播功能；直播播放本身沒有全域路數限制。來源中斷會在 `music.liveReconnectWindowSeconds` 內以 1／2／4／8／20 秒退避重新解析。
- 直播暫停會關閉上游程序；繼續時重新解析並接回當下 live edge。
- 播放面板會在背景查詢 YouTube 頻道或 Bilibili UP 主頭貼，顯示於曲目資訊右側。查不到或超過 5 秒時保留原版面與影片封面，不影響播放。
- 每個伺服器可同時準備的點播數由 `music.maxConcurrentPreparationsPerGuild` 控制，接受 1～10 的整數，未設定時為 2。每位使用者同時限一筆，整份播放清單算一筆。一般點播按下載完成順序入列，清單內順序與插播優先權不變。解析、搜尋與下載共用 `music.maxConcurrentYtDlpProcesses` 全域上限，預設為 3。
- 下載完成後重新驗證操作人仍在原 Guild 與原 voice channel。
- `music.queueTitleMaxLength` 控制管理面板的「接下來」、完整播放序列與移除選單的曲名長度。預設 20，可設定 1～97，曲名超過門檻時會加上 `...`。
- Voice connection 必須 Ready 才播放；generation token 防止舊事件控制新曲目。
- 「召喚」會等待連線 Ready；同頻道冪等成功，空閒時可搬移，播放、排隊或準備歌曲時拒絕跨頻道搬移。
- cache 位於 `runtime/cache/music/`，只刪除未被快照或下載流程引用的檔案。
- queue 與 panel snapshot 位於 `runtime/data/music/`；shutdown 先凍結並立即 flush，再關閉播放器並保留 queue/cache。直播快照只保存公開頁面 URL，重啟後若仍在線便接回 live edge，不保存 CDN URL、token 或 headers。
- yt-dlp 位於 `runtime/bin/yt-dlp`，由 process manager 套用 timeout、取消、bounded output 與完整程序樹終止。
- 單曲解析只輸出播放器使用的欄位。清單會在 yt-dlp 展開時限制項目數，禁用多 P 時仍檢查第二項。下載媒體收到 HTTP 403 時，會嘗試更新 yt-dlp 並檢查可用格式後重試一次。若來源持續拒絕下載，點播者會收到稍後再試或改用其他公開來源的提示。

### 物流、Twitch 與臨時語音

從既有物流面板按「新增包裹」時，選擇物流商與補填資料的流程僅本人可見。新增成功後，新包裹的追蹤面板會在原頻道公開顯示，原包裹面板保持不變。

物流以 owner ID 與 package ID 直接定位。active 加 reserved 不得超過設定上限；匯入或喚醒會在遠端 I/O 前原子保留名額，失敗則釋放。降低上限不會刪除既有資料，但超額使用者在降回上限以下前不能新增或喚醒。通知採 persisted outbox，不提及使用者；新通知成功後才提交 signature 與 locator，再盡力刪除舊通知。

Twitch OAuth token provider 與 Helix client 使用共用 HTTP policy；Helix ID 每批最多 100 筆，401 最多失效 token 並重取一次。沒有角色或角色遺失時不提及任何人，絕不退回 `@everyone`。移除訂閱只更新該 Guild 的舊通知與 locator。

臨時語音對每個受管頻道使用 mutex 與持久化 generation。刪除前重新讀取 repository、抓取成員並比對 generation；成員返回會使舊 deadline 失效。暫時性 Discord 錯誤會退避，未知頻道視為已刪除。

### 遊戲自動簽到

`/遊戲簽到` 的主面板是公開且不含個人狀態的通用入口；憑證教學、平台按鈕、Modal、啟用/停用簽到、驗證結果與通知設定全部是 ephemeral。每位 Discord 使用者可保存一組 HoYoLAB Cookie 與一組 SKPORT `account_token`；HoYoLAB 表單分別貼上瀏覽器複製出的 `ltoken_v2:"…"` 與 `ltuid_v2:"…"` 完整內容，由 Bot 自行組合 Cookie，只有裸值的輸入不會接受。SKPORT 表單則直接貼上 `https://web-api.gryphline.com/cookie_store/account_token` 顯示的完整 JSON，由 Bot 擷取其中的 token。兩個 HoYoLAB 欄位或 SKPORT 欄位留空提交會清除該平台並停用自動簽到，既有秘密不會重新顯示。送出非空憑證只會查詢帳號／角色以確認有效性，不會立即簽到或傳送測試 DM；自動簽到會等到下一個正常排程時間。

「啟用/停用簽到」可分別停用 HoYoLAB 五款與 SKPORT 兩款支援遊戲，預設全部啟用，也允許全部停用。停用單一遊戲不會清除平台憑證；若全部遊戲皆停用，排程不會建立簽到工作或傳送空白通知。尚未開始的平台會採用最新設定，已開始、等待重試或完成的平台則沿用當日遊戲快照，變更於下一日生效。

主面板會顯示 Discord 動態倒數時間戳，並持久保存訊息 locator；每個 Guild 或 DM channel 只追蹤最新一個面板，新面板會停用被取代面板的全部按鈕，舊格式 locator 也會在啟動同步時收斂。啟動補跑或每日排程完成後會更新為下一次自動簽到時間。真正有待處理的平台時，後臺日誌會記錄觸發日期、使用者數、平台數與處理完成訊息，但不包含憑證。

排程以每批最多兩位使用者處理：第一位立即開始，第二位依 `userDelayMinMs/userDelayMaxMs` 隨機錯開；整批完成後，再依 `batchDelayMinMs/batchDelayMaxMs` 等待下一批。使用者內的平台、遊戲與角色維持依序執行。單輪排程期限為 6 小時，隨機等待與 API 時間計入該輪期限；15／60 分鐘失敗重試使用持久 deadline，於後續 scheduler run 取得新的期限。

HoYoLAB 支援原神、崩壞：星穹鐵道、崩壞3rd、未定事件簿與絕區零；實作參考 [canaria3406/hoyolab-auto-sign](https://github.com/canaria3406/hoyolab-auto-sign)。SKPORT 使用長效 `account_token` 動態交換短效憑證並探索明日方舟繁中服及明日方舟：終末地的全部已綁定角色／伺服器；流程參考 [canaria3406/skport-auto-sign PR #4](https://github.com/canaria3406/skport-auto-sign/pull/4)。兩者皆為第三方、非官方且可能變動的 API adapter；已知的重複簽到、驗證失敗與暫時性錯誤會分別回報，未知拒絕僅保留安全的數字錯誤碼或 HTTP 狀態，不會輸出完整上游 response。

通知模式依序為啟用所有通知、僅失敗時通知、停用所有通知，預設只通知失敗。切換時只會以 ephemeral 回覆目前模式；正式簽到結果由 persisted outbox 嘗試 DM。使用者需在 Discord「使用者設定 → Content & Social → Direct messages」允許共同伺服器私人訊息。簽到與 DM 都可能因平台或 Discord 的外部狀態失敗。

憑證以 `aes-256-gcm-v1` 格式保存於 owner-scoped JSON，使用 `gameCheckIn.credentialEncryptionKey` 設定的 AES-256-GCM 主金鑰加密。每次寫入都使用新的隨機 IV，驗證資料會綁定 Discord 使用者、平台、revision 與更新時間；JSON、outbox 與日誌不保存憑證明文。啟動時會在 scheduler 建立前驗證全部加密憑證，金鑰錯誤或資料遭竄改會阻止 Bot 啟動，且不會輸出金鑰、密文或憑證。

本版不讀取或遷移舊 `plain-v1` 憑證；舊值會視為未設定，升級前應由部署者離線清理殘留明文，之後請使用者重新輸入。初版不支援金鑰輪替；遺失或直接更換主金鑰會使既有憑證無法解密並阻止啟動。備份時應分別妥善保護 `runtime/data/` 與設定金鑰，避免存放於同一份可被同時取得的備份。

## 執行期路徑與 legacy 資料

現行版本只讀寫：

- 持久資料：`runtime/data/`
- 音樂 cache：`runtime/cache/music/`
- yt-dlp binary：`runtime/bin/yt-dlp`
- 靜態圖片：專案根目錄的 `assets/minecraft/default_icon.png` 與 `assets/gameCheckIn/banner.png`

Minecraft 伺服器圖示使用記憶體附件，不再寫入 `runtime/tmp/minecraft/`。缺少圖示或解碼後超過 256 KiB 時使用預設圖片。

Minecraft 玩家外觀資訊透過 Mojang 查詢玩家名稱、UUID 與模型。標題右側顯示 MCHeads 頭像，UUID 以防雷文字顯示。未自訂外觀時標示「預設外觀」。全身圖及外觀下載使用 MCHeads，並提供 NameMC 連結。Bot 以記憶體附件傳送全身圖，限制 4 秒及 2 MiB。取圖失敗時仍保留玩家資訊和按鈕。

舊 `assets/` JSON、音樂 cache、binary 與功能 Store 是 legacy 資料；新版本不讀取、不搬移也不刪除。受版本控制的 production 靜態圖片路徑由 `PROJECT_ROOT` 解析，不受 CWD 影響。

## 資料備份與恢復

### Cloudflare R2 線上備份

預設關閉。在 [config.yml 範例](config_example/config.yml) 的頂層 `backup.r2` 填寫私有 Bucket，在 `secrets.yml` 的 `r2` 填寫帳戶 ID 與 S3 存取金鑰，回到 `config.yml` 的 `backup`，設定 `enabled: true`。主機需有 tar、gzip 及足夠的系統暫存空間。使用 R2 標準端點、單次 PUT，不需新增 npm 套件。變更開關後重啟並重新部署指令。

- `times` 接受一個以上加引號的 24 小時制時間，重複值自動去重。省略時為 04:00，預設時區為 Asia/Taipei。每 15 秒檢查一次，程序內同一時段只觸發一次。停機錯過或已有備份進行時不補跑，同分鐘重啟可能再備份一次。
- 各伺服器管理員可用 `/admin 立即備份` 觸發整個 Bot 的備份，管理指令名稱依 startup.adminCommandName 而定。僅私密回報結果，不提供下載。單次工作上限 5 分鐘，失敗可手動重試。
- 等待指令、互動、排程與 repository 操作空檔後，僅複製實際設定目錄中的 `config.yml`、`configCommands.yml`、`configModules.yml`和 runtime/data，期間暫停這些操作。壓縮與上傳前解除暫停。僅備份已落盤資料，請勿同時手動編輯檔案。來源須為專用目錄，不能含符號連結或特殊檔案。
- 每份 `.tar.gz` 以 UTC 時間與 UUID 命名，存於 `prefix/` 下。請在 R2 為此路徑（預設 `MiYako-DCB/`）設定 [30 天到期規則](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)。Bot 不建立規則或刪除歷史物件，未設定時不會自動到期。
- **排程與手動備份均不含 `secrets.yml`**。舊快照仍含憑證及簽到金鑰，請檢查存取權與到期清理。限制 Bucket 存取權，保持私有。若程序異常中斷，請檢查主機暫存目錄內的 miyako-backup- 前綴資料夾。
- 還原時先停機，解壓到隔離目錄。核對版本後放回三份一般設定，另從安全備份補回 `secrets.yml`，確認簽到金鑰與資料相符。設定目錄設為 `0700`、四份 YAML 設為 `0600`，再按下方流程還原 runtime/data。不要直接覆寫現行憑證。

### 離線備份與還原

手動複製資料前必須先 graceful shutdown，避免複製到跨多個 repository 操作的中間狀態。只需要備份 `runtime/data/`；`runtime/cache/`、`runtime/bin/` 與 `runtime/tmp/` 都可重建。

恢復流程：

1. 確認 Bot 已停止，且沒有其他程序會寫入 runtime。
2. 將備份恢復至專案根目錄的 `runtime/data/`。
3. 將所有資料目錄設為 `0700`，JSON 與 marker 檔設為 `0600`。
4. 啟動前檢查 `.quarantine/` 與 blocked marker。
5. 若 key 被封鎖，人工檢查 quarantine，恢復正確資料或移除原資料後，最後才刪除 marker。

程式不提供自動資料遷移或自動解除封鎖。禁止 PM2 cluster、Node cluster、多個 Bot 程序或多台主機共同寫入同一個 `runtime/data/`。

## 開發與驗證

常用命令：

```bash
npm test                 # 完整 node:test 測試
npm run lint             # ESLint flat config，全專案正確性檢查
npm run test:smoke       # 臨時設定下 require 全部 production modules
npm run test:coverage    # 整體與核心模組 coverage gate
npm run check            # 依序執行 lint 與完整 coverage gate
```

Coverage 明確包含 `index.js`、`core/`、`src/`、`util/`、`scripts/` 的全部 production JavaScript：整體 line ≥80%、function ≥80%、branch ≥70%；`core/router.js`、`core/Reply.js`、`core/jsonRepository.js`、`core/config.js` 各自 line ≥90%。smoke test 攔截 Discord login、REST PUT 與外部 HTTP，import-time side effect 會使測試失敗。

`.github/workflows/ci.yml` 在 `ubuntu-latest` 使用 `.nvmrc`、唯讀 repository 權限與 npm cache，依序執行 `npm ci` 和 `npm run check`。CI 不提供 secrets 或 `config/`，測試不得登入 Discord、發布指令或呼叫真實第三方 API。

推送新的正式版標籤會另行觸發 `.github/workflows/release.yml`，驗證通過後建立附有部署包及 SHA256 的 GitHub Release 草稿。維護者核對後手動公開，正式伺服器需另行更新。詳見[發布規範](docs/RELEASE.md)。

### 開發 checklist

- 修改前先搜尋 `core/`、`util/` 與既有 controller/view，優先重用共用能力。
- 新設定同步修改 strict schema、`config_example/`、測試與 README。
- 新 runtime 資料同步修改 store registry、測試、備份與恢復說明。
- Command 與 interaction handler 維持 `(interaction, context)`，不得重新引入全域 config、`client.commands` 或動態 client 屬性。
- 共用狀態回覆使用 Components V2。成功、驗證與未知錯誤分別由 `infoReply`、`validationReply`、`errorReply` 處理。功能內容與進度可有專用版面。
- 中文註釋只解釋原因、不變量與補償流程，不逐行重述程式碼。
- 提交前執行 `npm run check`；依賴變更必須同步提交 `package-lock.json`。

## 授權

MIT

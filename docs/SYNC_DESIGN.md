# 每日同步與監控設計

## 職責及時間（Asia/Taipei）

| 時間 | 負責者 | 工作 |
|---|---|---|
| 23:00 | ChatGPT 每日知識分享 | 完整分享一則新知識、查證、正式百科寫入及回讀 |
| 23:30 | ChatGPT 唯一同步排程 | 檢查每日結果、補登、語意去重、原子更新資料與同步紀錄 |
| 00:15（翌日） | GitHub Actions | 獨立讀取 main 與公開 Pages，確認前晚同步及部署 |
| 07:30（翌日） | GitHub Actions | 延遲、缺漏及部署狀態複查 |

23:30 排程的可用性與首次正常執行必須以實際任務管理及執行紀錄確認。GitHub Actions 只能檢查公開資料和執行證據，不能自行存取私人 ChatGPT 知識來源、生成內容或代替 AI 同步。GitHub cron 在平台繁忙時可能延遲；監控也不是即時 SLA。

## 同步執行者必須遵守

1. **先確認權限與正式來源**：讀取指定正式百科的完整內容，以及當天 23:00 分享結果、尚未驗證的歷史分享。若無法存取正式來源，不得憑記憶、舊 GitHub 內容或其他頁面推測並公開新資料。仍記錄失敗與待補項目；詳細脈絡只保留在私人對話或正式頁面的待補索引。
2. **歷史補登與去重**：比對全部歷史，而非僅最近七天；對日期、同義詞、別名、核心原理、已有文章與獨立知識點進行比對。正式內容可確認才補登，保留原始日期及所有既有資料。原歷史僅摘要時，可增加可確認資訊，不重複新增文章。同篇可以有多個獨立知識點的題目，不以換句話說重複出題；索引、待補清單、未完成或無法查證內容不出題。
3. **驗證頁面後才能公開**：使用正式頁面工具取得最新版本、區塊/雜湊防護，依舊有安全規則補寫並獨立回讀。不可覆蓋整頁或刪改既有內容；失敗或結果不明時先回讀，僅對確認缺漏安全重試一次。
4. **讀取 main 最新 SHA**：讀取 both JSON 與 sync-status.json，取最新 main commit/tree SHA。不可依舊快照直接覆寫。檢查資料格式、穩定 ID、三個不同選項、正解索引、知識關聯、日期分類、可信公開來源、個資／秘密及語意去重；必要時執行 `node scripts/validate-data.mjs --baseline-dir <舊資料目錄>`。如果工具不支援驗證，不能聲稱驗證成功。
5. **原子提交**：候選資料通過驗證後，可用 GitHub Git data API 建立兩個 JSON blob、同步狀態 blob、保留基準樹其他檔案的 tree，再建立一個 commit；確認 main 仍是開始時的 head，使用 expected SHA 及禁止 force-push 的方式更新 ref。同步狀態中記錄兩個 JSON 的 Git blob SHA（可從建立 blob 的回應取得，未變更檔案沿用實際讀取的 blob SHA），不填本次 commit 的 SHA（同一 commit 不能包含自身 hash）。
6. **回讀驗證**：重新取得 main ref 與兩個 JSON、sync-status.json，確認版本、完整內容與筆數一致。若發生版本衝突、逾時或不明結果，先查明是否已寫入；只在重新比對後安全重試一次，不得 force-push 或盲目覆寫。如工具不支援原子提交，先中止資料寫入並回報 E007/E009，不降級為兩次無保護的寫入。
7. **部署驗證**：核對公開 Pages JSON 及同步狀態。部署未完成時等待獨立監控重新讀取，不重新生成內容或重複提交。私人結果可附實際 Commit ID、步驟狀態、新增與補登數、錯誤代碼、待處理項目。
8. **故障補償**：後續執行先處理歷史待補和未驗證項目，以實際資料為準；不能因當日已有其他主題或空新增數而跳過檢查。正常沒有新資料也要寫入當晚執行證據（NO_CHANGE），但不改動兩個資料檔或虛增數量。

## 公開同步狀態契約

`sync-status.json` 是最小化的同步憑證，每次同步用同一 schema。禁止加入私人 Page ID／網址、對話內容、身份資訊、工具輸出、憑證、API token 或堆疊資訊；完整偵錯資訊只留私人紀錄。

| 欄位 | 用途 |
|---|---|
| schemaVersion | 固定 1 |
| businessDate | 台灣當次同步涵蓋的分享日期 YYYY-MM-DD；未驗證初始化時 null |
| checkedAt | 真實檢查完成時間（ISO 8601 含時區，未驗證初始化時 null） |
| origin | SCHEDULED_SYNC（實際 23:30 任務）、MANUAL_REPAIR（手動）、UNVERIFIED（初始化） |
| status | SUCCESS／NO_CHANGE／PARTIAL／FAILED／NOT_RUN |
| stages | dailyShare、spacePage、dataValidation，各為 VERIFIED／FAILED／UNVERIFIED |
| counts | main 中的 articles 與 questions 實際總數 |
| pendingCount | 未完成項目數（未知不得填 0；尚未執行為 null） |
| errorCodes | E001–E010 白名單，成功時空陣列 |
| dataBlobSha | knowledge、questions 的實際 Git blob SHA |

SUCCESS/NO_CHANGE 只可用於分享來源、正式百科回讀及資料候選集均驗證、沒有待補項目的情況。狀態隨完整資料提交，另由同步端回讀 GitHub 確認提交結果；公開網站是否已部署，由獨立監控比較三個完整檔案，而非僅信任 status。PARTIAL/FAILED 使用實際錯誤代碼；即使無法寫入 GitHub，也必須在私人排程報告保留失敗，獨立監控會因缺少最新憑證而報 E001。

初始 NOT_RUN 只代表缺少已驗證自動執行證據；手動補登不能冒充排程已運行。最新文章日期不一定等於當晚日期（例如正常語意去重），所以監控使用 businessDate、origin、checkedAt、資料 SHA，而非強制每天增加文章或題數。GitHub 上的狀態是同步端的聲明，不是獨立讀取私人來源的證明。

## 安全界線

- GitHub Actions 使用唯讀 contents 權限，不需個人 token，不可自動推送、發布內容或修正資料。
- 發生資料錯誤、版本衝突、隱私疑慮、無法查證來源時停止新資料發布。
- 已提交舊 ID、文章原日期與題目原始選項及答案保持穩定；若需更正歷史錯誤，應由使用者另行確認並檢查影響。
- 程式驗證字面重複、必要欄位和關聯，以及推送前後的歷史保護；不宣稱能驗證事實真偽、所有個資或語意去重。
- 若同步程式必須修補，使用原有唯一任務；未確認是否仍存在前，禁止同時建立第二個寫入任務。

## 本機命令

需 Node.js 20 以上，無額外套件。

```bash
node --test tests/*.test.mjs
node scripts/validate-data.mjs
node scripts/check-sync.mjs
```

最後一個命令需要公開網站網路連線；未收到當晚的有效憑證或部署不一致時，預期以非零退出碼失敗。

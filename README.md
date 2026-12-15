# 保險小助理（LINE Bot）

保險業務員的個人助理：案件管理（新件、續保、理賠、車禍處理、開發）、多次提醒、每天 08:00 LINE 待辦總表、語音／文字／照片訪談紀錄。

- 規格文件：[`docs/spec.md`](docs/spec.md)（需求、架構、資料模型、介面）
- 平台：Cloudflare Workers + D1（SQLite）+ R2 + Queues + Cron Triggers
- 敏感欄位（手機、身分證號、地址、保單號、車牌、病況、訪談內容…）以 AES-256-GCM 在應用層再加密一次；手機、車牌、保單號另存 HMAC 盲索引供搜尋

## 目前進度（第 1 期）

| 項目 | 狀態 |
|---|---|
| 後端 API（客戶、保單、五類案件與子項目、訪談、待辦、預備文件、提醒、批次匯入、附件、設定） | ✅ |
| 提醒引擎：前 N 天（併入 08:00 總表）、前 N 分鐘（單獨推播）、事件後滿 N 天 | ✅ |
| 每日 08:00 總表（顏色分類、文件待補齊、生日關懷、停滯案件、隱私模式） | ✅ |
| LINE Webhook：驗簽、去重、案件更新模式（文字／照片／語音）、客戶搜尋 | ✅ |
| 語音轉文字（OpenAI 相容 API，可替換） | ✅ |
| 登入（LIFF ID Token）＋ 後台二階段驗證（TOTP） | ✅ |
| LIFF 畫面與後台網頁（`apps/web`）：今日待辦、案件（含續保同車牌合併）、新增、案件詳情（時間軸／資料／文件／提醒）、客戶、保單、CSV 匯入、設定 | ✅ |
| 離線 PWA：訪談紀錄加密暫存於手機（IndexedDB＋不可匯出 AES-GCM 金鑰），恢復網路自動上傳、以 client_uuid 去重 | ✅ |

## 預設提醒範本

| 範本 | 規則 |
|---|---|
| 產險／車險續保 | 到期前 30、15、10、5、3 天 |
| 約訪（新件、開發、續保…） | 前 15、7、3、1 天 ＋ 前 1 小時 |
| 車禍：申請事故現場圖與現場照片 | 事故日滿 7 天 |
| 車禍：申請初步分析研判表 | 事故日滿 30 天 |
| 車禍：調解期日／開庭期日 | 前 7、3、1 天 ＋ 前 1 小時 |
| 車禍：刑事告訴期限、鑑定申請期限 | 基準日＋6 個月，前 30、7 天 |
| 強制險請求時效、理賠請求權時效 | 基準日＋2 年，前 90、30 天 |
| 照會回覆期限 | 前 3、1 天、當天 |
| 理賠補件 | 前 3、1 天 |
| 客戶生日 | 前 3 天、當天（每年） |

「前 N 天」於當天 08:00 併入總表；「前 N 分鐘」由每 5 分鐘一次的排程單獨推播（誤差 5 分鐘內）。範本可在後台覆寫。

## 開發

```bash
pnpm install
cd apps/api
pnpm test          # Vitest（在 Workers 執行環境中跑，含 D1）
pnpm typecheck
pnpm dev           # 本機啟動（需先 pnpm db:migrate:local）

cd ../web
pnpm test          # 離線暫存（outbox）測試
pnpm typecheck
VITE_LIFF_ID=<LIFF ID> pnpm dev   # http://localhost:5173，/api 代理到 8787
```

前端與 API 部署在同一個 Worker（同網域，免 CORS）：`/api/*`、`/line/*` 由 Worker 處理，其他路徑由 Workers Static Assets 提供 `apps/web/dist`，找不到時回 `index.html`。

## 部署步驟

> **建議：用 GitHub Actions 部署（不需在電腦安裝工具）。** 在 repo 的 Settings → Secrets and variables → Actions 填好 `.github/workflows/deploy.yml` 開頭列出的 Secrets 與 `LIFF_ID` 變數，到 Actions 分頁執行「部署到 Cloudflare」。D1／R2／Queues 不存在時會自動建立（亞太區），並套用 migrations、建置前端、部署 Worker 與 Secrets。之後 main 有程式更新會自動重新部署。
>
> 以下為手動（命令列）部署方式。

1. **LINE Developers**
   - 建立 Provider，底下建立 Messaging API channel「保險小助理」（之後再建「保險小管家」）。
   - Webhook URL：`https://<worker 網址>/line/webhook/assistant`，開啟「Use webhook」與「Webhook redelivery」，關閉自動回應訊息。
   - 建立 LINE Login channel 並新增 LIFF app（endpoint 為 `apps/web` 部署網址），記下 LIFF ID 與 channel ID。
2. **Cloudflare**（需 Workers 付費方案）
   ```bash
   cd apps/api
   npx wrangler d1 create ia-db --location apac       # 將 database_id 填入 wrangler.toml
   npx wrangler r2 bucket create ia-files --location apac
   npx wrangler queues create ia-jobs
   pnpm db:migrate:remote
   node ../../scripts/gen-secrets.mjs                 # 產生金鑰，務必另外安全保存
   npx wrangler secret put FIELD_KEYS                 # 其餘：BLIND_INDEX_KEY, JWT_SECRET, BOOTSTRAP_CODE,
                                                      # LINE_ASSISTANT_CHANNEL_SECRET, LINE_ASSISTANT_ACCESS_TOKEN,
                                                      # LINE_LOGIN_CHANNEL_ID, STT_API_URL, STT_API_KEY, STT_MODEL
   VITE_LIFF_ID=<LIFF ID> pnpm --filter @ia/web build   # 先建置前端
   pnpm deploy
   ```
   LIFF endpoint URL 設為 `https://<worker 網址>/`（根目錄；LIFF 會把 `liff.line.me/<ID>/cases/…` 接在 endpoint 後面，設成 /today 會讓深層連結失效），Scope 勾選 `openid`、`profile`。
3. **綁定業務員**：用自己的 LINE 加「保險小助理」好友，傳 `綁定 <BOOTSTRAP_CODE>`。綁定後此代碼即失效（只能綁定一位擁有者）。
   - **協助者**（家人、助理）：業務員在小助理傳「邀請協助者」取得 24 小時有效的一次性邀請碼，對方用自己的 LINE 加好友後傳 `加入 <邀請碼>`。協助者與業務員共用同一份資料、同收每日總表與即時提醒，後台二階段驗證各自設定；不能再邀請別人。上限 3 位，業務員傳「移除協助者」全部移除、傳「協助者」查看人數。
4. **圖文選單**：以 `scripts/richmenu-assistant.json` 建立（需 2500×1686 的選單圖片）。

## 安全注意

- `FIELD_KEYS` 遺失將無法解密任何敏感欄位；輪替金鑰時新增版本號（例如 `{"1":"…","2":"…"}`），新資料以最大版本加密，舊資料仍可解密。
- 個資匯出、檢視完整身分證號／地址需二階段驗證，並寫入稽核日誌（`audit_log`）。
- 推播內容不含病況、身分證號、保單號；可在設定開啟「隱私模式」遮蔽姓名與金額。

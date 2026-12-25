# 路線圖

> 本 repo 後續工作的單一真相源。做完一項，就在同一個 commit 刪掉那一列；新工作只加在這裡。
> 現況段的數字是 2026-10-30 依 `main` 查的快照，開工前先重查 GitHub。

## 現況
本 repo 是 html-anything（agentic HTML 編輯器與渲染平台）的維護 fork。CI、CodeQL、Fork maintenance、Upstream check 為 success，Dependabot 與 code scanning 告警 0 筆，Issues 停用、open PR 0 筆（2026-10-30 `gh` 查詢）。Dependabot 歷史 4 次失敗 run（vite run 39534396371、39580268072、39581085662；source-map-js run 37601207401）原因已查明並記錄於 `docs/fork/DECISIONS.md`（皆為 `security_update_not_possible`，已由本 fork 的依賴覆寫與 workspace devDependency 修復，目前 open alerts 為 0）。

## 近期：可以直接動手
| 項目 | 為什麼 | 驗收方式 | 建議執行者 | 證據 |
| --- | --- | --- | --- | --- |

## 中期：等條件成立再做
| 項目 | 觸發條件 | 驗收方式 | 建議執行者 | 證據 |
| --- | --- | --- | --- | --- |

## 刻意不做
| 不做什麼 | 理由 | 什麼情況下重新考慮 |
| --- | --- | --- |
| 僅為新鮮度提高 `requirements-dev.txt` 的 pytest 9.1 下限 | 保留已驗證的相容範圍；9.1.0 與現行 9.2.0 均通過 fork gate，以 `freshness-hold` 記錄政策，仍允許安裝新版 | 測試開始使用 pytest 9.2 以上專屬 API 或設定時 |
| 把 `requirements-dev.txt` 的 ruff 下限從 0.16 提高 | 程式不需要 0.17；`ruff check --select E9,F tools tests` 在 0.16.10 與 0.17.2 皆通過，已以 `freshness-hold` 標註（`requirements-dev.txt:2`、`docs/fork/DECISIONS.md:216`） | 程式需要只有 ruff 0.17 以上才有的規則或設定 |

## 維護方式
- 上游已改成另一個產品 OpenMotion，不再跟進（`docs/fork/DECISIONS.md` 2026-12-25）。`Upstream check` 每週只列報告，轉 failure 代表檢查本身壞掉。
- 程式變更須通過 `next/` 下的 `npm test`（vitest）、`npm run typecheck`（tsc）與根目錄 `pytest`；skills 的 tar 解包只把相對、正斜線路徑交給 tar（不再傳絕對 `-C`），GNU tar 與 bsdtar 都能跑，TEMP 含 `	om` 這類段也不受影響（REVIEW.md C-1），Git Bash 與 PowerShell 都能跑（見 `docs/fork/DECISIONS.md` 2026-11-10 上游審查段）。

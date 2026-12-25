# 上游維護

## Remote

- Fork：`origin` → `https://github.com/SanHsien/html-anything.git`
- 原作者：`upstream` → `https://github.com/nexu-io/html-anything.git`
- 追蹤分支：`main`

## 檢查新提交

```powershell
git fetch upstream main
python tools\check_upstream_updates.py --strict
```

工具以 `tools/upstream_baseline.json` 的 `reviewed_through` 為起點，列出所有未審查提交。
有新提交或檢查失敗時，`--strict` 回傳非零；排程 workflow 也會因此明確失敗。

## 審查清冊

每次只做一次批次審查：

1. 讀 commit 主旨與變更檔案（open PR 必須讀 diff，禁止只憑標題／「等上游定案」結案）。
2. 判斷是否與 fork overlay、Windows gate、`scripts/guard.ts` 或測試衝突。
3. 可直接同步的提交用 merge；只需要部分修正時 cherry-pick 或最小重做。
4. 跑 `pwsh -NoProfile -File tools\dev_check.ps1`。產品檔有動再跑 `pnpm exec tsx scripts/guard.ts` 與對應 typecheck／test。
5. 在 `docs/fork/DECISIONS.md` 記錄採用／略過理由（須引用具體檔案與衝突點）。
6. 驗證完成後才把 baseline 推進到已審查的完整 40 字元 SHA。

Baseline 代表「已審查」，不代表「全部已合併」。

2026-10-10 已逐筆審查 PR #161 與 issue #160，commit 水位仍為 `553ed98`。PR #161 的 Antigravity 新功能待 Windows 協定驗證；issue #160 的 PNG 靜默截斷已確認為本 fork 缺陷，產品修補仍待完成。即使 upstream checker 不再列出這兩筆，不能把審查水位當成缺陷已修復；待辦與驗收範圍見 `DECISIONS.md` 同日 upstream 條目。

**四個面向都要看，不是只看 commit**：commit、open PR、open issue、上游分支。

README 衝突的解法：保留頂部 overlay，把上游新產品說明留在英文 `README.md`。不要把公開入口改成繁中主檔。來源與授權 credit 留在 README 與 `NOTICE.md`。

`scripts/guard.ts` 與 `.github/workflows/ci.yml` 的產品指令是契約。merge 上游時若這兩份一起改，要對照，不要弄丟 fork overlay workflows。

## 2026-08-28：fork 起點

本 fork 自上游 `main` `c31204544230578ac814026fecc153c6e36587ae` 建立。此 SHA 設為第一個 `reviewed_through`。
之後的上游 commit 才需要進入審查清冊。

建置當下 GitHub 上已有 open PR（最高編號 144）與 open issue。**本輪沒有逐筆讀那些 diff**，所以 baseline 不寫 PR／issue watermark。下次上游審查從現有 open items 開始，不要假設「編號比 144 小的都已看過」。


## 2026-08-29：PR 與 issue 面向真的接上排程（水位仍刻意留空）

在此之前，本檔寫著「四個面向都要看」，但 `tools/check_upstream_updates.py` 只讀
`reviewed_through`——PR 與 issue 沒有任何程式在看，每週的排程報告卻是綠的。那不是「查過沒發現」，
是根本沒查。

已補上（比照 `SanHsien/harness-guard`）：

- 用 `gh <pr|issue> list --state all` 列出水位以上的項目。`--state all` 是刻意的：**開了又關、
  沒有合併**的 PR 永遠不會出現在 commit 軸上，而那正是「上游拒收、但可能對本 fork 有價值」的一類。
- `gh` 無法列舉時回 `None` 而不是 `[]`，報告寫「Not checked」並 **fail closed**（exit 2）。
  「沒查到」和「沒有」在綠色報告裡長得一樣，只有一個是真的。
- `upstream-check.yml` 補 `GH_TOKEN: ${{ github.token }}`。少了它，`gh` 在 Actions 裡沒有憑證，
  紅燈的意思會變成「檢查器壞了」而不是「上游有東西」。

**`reviewed_pr_through` 與 `reviewed_issue_through` 仍然不寫。** 那個 triage 真的還沒做；補上數字
等於把未分類的待辦洗成已審查，正是這份紀錄要防的事。缺欄位＝水位 0，所以排程的第一次執行會把整份
待辦清單列進 step summary——**那份清單就是後續 triage 的工作單，這支檢查會是紅的直到做完為止。**

2026-08-29 實查：PR 76 筆（最高 `#145`）、issue 62 筆（最高 `#141`）。


## 2026-08-30：初次 triage 完成，PR／issue 水位落地

上一節說「本輪沒有逐筆讀那些 diff，所以 baseline 不寫 PR／issue watermark」。**本輪做完了。**

- commit：`c3120454`（不變——上游 0 個新 commit，本 fork 在 `upstream/main` tip 上）
- PR：**#145**、issue：**#141**

判準與逐項證據見 [`DECISIONS.md`](DECISIONS.md) 2026-08-30 條目。要點：本 fork **有** 14 個
`next/src/lib/` 底下的分歧產品檔，所以不能套用「產品碼與上游相同」那套結構性論證，13 筆關閉
未合併的 PR 是逐筆比對重疊檔判定的——10 筆零重疊，`#119` 已涵蓋，`#106`／`#127` 不引用並各自
記了觸發條件。


## 2026-09-30：第二輪 triage 完成，水位推進到 `553ed98`

- commit：1 筆（#129）採用；PR 水位 **#159**（9 筆）、issue 水位 **#158**（4 筆）。
- 詳見 [`DECISIONS.md`](DECISIONS.md) 2026-09-30 條目。

## 2026-10-24：第三輪 triage 完成，水位推進到 `975fb3b`

- commit：4 筆（#142、#135、#94、#149）採用，因無共同祖先改用 cherry-pick；PR 水位 **#162**（#162 未合併、不採用）、issue 水位 **#160**（無新項目）。
- 詳見 [`DECISIONS.md`](DECISIONS.md) 2026-10-24 條目。

## 2026-11-10：第四輪 triage 完成，PR 水位 #207、issue 水位 #188

- commit：0 筆，`reviewed_through` 維持 `975fb3b`。
- PR 38 筆：35 筆 base 是 `feature/motion`、`refactor/odsuite` 或其衍生分支（OpenMotion 開發線），`main` 沒有這些內容，不採用；#163（Hermes adapter）與 #165（README 同步）是 open 且 base 為 `main`，延後到合併後經 commit 軸抵達；#167 是把 `main` 根目錄換成 OpenMotion 的 draft，列為高風險監看。
- issue 6 筆：#164（Windows GNU tar 解包失敗）在本 fork 重現並已修，其餘 5 筆屬 OpenMotion。
- 詳見 [`DECISIONS.md`](DECISIONS.md) 2026-11-10 條目。上游此後若出現 `main` 的大量 commit，先讀該條目 #167 的重看條件。

## 2026-12-25：上游已換成 OpenMotion，停止跟進

- 上游 `main` 自 2026-11-11 起是另一個產品，repo 改名為 `nexu-io/openmotion`；946 筆 commit（至 `ce1962a`）整批不採用。
- 水位：PR #1468、issue #1457（整批略過，未逐筆審查）。
- 理由與重看條件見 [`DECISIONS.md`](DECISIONS.md) 2026-12-25 條目。

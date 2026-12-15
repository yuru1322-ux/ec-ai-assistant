# Claude Code Handoff

This file is the single source of truth for AI-agent instructions on this
project, shared by Claude Code and Codex (`AGENTS.md` at the repo root points
here). Update this file when a rule changes; do not fork the content into a
separate Codex-specific copy.

## Project Purpose

This project automates BUYMA listing preparation from Google Sheets product URLs. It reads product rows, scrapes official EC product pages with Playwright, downloads product images, generates BUYMA listing copy with the OpenAI Responses API, calculates BUYMA pricing, and writes results back to Google Sheets.

## Read First

Read these files before changing code:

1. `README.md`
2. `docs/project-overview.md`
3. `docs/spreadsheet-spec.md`
4. `docs/pricing-rules.md`
5. `docs/scraper-guide.md`
6. `docs/buyma-generation.md`
7. `docs/known-issues.md`
8. `prompts/buyma-generation.md`
9. Relevant files under `src/`

For BUYMA listing work (browser), read `docs/buyma-listing.md`.

Current code is authoritative when README or older notes disagree with implementation.

## Environment

Verified on this Mac on 2026-08-17:

- Node.js v24.19.0 at `/usr/local/bin/node` (official LTS installer)
- npm 11.17.0 at `/usr/local/bin/npm`
- Playwright Chromium revision 1228 installed and launch-verified
- Dependencies installed with pnpm and matching `pnpm-lock.yaml`

`node` and `npm` are on `PATH`. Do not use a bundled or cached Node runtime from
another tool. Do not run `npm install`; dependencies already match the lockfile.

## Commands

Setup commands, safe to run:

```bash
cd /Users/yuika/Documents/EC
npm run playwright:install   # only when Chromium is missing
npm run auth:google          # only when the OAuth token is missing or expired
```

Pipeline command, requires explicit user permission:

```bash
npm start                    # scrapes, calls OpenAI, and writes to the live sheet
```

`npm start` runs `src/index.js`, which writes D-M columns on the live spreadsheet.
Never run it for verification. See `Safety Rules For Verification`.

## Row Range Control

`START_ROW` and `END_ROW` in `.env` decide which sheet rows are processed.
An empty `END_ROW` means "process every row to the end of the sheet".

Rules:

- Never run the pipeline while `END_ROW` is empty.
- Never assume a row range, and never treat an empty `END_ROW` as permission to
  process everything. Ask the user which rows to process and wait for an explicit
  answer before running anything.
- Treat the range as a per-run setting, not a fixed configuration value. Set it to
  the rows the user named for that run.
- For a first test, set `START_ROW` and `END_ROW` to the same single row.
- Re-confirm the range with the user whenever new product rows are added.

```env
START_ROW=2
END_ROW=2
```

## Entrypoint

- Main process: `src/index.js`
- Google OAuth: `src/googleAuth.js`
- Google Sheets I/O: `src/sheets.js`
- Scraping dispatcher: `src/scraper.js`
- Pricing: `src/pricing.js`
- OpenAI generation: `src/openaiClient.js`
- Prompt: `prompts/buyma-generation.md`

## Main Features

- Reads rows from Google Sheets.
- Skips rows whose status starts with `完了`.
- Uses shop-specific scrapers when available.
- Downloads images into `images/{spreadsheetRowNumber}/`.
- Generates BUYMA titles, product comment, and product details as JSON.
- Writes D-M columns only.
- Calculates GBP-based costs, international shipping, listing price, and profit rate.
- Handles EUR product price conversion to GBP using `EUR_GBP_RATE`.
- Saves Self-Portrait garment measurement screenshots as `size_guide.jpg`.
- Appends a record-only block to column F with men's/women's judgement and per-size
  stock (`src/stockGender.js`). This block is never copied into the BUYMA product comment.

## Important Prohibitions

- Do not edit A/B/C/N columns in Google Sheets.
- Do not commit `.env`, OAuth JSON, tokens, `images/`, `logs/`, or `node_modules/`.
- Do not expose API keys, OAuth secrets, refresh tokens, or sheet credentials.
- Do not infer missing product facts.
- Do not auto-confirm price or currency when price/currency is unavailable or unsupported.
- Do not change pricing formulas unless explicitly requested.
- Do not replace shop-specific image extraction with broad `document.images` fallback.
- Do not bypass Cloudflare, Akamai, bot protection, or access controls.
- Do not run bulk sheet updates before a one-row test.
- Do not run `npm start` or `src/index.js` without explicit user permission.
- Do not run the pipeline with an empty or assumed `END_ROW`. Confirm the target
  rows with the user first. See `Row Range Control`.
- Do not include execution, write, or delete operations in verification commands.
- Do not commit or push unless explicitly requested.

## Safety Rules For Verification

These rules apply to environment checks, syntax checks, and read-only tests.

1. Do not `require` or execute `src/index.js` for verification. Loading it starts
   `main()`, which writes `処理中` to column H on the live sheet.
2. Do not run `npm start` without explicit user permission.
3. Do not include any command that can trigger `main()` in a verification command.
4. Any operation that can write to the live spreadsheet is allowed only when the
   user has explicitly said it may be run.
5. Read-only checks must use read-only Google Sheets APIs such as
   `spreadsheets.values.get`, `spreadsheets.get`, and `readSettings()`.
   Do not use `values.update`, `values.batchUpdate`, `updateStatus()`, or
   `writeResult()` for verification.
6. Before presenting a verification command, confirm line by line that it contains
   no execution, write, or delete operation. Do not rely on a warning comment that
   tells the user to skip a dangerous line.

Modules that are safe to load for verification because they have no side effects
on load:

```text
src/config.js
src/sheets.js
src/pricing.js
src/scraper.js
src/openaiClient.js
src/images.js
src/shops/*.js
```

`src/index.js` and `src/googleAuth.js` call `main()` on load and must not be
required for verification.

## Google Sheets

The active sheet columns are:

A 商品URL
B ブランド名
C 備考欄
D 原価（GBP）※入出力兼用（下記参照）
E 商品名
F 商品説明
G 画像ファイル名
H ステータス
I カテゴリー
J 原価＋ショップ配送料（GBP）
K 国際送料（GBP）
L 出品価格（円）
M 利益率
N 情報取得元URL

The `設定` tab provides runtime settings such as `GBP_JPY_RATE`, `BUYMA_FEE_RATE`, `CONSUMPTION_TAX`, and `EUR_GBP_RATE`.

### D列（原価）の入出力兼用について

D列はプログラムが原価（GBP）を書き込む出力列であると同時に、A列サイトから価格が
取得できない場合にユーザーが原価を手入力する入力列でもあります。

- A列から価格が取得できた場合は、その値を優先し、D列の手入力値は無視します。
- A列から価格が取得できない場合のみ、D列の手入力値（GBPまたはEUR）を読み取り、
  GBPに換算して使用します。
- 採用した原価はGBP換算後の数値としてD列に書き戻されます。EUR入力は初回実行後、
  GBPの数値に置き換わります。

### N列（情報取得元URL）について

N列はA/B/C列と同様の**入力列**です。プログラムはN列に書き込みません。

- A列サイト（Moncler公式など）が画像利用を許可していない、またはbot対策で
  取得不能な場合に、クライアントが共有する別ECサイトの商品ページURLを入力します。
- N列にURLがある行は、A列サイトからの画像取得を行わず、N列URLのページから
  画像を取得します。
- N列URLの**価格は絶対に原価として使用しません**。N列は別の店の商品ページであり、
  そこに表示される価格はその店の売価であって仕入れ原価ではないためです。価格・通貨は
  常にA列由来の値のみを使用します。
- ショップ送料・国際送料の判定（ショップ名の解決）は必ずA列URLで行います。
  N列URLでショップ判定してはいけません。

## BUYMA Generation

Always use `prompts/buyma-generation.md`. Output JSON has exactly:

```json
{
  "title": "",
  "titleCandidates": [],
  "description": "",
  "productDetails": ""
}
```

Current sheet title behavior: column E receives up to five generated title candidates joined by newlines. The original scraped product name is kept internally as `scraped.name`.

## Shop-Specific Scrapers

Current shop files are in `src/shops/`:

- `vivienneWestwood.js`
- `collardManson.js`
- `labStoreWorld.js`
- `hobbsLondon.js`
- `ilDuomo.js`
- `tedBaker.js`
- `sisterJane.js`
- `zalando.js`
- `harveyNichols.js`
- `selfPortrait.js`
- `phaseEight.js`
- `selfridges.js`

Do not weaken these dedicated paths. For Selfridges, automatic scraping is intentionally disabled and should stop with `要確認：Selfridgesページ取得不可`.

## Template Image Composer

`composer/` is a separate tool that pastes background-removed product images from
`images/{row}/` onto brand templates and saves `images/{row}/template_01.jpg`.
It reads the sheet (B, C, I columns) with `values.get` only and never writes to it.

- Rules live in `docs/template-composition.md`. Add each brand/category rule there when
  the user gives it; do not invent rules for categories the user has not specified.
- Its dependencies (`sharp`, `onnxruntime-node`) are installed in `composer/` only.
  The root `Do not run npm install` rule still applies to the project root.
- `composer/models/` (BiRefNet, ~1GB) and `composer/cache/` are git-ignored.

## BUYMA Listing (Claude in Chrome)

The third process, after scraping (`npm start`) and template composition (`composer/`),
is filling the BUYMA listing form in the user's logged-in Chrome. The full procedure and
per-field rules are in `docs/buyma-listing.md`.

- Stop at 下書き保存. Never press 「入力内容を確認する」 (the publish path).
- One listing at a time. No rapid or bulk BUYMA access (account-restriction risk).
- Relisting a product that is already listed is normal (listings go stale); do not ask first.
  Give the new listing a title that differs from the existing one.
- Open each listing in a new tab. BUYMA's "Leave site?" prompt blocks in-tab navigation
  and tab closing; ask the user to close finished tabs.

## Commit And Push

Before commit or push:

1. Run `git status --short --branch`.
2. Confirm changed files are only the requested files.
3. Do not include credentials or generated image/log files.
4. Commit and push only when the user explicitly asks.


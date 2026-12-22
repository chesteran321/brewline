# 字體子集 / Font subsets

| 檔案 File | 來源 Source | 範圍 Glyphs |
|---|---|---|
| `site/title.woff2` | Noto Serif TC 700（`@fontsource/noto-serif-tc`） | ASCII、首頁標題、`seed/products.json` 的 `name_zh` |
| `site/code.woff2` | Barlow Condensed 600（`@fontsource/barlow-condensed`） | ASCII |

以 fontTools `subset`／`merge` 製作。新增商品名稱後若有缺字，頁面會退回系統字體；要補字就重做子集。
Built with fontTools. Missing glyphs fall back to system fonts; rebuild the subset to add them.

授權 License：SIL OFL 1.1（同目錄的 `*-OFL.txt`）。

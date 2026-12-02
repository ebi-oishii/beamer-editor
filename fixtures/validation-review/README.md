# Issue #228 の比較検証

比較元は `main` の `b432ec4`。両方の CLI で同じパスのデッキと画像を使った。環境は macOS arm64、Tectonic 0.17.0、Chrome 158.0.8127.91 と VS Code 1.148.0 の一時プロファイル。初回の確認後、`wrap` のテキスト幅だけを `0.200` から `0.420` に変更した。

`lint`、`check`、`preview-check --layout` の終了コードと、stdout・stderr の JSON を、`verify --report` に保存した各コマンドの結果と照合した。全試行で一致した。

| 入力・フレーム | 確認結果 |
|---|---|
| `layout` の `overlap` | `check` の `canvas-overlap` は `info`。PNG で図に文字が重なる箇所を確認した |
| `layout` の `overflow` | lint の `L012`、Tectonic 実測の `canvas-overflow`、ブラウザーの `B002` はいずれも `warning`。PNG で文字が右端からはみ出すことを確認した |
| `layout` の `wrap` | 機械検査の診断は両版で 0 件。編集プレビューの PNG と PDF 組版画像で、`Awaiting review` の折り返しと幅変更後の 1 行表示を確認した |
| `missing` | lint とプレビューの `L004`、ブラウザーの `B001` は `error`。Tectonic は `E_COMPILE` と `L004` を stderr に出して終了 2。PNG の画像位置にも欠落が見える |
| ブラウザー実行ファイルが存在しない `missing` | `verify` は終了 3。ブラウザー検査は `unavailable` で、確定済みの `L004` は要約に残った |

### AI に渡す量

診断ログは、従来の 3 コマンドの UTF-8 出力（stdout と stderr の合計）と `verify --json` の出力を比較した。画像取得の JSON も毎回渡す場合の変更後の合計を併記する。実際の AI セッションのトークン数・対話ターン数は測っていない。

| 試行 | 従来の診断ログ | `verify` の要約 | 要約と画像取得 JSON の合計 |
|---|---:|---:|---:|
| 初回 | 4,001 B | 1,465 B | 3,531 B |
| 局所変更の再確認 | 4,025 B | 1,472 B | 2,668 B |
| 欠落画像 | 7,085 B | 1,646 B | 3,586 B |

### 同じ目視範囲での画像枚数と操作回数

両版で初回は同じ 4 フレーム、局所変更後は `wrap` だけを確認した。従来版は VS Code の「現在のスライドをプレビューに表示」で対象を 1 フレームずつ開き、対象ごとに画面を撮影した。変更後は `preview-check --capture` で対象を撮影した。PDF 画像の取得には両版で `deck snapshot` を使い、再確認では両版とも `--frame wrap` を付けた。

| 試行 | 取得・閲覧した画像（従来 → 変更後） | 結果を取得する操作（従来 → 変更後） |
|---|---|---|
| 初回（4 フレーム） | 各 8 枚（編集プレビュー 4、PDF 4） | 12 → 3 |
| 局所変更後（`wrap`） | 各 2 枚（編集プレビュー 1、PDF 1） | 6 → 3 |

操作は、診断 CLI の呼び出し（従来 3 回、変更後 1 回）、開いたデッキでの対象表示と撮影（従来は各フレームにつき 2 回、変更後はまとめて 1 回）、PDF 画像取得（各 1 回）を数えた。画像を開く操作は表の枚数に対応する。CLI の内部実行時間や、AI セッションの対話ターン数は測っていない。

変更後に `wrap` だけを指定して取得した PNG は、同じ保存版の全ページ撮影に含まれる `wrap` とバイト単位で一致した。変更後の編集プレビュー PNG は 971×546、両版の PDF 組版画像は 1600×900 だった。全ページを再確認する場合の画像枚数は、このデッキでは両版とも 8 枚になる。

## 再現手順

両方の checkout から同じ保存版を参照する。比較用ディレクトリにこの fixture の `.slide.tex` と `image.png` を `fixtures/validation-review/` の下にコピーし、`packages/core/resources/` の下に `deck-managed-header.tex` と `deck-canvas-preamble.tex` をコピーする。レポートの `details` を、個別実行の終了コードおよび各ストリームの JSON と比較する。

```sh
deck() { pnpm --silent --filter @beamer-editor/cli deck "$@"; }
input=/absolute/path/to/comparison/fixtures/validation-review/layout.slide.tex
out="$(mktemp -d)"
engine=/absolute/path/to/tectonic

# 比較元の checkout。終了 1 は fixture の期待値
deck lint "$input" --json >"$out/lint.json"
deck check "$input" --tectonic "$engine" --json >"$out/check.json" 2>"$out/check-error.json"
deck preview-check "$input" --layout --json >"$out/preview.json"

# 変更後の checkout。初回は全フレームを確認する
deck verify "$input" --layout --tectonic "$engine" --report "$out/details.json" --json
deck preview-check "$input" --layout --capture "$out/preview-images" --json
deck snapshot "$input" --tectonic "$engine" -o "$out/pdf-images" --json
```

従来版の目視確認では、VS Code の編集プレビューで各対象を開いて撮影し、同じ保存版に `deck snapshot` を実行する。同じディレクトリにデッキの複製を作り、`wrap` の `w=0.200` を `w=0.420` に変えて再実行する。従来版の編集プレビューでは `wrap` を表示し、両版の `snapshot` と変更後の `preview-check --capture` に `--frame wrap` を加える。`missing.slide.tex` でも診断を照合する。欠落画像のため PDF 組版は失敗し、目視確認は編集プレビューで行う。

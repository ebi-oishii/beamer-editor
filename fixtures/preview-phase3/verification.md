# `deck verify` の比較検証

[Issue #228](https://github.com/ebi-oishii/beamer-editor/issues/228) の検証に、[画像と文字の配置](canvas-review.slide.tex)と[画像読み込み](image-review.slide.tex)のデッキを使う。前者は重なり、右側のはみ出し、1 行の予定の文が収まらないケースを含む。後者はファイルの欠落と、実在する不正な PNG を含む。

## 比較方法

同じ保存版を Tectonic 0.17.0 と Chrome 158.0.8127.37 で検査した。比較元は PR #229 の `0f972ce`。スキルの版が lint に影響しないよう、デッキ、画像、相対参照先の管理プリアンブルを、同梱スキルのない一時ディレクトリに同じ構成で置いた。

1. 比較元で `deck lint <file> --json`、`deck check <file> --json`、`deck preview-check <file> --layout --json` を実行する。
2. 同じ入力で `deck verify <file> -o <new-directory> --compile --visual --json` を実行し、`report.json` を比較元の構造化診断と照合する。旧 `check` に繰り返し出る lint 診断は一度だけ照合する。
3. 初回は全 PNG を確認する。影響が確定した再確認を想定し、別の新規出力先で `--visual-frame wrap` または `--visual-frame missing` を指定する。全体版と機械診断、終了コード、該当フレームの PNG が一致することを確認する。
4. 折り返しは `deck snapshot <file> -o <new-directory> --frame wrap` でも確認する。`deck verify` の画像は先頭オーバーレイの編集プレビューで、部分組版画像を差し込む前の状態を撮影する。

ログ量は、エージェントが通常読む CLI 結果の stdout と stderr の合計 UTF-8 バイト数で比較する。画像数は目視で開く編集プレビュー PNG の枚数で、従来の全ページ確認も同じ編集プレビューの画像を基準にする。往復数は機械検査のコマンド結果を受け取る回数で数える。必要時の詳細参照と PDF 組版画像の確認は、この測定の外で共通して行う。

## 結果

| 比較対象 | 旧 CLI 3 コマンド | `verify` 全画像 | `verify` 選択画像 |
| --- | ---: | ---: | ---: |
| 画像と文字の配置のログ | 3,921 B | 2,316 B | 1,864 B |
| 画像読み込みのログ | 7,692 B | 1,998 B | 1,703 B |
| ログ合計 | 11,613 B | 4,314 B | 3,567 B |
| 開く画像数の合計 | 7 | 7 | 2 |
| 機械検査結果を受け取る回数の合計 | 6 | 2 | 2 |

- `overlap` (2 枚目) は `canvas-overlap` の info が一致し、PNG で図と文字が重なっていることを確認した。`overflow` (3 枚目) は `L012`、`canvas-overflow`、`B002` の warning が一致し、PNG で図が右端で切れていることを確認した。`wrap` (4 枚目) には機械診断がなく、編集プレビューと PDF 組版の画像を開くと、1 行の予定の文が 3 行に折り返していた。
- `missing` (2 枚目) は `L004` と `B001`、`damaged` (3 枚目) は `B001` が一致した。それぞれの PNG で画像が表示されないことを確認した。組版の `E_COMPILE` と lint エラーによる終了コード 2 を維持し、`compile` は `failed`、後続の `tex-layout` は `not-run`、ブラウザー検査と画像取得は `completed` と記録された。
- `verify` の全画像版と選択画像版で機械検査の状態と詳細診断を照合した。PNG は 971 × 546 px で、選択した画像は全画像版の同じフレームとバイト単位で一致した。

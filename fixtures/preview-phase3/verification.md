# `deck verify` の比較検証

[Issue #228](https://github.com/ebi-oishii/beamer-editor/issues/228) の検証に、[画像と文字の配置](canvas-review.slide.tex)のデッキから4つの保存版を作った。Tectonic 0.17.0 と Chrome 158.0.8127.37 を使い、比較元は PR #229 の `375e271` とした。同梱スキルの版が lint に影響しないよう、デッキ、画像、相対参照先の管理プリアンブルを同じ構成で一時ディレクトリに置いた。

## 保存版と目視範囲

| ケース | 保存版の作り方 | 両手順で開く編集プレビュー PNG |
| --- | --- | --- |
| 初回 | `wrap` の `decktext` の幅を `w=0.700` にして1行に収める。`valid.png` は既存の正常画像 | `clean`、`overlap`、`overflow`、`wrap` の4枚 |
| フレーム内だけの変更 | 初回の `wrap` の幅を `w=0.170` に戻す。TeX の差分がこのフレーム内に限られ、参照素材も同じ | `wrap` の1枚 |
| 同名の共有画像の差し替え | フレーム内変更後の TeX を使い、`valid.png` の内容を [壊れた PNG](damaged.png) に差し替える。共通素材の変更として全体を確認 | 全4枚 |
| フレーム挿入 | フレーム内変更後の版と正常な画像を使い、`overlap` の前に `label=inserted` のフレームを挿入する。本文は `\includegraphics[width=0.3\textwidth]{missing-inserted.png}`。挿入によって変わるフレーム番号を全体で確認 | 全5枚 |

## 比較方法

1. 各保存版で `deck lint <file> --json`、`deck check <file> --json`、`deck preview-check <file> --layout --json` を実行する。
2. 同じ保存版で `deck verify <file> -o <new-directory> --compile --visual --json` を実行する。フレーム内だけの変更では `--visual-frame wrap` を加える。旧 `check` に繰り返し出る lint 診断は一度だけ数え、`report.json` と旧 CLI の診断内容、重大度、位置、フレームを照合する。
3. 両手順で表の範囲の画像を開く。旧手順の編集プレビュー目視は、比較元のレンダラー出力を別のブラウザーセッションに表示して撮影した。両手順の撮影に同じプレビュー UI と PNG の切り出し処理を使った。対応する PNG をバイト単位で照合する。
4. `wrap` の変更前後は `deck snapshot <file> -o <new-directory> --frame wrap` でも確認する。編集プレビューの画像は先頭オーバーレイで、部分組版画像を差し込む前の表示を撮影する。

ログ量は機械検査コマンドの stdout と stderr の合計 UTF-8 バイト数、往復数はその結果を受け取る回数で数える。共通の PDF 目視と、必要時に開く詳細レポートは別途確認する。

## 結果

| ケース | 旧 CLI のログ | `verify` のログ | 旧手順の PNG | `verify` の PNG |
| --- | ---: | ---: | ---: | ---: |
| 初回 | 3,921 B | 2,040 B | 4 | 4 |
| フレーム内だけの変更 | 3,921 B | 1,711 B | 1 | 1 |
| 同名の共有画像の差し替え | 8,973 B | 2,138 B | 4 | 4 |
| フレーム挿入 | 8,640 B | 2,081 B | 5 | 5 |
| 合計 | 25,455 B | 7,970 B | 14 | 14 |

4ケースの機械診断は一致し、機械検査結果を受け取る回数は12回から4回になった。同じ範囲の PNG は全て 971 × 546 px で、両手順でバイト単位で一致した。目視対象は両手順とも14枚だった。`verify` はフレーム内だけの再確認で1枚を指定でき、共通素材の変更や挿入後は全体撮影に戻せる。

- 初回の `overlap` では図と文字の重なりを目視し、`canvas-overlap` の info を確認した。`overflow` では右端で図が切れ、`L012`、`canvas-overflow`、`B002` の warning が出た。
- `wrap` は編集プレビューと PDF の両方で1行から3行に折り返した。対象フレームに機械診断はなかった。
- 同名の画像を差し替えると `overlap` と `overflow` の画像が消え、どちらも `L015` と `B001` が出た。
- 挿入後の2枚目 `inserted` は画像が欠落し、`L004` と `B001` が出た。`wrap` は4枚目から5枚目に移り、4枚目は `overflow` になった。
- 旧 `check` が `E_COMPILE` と lint エラーを返した2ケースでは、`verify` も終了コード2を返した。`compile` は `failed`、`tex-layout` は `not-run`、ブラウザー検査と画像取得は `completed` だった。

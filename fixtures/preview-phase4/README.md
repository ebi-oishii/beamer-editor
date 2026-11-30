# 第4段階の検証

比較元は PR #227 を含む main の `3ace48a`。組版は Tectonic 0.17.0、ブラウザー検査と VS Code の操作は macOS arm64 の一時プロファイルで実行した。

## 同じ保存版での組版と編集プレビュー

リポジトリのルートで実行する。`engine` には実際の Tectonic の絶対パスを指定する。`pnpm --silent` は pnpm の実行ログを抑えるため、終了コード 3 の場合も CLI の出力をストリームごとに JSON として解析できる。

```sh
deck_file="$PWD/fixtures/preview-phase4/custom-color.slide.tex"
engine=/absolute/path/to/tectonic
pnpm --silent --filter @beamer-editor/cli deck check "$deck_file" --tectonic "$engine" --json
pnpm --silent --filter @beamer-editor/cli deck preview-check "$deck_file" --json
pnpm --silent --filter @beamer-editor/cli deck preview-check "$deck_file" --frame custom-color --layout --json
pnpm --silent --filter @beamer-editor/cli deck preview-check "$deck_file" --frame clean --layout --json
DECK_PREVIEW_BROWSER=/nonexistent/chromium pnpm --silent --filter @beamer-editor/cli deck preview-check "$deck_file" --frame custom-color --layout --json
pnpm --silent --filter @beamer-editor/cli deck preview-check "$deck_file" --frame nonexistent-review-frame --layout --json
snapshot_dir="$(mktemp -d)/images"
pnpm --silent --filter @beamer-editor/cli deck snapshot "$deck_file" --frame custom-color --tectonic "$engine" -o "$snapshot_dir" --json
```

| 検査 | 期待値 | 実測 |
|---|---|---|
| `check` | PDF 組版成功 | 終了 0、診断 0 件 |
| `preview-check --json` | 両フレームを検査し、独自色にだけ情報診断 | 終了 0。2 フレームを検査し、`custom-color` の 17 行 3 列に `P004` が 1 件 |
| `--frame custom-color --layout --json` | 対象を 1 フレームに絞り、ブラウザー検査を完了 | 終了 0。ブラウザーの 4 検査は `completed`。`P004` は 17 行 3 列から 65 列までの範囲に 1 件 |
| `--frame clean --layout --json` | 診断のあるフレームを除外し、ブラウザー検査を完了 | 終了 0。frame 2 のみ、ブラウザーの 4 検査は `completed`、診断 0 件 |
| 存在しないブラウザーを指定 | ブラウザー検査は未実施。確定した情報診断は stdout で取得可能 | 終了 3。ブラウザーの 4 検査は `unavailable`、レンダラーと画像参照は `completed`。stdout の JSON に同じ `P004` と `checks[].message` の理由があり、stderr は空 |
| 存在しないフレーム名を指定 | フレーム指定の使用法エラー | 終了 3。stderr は `error.code` が `E_INPUT` の JSON、stdout は空 |
| `snapshot` と VS Code | PDF で独自色を確認し、編集ビューで色の差と元ソース位置を確認 | PNG の本文に `#123456` を確認。Webview の独自色の箇所は本文色 `#000000` を継承し、Problems に 17 行目の `P004` が表示された |

同梱スキルの手順で、この結果は「`custom-color` の TeX 組版は通過。編集プレビューでは 17 行 3 列の独自色 `ProjectInk` が未対応（P004、情報）。PDF では指定色を確認できたため TeX を保持」と報告できる。ブラウザーを利用できない実行では、同じ診断と「ブラウザー検査は未実施」を伝える。

## Issue #203 の現行版での確認

本体と追記 2 件の再現入力をパーサー、編集プレビューのレンダラー、lint に通した。自由配置は VS Code のコンテキストメニューと生成されたソースを確認した。宣言の表示を追加する PR #189 は比較元の main には含まれていない。今回の変更は名前付き色の診断。[Issue #203](https://github.com/ebi-oishii/beamer-editor/issues/203) · [PR #189](https://github.com/ebi-oishii/beamer-editor/pull/189)

| 項目 | 確認結果 |
|---|---|
| 段落途中の波括弧と空行 | `Lead text {\bfseries bold` から空行を挟む例は、空行で二段落になる。最初の段落に `Lead text` と `bold` が共存し、波括弧が表示される。宣言は生表示（`P003` / `L001`） |
| `\item` 内の宣言 | `\item \small A` の直後に `\item B` を置くと、`\small` は生表示になり、どちらの項目にもサイズが適用されない |
| 段組みに入る `\centering` | `columns` の前では命令が生表示になり、Issue の CSS による中央揃えの継承は発生しない |
| 継承宣言と自由配置 | `{\small` のグループ内と、前の段落に `\small` がある場合の両方で、移動先は `size=normal` の `decktext` になり、宣言はコピーされない |
| 最初の `\item` 前の内容 | `\small`、`\relax`、後続の文字列が消え、lint とプレビュー診断はいずれも 0 件 |
| 名前付き色 | main では `Red`、`navy`、`ForestGreen` は Chrome の CSS 色になり、`ProjectInk` は本文色になった。lint とプレビュー診断は 0 件。変更後は基本色表の外の名前を `P004` で通知する。`red` の表示と診断 0 件を回帰テストで確認 |
| `deckcanvas` を波括弧で囲む | 波括弧が本文に出る。外側の `\small` が後ろまで漏れるという症状は、宣言自体が生表示になるため発生しない |
| 片側の波括弧を自由配置にする | 開き側の `{\small` も閉じ側の `}` もメニューから移動でき、各々が `decktext` に単独で入る。いずれも移動後の `deck check` は終了 3（`E_COMPILE`）。開き側ではフレームの読み込み中に EOF、閉じ側では未定義の制御綴で停止した |
| 引数中のコメント・`\verb` | `\textbf{A % }` の次行の `B}` は太字の外に出る。TeX 組版は終了 0。`\textbf{\verb\|}\| A}` もプレビューでは早く閉じる。後者を fragile フレームで組版すると LaTeX は `\verb illegal in argument` を返した |
| 深い入れ子 | `\parbox` を 250、500、1000 重の波括弧で囲んだ `parseDeck` は 100 回平均で約 0.06、0.07、0.10 ms。Issue の秒単位の遅さは再現しない |
| `TexToken` の `brace` | 公開型と `texTokens('{\\small A}')` の戻り値を確認した。結果は `small` の `command` 1 件。波括弧オプションと `brace` トークンは main の公開型に存在しない |
| canvas オプション内のコメント | `deckimage` と `decktext` の複数行オプションに `% y=0.9 comment` または `% y=0.9, ] comment` を入れると、どちらも `canvas-unsupported-content`、`P003`、`L001`、`L014`。コメントを外すと編集可能な画像・テキストに戻る。コメント中に `]` がある例も Tectonic の組版は成功し、`check` は lint 警告により終了 1 |

VS Code の一時プロファイルで、診断表示 1 件とコンテキストメニュー操作 4 件の確認が通過した。

未実施の検証は Windows・Linux での実機操作と、外部 AI クライアントで新規セッションから同梱スキルを選択する試験。

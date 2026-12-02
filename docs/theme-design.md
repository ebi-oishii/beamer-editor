# スタイル設計(指定フォーマットへのその場対応)

ステータス: proposed decision / 最終更新: 2026-10-10

社用スライドなどで強制される特定のスタイル(色・フォント・ロゴ・フッター・表紙様式)を、**事前のテーマ整備なしに、渡されたフォーマットへその場で柔軟に合わせられる**ようにする設計。

前提となる判断(2026-07-14 確認):

- 実物の社用テンプレ(PowerPoint)があり、早めに使いたい
- 日本語フォントは Noto Sans CJK を標準とする
- **ツール専用のテーマパック形式は作らない。** スタイルはデッキごとに、その場で合わせる(本書の初版が提案したテーマパック案は「幾何まで変える本格テーマが必要になったら」の将来候補へ降格)
- **既存の Beamer テーマ(`.sty` + 画像)はそのまま読む(2026-09-05、#70)。** 会社・大学のテーマは `beamertheme<Name>.sty` と画像のフォルダとして配布され、プロジェクトへコピーして `\usetheme` / `\usepackage` で読むのが実態なので、その書き方をそのまま受け入れる(§2.1)

## 1. 原則: スタイルにも「サブセット + 生」の二層を適用する

本文の語彙と同じ構造をスタイルに持ち込む。

| 層 | 置き場 | ツールの理解 | プレビュー | PDF |
|---|---|---|---|---|
| **スタイル語彙**(§2) | `%% style` 領域 | 完全理解 | **即座に追従**(色・フォント・ロゴ・フッター) | 反映 |
| **生スタイル** | `%% preamble-extra` 領域とテンプレート `.sty` | 素通し(色・フォント・ロゴ・背景だけ標準記法から抽出) | 色・フォント・ロゴ・背景を近似で反映。それ以外は反映されない | **完全に反映** |

- スタイルは**デッキのソースに書く**。外部ファイル・レジストリ・インストールは不要。AI がその場で書け、diff で見え、git で一緒に運ばれる
- 本文の編集語彙(itemize・block・deckcanvas 等)はスタイルによって一切変わらない。AI・パーサ・SKILL.md の本文知識はスタイル非依存のまま
- 生スタイルの検証は本文の生ブロックと同じく TeX 側(`deck snapshot` / PDF)。「プレビューは意味の確認、PDF は体裁の確認」という役割分担(design.md 原則 5)をスタイルにも適用する

## 2. スタイル語彙 v1(`%% style` 領域)

ユーザー編集可能領域を 1 つ増やす。中身はツール管理プリアンブルが定義する `deck*` マクロ(予約名前空間・L016)なので、そのまま正しい LaTeX としてコンパイルできる。

```latex
%% style:begin
\deckcolor{structure}{0F62FE}
\deckcolor{alert}{DA1E28}
\deckfont{main}{Noto Sans CJK JP}
\deckfont{mono}{Source Han Code JP}
\decklogo[x=0.930,y=0.020,w=0.050]{assets/logo.pdf}
\deckbackground{assets/background.png}
\deckbackground[title]{assets/title-background.png}
\deckfooter{ACME Corp. — Confidential}
%% style:end
```

| コマンド | 意味 | TeX 側の実装 | プレビュー側 |
|---|---|---|---|
| `\deckcolor{役割}{RRGGBB}` | 役割色の変更。役割: `structure` `alert` `example` `text` `background` | `\setbeamercolor` 群 | CSS 変数(`--deck-structure` 等) |
| `\deckfont{main\|mono}{名前}` | フォント指定(名前参照。§4) | fontspec / xeCJK | `font-family`(ローカルフォントへフォールバック) |
| `\decklogo[x=,y=,w=]{path}` | 全フレーム共通のロゴ。座標はキャンバスと同じ正規化値 | 背景テンプレートへの絶対配置 | 各スライドへ絶対配置 `<img>` |
| `\deckbackground{path}` / `\deckbackground[title]{path}` | 背景画像。無印は全スライド、`[title]` は表紙(`\titlepage` を含むフレーム。`[plain]` も含む)だけで、表紙では無印より優先する。`title` 以外のオプションは L020。同じ枠は最後の指定が勝つ | 背景テンプレートの左上原点へ用紙いっぱいに配置。表紙の判定は `title page` テンプレートに掛けたフラグ(Beamer は背景テンプレートを本文の組版後に評価するので、同じページの背景が読める。`\pause` 等の重ね合わせでは各ページで立て直される) | 各スライド最背面の `<img class="deck-background">`。表紙フレームは表紙用があればそちら、無ければ全スライド用 |
| `\deckfooter{テキスト}` | フッター(左: テキスト、右: ページ番号) | 絶対配置のフッターバー | 各スライドへ絶対配置 |

設計上の制約: **v1 のスタイル語彙は幾何中立**(本文領域・タイトル帯の寸法を変えない)。ロゴとフッターは本文領域を消費しないオーバーレイとして実装する。これによりキャンバス座標系(subset-spec §2.8 の実測定数)とプレビューの幾何がスタイルに関わらず安定する。タイトル帯の高さやレイアウト自体を変える様式は v1 では生スタイル(preamble-extra)へ——プレビューの幾何がずれ得ることは既知の劣化として扱い、snapshot で検証する。

リント:

- **L020**: `%% style` 領域に語彙外の記述(不明なコマンド・不正な役割名・不正な色値・許容外のキー)。**error**(未定義マクロはコンパイルエラーになるため事前に検出する)
- ロゴ・背景画像の存在は L004、`deck*` の再定義禁止は L016 をそのまま適用
- **画像パス**: `\decklogo` / `\deckbackground` のパスは本文の `\includegraphics` や `deckimage` と同じく、画像パスはデッキのディレクトリ基準で、拡張子まで書く(`\graphicspath` や拡張子の省略は TeX では通るが、プレビュー・HTML 書き出し・lint が解決しないので使わない)。書いたパスに無く TeX なら拾うファイルがある場合、L004 が正しいパスを示す(VS Code では Quick Fix)
- **L024**(warning): 背景の指定(`\usebackgroundtemplate` / `\setbeamertemplate{background}` / `{background canvas}` / `\addtobeamertemplate{...}` の同名)が `%% preamble-extra` と `%% style` のどちらの中にもない(ツール管理プリアンブルの中、プリアンブルの管理領域の外・フレームの間・フレームの中)。ただしツール自身の背景テンプレートを持つ `deck*` マクロ定義(`\newcommand\deckX{...}` / `\def` / `\@namedef{deckX}` など)の本文は見ない。PDF には効くがプレビューは読まないので気づけるよう警告する。全スライド共通の背景は preamble-extra へ、表紙と本文で分けるなら `%% style` の `\deckbackground` を使う。`%% style` の中は L020 が報告するので L024 は重ねない
- **L025**(error): `\deckbackground` は deck-source-version を上げずにツール管理プリアンブルへ足したので、それより前に `deck init` したデッキには定義が無く、lint もプレビューも通るのに PDF だけが Undefined control sequence で止まる(定義だけ補っても古い `\deck@refresh@background` は背景を描かない)。`\deckbackground` を使う位置より前に定義が無ければ報告し、`deck init <file> --update-preamble` と同じ管理プリアンブルの差し替えを fix(VS Code の Quick Fix)として付ける。後から管理プリアンブルへ足すマクロも、現行の管理プリアンブルの定義から自動で対象になる(対応表は持たない。subset-spec §5 の L025)

### 2.1 テンプレート(`.sty` + 画像)の読み込み

会社・組織の Beamer テーマを、Beamer 標準の書き方のまま読む。専用の語彙・メタデータ・設定は無い。

- **配置**: デッキのディレクトリ配下に置く。デッキと同じディレクトリに `beamertheme<Name>.sty` と画像を置くか、`templates/<name>/` に一式(`.sty` と `assets/`)を置く。配下に限るのは、Webview のリソース許可とコンパイル時の CWD がデッキのディレクトリだから
- **指定**: `%% preamble-extra` に `\usetheme{Name}`(同じディレクトリ)または `\usepackage{templates/<name>/beamertheme<name>}`(サブフォルダ)を書く。テーマの README に書いてある行をそのまま貼れる
- **画像パス**: `.sty` 内の `\includegraphics` は TeX の規則どおりコンパイル時の CWD(= デッキのディレクトリ)基準。`templates/<name>/assets/...` のように書く
- **プレビュー**: `.sty` と preamble-extra から `\definecolor` / `\colorlet`、`\setbeamercolor` の structure・alerted text・example text・normal text・background canvas、`\setsansfont` / `\setmainfont` / `\setmonofont`、`\logo{\includegraphics...}`(`\pgfdeclareimage` + `\pgfuseimage` 含む)、`\usebackgroundtemplate` / `\setbeamertemplate{background}` / `{background canvas}` / `\addtobeamertemplate{background}` / `{background canvas}`(前・後どちらの引数の画像も背景とみなす)を抽出して近似する。書き方の揺れは吸収する: コマンド名と引数の間・引数どうしの間の空白・改行・`%` コメントは許す(空行は越えない。TeX が引数探索を `\par` で打ち切るのと同じ)、`\graphicspath{{images/}}` の探索ディレクトリはデッキのディレクトリ基準で先に探したあとに順に試す(デッキ配下に限る点は変わらない。L023 の判定も同じ)、`\newcommand{\bgimage}{bg.png}` / `\def\bgimage{bg.png}` と `\includegraphics{\bgimage}` の組は素の文字列に限って展開する。`\graphicspath` はプリアンブル全体で積み上がるので、複数のファイルにあれば供給元を区別せず連結して使う。`%% style` 領域はこれを上書きする。footline や表紙の様式など、それ以外は PDF 専用(近似の限界は Phase 6 のコンパイル画像で埋める)。PDF 形式の背景・ロゴはプレビューに出ない
  - **ブロックの見た目(#193)**: `\setbeamercolor` の block title / block body(alerted / example 含む)の fg・bg と、`\setbeamertemplate{blocks}[rounded][shadow=true]` / `[default]`・`\useinnertheme[shadow]{rounded}` の形も読む。title の bg は色帯、body の bg は色付きの箱になり、rounded は角丸、shadow は右下の影で近似する(寸法は Beamer の `beamerboxesrounded` に合わせた近似。帯と箱の間のグラデーションやブロックタイトルの文字サイズは再現しない)。継承は Beamer 既定の色テーマ(`beamercolorthemedefault.sty`)どおり: title の fg が無ければその種類の文字色(structure / alerted text / example text)、alerted / example の title・body は block title / block body を**継がない**。`%% style` 語彙は増やさない(ブロックの色は生スタイルの近似としてだけ扱う)
  - **色式とフォールバック**: 色名(xcolor の基本色・`\definecolor`・`\colorlet` の名前)と 6 桁の 16 進に加え、xcolor の混色 `a!p!b`・`a!p`(残りは white)・連鎖 `a!p1!b!p2!c`(左から順)を RGB の線形補間で読む。先に読むテーマが定義した色名は、後続のテーマと preamble-extra でも使える。補色 `-red`、`rgb:...` などのモデル指定、`structure.fg` のような色の参照、未定義の色名は読まない。解釈不能な `fg` に同じ部位の解釈済み背景色があれば、プレビューは黒・白のうちコントラストが高い方を使う。背景色が無い場合と空の `fg=` は既定の文字色のままにする。解釈不能な `bg` が有効な間は、同じ部位の背景と指定された文字色を描画せず、既定の表示を使う。後から `fg` だけを指定してもこの状態を維持し、解釈できる `bg` または空の `bg=` を指定すると保持していた `fg` が表示に戻る。
  - **色の解決順**: preamble-extra の記述順に `\definecolor` と `\colorlet` を処理し、直接読み込むテンプレートの色定義も読み込み位置で処理する。`\colorlet` は代入時点の色を保持する。`\setbeamercolor` の色式は、すべての色定義を処理した後の色名表で解決する。スタイル自体は、テンプレートを参照順に重ねた後に preamble-extra を適用する。
  - **ブロック配色の解除**: `\setbeamercolor*` は対象の title / body の先行する fg・bg を解除してから新しい指定を適用する。コマンド名と `*` の間、`*` と引数の間の空白・`%` コメントも読める。title では既定の親も解除し、fg がなければ通常の本文色を使う。空の `bg=` / `fg=` はそれぞれ背景色 / 文字色だけを解除する。これらの規則と解釈不能な背景の状態は複数の `.sty` と preamble-extra をまたいで引き継ぐ。
- **診断**: 参照先 `.sty` が無い(L022)、`.sty` が参照する画像が無い(L023)をデッキ側の参照行に出す。`\usetheme{X}` の不在は info(TeX 配布に含まれるテーマならコンパイルは通る)、パスで指した `\usepackage` の不在は warning
- **土台が拾うのは preamble-extra と `.sty` だけ**: 背景指定をそれ以外(ツール管理プリアンブルの中・プリアンブルの管理領域の外・フレームの間・フレームの中。`deck*` マクロ定義の本文を除く)に書くと PDF にだけ効く(L024。上記)。表紙だけ背景を変えたいときは `%% style` の `\deckbackground[title]{path}` を使う(土台の背景は全スライド用だけを持つ)
- **更新**: `.sty` や画像を変えるとプレビューと診断を作り直す(キャッシュは持たない)
- 見本: `fixtures/templates/corporate/` と `fixtures/templated.slide.tex`

## 3. 「この見本に合わせて」— AI によるその場対応

スタイル合わせを微調整モード(ai-protocol §7)と同格の通常タスクにする。事前準備は不要。

```
人間: この会社テンプレ(template.pptx / 見本.pdf / スクショ)に合わせて
エージェント:
  1. 見本から色(構造色・強調色)・フォント・ロゴ・フッター文言を抽出
     (pptx は zip+XML なので theme1.xml から色とフォントを機械抽出できる。
      画像見本なら vision で読み取る)
  2. ロゴ素材を assets/ へ配置し、%% style 領域を書く
  3. スタイル語彙で表現できない様式(表紙の帯・背景の飾り等)だけを
     preamble-extra に \setbeamertemplate 等で書き、使ったことを報告する
  4. deck snapshot の出力と見本を並べて比較し、2 回まで自律修正
  5. 報告: 反映した項目 / 生スタイルに落ちた項目 / lint・check 結果
```

- SKILL.md の指示パターン集に本パターンを追加する(ai-protocol §6)
- 同じ形式を再利用したいときは、`%% style` 領域 + preamble-extra + assets をコピーするだけでよい(スタイルの実体がソースにあるため)。頻用するならその雛形を `deck init` の選択肢に加える——これが「テーマ」の実体であり、専用の配布機構は要らない

## 4. フォントと日本語(CJK)

- 標準は **Noto Sans CJK JP**。`\deckfont` は名前参照であり、フォントバイナリはリポジトリに同梱しない
- 解決順: ローカルにあればそれを使い、無ければ `deck fonts fetch` が取得してキャッシュする(tectonic のパッケージ自動取得と同じ思想)。会社指定フォント(再配布不可が多い)は「名前参照 + 各自インストール」で扱い、不在は lint で検出
- プレビューは `font-family` のフォールバック指定で近似(プレビューは近似でよい)
- design.md §9 の CJK 未決事項はこの機構で解消する。default スタイルに Noto CJK を入れた時点で日本語 fixture を追加する

## 5. 実装への波及

| 箇所 | 内容 |
|---|---|
| subset-spec | `%% style` 領域と語彙表・L020(反映済み) |
| core(パーサ) | style 領域 → `DeckStyle` ノード(色マップ・フォント・ロゴ・フッター)。語彙外は L020 対象として保持 |
| ツール管理プリアンブル | `\deckcolor` 等の TeX 実装(deck-canvas-preamble と同じ方式で注入) |
| renderer | `DeckStyle` → CSS 変数 + ロゴ/フッターのオーバーレイ描画。幾何は `Theme`(theme.ts、実測定数)のままで独立 |
| ai-protocol / SKILL.md | §6 指示パターンに「見本に合わせて」を追加 |

## 6. ロードマップ(スタイルトラック)

Phase 5(VS Code シェル)と並行可。

| # | 内容 | 規模 | 依存 |
|---|---|---|---|
| S1 | スタイル語彙 v1: TeX 側 deck* スタイルマクロ + パーサの style 領域 + renderer の CSS 変数/ロゴ/フッター + `styled.slide.tex` fixture。**実装済み(2026-07-14)**。L020 の lint 化は Phase 2(パーサは語彙外を unknown-style の生ブロックとして保持済み)。TeX 側はフォント不在・不正値を DECKSTYLE 行としてログに出す | M | Phase 1 |
| S2 | Noto Sans CJK: `\deckfont` のフォント解決・`deck fonts fetch`・日本語 fixture。**実装済(2026-07-19)**。`deck-style-preamble.tex` に xeCJK 統合、`packages/cli` が Noto Sans CJK JP を取得・キャッシュ・配置、renderer は和文ローカルフォントへフォールバック。`fixtures/japanese.slide.tex` を tectonic で警告 0 コンパイル確認 | S〜M | tectonic |
| S3 | 「見本に合わせて」ワークフロー: pptx からの色・フォント抽出補助、指示パターンの SKILL 追加、実物の社用テンプレで実演 | S〜M | S1, S2, 実物の PPT |
| S4 | テンプレート(`.sty` + 画像)の読み込み(§2.1、#70): preamble-extra の `\usetheme` / `\usepackage` を解決し、標準記法から色・フォント・ロゴ・背景を抽出してプレビューへ、L022 / L023、`.sty` 変更の監視、`templated.slide.tex` fixture。**実装済(2026-09-05)**。コンパイル画像フォールバックと PDF 書き出しの一時ディレクトリへのテンプレート同梱は Phase 6 / #73 側 | M | S1 |
| S5 | 背景画像(#192): `%% style` の `\deckbackground` / `\deckbackground[title]`(表紙だけ別背景。TeX 側は `title page` テンプレートのフラグ)、土台の背景抽出の取りこぼし(空白・改行・`\addtobeamertemplate`・`\graphicspath`・パスのマクロ)の解消、プレビューに出ない背景指定の L024。**実装済(2026-10-10)** | M | S1, S4 |

将来候補(必要になったら): 幾何まで変える本格テーマ(タイトル帯高の変更等)。その場合はテーマごとの実測 metrics(`deck theme measure`)が必要になる——本書初版のテーマパック案はこの時の設計として保持する。

## 7. 未決事項

- `\deckfooter` のページ番号書式(`1 / 12` 形式か、表示切替フラグを持つか)→ S1 で決定
- 表紙(titlepage)の様式変更をどこまで語彙化するか(v1 は生スタイル送り、需要を見て `\decktitlestyle` 等を検討)
- pptx からの自動抽出の精度(theme1.xml の色は取れるが、レイアウト由来の色は vision 頼み)→ S3 で実測

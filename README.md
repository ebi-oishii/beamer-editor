# beamer-editor(仮称)

AI がスライドの叩き台を生成し、人間が微調整して完成させるワークフローのためのスライド作成環境。

人間と AI の「共通言語」として **Beamer のサブセット**をソース形式に採用する。ソースはそのまま正しい Beamer(LaTeX)としてコンパイルできるが、エディタはサブセットの範囲を構文として完全に理解し、**LaTeX コンパイルなしの即時 HTML プレビュー**と**限定的な GUI 操作**を提供する。

## 中核となる考え方

- **ソースファイルが唯一の真実。** AI・人間のテキスト編集・GUI 操作のすべてが同じソースを書き換える。
- **Beamer は「出力の体裁を保証する装置」。** プレビューは HTML による近似で、意味論の最終権威は常に TeX(書き出し PDF)にある。
- **段階的劣化。** サブセット外の LaTeX も書ける(壊れない)。ただしプレビューが部分コンパイル画像に、GUI 編集が「移動のみ」に劣化するだけで、最終 PDF の表現力は無制限。

## ドキュメント

| ファイル | 内容 |
|---|---|
| [docs/design.md](docs/design.md) | 全体設計・アーキテクチャ・技術選定と理由 |
| [docs/subset-spec.md](docs/subset-spec.md) | ソース形式(Beamer サブセット)の仕様 v1.1(キャンバス自由配置を含む) |
| [docs/ai-protocol.md](docs/ai-protocol.md) | AI 連携プロトコル(作業ループ・アドレッシング・微調整モード・SKILL.md 配布) |
| [docs/beamer-editor-additional-requirements.md](docs/beamer-editor-additional-requirements.md) | GUI・AI 連携・実行形態の追加設計判断(キャンバス前倒し・VS Code 1 本化・AgentAdapter) |
| [docs/theme-design.md](docs/theme-design.md) | スタイル設計(指定フォーマットへのその場対応・スタイル語彙・CJK フォント) |
| [docs/issues-to-resolve.md](docs/issues-to-resolve.md) | 要件レビューの指摘と解決状況 |
| [docs/development-plan.md](docs/development-plan.md) | 開発計画(マイルストーンとフェーズ、追加要件・レビュー統合の改訂版) |
| [docs/vscode-migration-plan.md](docs/vscode-migration-plan.md) | Phase 5のVS Code移植手順・責務分担・PR分割・GUI編集開始条件 |

## ステータス

実装中。**M1(読める)到達済み**。Phase 5 の VS Code 基盤は成立済みで、環境依存の項目は配布前スモークテストで確認する。進行中の作業は[GitHub の open pull requests](https://github.com/ebi-oishii/beamer-editor/pulls?q=is%3Apr+is%3Aopen)を参照。

- 実装済み: パーサ + AST(Phase 1)、キャンバス正規形フォーマッタ + lint 基盤 + canonical fixture property tests(Phase 2)、マクロ展開器(Phase 3)、HTML プレビュー + KaTeX(Phase 4)、スタイル語彙 v1(S1)、Noto Sans CJK 対応(S2)、VS Code 拡張スキャフォールド(VS-1)〜テーマ/a11y(VS-7)、CSP/Workspace Trust(VS-8)、テスト・`.vsix`生成・CI artifact(VS-9)、プレビュー上のキャンバス画像ドラッグ、CLI の `lint` / `format` / `outline` / `export` / `check`。
- `deck snapshot <file> -o <new-directory>` で実コンパイル結果をフレーム単位の PNG として確認できる(出力先は新規ディレクトリのみ。既存パスは `E_OUTPUT_EXISTS` で拒否する。詳細は [docs/ai-protocol.md](docs/ai-protocol.md) §4)。M2 実機確認は配布前のスモークテストとして継続する。

## 開発

```bash
pnpm install
pnpm test        # 全パッケージのテスト
pnpm lint        # biome
pnpm typecheck   # 全パッケージの tsc --noEmit
pnpm --dir apps/web dev       # renderer 動作確認用の dev ビューア
pnpm --dir apps/vscode build  # VS Code 拡張のバンドル(開発は F5)
```

### PDF 書き出し

ローカルに [Tectonic](https://tectonic-typesetting.github.io/) を用意すると、入力ソースを変更せずに PDF を書き出せる。

### HTML スナップショット

`deck export talk.slide.tex --format html` は `talk-html/index.html` に、現在のプレビュー相当の静的な HTML を書き出します。`file:` で直接開けますが、正式な TeX 出力ではありません。PDF 画像と raw TeX はプレビューと同じプレースホルダーになり、外部 URL の画像は閲覧時にネットワークを必要とします。複製するのはデッキ配下の PNG / JPEG だけで、それ以外の形式(PDF など)や見つからない画像をプレースホルダーにした場合(PDF の背景は描きません)は、該当する画像とフレーム番号を stderr に警告して終了コード 1 で終えます(`--json` では `placeholders` に列挙します)。正式な組版には PDF 書き出しを使ってください。

```bash
pnpm --dir packages/cli deck export talk.slide.tex --format pdf
# talk.slide.tex -> talk.pdf
```

`-o output.pdf` で出力先を指定できる。既存の PDF または HTML 出力ディレクトリを置き換える場合は明示的に
`--overwrite` を指定する。`--tectonic /path/to/tectonic` と `--json` も利用できる。

### 実コンパイル検査

`deck check` は入力を変更せず、静的 lint と Tectonic による実コンパイルを 1 回実行する。
Overfull とキャンバスの本文領域外・重なりをフレーム番号 / label 付きで報告する。

```bash
pnpm --dir packages/cli deck check talk.slide.tex
pnpm --silent --dir packages/cli deck check talk.slide.tex --tectonic /path/to/tectonic --json
```

診断なし（または情報のみ）は終了コード 0、警告は 1、lint エラーは 2、Tectonic・入出力・
使用法などの操作失敗は 3 で終了する。`--json` の操作失敗は stderr に出力される。
TeX のコンパイルエラー(Tectonic が TeX のエラーで止まった `E_COMPILE`)で、デッキに lint エラーがあれば、
原因の手がかりとしてそれも添え(テキストではメッセージの後、`--json` では `error.diagnostics`)、失敗の原因は
デッキ側にあるかもしれないので終了コードを 3 ではなく 2 にする。`deck snapshot` と
`deck export --format pdf` も同じ。Tectonic の起動の失敗・タイムアウト・TeX パッケージの取得の失敗・Tectonic の panic・TeX のエラー行が無い非 0 終了など
TeX のエラーでない `E_COMPILE` には添えず、3 のまま。終了コード 2 では通常 stdout に結果が出るが、この場合だけは
stdout が空で、エラーは stderr に出る(`--json` のときは `error.code` が `E_COMPILE`、lint エラーが
`error.diagnostics` の JSON)。`--json` では、stdout が空で stderr の JSON に `error` があるかで見分ける。

### 編集プレビュー検査

`deck preview-check` は保存済みの入力を HTML 編集プレビューと同じレンダラーで検査します。組版や成果物の書き出しを伴わない検査です。KaTeX が解釈できない数式 (`P001`)、生 LaTeX (`P003`)、描画例外 (`P002`)、編集プレビューが解決できない TeX 色名 (`P004`)、ローカル画像の欠落 (`L004`、`L015`、`L023`) とキャンバス画像の拡張子 (`L015`) を、フレームと分かる範囲のソース位置付きで返します。P004 は情報診断であり、CSS が同名を代替表示しても PDF と同じ色とは限りません。基本 19 色と同じ名前を TeX 側で再定義しても P004 は出ず、編集プレビューは所定の CSS 色を使います。PDF で有効な独自テーマ・色定義は診断だけを理由に変更せず、PDF で組版を確認します。ロゴと背景は描画時に選ばれる画像を検査します。VS Code では編集中の描画診断を Problems に表示します。

`--layout` は VS Code と同じ編集プレビューを Chromium 系ブラウザーに描画します。画像の読み込み失敗を `B001`、はみ出しを `B002`、編集対象の欠落を `B003` として返します。ブラウザーを自動検出し、`DECK_PREVIEW_BROWSER` で実行ファイルを指定できます。CLI は保存済みの入力を使い、部分コンパイル画像を差し込む前の HTML を、オーバーレイの最初のステップで検査します。

```bash
pnpm --dir packages/cli deck preview-check talk.slide.tex
pnpm --silent --dir packages/cli deck preview-check talk.slide.tex --frame intro --json
pnpm --silent --dir packages/cli deck preview-check talk.slide.tex --frame intro --layout --json
```

`--json` の出力を解析する場合は `pnpm --silent` で pnpm の実行ログを抑えます。CLI の終了コードはそのまま返ります。

`--frame` は `deck snapshot` と同じ `N`、label、`label:LABEL` を受け取ります。JSON は対象フレーム、診断コード、重大度、元ソースの行・列（1 始まり）、実行した検査と集計を stdout に出します。画像診断の `reference` は検査した画像パスです。文書全体に関わる診断の `frame` は `null` ですが、装飾画像には実際に選ばれたフレーム番号の `affectedFrames` を含め、`--frame` 時はそのフレームに使われるものだけを報告します。検査を完了した場合の終了コードは診断なし・情報のみが 0、警告が 1、診断エラーが 2 です。入出力・使用法のエラーでは 3 を返します。操作エラーの JSON は stderr に出ます。

`--layout --json` の `checks` には各検査の `name` と `status` が入ります。ブラウザー検査には、この検査範囲を表す `scope: "html-without-fragments"` が入ります。`completed` はその範囲の検査を完了した状態で、検出した問題は `diagnostics` に入ります。ブラウザーを起動できない場合や、画像の読み込みが 30 秒の制限内に確定しないなど、検査を完了できない場合は `layout`・`image-load`・`overflow`・`editable-elements` が `unavailable` になり、理由は各 `checks[].message` として stdout に出ます。ブラウザーが確定した診断も `diagnostics` に含めて stdout に出力します。この場合はエラー診断があっても終了コード 3 を返します。入力・使用法などの操作エラーの JSON は stderr を確認します。

### 検証結果の要約と編集プレビュー画像

`deck verify` は、保存済みのデッキに対する lint と編集プレビュー診断を `report.json` にまとめます。`--compile` は同じ入力へ `deck check` 相当の実コンパイルを一度だけ加え、`--layout` は全フレームをブラウザーで検査します。`--visual` は `--layout` を含み、同じブラウザー処理からフレームごとの PNG を保存します。出力先には親が存在する新規ディレクトリを指定します。

レポート、取得済みの画像、`.deck-verify-complete` を出力先と同じ親の一時ディレクトリに保存し、既存の出力先を上書きしない原子的なリネームで一式を公開します。検査の成否は要約で確認します。ブラウザーでの撮影に失敗した場合も、確定済みの診断と取得できた画像を保存します。ファイルの保存に失敗した場合は終了コード 3 を返し、原因を解消した後に同じ出力先で再試行できます。macOS、Linux、Windows の実行環境やファイルシステムに上書き禁止リネームのサポートが必要です。利用できない場合は `E_IO` を返します。

```bash
pnpm --silent --dir packages/cli deck verify talk.slide.tex -o /tmp/talk-verify --compile --visual --json
pnpm --silent --dir packages/cli deck verify talk.slide.tex -o /tmp/talk-followup --compile --visual --visual-frame intro --json
```

`--visual-frame` は保存する画像だけを絞ります。lint、レンダラー、実コンパイル、ブラウザー検査の対象範囲は変わりません。初回、背景・フォント・プリアンブル・`.sty`・共通素材の変更、影響範囲が不明な変更では全フレームの画像を確認します。影響がフレーム内に限られると確認できる再検証では、`--visual-frame` の個別 PNG を開きます。機械検査が通った場合も、折り返しや文字欠けなどを必要な PNG で確認します。PDF 組版の見た目には従来どおり `deck snapshot` を使います。

`verify` は開始時に読んだトップレベルの TeX 本文を lint、プレビュー、実コンパイルへ共通に渡します。画像、`.sty`、その他の相対参照は実行時のデッキディレクトリから読みます。

stdout の要約には各検査の状態、重大度別件数、診断コード、フレーム、成果物のパスが入ります。`completed` は個別の検査が完了した状態です。検査で見つかった問題は `diagnostics` で確認します。`failed` は組版や画像取得の失敗、`unavailable` はツールを利用できない状態、`not-run` は前提の検査が終わらず未実施、`not-applicable` は今回の実行で対象外を示します。失敗理由と位置などの詳細は `report.json` に保存します。

### デッキ編集スキルの生成

AI による通常のスライド作成・編集は、正本の `.tex` の作成・更新と必要な検証・報告で完了します。通常フローと canvas は依頼の意図と内容に応じて選び、既存フレームを触っただけで変換せず適切な構造を保ちます。HTML・PDF は、その形式の出力を明示的に依頼した場合だけ書き出します。`deck check` による実コンパイル検証や、必要な `deck snapshot` の画像確認は書き出しとは別に行います。

`pnpm build:skills` は仕様・AIプロトコル・実装のCLIヘルプから `skills/beamer-deck/` と、リポジトリ用の `.claude/skills/beamer-deck/`(Claude Code)・`.agents/skills/beamer-deck/`(Codex)を生成します。あわせて、`deck init` がデッキプロジェクトへ置くプロジェクト指示 `skills/deck-project/AGENTS.md` も生成します。`packages/core/resources` のツール管理プリアンブルを core へ埋め込む `packages/core/src/generated-managed-preamble.ts`(`deck init`・`--update-preamble`・L025 の Quick Fix が使う)も同じ生成物です。生成物は直接編集せず、元文書を更新して再生成します。`pnpm check:skills` は更新漏れを検出し、CIでも実行します。生成 SKILL の metadata には CLI 版と4生成物の SHA-256 fingerprint を記録します。`deck lint` / `deck check` は入力デッキからホームディレクトリまたはGitリポジトリ境界までにある最寄りの `.claude/skills/beamer-deck/` と `.agents/skills/beamer-deck/` を探し、それぞれの記録値と4生成物の内容ハッシュの両方をCLIの期待値と照合して、どちらかがずれていればL010で警告します。ホームディレクトリの候補は読まず、スキル未同梱の既存デッキは警告しません。L010 のメッセージには、スキルを見つけたプロジェクトディレクトリ(`.claude/` を含むディレクトリ)を入れた実行可能な `deck init <directory> --update-skill` が表示されます。このリポジトリでもルートを指定して実行でき、`pnpm build:skills` と同じ内容に更新されます。

### 新規デッキ

`pnpm --dir /path/to/beamer-editor --filter @beamer-editor/cli deck init /path/to/my-talk` で `main.slide.tex`、空の `assets/`、`.claude/skills/beamer-deck/`、`.agents/skills/beamer-deck/`、常に読まれるエージェント向け指示 `AGENTS.md` と、それを import する `CLAUDE.md` を生成します。CLI はまだ単独配布されていません。この起動方法では `packages/cli` が作業ディレクトリになるため、生成プロジェクトの入力・出力先は絶対パスで指定し、出力先を省略しないでください。新規生成は新規または空のディレクトリだけを受け付け、既存データは上書きしません。`deck init /absolute/path/to/project --update-skill` は既存ディレクトリの `.claude/skills/beamer-deck/` と `.agents/skills/beamer-deck/` を作成・更新し、L010 の fingerprint ずれを解消します。`AGENTS.md` / `CLAUDE.md` は存在しないときだけ作成し、既存のものは上書きしません。デッキのファイル名や位置は問わず(`main.slide.tex` は不要)、デッキやassetsには触れません。存在しないパスやディレクトリ以外は `E_OUTPUT_EXISTS` で拒否します。`--json` で生成ファイル一覧を取得できます。`deck init /absolute/path/to/main.slide.tex --update-preamble` は、デッキの `% ---- ツール管理プリアンブル` 〜 `% ---- ツール管理ここまで ----` の間だけを新規生成と同じ現行の内容に差し替え、版の行・ユーザー領域・本文には触れません。古いデッキで後から足したマクロ(`\deckbackground`)を使うと出る L025 を解消します。管理プリアンブルの範囲を特定できない(印が無い・終了印が最初のユーザー領域の印(コメントの中のものも数える)か `\begin{document}` より後ろにある・終了印が開始印より前にある・開始印が複数ある)デッキは、書き換えずに理由を添えて `E_INPUT` で失敗します。プリアンブルはデッキへ埋め込むためリポジトリのfixtureに依存せず、PDF出力にはTectonicが必要です。初期本文は英語の通常フロー `itemize` のままで、canvas には変換しません。日本語を使う場合は `deck fonts fetch` でフォントを用意し、style領域へ `\deckfont{main}{Noto Sans CJK JP}` を指定します。

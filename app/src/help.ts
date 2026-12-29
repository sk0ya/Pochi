import { usage, type Command } from './commands';

/** What the help says (see HelpOverlay): looked up by what one wants to do, not by key. Keep `what`
 * to a few words; anything that needs a sentence goes in `note`. */
export interface HelpItem {
  what: string;
  /** Alternatives, each a key or a combination (`Ctrl+Z`). */
  keys?: string[];
  /** Ways of doing it that aren't keys: mouse gestures, buttons, things to type. */
  how?: string[];
  note?: string;
}

export interface HelpGroup {
  title: string;
  items: HelpItem[];
}

export interface HelpTab {
  id: string;
  label: string;
  groups: HelpGroup[];
}

const DRAW: HelpTab = {
  id: 'draw',
  label: '描く',
  groups: [
    {
      title: '図形を置く',
      items: [
        { what: '図形を選んで置く', how: ['空白をクリック'], note: '出てきた候補から選ぶ。候補を選ばずに文字を打つと、その場所にテキストが入る' },
        { what: 'テキストを置く', how: ['空白をダブルクリック'] },
        { what: '図形・画像を置く、貼り付ける', how: ['空白を右クリック'] },
        { what: '好きな大きさで描く', how: ['ツールを選んでドラッグ'], note: 'ツールは選び直すまで続く。やめるには、何も選択していないときに Esc(Handツールに戻る)' },
        { what: '同じ図形をもう1つ置く', keys: ['.'], note: '直前の作成・貼り付け・削除を、マウスの位置に繰り返す。続けて押せばスタンプのように置ける' },
        { what: '画像を置く', keys: ['Ctrl+V'], how: ['⋯ → 画像を追加'] },
      ],
    },
    {
      title: 'ツールを選ぶ',
      items: [
        { what: '選択', keys: ['v', '1'] },
        { what: '画面を動かす(手のひら)', keys: ['m'] },
        { what: 'Auto(手描きを図形に)', keys: ['s', '2'], note: '丸は楕円、角は四角、三角は三角形になる' },
        { what: 'Pen(手描きのまま)', keys: ['3'] },
        { what: '四角', keys: ['r', '4'] },
        { what: '楕円', keys: ['e', '5'] },
        { what: 'ひし形', keys: ['q', '6'] },
        { what: '三角形', keys: ['g', '7'] },
        { what: 'フレーム', keys: ['o', '8'], note: '図形を選んでいるときは 8' },
        { what: '矢印', keys: ['a', '9'], note: '図形を選んでいるときは 9' },
        { what: 'テキスト', keys: ['t', '0'] },
      ],
    },
    {
      title: '左のサイドバーから入れる',
      items: [
        { what: '仕事で使う枠', how: ['フレーム'], note: 'Pros/Cons、案の比較、KPT、議事録など。置いたらテーマを書き、Tab で次の欄へ' },
        { what: 'アイコンを検索', how: ['アイコン'], note: 'キーワードで探し、セットやライセンスで絞り込む。使う前に、表示されるライセンス・商標の条件を確認' },
        { what: 'スタンプ・イラスト', how: ['テンプレート'], note: '家・人・雲・吹き出しなど。上のカテゴリで絞り込む' },
        { what: '置く場所を決める', how: ['キャンバスへドラッグ'], note: 'クリックだけなら、カーソルの位置に入る' },
      ],
    },
  ],
};

const CONNECT: HelpTab = {
  id: 'connect',
  label: 'つなぐ',
  groups: [
    {
      title: '矢印でつなぐ',
      items: [
        { what: '隣に同じ図形を作ってつなぐ', keys: ['Alt+Shift+h/j/k/l'], how: ['緑の点をクリック'], note: '緑の点は、図形にマウスを乗せると出る。キーは左 / 下 / 上 / 右で、文字の入力中にも使える。同じ図形に戻って押すと枝分かれになる' },
        { what: '別の図形へつなぐ', how: ['緑の点をドラッグ'], note: '空白で離すと図形の候補が出る。選ばなければ矢印だけ残る' },
        { what: 'フレームにつなぐ', how: ['フレームのタイトルへドラッグ'], note: '枠線にはくっつかない' },
        { what: 'つながった隣の図形に書く', keys: ['I', 'A', 'o', 'O'], note: '左 / 右 / 下 / 上。その側に図形がなければ、作ってつなぐ' },
      ],
    },
    {
      title: '矢印を整える',
      items: [
        { what: '曲げる', how: ['線をドラッグ'], note: 'まっすぐな位置まで戻すと、曲がりは消える' },
        { what: '直角・破線・矢印の向きを変える', how: ['矢印を右クリック'] },
        { what: '図全体を並べ直す', how: ['⋯ → 自動整形', '/tidy'], note: '矢印の向きに沿って並ぶ。複数選んでいればその範囲だけ。グループやフレーム、手で曲げた矢印の先は、形を保ってまとめて動く' },
      ],
    },
  ],
};

const WRITE_DIAGRAM: HelpTab = {
  id: 'text-diagram',
  label: '文字で描く',
  groups: [
    {
      title: '入力欄',
      items: [
        { what: '入力欄を開く', keys: ['Ctrl+K'], how: ['⋯ → 文字で描く'] },
        { what: '図にする', keys: ['Enter'], note: '気に入らなければ Ctrl+Z 1回で消える' },
        { what: '改行 / 字下げ', keys: ['Shift+Enter', 'Tab'] },
        { what: '前に入力したものを出す', keys: ['↑'] },
        { what: '閉じる', keys: ['Esc'] },
      ],
    },
    {
      title: '書き方',
      items: [
        { what: '矢印でつなぐ', how: ['受付 -> 審査 -> 承認'], note: '同じ名前は同じ図形になる。すでにある図形の名前を書くと、そこから伸びる' },
        { what: '矢印に文字をつける', how: ['審査 -> |OK| 承認'] },
        { what: '両向き / 矢じりなし / 破線', how: ['A <-> B', 'A --- B', 'A -.-> B'] },
        { what: 'ひし形 / 楕円', how: ['{判定}', '(開始)'] },
        { what: '箇条書きを図にする', how: ['- 項目'], note: '次の行を字下げすると、上の項目から矢印でつながる' },
        { what: 'Mermaidを図にする', how: ['貼り付け'], note: 'flowchart / graph に対応。subgraph はフレームになる' },
        { what: '矢印の記号を文字として使う', how: ['"a -> b"', '`a -> b`'] },
      ],
    },
  ],
};

const MOVE: HelpTab = {
  id: 'move',
  label: '選ぶ・動かす',
  groups: [
    {
      title: '選ぶ',
      items: [
        { what: '範囲で選ぶ', how: ['空白をドラッグ'], note: '囲みきったものだけが選ばれる。Shift で追加' },
        { what: '全部選ぶ', keys: ['Ctrl+A'] },
        { what: '隣の図形へ', keys: ['h', 'j', 'k', 'l'], note: '左 / 下 / 上 / 右' },
        { what: '次 / 前の図形へ', keys: ['w', 'b'], note: '図形を選んでいれば Tab / Shift+Tab でも同じ。矢印を選んでいれば、行き先 / 出どころの図形へ' },
        { what: 'ラベルのキーで選ぶ', keys: ['f'], note: '図形に出たラベルの文字を打つ' },
        { what: '文字で探す', keys: ['Ctrl+F'], note: 'Enter で一番近いものを選ぶ' },
        { what: '次 / 前の検索結果へ', keys: ['n', 'N', 'F3', 'Shift+F3'] },
        { what: 'グループの中を選ぶ', how: ['ダブルクリック'], note: 'Esc で外に戻る' },
        { what: '選択をやめる', keys: ['Esc'] },
      ],
    },
    {
      title: '動かす・大きさを変える',
      items: [
        { what: '動かす', keys: ['↑↓←→', 'Alt+h/j/k/l'], how: ['ドラッグ'], note: '矢印キーは Shift で大きく動く' },
        { what: 'まっすぐ動かす', how: ['Shift+ドラッグ'] },
        { what: '複製しながら動かす', how: ['Ctrl+ドラッグ'] },
        { what: '吸着させずに動かす', how: ['Alt+ドラッグ'], note: 'グリッドや他の図形に揃えず、矢印の端もくっつけない' },
        { what: '大きさを変える', how: ['四隅・辺をドラッグ'], note: '四隅は Shift で縦横比を保つ(画像はいつも保つ)' },
      ],
    },
  ],
};

const EDIT: HelpTab = {
  id: 'edit',
  label: '編集',
  groups: [
    {
      title: 'やり直す・コピーする',
      items: [
        { what: '元に戻す', keys: ['Ctrl+Z', 'u'] },
        { what: 'やり直す', keys: ['Ctrl+Y', 'Ctrl+Shift+Z', 'Ctrl+R'] },
        { what: '削除', keys: ['Delete', 'd', 'x'] },
        { what: 'コピー', keys: ['Ctrl+C', 'y'], note: 'フレームは中の図形ごとコピーされる' },
        { what: '切り取り', keys: ['Ctrl+X'] },
        { what: '貼り付け', keys: ['Ctrl+V', 'p'] },
        { what: '複製', keys: ['Ctrl+D'] },
      ],
    },
    {
      title: '見た目を変える',
      items: [
        { what: '色・塗り・種類・線・文字サイズ', how: ['選択中に出るバー'] },
        { what: 'すべてのメニュー', how: ['図形を右クリック'], note: '文字揃え、重なり順など。複数選んでいれば整列・等間隔もできる' },
        { what: '位置や大きさを数値で決める', how: ['左のプロパティ'], note: '挿入したアイコンの出典もここで見られる' },
        { what: 'グループにする / 解除', keys: ['Ctrl+G'] },
        { what: '前面へ / 背面へ', keys: ['Ctrl+]', 'Ctrl+['] },
      ],
    },
  ],
};

const TEXT: HelpTab = {
  id: 'text',
  label: '文字',
  groups: [
    {
      title: '図形や矢印に書く',
      items: [
        { what: '文字を編集', keys: ['Enter', 'F2'], how: ['ダブルクリック'], note: '選択中なら、もう一度クリックでも' },
        { what: '先頭から / 末尾から書く', keys: ['i', 'a'] },
        { what: '確定', keys: ['Enter'] },
        { what: '改行', keys: ['Shift+Enter'] },
        { what: '表の次 / 前の欄へ', keys: ['Tab', 'Shift+Tab'], note: 'フレームの中で使える' },
      ],
    },
    {
      title: '文字を飾る(確定すると整形される)',
      items: [
        { what: '見出し', how: ['# 大見出し', '## 見出し'] },
        { what: '箇条書き / 番号', how: ['- 項目', '1. 項目'], note: '行頭に空白2つで字下げ' },
        { what: '太字', how: ['**太字**'] },
        { what: '取り消し線', how: ['~~取り消し~~'] },
        { what: 'コード', how: ['`コード`'] },
        { what: '記号をそのまま出す', how: ['\\#', '\\**'], note: '前に \\ を付ける' },
      ],
    },
  ],
};

const VIEW: HelpTab = {
  id: 'view',
  label: '画面・発表',
  groups: [
    {
      title: '画面を動かす',
      items: [
        { what: '上下に動かす', how: ['ホイール'] },
        { what: '左右に動かす', how: ['Shift+ホイール'] },
        { what: '自由に動かす', how: ['Space+ドラッグ', '中ボタンでドラッグ'], note: '何も選んでいなければ矢印キーでも。右ドラッグは、ブラウザのマウスジェスチャーが優先されることがある' },
        { what: '拡大 / 縮小', keys: ['+', '-'], how: ['Ctrl+ホイール', 'ピンチ'] },
        { what: '100%に戻す', keys: ['Ctrl+0'], how: ['右下の % をクリック'] },
        { what: '全体を画面に収める', how: ['⋯ → 全体を画面に収める', '/fit'] },
        { what: '選んだ図形を中央に', keys: ['z'] },
      ],
    },
    {
      title: '発表する',
      items: [
        { what: '発表を始める', keys: ['Ctrl+Enter'], how: ['▶ ボタン'], note: 'フレームを1枚ずつ全画面で見せる。フレームを選んでいればそこから、フレームがなければ図全体を1枚で' },
        { what: '次へ', keys: ['→', 'Space'], how: ['クリック'], note: '順番は上から下、同じ行は左から右。入れ子は外側が先' },
        { what: '前へ', keys: ['←', 'Shift+Space'] },
        { what: '最初 / 最後へ', keys: ['Home', 'End'] },
        { what: '終わる', keys: ['Esc'] },
      ],
    },
  ],
};

const share = (desktop: boolean): HelpTab => ({
  id: 'share',
  label: '保存・共有',
  groups: [
    desktop
      ? {
          title: 'ファイル',
          items: [
            { what: '保存', keys: ['Ctrl+S'] },
            { what: '開く', keys: ['Ctrl+O'], note: '最近使ったファイルは File ▾ から' },
            { what: 'フォルダの図面を管理', how: ['左のファイル'], note: '開く、新規作成、複製、名前変更、削除' },
          ],
        }
      : {
          title: '図面',
          items: [
            { what: '図面を切り替える', how: ['左の図面'], note: '図面はこのブラウザに自動で保存される。新規作成、複製、名前変更、削除もここで。下のバーは保存容量(約5MB)の使用量' },
            { what: 'フォルダに分ける', how: ['＋ フォルダ', '図面の 📁'], note: 'フォルダは1段だけ。フォルダを消しても、中の図面は残る' },
            { what: 'ファイルに保存', keys: ['Ctrl+S'] },
            { what: 'ファイルを開く', keys: ['Ctrl+O'], note: '今の図面は上書きされず、新しい図面として増える' },
          ],
        },
    {
      title: '渡す・書き出す',
      items: [
        { what: '画像としてコピー', keys: ['Ctrl+Alt+C'], how: ['PNG ボタン'], note: '選択中の図形だけ。選んでいなければ全体。コピーできないときは diagram.png をダウンロードする' },
        { what: 'URLで渡す', how: ['File ▾ → Share', '/share'] },
        { what: 'SVG / Excalidrawで書き出す', how: ['File ▾', '/export'] },
        { what: 'Mermaid / 箇条書きとしてコピー', how: ['File ▾', '/mermaid', '/outline'], note: '「文字で描く」の入力欄に貼ると図に戻る。位置・大きさ・色は残らない。箇条書きではフレームも残らない' },
      ],
    },
    {
      title: '一緒に描く',
      items: [
        { what: '共同編集を始める', how: ['⋯ → 共同編集を始める', '/collab'], note: '招待URLがコピーされる。パスワードなしなら、URLを開いた人は誰でも参加できる。パスワードはURLに含まれないので、別に伝える' },
        { what: '共同編集をやめる', how: ['/collab off'] },
      ],
    },
  ],
});

const VIM: HelpTab = {
  id: 'vim',
  label: 'Vim',
  groups: [
    {
      title: '文字を編集するときだけのVimキー',
      items: [
        { what: 'オン / オフ', how: ['⋯ → 文字編集でVimのキーを使う', '/vim'], note: '図形の操作は、オンでもオフでも変わらない' },
        { what: 'INSERT → NORMAL → 確定', keys: ['Esc'], note: '文字のある図形は NORMAL、空の図形や i a I A o O で開いたときは INSERT で始まる。下の入力欄では、NORMAL の Esc で閉じる' },
        { what: 'すぐに確定', keys: ['Enter'], note: 'どのモードでも' },
      ],
    },
    {
      title: 'NORMALで使えるキー',
      items: [
        { what: '移動', keys: ['h', 'j', 'k', 'l', 'w', 'b', 'e', '0', '$', 'gg', 'G'], note: '3w のように回数も付けられる。日本語は、漢字・ひらがな・カタカナの境目で区切る' },
        { what: '入力を始める', keys: ['i', 'I', 'a', 'A', 'o', 'O'] },
        { what: '削除 / 変更 / コピー', keys: ['d', 'c', 'y'], note: '続けて移動のキーや iw。dd cc yy x D も使える' },
        { what: '貼り付け', keys: ['p'] },
        { what: '選択', keys: ['v', 'V'] },
        { what: '元に戻す / やり直す', keys: ['u', 'Ctrl+R'] },
      ],
    },
    {
      title: '困ったとき',
      items: [
        { what: 'Escを押すと確定してしまう', how: ['Vimiumの設定'], note: 'ブラウザ拡張の Vimium が Esc を取っている。Excluded URLs and keys に https://sk0ya.github.io/Pochi/* を追加する(キーの欄は空)' },
      ],
    },
  ],
};

/** What a command's own one-liner leaves out. */
const COMMAND_NOTES: Record<string, string> = {
  tidy: 'right / down で並べる向きを決める',
  svg: 'light / dark で、その回だけテーマを変える',
  png: 'light / dark で、その回だけテーマを変える',
  optimize: '画質は少し落ちるが、Ctrl+Z で戻せる。SVGアイコンとGIFは対象外。新しく貼る画像は自動で縮小される',
};

/** Straight from the table the text bar runs, so that none is missing. */
const commandTab = (commands: Command[]): HelpTab => ({
  id: 'commands',
  label: 'コマンド',
  groups: [
    {
      title: '使い方',
      items: [
        { what: 'コマンドを打つ', keys: ['/', ':'], note: '候補が出るので、↑↓ で選んで Enter。Tab で補完' },
      ],
    },
    {
      title: '一覧',
      items: commands.map((c) => ({
        what: c.desc,
        how: [usage(c).replace('usage: ', '')],
        note: COMMAND_NOTES[c.names[0]],
      })),
    },
  ],
});

export function helpTabs(commands: Command[], desktop: boolean): HelpTab[] {
  return [DRAW, CONNECT, WRITE_DIAGRAM, MOVE, EDIT, TEXT, VIEW, share(desktop), commandTab(commands), VIM];
}

const fold = (s: string) => s.normalize('NFKC').toLowerCase();

/** The tabs cut down to the items that have every word of `query`. A tab's or group's name
 * only helps narrow it down: on its own it would bring in everything under it. */
export function searchHelp(tabs: HelpTab[], query: string): HelpTab[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return tabs;
  return tabs.flatMap((tab) => {
    const groups = tab.groups.flatMap((group) => {
      const items = group.items.filter((i) => {
        const own = fold([i.what, i.note, ...(i.keys ?? []), ...(i.how ?? [])].join('\n'));
        const above = fold(`${tab.label}\n${group.title}`);
        return words.some((w) => own.includes(w)) && words.every((w) => own.includes(w) || above.includes(w));
      });
      return items.length ? [{ ...group, items }] : [];
    });
    return groups.length ? [{ ...tab, groups }] : [];
  });
}

/** `Ctrl+Z` as the keys to press together. `+` can be a key itself. */
export function keyParts(combo: string): string[] {
  return combo.split(/(?<=.)\+(?=.)/);
}

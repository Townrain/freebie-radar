/**
 * 详情抽屉底部动作栏的**结构**回归测试（静态 AST，不依赖浏览器 / esbuild）。
 *
 * 背景：桌面抽屉只有 500px，旧的底部动作栏把主 CTA 和最多 5 个辅助按钮塞进同一个
 * `flex flex-wrap` 行，主 CTA 只写了 `min-w-full flex-1 … sm:min-w-0`；在 640px 以上
 * `sm:min-w-0` 生效后主按钮被压到 61px 宽，中文逐字竖排（截图 sha 5344f0c5…）。
 * 修复方案是「上下分层」：上层无边框幽灵辅助行（点赞 / 收藏 / 标已读 + 屏蔽 / 关闭），
 * 下层唯一通栏渐变 CTA。屏蔽与关闭常显在辅助行右端，不再收进菜单。
 * 这里用 TS AST 钉住结构，防止有人把 CTA 再挪回辅助按钮同一行、或把辅助键改回描边胶囊。
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const itemViewFile = fileURLToPath(new URL("../src/web/src/components/ItemView.tsx", import.meta.url));
const stylesFile = fileURLToPath(new URL("../src/web/src/styles.css", import.meta.url));
const src = readFileSync(itemViewFile, "utf8");
const css = readFileSync(stylesFile, "utf8");
const sf = ts.createSourceFile(itemViewFile, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);

const text = (node: ts.Node): string => node.getText(sf);
const compact = (value: string): string => value.replace(/\s+/g, " ").trim();

function findDrawer(): ts.FunctionDeclaration {
  for (const statement of sf.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === "ItemDetailDrawer") return statement;
  }
  throw new Error("ItemView.tsx 里找不到 ItemDetailDrawer —— 本测试需要随组件改名同步");
}

function jsxElements(root: ts.Node): ts.JsxElement[] {
  const out: ts.JsxElement[] = [];
  const scan = (node: ts.Node): void => {
    if (ts.isJsxElement(node)) out.push(node);
    ts.forEachChild(node, scan);
  };
  scan(root);
  return out;
}

/** 取 JSX 属性：字符串字面量返回其值；表达式返回源码文本；没有该属性返回 null。 */
function attr(el: ts.JsxOpeningLikeElement, name: string): string | null {
  for (const prop of el.attributes.properties) {
    if (!ts.isJsxAttribute(prop) || text(prop.name) !== name) continue;
    if (!prop.initializer) return "";
    return ts.isStringLiteral(prop.initializer) ? prop.initializer.text : text(prop.initializer);
  }
  return null;
}

function classTokens(el: ts.JsxOpeningLikeElement): string {
  return compact(attr(el, "className") ?? "");
}

/** 只看 JSX 子节点里真正渲染出来的文案字面量（不看属性，避免把 title/aria-label 误当可见文字）。 */
function childCopy(el: ts.JsxElement): string {
  let out = "";
  const scan = (node: ts.Node): void => {
    if (ts.isJsxText(node)) out += node.getText(sf);
    else if (ts.isStringLiteral(node)) out += node.text;
    ts.forEachChild(node, scan);
  };
  for (const child of el.children) scan(child);
  return out;
}

const drawer = findDrawer();
const drawerEls = jsxElements(drawer);

function findCta(): ts.JsxElement {
  const ctas = drawerEls.filter((el) => text(el.openingElement.tagName) === "a" && /打开原帖领取|查看原文详情/.test(text(el)));
  assert.equal(ctas.length, 1, "详情抽屉里应当只有唯一一个「打开原帖领取 / 查看原文详情」主 CTA");
  return ctas[0]!;
}

function findAuxRow(cta: ts.JsxElement): ts.JsxElement {
  assert.ok(ts.isJsxElement(cta.parent), "主 CTA 的父节点应当是纵向容器");
  const direct = cta.parent.children.filter(ts.isJsxElement);
  assert.equal(direct.length, 2, "纵向容器应当恰好两行：上层辅助行 div + 下层 CTA 锚点");
  const auxRow = direct.find((child) => child !== cta);
  assert.ok(auxRow && text(auxRow.openingElement.tagName) === "div", "第一层应当是包着辅助按钮的 div");
  return auxRow!;
}

function findDirectAuxButtons(row: ts.JsxElement): ts.JsxElement[] {
  // 直接子项里的按钮：「点赞」包在 {canLike && (...)} 里，是 JsxExpression 里的条件按钮，也算直接子项。
  const buttons: ts.JsxElement[] = [];
  for (const child of row.children) {
    if (ts.isJsxElement(child) && text(child.openingElement.tagName) === "button") buttons.push(child);
    else if (ts.isJsxExpression(child) && child.expression) {
      const exprButton = jsxElements(child.expression).find((el) => text(el.openingElement.tagName) === "button");
      if (exprButton) buttons.push(exprButton);
    }
  }
  return buttons;
}

function extractCssVar(block: string, name: string): string {
  const match = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
  assert.ok(match, `CSS 主题块缺少十六进制色值变量 ${name}`);
  return match[1]!;
}

function luminance(hex: string): number {
  const channels = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
}

function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

function blendHex(fg: string, bg: string, alpha: number): string {
  const rgb = [1, 3, 5].map((i) => Math.round(
    parseInt(fg.slice(i, i + 2), 16) * alpha + parseInt(bg.slice(i, i + 2), 16) * (1 - alpha),
  ));
  return "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
}

test("抽屉底部只有一个 CTA，且独占一行（不再与辅助按钮共用 flex 行）", () => {
  const cta = findCta();
  const cls = classTokens(cta.openingElement);
  assert.ok(/(^|\s)w-full(\s|$)/.test(cls), "主 CTA 必须 w-full 独占整行，不能靠 flex-1 + min-w 参与同行分配");
  assert.ok(cls.includes("drawer-cta"), "主 CTA 必须使用 .drawer-cta 渐变样式，作为唯一视觉焦点");
  assert.ok(!cls.includes("min-w-full"), "去掉旧的 min-w-full + sm:min-w-0 组合（它在 500px 抽屉里把按钮压成 61px）");
  assert.ok(!/(^|\s)flex-1(\s|$)/.test(cls), "主 CTA 不再与辅助按钮同行伸缩");
  const parent = cta.parent as ts.JsxElement;
  assert.ok(/(^|\s)flex-col(\s|$)/.test(classTokens(parent.openingElement)), "主 CTA 的父容器必须 flex-col（上下分层），不是 flex-wrap 横向混排");
  const auxRow = findAuxRow(cta);
  assert.ok(!/(^|\s)flex-1(\s|$)/.test(classTokens(auxRow.openingElement)), "辅助行不应 flex-1 去抢宽度");
});

test("五个辅助键是同一行的直接子项：移动优先无断点空洞、360px 起单行排列", () => {
  const row = findAuxRow(findCta());
  const rowCls = classTokens(row.openingElement);
  assert.ok(/(^|\s|`|\{)grid(\s|$)/.test(rowCls), "辅助行默认走移动优先 grid（覆盖 0–359px，消除 359px 空洞）");
  assert.ok(!rowCls.includes("max-[359px]:grid"), "不能用 max-[359px]:grid（Tailwind v4 编译为 <359px，会漏掉 359px）");
  assert.ok(/min-\[360px\]:flex(\s|`|\}|$)/.test(rowCls), "360px 起切换 flex");
  assert.ok(/min-\[360px\]:flex-nowrap/.test(rowCls), "360px 起五键必须不换行");
  assert.ok(rowCls.includes("canLike") && rowCls.includes("grid-cols-3") && rowCls.includes("grid-cols-2"), "<360px 应按 canLike 选择 3 列（5 键 3+2）或 2 列（4 键 2+2），避免落单");

  const directButtons = findDirectAuxButtons(row);
  assert.equal(directButtons.length, 5, `辅助行应当是 5 个直接子按钮（实际 ${directButtons.length} 个）`);
  for (const button of directButtons) {
    const cls = classTokens(button.openingElement);
    assert.ok(/min-\[360px\]:flex-1/.test(cls), "每个辅助键 360px 起 flex-1 均分剩余宽度，间距才平均");
    assert.ok(/min-\[360px\]:basis-0/.test(cls), "flex-basis 归零，否则长文案会把按钮宽度拉不均");
    assert.ok(cls.includes("text-[12px]") && cls.includes("px-1") && cls.includes("gap-0.5"), "移动端收紧字号与水平间距，防止中英文激活态在 360–412px 溢出");
    assert.ok(cls.includes("sm:text-[13px]") && cls.includes("sm:px-2.5") && cls.includes("sm:gap-1"), "sm 及以上恢复 13px / px-2.5 / gap-1");
  }
  for (const el of jsxElements(row)) {
    assert.ok(!/(^|\s)ml-auto(\s|$)/.test(classTokens(el.openingElement)), "去掉 ml-auto：屏蔽/关闭 不再被推到右端留出大空档");
  }
});

test("辅助行五个键都是无边框语义色块（靛青 / 琥珀 / 翠绿 / 浅红 / 冷灰），不再是描边胶囊", () => {
  const row = findAuxRow(findCta());
  assert.ok(!text(drawer).includes("basis-[calc(50%-0.25rem)]"), "去掉了旧的 50% 两列分栏（那是和 CTA 抢同一行的根源）");
  const buttons = findDirectAuxButtons(row);
  assert.equal(buttons.length, 5, `应当恰好有 5 个常显辅助按钮：点赞 / 收藏 / 标已读 / 屏蔽 / 关闭（实际 ${buttons.length} 个）`);
  const expectedColors: Array<[string, string[]]> = [
    ["点赞", ["text-accent", "bg-brand-subtle", "bg-brand-border/60"]],
    ["收藏", ["text-code", "bg-code-subtle", "bg-code-border/60"]],
    ["标已读", ["text-deal-strong", "bg-deal-subtle", "bg-deal-border/60"]],
    ["屏蔽", ["text-alert-strong", "bg-alert-subtle", "hover:bg-alert-border/60"]],
    ["关闭", ["text-ink-700", "bg-ink-200/70", "hover:bg-ink-200"]],
  ];
  for (const [label, requiredTokens] of expectedColors) {
    const button = buttons.find((el) => childCopy(el).includes(label));
    assert.ok(button, `辅助行缺少「${label}」按钮`);
    const cls = classTokens(button!.openingElement);
    assert.ok(!/(^|\s)border(\s|$)/.test(cls) && !/(^|\s)border-(ink|code|brand|deal|alert)/.test(cls), `「${label}」应无边框，实际 class: ${cls.slice(0, 140)}`);
    assert.ok(cls.includes("min-h-10"), "移动端辅助按钮触控高度至少 min-h-10（40px）");
    for (const token of requiredTokens) {
      assert.ok(cls.includes(token), `「${label}」缺少语义色 class: ${token}`);
    }
  }
  const dismiss = buttons.find((el) => childCopy(el).includes("关闭"))!;
  assert.ok(!/(^|\s)text-alert(-strong)?(\s|$)/.test(classTokens(dismiss.openingElement)), "「关闭」用中性冷灰，不抢警示色");
});

test("屏蔽与关闭常显在辅助行、没有 ⋯ 菜单 / menuitem 弹层", () => {
  assert.equal(drawerEls.filter((el) => attr(el.openingElement, "role") === "menu").length, 0, "不应再有 role=menu 的更多操作弹层");
  assert.equal(drawerEls.filter((el) => attr(el.openingElement, "aria-haspopup") !== null).length, 0, "不应再有 aria-haspopup 的 ⋯ 触发器");
  assert.ok(!src.includes("MoreHorizontal"), "不再引入 MoreHorizontal 图标");
  const buttons = findDirectAuxButtons(findAuxRow(findCta()));
  // 屏蔽走 onQuickBlock，关闭把 status 置 ignored：两者都在第一层辅助行里，不在下拉里。
  const block = buttons.find((el) => childCopy(el).includes("屏蔽"));
  assert.ok(block && text(block).includes("onQuickBlock(item)"), "「屏蔽」点击要调 onQuickBlock(item)");
  const dismiss = buttons.find((el) => childCopy(el).includes("关闭"));
  assert.ok(dismiss && text(dismiss).includes("onPatch(item.id, { status: \"ignored\" })"), "「关闭」点击要把条目标为 ignored");
});

test("主 CTA 渐变与五键语义色：经典冷灰 / 液态玻璃 × 浅色 / 深色四套组合 token 齐备且对比度满足 WCAG AA (≥ 4.5)", () => {
  assert.match(css, /\.drawer-cta\s*\{[^}]*background-image:\s*linear-gradient\(/, ".drawer-cta 必须设置 linear-gradient 背景");
  const extractBlock = (selector: RegExp, label: string): string => {
    const match = selector.exec(css);
    assert.ok(match && match.index !== undefined, `styles.css 里找不到 ${label} 主题块`);
    const open = css.indexOf("{", match.index);
    const close = css.indexOf("}", open);
    assert.ok(open > 0 && close > open, `${label} 主题块花括号不完整`);
    return css.slice(open, close + 1);
  };
  const themes: Array<[string, string]> = [
    ["经典冷灰·浅色", extractBlock(/@theme\s*\{/, "@theme")],
    ["经典冷灰·深色", extractBlock(/html\[data-theme="dark"\]\s*\{/, 'html[data-theme="dark"]')],
    ["液态玻璃·浅色", extractBlock(/html\[data-palette="liquid-glass"\]\s*\{/, 'html[data-palette="liquid-glass"]')],
    ["液态玻璃·深色", extractBlock(/html\[data-palette="liquid-glass"\]\[data-theme="dark"\]\s*\{/, 'html[data-palette="liquid-glass"][data-theme="dark"]')],
  ];
  for (const [name, block] of themes) {
    const onSolid = "#ffffff";
    for (const token of ["--color-cta-from", "--color-cta-to", "--color-cta-from-hover", "--color-cta-to-hover"]) {
      const hex = extractCssVar(block, token);
      const ratio = contrastRatio(hex, onSolid);
      assert.ok(ratio >= 4.5, `${name}主题 ${token} (${hex}) 与白字对比度仅 ${ratio.toFixed(2)}:1 (< 4.5)`);
    }
    const surfaceHover = extractCssVar(block, "--color-surface-hover");
    const toggles: Array<[string, string, string, string]> = [
      ["点赞", "--color-accent", "--color-brand-subtle", "--color-brand-border"],
      ["收藏", "--color-code", "--color-code-subtle", "--color-code-border"],
      ["标已读", "--color-deal-strong", "--color-deal-subtle", "--color-deal-border"],
    ];
    for (const [label, fgVar, subtleVar, borderVar] of toggles) {
      const fg = extractCssVar(block, fgVar);
      const subtle = extractCssVar(block, subtleVar);
      const border = extractCssVar(block, borderVar);
      for (const [state, bg] of [
        ["默认", subtle],
        ["默认 hover", blendHex(border, surfaceHover, 0.5)],
        ["激活", blendHex(border, surfaceHover, 0.6)],
        ["激活 hover", blendHex(border, surfaceHover, 0.7)],
      ] as const) {
        const ratio = contrastRatio(fg, bg);
        assert.ok(ratio >= 4.5, `${name}主题「${label}」${state}对比度仅 ${ratio.toFixed(2)}:1 (< 4.5)`);
      }
    }
    for (const [label, fgVar, subtleVar] of [
      ["资讯/试用", "--color-info", "--color-info-subtle"],
      ["抽奖", "--color-lottery", "--color-lottery-subtle"],
      ["新闻", "--color-news", "--color-news-subtle"],
    ] as const) {
      const ratio = contrastRatio(extractCssVar(block, fgVar), extractCssVar(block, subtleVar));
      assert.ok(ratio >= 4.5, `${name}主题「${label}」徽章对比度仅 ${ratio.toFixed(2)}:1 (< 4.5)`);
    }
    const alertStrong = extractCssVar(block, "--color-alert-strong");
    const alertSubtle = extractCssVar(block, "--color-alert-subtle");
    const alertBorder = extractCssVar(block, "--color-alert-border");
    assert.ok(contrastRatio(alertStrong, alertSubtle) >= 4.5, `${name}主题「屏蔽」默认对比度不足 4.5:1`);
    assert.ok(contrastRatio(alertStrong, blendHex(alertBorder, surfaceHover, 0.6)) >= 4.5, `${name}主题「屏蔽」hover 对比度不足 4.5:1`);
    const ink700 = extractCssVar(block, "--color-ink-700");
    const ink950 = extractCssVar(block, "--color-ink-950");
    const ink200 = extractCssVar(block, "--color-ink-200");
    assert.ok(contrastRatio(ink700, blendHex(ink200, surfaceHover, 0.7)) >= 4.5, `${name}主题「关闭」默认对比度不足 4.5:1`);
    assert.ok(contrastRatio(ink950, ink200) >= 4.5, `${name}主题「关闭」hover 对比度不足 4.5:1`);
  }
});

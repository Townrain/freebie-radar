/**
 * 类别 → 单色线性图标（lucide 组件名）。
 *
 * 为什么映射放纯 `.ts`、导出的是**字符串**而不是组件：tests/web-category-icons.test.ts
 * 要直接 import 它，和 `src/shared/taxonomy.ts` 的 CATEGORY_KEYS 逐条比对；
 * 那份测试跑在 node --test 里，import TSX / React 会直接炸。
 * 组件侧（components/ItemView.tsx）再把名字映射成真正的 lucide 组件。
 *
 * 口径与 App 侧 `app/lib/widgets/item_thumb.dart` 对齐：
 *  - 无图 / 图挂了都画同一个符号，不出现第三种灰框；
 *  - key 取的是 `/api/taxonomy` 的 category 英文 key，不是中文名；
 *  - `pan` / `course` / `edu` 这一组内容学习分类各自有专属符号，否则整组会撞成兜底。
 */
import type { Category } from "../../../shared/taxonomy.ts";

/** 兜底符号：`category` 为空或不认识时用它。 */
export const FALLBACK_CATEGORY_ICON = "Tag";

export const CATEGORY_ICONS: Record<Category, string> = {
  ai: "Sparkles",
  game: "Gamepad2",
  domain: "Globe",
  tech: "FileText",
  news: "Newspaper",
  vps: "Server",
  cloud: "Cloud",
  pan: "CloudUpload",
  course: "BookOpen",
  edu: "GraduationCap",
  software: "KeyRound",
  opensource: "Code",
  dev: "Terminal",
  security: "Shield",
  design: "Palette",
  media: "PlayCircle",
  goods: "Gift",
  bankcard: "CreditCard",
  offline: "Package",
  invite: "Ticket",
  trade: "ArrowLeftRight",
  finance: "LineChart",
  stock: "TrendingUp",
  carpool: "Car",
  lottery: "Dices",
  hardware: "MemoryStick",
  other: FALLBACK_CATEGORY_ICON,
};

/** `category` 没收录时按 `kind` 再试一次（与 App 侧同一顺序）。 */
const KIND_ICONS: Record<string, string> = {
  freebie: "Gift",
  opensource: "Code",
  news: "Newspaper",
};

/**
 * `category` 可能是 null / 空串 / 后端新加但前端还没收录的 key：一律降级，不抛。
 * 顺序：category → kind → 兜底。
 */
export function categoryIconName(category?: string | null, kind?: string | null): string {
  const key = category?.trim();
  if (key && Object.prototype.hasOwnProperty.call(CATEGORY_ICONS, key)) {
    return CATEGORY_ICONS[key as Category];
  }
  const byKind = kind?.trim();
  if (byKind && KIND_ICONS[byKind]) return KIND_ICONS[byKind];
  return FALLBACK_CATEGORY_ICON;
}

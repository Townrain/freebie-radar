import {
  ArrowLeftRight,
  BookOpen,
  Car,
  Cloud,
  CloudUpload,
  Code,
  CreditCard,
  Dices,
  FileText,
  Gamepad2,
  Gift,
  Globe,
  GraduationCap,
  KeyRound,
  LineChart,
  MemoryStick,
  Newspaper,
  Package,
  Palette,
  PlayCircle,
  Server,
  Shield,
  Sparkles,
  Tag,
  Terminal,
  Ticket,
  TrendingUp,
  type LucideIcon,
} from "lucide-react";
import { FALLBACK_CATEGORY_ICON, categoryIconName } from "../lib/categoryIcons.ts";

/**
 * 类别名 → lucide 组件。键必须与 lib/categoryIcons.ts 的 CATEGORY_ICONS 一一对应
 * （tests/web-category-icons.test.ts 断言的是那份字符串映射；这里只是渲染层）。
 */
const COMPONENTS: Record<string, LucideIcon> = {
  ArrowLeftRight,
  BookOpen,
  Car,
  Cloud,
  CloudUpload,
  Code,
  CreditCard,
  Dices,
  FileText,
  Gamepad2,
  Gift,
  Globe,
  GraduationCap,
  KeyRound,
  LineChart,
  MemoryStick,
  Newspaper,
  Package,
  Palette,
  PlayCircle,
  Server,
  Shield,
  Sparkles,
  Tag,
  Terminal,
  Ticket,
  TrendingUp,
};

/**
 * 类别符号槽：淡底 + 单色线性图标，无阴影、无渐变。
 *
 * 口径与 App 侧 `app/lib/widgets/item_thumb.dart` 一致：**有图 / 无图 / 加载失败**
 * 都用同一块固定槽位，无图和失败画同一个符号，不做「第三种灰框」，
 * 也就不会因为某条没有封面就让卡片高度或行高跳一下。
 * 尺寸与圆角由调用方给（卡片是 16:9 整块，列表行是 24×24 小方块）。
 */
export function CategoryGlyph({
  category,
  kind,
  className = "h-6 w-6 rounded-md",
  iconSize = 14,
}: {
  category?: string | null;
  kind?: string | null;
  className?: string;
  iconSize?: number;
}) {
  const Icon = COMPONENTS[categoryIconName(category, kind)] ?? COMPONENTS[FALLBACK_CATEGORY_ICON]!;
  return (
    <span className={"category-glyph shrink-0 " + className} aria-hidden="true">
      <Icon size={iconSize} strokeWidth={1.75} aria-hidden="true" />
    </span>
  );
}

import 'package:material_ui/material_ui.dart';

import '../design/tokens.dart';

/// 列表行的缩略图槽：**固定 48×48、圆角 8**。
///
/// 有图 / 无图 / 加载失败三种状态盒子尺寸、圆角完全一致，行高不随有没有图变化，
/// 标题与元信息始终从「16 + 48 + 12」起。无图不是留白，而是按类别画一个单色符号；
/// 加载失败直接复用同一个 [CategoryGlyph]，不做两级降级，也不会出现「左边一个洞」。
class ItemThumb extends StatelessWidget {
  const ItemThumb({super.key, this.imageUrl, this.category, this.kind});

  /// 槽位边长（设计稿 44–48 区间的上限，别再大）。
  static const double size = 48;

  final String? imageUrl;
  final String? category;
  final String? kind;

  @override
  Widget build(BuildContext context) {
    final glyph = CategoryGlyph(category: category, kind: kind);
    final url = imageUrl;
    return ClipRRect(
      borderRadius: AppRadius.mdAll,
      child: SizedBox(
        width: size,
        height: size,
        child: url == null || url.isEmpty
            ? glyph
            : Image.network(
                url,
                fit: BoxFit.cover,
                // 统一裁切锚点，避免有种图看着像被压扁 / 带白边。
                alignment: Alignment.center,
                // 加载中先铺同一块类别符号：否则慢图 / 死链在首帧前后是一个空洞，
                // 正是「有些有图有些没图很丑」的来源之一。
                frameBuilder: (context, child, frame, wasSynchronouslyLoaded) =>
                    wasSynchronouslyLoaded || frame != null ? child : glyph,
                errorBuilder: (_, _, _) => glyph,
              ),
      ),
    );
  }
}

/// 无图（或图挂了）时占位用的类别符号：淡底 + 单色线性图标。
class CategoryGlyph extends StatelessWidget {
  const CategoryGlyph({super.key, this.category, this.kind});

  final String? category;
  final String? kind;

  @override
  Widget build(BuildContext context) {
    final colors = AppColors.of(context);
    final dark = Theme.of(context).brightness == Brightness.dark;
    return Container(
      width: ItemThumb.size,
      height: ItemThumb.size,
      alignment: Alignment.center,
      decoration: BoxDecoration(color: colors.thumb, borderRadius: AppRadius.mdAll),
      child: Icon(
        iconForCategory(category: category, kind: kind),
        size: 22,
        // 深色下 ink400 偏暗，用 ink500 才看得出来。
        color: dark ? colors.ink500 : colors.ink400,
      ),
    );
  }
}

/// 类别 → 单色图标。key 取自线上 `/api/taxonomy` 的 `category`，不是中文名。
const Map<String, IconData> categoryIcons = <String, IconData>{
  'game': Icons.sports_esports_outlined,
  'ai': Icons.auto_awesome_outlined,
  'software': Icons.vpn_key_outlined,
  'opensource': Icons.code_outlined,
  'vps': Icons.dns_outlined,
  'cloud': Icons.cloud_outlined,
  'hardware': Icons.memory_outlined,
  'domain': Icons.language_outlined,
  'dev': Icons.terminal_outlined,
  'security': Icons.shield_outlined,
  'design': Icons.palette_outlined,
  'media': Icons.play_circle_outline,
  'tech': Icons.article_outlined,
  'news': Icons.article_outlined,
  'goods': Icons.redeem_outlined,
  'bankcard': Icons.credit_card_outlined,
  'trade': Icons.swap_horiz_outlined,
  'finance': Icons.show_chart_outlined,
  'stock': Icons.show_chart_outlined,
  'carpool': Icons.directions_car_outlined,
  'lottery': Icons.casino_outlined,
  // 内容与学习这一组（pan / course / edu）各自要有专属符号，否则整组落到兜底撞车。
  'offline': Icons.inventory_2_outlined,
  'invite': Icons.confirmation_number_outlined,
  'edu': Icons.school_outlined,
  'pan': Icons.cloud_queue_outlined,
  'course': Icons.menu_book_outlined,
  'other': Icons.sell_outlined,
};

/// 兜底符号：`category` 为空或没收录时用它。
const IconData fallbackCategoryIcon = Icons.sell_outlined;

/// `category` 可能是 null / 空串（服务端没给），这里一律走兜底，不抛。
/// 没收录的 category 再按 `kind` 试一次，最后才是通用符号。
IconData iconForCategory({String? category, String? kind}) {
  final key = category?.trim();
  if (key != null && key.isNotEmpty) {
    final icon = categoryIcons[key];
    if (icon != null) return icon;
  }
  return switch (kind) {
    'freebie' => Icons.redeem_outlined,
    'opensource' => Icons.code_outlined,
    'news' => Icons.article_outlined,
    _ => fallbackCategoryIcon,
  };
}

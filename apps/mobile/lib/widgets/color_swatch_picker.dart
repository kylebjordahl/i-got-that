import 'package:material_ui/material_ui.dart';
import '../theme/app_colors.dart';
import '../theme/app_text.dart';
import '../theme/person_colors.dart';

/// The 12-swatch member-color picker, in two rows of six. The current selection
/// is drawn larger with a ring. Colors other members already wear are dimmed
/// but still selectable — a big family can outgrow the palette, and a shared
/// color beats a silent fallback — and picking one says who else has it.
class ColorSwatchPicker extends StatelessWidget {
  const ColorSwatchPicker({
    super.key,
    required this.selected,
    required this.onSelected,
    this.takenBy = const {},
  });

  /// Swatches per row.
  static const perRow = 6;

  /// The currently selected color (may be off-palette; still matched by hex).
  final Color? selected;
  final ValueChanged<Color> onSelected;

  /// Uppercase `#RRGGBB` → names of the *other* members wearing it (see
  /// [colorOwners]).
  final Map<String, List<String>> takenBy;

  @override
  Widget build(BuildContext context) {
    final selectedHex = selected == null ? null : hexFromColor(selected!);
    final sharedWith = selectedHex == null ? null : takenBy[selectedHex];
    const palette = AppColors.palette;
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        for (var start = 0; start < palette.length; start += perRow) ...[
          if (start > 0) const SizedBox(height: 4),
          Row(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.center,
            children: [
              for (final color in palette.skip(start).take(perRow)) ...[
                if (color != palette[start]) const SizedBox(width: 2),
                _Swatch(
                  color: color,
                  selected: hexFromColor(color) == selectedHex,
                  taken: takenBy.containsKey(hexFromColor(color)),
                  onTap: () => onSelected(color),
                ),
              ],
            ],
          ),
        ],
        if (sharedWith != null && sharedWith.isNotEmpty) ...[
          const SizedBox(height: 10),
          Text(
            'Also used by ${sharedWith.join(', ')}',
            key: const Key('color-shared-hint'),
            style: AppText.subtitle,
            textAlign: TextAlign.center,
          ),
        ],
      ],
    );
  }
}

class _Swatch extends StatelessWidget {
  const _Swatch({
    required this.color,
    required this.selected,
    required this.taken,
    required this.onTap,
  });

  final Color color;
  final bool selected;
  final bool taken;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final dot = Container(
      width: 34,
      height: 34,
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
    );
    // Every swatch sits in the same 44px slot (the ringed size), so selecting
    // one doesn't shift its row.
    if (selected) {
      return Container(
        key: ValueKey('swatch-${hexFromColor(color)}'),
        width: 44,
        height: 44,
        padding: const EdgeInsets.all(3),
        decoration: BoxDecoration(
          shape: BoxShape.circle,
          color: AppColors.card,
          border: Border.all(color: color, width: 2),
        ),
        child: dot,
      );
    }
    return Semantics(
      button: true,
      label: taken ? 'Color in use' : 'Color',
      child: GestureDetector(
        key: ValueKey('swatch-${hexFromColor(color)}'),
        behavior: HitTestBehavior.opaque,
        onTap: onTap,
        child: SizedBox(
          width: 44,
          height: 44,
          child: Center(
            child: Opacity(opacity: taken ? 0.35 : 1, child: dot),
          ),
        ),
      ),
    );
  }
}

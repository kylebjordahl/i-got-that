import 'package:flutter/widgets.dart';
import '../models.dart';
import 'app_colors.dart';

/// Per-person accent color resolution. Every caretaker/child gets one persistent
/// color used everywhere they appear (avatars, calendar blocks, chips). A member
/// may pin one explicitly (`Member.color`); otherwise we derive a stable color
/// from their id so it never shifts between sessions.

/// Parse a `#RRGGBB` (or `#AARRGGBB`) hex string into a [Color].
Color colorFromHex(String hex) {
  var h = hex.replaceFirst('#', '').trim();
  if (h.length == 6) h = 'FF$h';
  return Color(int.parse(h, radix: 16));
}

/// Format a [Color] as an uppercase `#RRGGBB` hex string.
String hexFromColor(Color color) {
  int c(double v) => (v * 255).round() & 0xff;
  final r = c(color.r).toRadixString(16).padLeft(2, '0');
  final g = c(color.g).toRadixString(16).padLeft(2, '0');
  final b = c(color.b).toRadixString(16).padLeft(2, '0');
  return '#${(r + g + b).toUpperCase()}';
}

/// A stable palette index for an id (used when no explicit color is set).
int _paletteIndexForId(String id) {
  var hash = 0;
  for (final unit in id.codeUnits) {
    hash = (hash * 31 + unit) & 0x7fffffff;
  }
  return hash % AppColors.legacyPalette.length;
}

/// The resolved accent color for a member.
Color personColor(Member m) {
  final c = m.color;
  if (c != null && c.isNotEmpty) return colorFromHex(c);
  return AppColors.legacyPalette[_paletteIndexForId(m.id)];
}

/// Resolve a color from an id + optional explicit hex (for callers that only
/// have loose fields rather than a full [Member]).
Color personColorFor(String id, {String? hex}) {
  if (hex != null && hex.isNotEmpty) return colorFromHex(hex);
  return AppColors.legacyPalette[_paletteIndexForId(id)];
}

/// The palette name for [c] (`Teal`), or `Custom` for an off-palette color.
String colorName(Color c) {
  final hex = hexFromColor(c);
  for (var i = 0; i < AppColors.palette.length; i++) {
    if (hexFromColor(AppColors.palette[i]) == hex) {
      return AppColors.paletteNames[i];
    }
  }
  return 'Custom';
}

/// Who already wears each color: uppercase `#RRGGBB` → their names, from each
/// member's *resolved* color (an unsaved, id-derived one counts too). Pass
/// [exceptId] to leave out the member being edited.
Map<String, List<String>> colorOwners(
  Iterable<Member> members, {
  String? exceptId,
}) {
  final owners = <String, List<String>>{};
  for (final m in members) {
    if (m.id == exceptId) continue;
    (owners[hexFromColor(personColor(m))] ??= []).add(m.relationName);
  }
  return owners;
}

/// The palette color the fewest [members] wear — ties go to the earliest in
/// picker order, so a family under 12 never repeats. Mirrors
/// `pickMemberColor` in `libs/domain`.
Color leastUsedColor(Iterable<Member> members) {
  final owners = colorOwners(members);
  var best = AppColors.palette.first;
  var bestCount = -1;
  for (final c in AppColors.palette) {
    final n = owners[hexFromColor(c)]?.length ?? 0;
    if (bestCount == -1 || n < bestCount) {
      best = c;
      bestCount = n;
    }
  }
  return best;
}

/// The uppercase avatar initial for a name (first letter, `?` when empty).
String initialFor(String name) {
  final t = name.trim();
  return t.isEmpty ? '?' : t.substring(0, 1).toUpperCase();
}

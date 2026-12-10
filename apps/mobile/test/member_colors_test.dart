import 'package:caretaker_app/models.dart';
import 'package:caretaker_app/theme/app_colors.dart';
import 'package:caretaker_app/theme/person_colors.dart';
import 'package:caretaker_app/widgets/color_swatch_picker.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

Member _m(String id, {String? color}) => Member(
  id: id,
  relationName: id,
  isCaretaker: false,
  isAdmin: false,
  requiresCaretaker: true,
  color: color,
);

void main() {
  group('palette', () {
    test('has 12 distinct swatches, the first six unchanged', () {
      final hexes = AppColors.palette.map(hexFromColor).toList();
      expect(hexes.toSet(), hasLength(12));
      expect(AppColors.palette.take(6), AppColors.legacyPalette);
    });

    test('a member with no saved color keeps their old (6-swatch) color', () {
      // Same values `derivedMemberColor` in libs/domain is tested against.
      expect(hexFromColor(personColor(_m('dad'))), '#C08CFF');
      expect(hexFromColor(personColor(_m('mom'))), '#E8A44D');
      expect(hexFromColor(personColor(_m('a'))), '#5FA8FF');
    });
  });

  group('leastUsedColor', () {
    test('walks the palette in order, never repeating under 12', () {
      final members = <Member>[];
      for (var i = 0; i < 12; i++) {
        final c = leastUsedColor(members);
        expect(c, AppColors.palette[i]);
        members.add(_m('m$i', color: hexFromColor(c)));
      }
      // Past 12 it spreads out from the start instead of a fixed default.
      expect(leastUsedColor(members), AppColors.palette[0]);
    });

    test('counts an unsaved member by their derived color', () {
      // 'dad' derives purple, so a lone 'dad' + saved indigo leaves blue next.
      expect(
        leastUsedColor([_m('dad'), _m('x', color: '#8E9BFF')]),
        AppColors.blue,
      );
    });
  });

  testWidgets('a taken swatch stays selectable and says who else has it', (
    tester,
  ) async {
    Color? picked;
    Color selected = AppColors.indigo;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: StatefulBuilder(
            builder: (context, setState) => ColorSwatchPicker(
              selected: selected,
              takenBy: colorOwners([
                _m('Grandma', color: '#FF85C8'),
                _m('Dad', color: '#8E9BFF'),
              ]),
              onSelected: (c) => setState(() => selected = picked = c),
            ),
          ),
        ),
      ),
    );

    // All 12 swatches render.
    for (final c in AppColors.palette) {
      expect(find.byKey(ValueKey('swatch-${hexFromColor(c)}')), findsOneWidget);
    }
    // Indigo is selected and also Dad's.
    expect(find.text('Also used by Dad'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('swatch-#FF85C8')));
    await tester.pump();
    expect(picked, AppColors.pink);
    expect(find.text('Also used by Grandma'), findsOneWidget);

    await tester.tap(find.byKey(const ValueKey('swatch-#3CCFD6')));
    await tester.pump();
    expect(picked, AppColors.teal);
    expect(find.byKey(const Key('color-shared-hint')), findsNothing);
  });
}

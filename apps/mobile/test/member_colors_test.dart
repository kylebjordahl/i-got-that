import 'package:caretaker_app/models.dart';
import 'package:caretaker_app/screens/member_editor_screen.dart';
import 'package:caretaker_app/state/family.dart';
import 'package:caretaker_app/theme/app_colors.dart';
import 'package:caretaker_app/theme/person_colors.dart';
import 'package:caretaker_app/widgets/color_swatch_picker.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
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
      // A UUID overflows 31 bits, so this one exercises the mask.
      expect(
        hexFromColor(personColor(_m('0b8f9c2e-5d1a-4c3e-9f7b-2a6d8e4c1f30'))),
        '#8E9BFF',
      );
    });
  });

  test('names every swatch; off-palette is Custom', () {
    expect(AppColors.paletteNames, hasLength(AppColors.palette.length));
    expect(colorName(AppColors.blue), 'Blue');
    expect(colorName(AppColors.teal), 'Teal');
    expect(colorName(const Color(0xFF123456)), 'Custom');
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

  // Real fonts, so text widths (the dialog's title row) are what a phone sees.
  setUpAll(() async {
    for (final (family, asset) in const [
      ('Hanken Grotesk', 'assets/fonts/HankenGrotesk.ttf'),
      ('Schibsted Grotesk', 'assets/fonts/SchibstedGrotesk.ttf'),
    ]) {
      await (FontLoader(family)..addFont(rootBundle.load(asset))).load();
    }
  });

  for (final width in [320.0, 360.0, 390.0]) {
    testWidgets('the member editor fits a ${width.toInt()}-wide phone', (
      tester,
    ) async {
      tester.view.devicePixelRatio = 1.0;
      tester.view.physicalSize = Size(width, 900);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final family = [
        for (var i = 0; i < 13; i++)
          _m(
            'm$i',
            color: hexFromColor(
              AppColors.palette[i % AppColors.palette.length],
            ),
          ),
      ];
      await tester.pumpWidget(
        ProviderScope(
          overrides: [
            membersProvider.overrideWith((ref) async => family),
            currentMemberProvider.overrideWith((ref) async => family.first),
          ],
          child: MaterialApp(
            home: Consumer(
              builder: (context, ref, _) => Scaffold(
                body: TextButton(
                  onPressed: () => showMemberEditor(context, ref, family[12]),
                  child: const Text('open'),
                ),
              ),
            ),
          ),
        ),
      );
      await tester.pumpAndSettle();
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      expect(tester.takeException(), isNull);
      for (final c in AppColors.palette) {
        expect(
          find.byKey(ValueKey('swatch-${hexFromColor(c)}')),
          findsOneWidget,
        );
      }
      expect(find.text('Also used by m0'), findsOneWidget);
    });
  }
}

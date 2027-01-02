import 'package:caretaker_app/api/client.dart';
import 'package:caretaker_app/models.dart';
import 'package:caretaker_app/screens/feed_baseline_screen.dart';
import 'package:caretaker_app/services/push.dart';
import 'package:caretaker_app/state/auth.dart';
import 'package:caretaker_app/state/family.dart';
import 'package:caretaker_app/state/notifications.dart';
import 'package:caretaker_app/theme/app_theme.dart';
import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';

/// Records the baseline patch so the test can assert on the wire format the
/// picker produces.
class _RecordingApiClient extends ApiClient {
  _RecordingApiClient() : super(baseUrl: 'http://test');

  ({String? dayStart, String? dayEnd})? lastBaseline;
  final ignoreFullDays = <bool>[];
  final ignoreFullDaysZones = <String?>[];
  Object? ignoreFullDaysError;

  @override
  Future<Map<String, dynamic>> setFeedIgnoreFullDays(
    String familyId,
    String feedId,
    bool ignore, {
    String? timezone,
  }) async {
    if (ignoreFullDaysError case final error?) throw error;
    ignoreFullDays.add(ignore);
    ignoreFullDaysZones.add(timezone);
    return {'timezone': timezone ?? 'America/Los_Angeles'};
  }

  @override
  Future<void> updateMemberLink(
    String familyId,
    String feedId,
    String linkId, {
    int? weekdayMask,
    String? dayStart,
    String? dayEnd,
    String? location,
    Object? locationGeo = const _Unset(),
    bool? active,
  }) async {
    lastBaseline = (dayStart: dayStart, dayEnd: dayEnd);
  }
}

/// A phone that knows its time zone (only iOS does for real).
class _ZonedPush extends PushService {
  const _ZonedPush(this.zone);
  final String zone;
  @override
  Future<String?> timezone() async => zone;
}

/// Stands in for the client's private "argument omitted" sentinel.
class _Unset {
  const _Unset();
}

void main() {
  final feed = FeedItem(
    id: 'f1',
    kind: 'ics',
    mode: 'exception',
    sourceCalendarName: 'Lincoln Elementary',
  );
  final link = FeedLink(
    id: 'l1',
    familyMemberId: 'theo',
    active: true,
    weekdayMask: 31,
    dayStart: '08:30',
    dayEnd: '14:45',
  );
  final member = Member(
    id: 'theo',
    relationName: 'Theo',
    isCaretaker: false,
    isAdmin: false,
    requiresCaretaker: true,
  );

  testWidgets('the baseline hours are picked, and still save as "HH:MM"', (
    tester,
  ) async {
    // Tall enough that the whole form — baseline fields through Save — is on
    // screen at once.
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(420, 1400);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = _RecordingApiClient();
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(api),
          familyProvider.overrideWith((ref) async => 'fam-1'),
          linkRulesProvider.overrideWith((ref, key) async => const []),
          baselineChangesProvider.overrideWith((ref, key) async => const []),
        ],
        child: MaterialApp(
          theme: buildAppTheme(),
          home: FeedBaselineScreen(
            member: member,
            feed: feed,
            existingLink: link,
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    // The stored 24-hour strings render as clock times, not as raw text.
    expect(find.text('8:30 AM'), findsOneWidget);
    expect(find.text('2:45 PM'), findsOneWidget);

    // Open the picker on the start of the day and take it as it stands.
    await tester.tap(find.text('8:30 AM'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('OK'));
    await tester.pumpAndSettle();

    // Nothing changed yet, so there's nothing to save.
    expect(find.text('Baseline saved'), findsOneWidget);

    // Save only applies once something has changed: add Saturday.
    await tester.tap(find.text('Sat'));
    await tester.pumpAndSettle();
    expect(find.text('Unsaved baseline changes'), findsOneWidget);

    await tester.tap(find.text('Save'));
    await tester.pumpAndSettle();

    expect(api.lastBaseline, (dayStart: '08:30', dayEnd: '14:45'));
  });

  Widget harness(
    _RecordingApiClient api,
    FeedItem f, {
    PushService push = const PushService(),
  }) => ProviderScope(
    overrides: [
      pushServiceProvider.overrideWithValue(push),
      apiClientProvider.overrideWithValue(api),
      familyProvider.overrideWith((ref) async => 'fam-1'),
      linkRulesProvider.overrideWith((ref, key) async => const []),
      baselineChangesProvider.overrideWith((ref, key) async => const []),
    ],
    child: MaterialApp(
      theme: buildAppTheme(),
      // An inner content Navigator under MaterialApp's, as in `_AuthedRoot`
      // (main.dart): the screen is pushed on the inner one while dialogs land
      // on the outer one, which is what makes `dialogContext` matter.
      home: Navigator(
        onGenerateRoute: (_) => MaterialPageRoute<void>(
          builder: (context) => Scaffold(
            body: Center(
              child: TextButton(
                onPressed: () => Navigator.of(context).push(
                  MaterialPageRoute<void>(
                    builder: (_) => FeedBaselineScreen(
                      member: member,
                      feed: f,
                      existingLink: link,
                    ),
                  ),
                ),
                child: const Text('open'),
              ),
            ),
          ),
        ),
      ),
    ),
  );

  testWidgets('the save bar steps aside while the keyboard is up', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(390, 844);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    addTearDown(tester.view.resetViewInsets);

    await tester.pumpWidget(harness(_RecordingApiClient(), feed));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('Baseline saved'), findsOneWidget);

    // Typing in the location field: the bar would otherwise float mid-screen
    // over the field itself.
    tester.view.viewInsets = const FakeViewPadding(bottom: 300);
    await tester.pumpAndSettle();
    expect(find.text('Baseline saved'), findsNothing);

    tester.view.resetViewInsets();
    await tester.pumpAndSettle();
    expect(find.text('Baseline saved'), findsOneWidget);
  });

  testWidgets('a busy feed\'s bar is about its location, not a baseline', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(420, 1400);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final busy = FeedItem(
      id: 'f3',
      kind: 'google_busy',
      mode: 'busy',
      sourceCalendarName: 'Work',
    );
    await tester.pumpWidget(harness(_RecordingApiClient(), busy));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    expect(find.text('Location saved'), findsOneWidget);

    await tester.enterText(find.byType(TextField), 'The office');
    await tester.pumpAndSettle();
    expect(find.text('Unsaved location changes'), findsOneWidget);
  });

  testWidgets('a busy feed can ignore full-day blocks', (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(420, 1400);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = _RecordingApiClient();
    final options = RequestOptions();
    api.ignoreFullDaysError = DioException(
      requestOptions: options,
      response: Response(
        requestOptions: options,
        statusCode: 400,
        data: {'error': 'timezone_required'},
      ),
    );
    final busy = FeedItem(id: 'f3', kind: 'google', mode: 'busy');
    await tester.pumpWidget(harness(api, busy));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    // No zone to be had: says so, and the switch stays off.
    await tester.tap(find.byType(Switch));
    await tester.pumpAndSettle();
    expect(find.textContaining('which time zone'), findsOneWidget);
    expect(tester.widget<Switch>(find.byType(Switch)).value, isFalse);

    api.ignoreFullDaysError = null;
    await tester.tap(find.byType(Switch));
    await tester.pumpAndSettle();
    expect(api.ignoreFullDays, [true]);
    expect(tester.widget<Switch>(find.byType(Switch)).value, isTrue);
    expect(find.textContaining('(America/Los_Angeles)'), findsOneWidget);
    // It saved itself; the bar below is still only about the location.
    expect(find.text('Location saved'), findsOneWidget);
  });

  group('whose midnight, when ignoring full days', () {
    Future<_RecordingApiClient> turnOn(
      WidgetTester tester, {
      String? stored,
      required String phone,
    }) async {
      tester.view.devicePixelRatio = 1.0;
      tester.view.physicalSize = const Size(420, 1400);
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      final api = _RecordingApiClient();
      await tester.pumpWidget(
        harness(
          api,
          FeedItem(id: 'f3', kind: 'google', mode: 'busy', timezone: stored),
          push: _ZonedPush(phone),
        ),
      );
      await tester.tap(find.text('open'));
      await tester.pumpAndSettle();
      await tester.tap(find.byType(Switch));
      await tester.pumpAndSettle();
      return api;
    }

    const la = 'America/Los_Angeles';
    const ny = 'America/New_York';

    testWidgets('a feed with no zone takes the phone\'s', (tester) async {
      final api = await turnOn(tester, phone: ny);
      expect(find.byType(SimpleDialog), findsNothing);
      expect(api.ignoreFullDaysZones, [ny]);
    });

    testWidgets('the same zone is not asked about', (tester) async {
      final api = await turnOn(tester, stored: la, phone: la);
      expect(find.byType(SimpleDialog), findsNothing);
      expect(api.ignoreFullDaysZones, [la]);
    });

    for (final pick in [la, ny]) {
      testWidgets('a different zone is asked about: $pick', (tester) async {
        final api = await turnOn(tester, stored: la, phone: ny);
        expect(api.ignoreFullDays, isEmpty);
        await tester.tap(find.text(pick));
        await tester.pumpAndSettle();
        expect(api.ignoreFullDaysZones, [pick]);
        expect(tester.widget<Switch>(find.byType(Switch)).value, isTrue);
      });
    }

    testWidgets('dismissing the question leaves the switch off', (
      tester,
    ) async {
      final api = await turnOn(tester, stored: la, phone: ny);
      await tester.tapAt(const Offset(5, 5));
      await tester.pumpAndSettle();
      expect(api.ignoreFullDays, isEmpty);
      final toggle = tester.widget<Switch>(find.byType(Switch));
      expect(toggle.value, isFalse);
      expect(toggle.onChanged, isNotNull);
    });
  });

  testWidgets('the save bar stays on screen below a long form', (tester) async {
    // A phone-sized screen: the rule pipeline pushes the end of the list well
    // below the fold, but the save bar is pinned.
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(390, 700);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    await tester.pumpWidget(harness(_RecordingApiClient(), feed));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    expect(find.text('Unlink feed').hitTestable(), findsNothing);
    expect(find.text('Save').hitTestable(), findsOneWidget);
  });

  testWidgets('leaving with unsaved baseline edits asks first', (tester) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(420, 1400);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final api = _RecordingApiClient();
    await tester.pumpWidget(harness(api, feed));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    // Clean: back just leaves.
    await tester.tap(find.byIcon(Icons.chevron_left_rounded));
    await tester.pumpAndSettle();
    expect(find.byType(FeedBaselineScreen), findsNothing);

    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Sat'));
    await tester.pumpAndSettle();

    // Dirty: back asks, and "Keep editing" stays put.
    await tester.tap(find.byIcon(Icons.chevron_left_rounded));
    await tester.pumpAndSettle();
    expect(find.text('Discard changes?'), findsOneWidget);
    await tester.tap(find.text('Keep editing'));
    await tester.pumpAndSettle();
    expect(find.byType(FeedBaselineScreen), findsOneWidget);
    expect(find.text('Unsaved baseline changes'), findsOneWidget);

    // "Discard" leaves without saving.
    await tester.tap(find.byIcon(Icons.chevron_left_rounded));
    await tester.pumpAndSettle();
    await tester.tap(find.text('Discard'));
    await tester.pumpAndSettle();
    expect(find.byType(FeedBaselineScreen), findsNothing);
    expect(api.lastBaseline, isNull);
  });

  testWidgets('a standard feed has nothing to save, so no save bar', (
    tester,
  ) async {
    tester.view.devicePixelRatio = 1.0;
    tester.view.physicalSize = const Size(420, 1400);
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);

    final standard = FeedItem(
      id: 'f2',
      kind: 'ics',
      mode: 'standard',
      sourceCalendarName: 'Soccer',
    );
    await tester.pumpWidget(harness(_RecordingApiClient(), standard));
    await tester.tap(find.text('open'));
    await tester.pumpAndSettle();

    expect(find.text('Save'), findsNothing);
    expect(find.text('Baseline saved'), findsNothing);
    expect(find.text('Unlink feed'), findsOneWidget);
  });
}

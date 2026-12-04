import 'package:caretaker_app/api/client.dart';
import 'package:caretaker_app/models.dart';
import 'package:caretaker_app/screens/me_screen.dart';
import 'package:caretaker_app/state/auth.dart';
import 'package:caretaker_app/state/family.dart';
import 'package:caretaker_app/state/nav.dart';
import 'package:caretaker_app/widgets/app_bottom_nav.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';

const _userId = '0b5f3c1e-8a52-4c8e-9a3e-1d2f4b6a7c90';

class _FakeApiClient extends ApiClient {
  _FakeApiClient() : super(baseUrl: 'http://test');

  @override
  Future<Map<String, dynamic>> me() async => {
    'user': {'id': _userId, 'email': 'relay@privaterelay.appleid.com'},
  };
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const secureStorage = MethodChannel(
    'plugins.it_nomads.com/flutter_secure_storage',
  );
  final messenger =
      TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
  final copied = <String?>[];

  setUp(() {
    copied.clear();
    // A persisted session token, so AuthController's restore lands authed.
    messenger.setMockMethodCallHandler(
      secureStorage,
      (call) async => call.method == 'read' ? 'token' : null,
    );
    messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
      if (call.method == 'Clipboard.setData') {
        copied.add((call.arguments as Map)['text'] as String?);
      }
      return null;
    });
    routeDepthNotifier.value = 0;
  });

  tearDown(() {
    messenger.setMockMethodCallHandler(secureStorage, null);
    messenger.setMockMethodCallHandler(SystemChannels.platform, null);
  });

  testWidgets('shows the user ID and copies it with a confirmation', (
    tester,
  ) async {
    final me = Member(
      id: 'me',
      relationName: 'Me',
      isCaretaker: true,
      isAdmin: false,
      requiresCaretaker: false,
    );
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          apiClientProvider.overrideWithValue(_FakeApiClient()),
          currentMemberProvider.overrideWith((ref) async => me),
          familyInfoProvider.overrideWith(
            (ref) async => (name: 'Test Family', count: 1),
          ),
          accountsProvider.overrideWith(
            (ref) async => const <ExternalAccount>[],
          ),
          loginIdentitiesProvider.overrideWith(
            (ref) async => const <LoginIdentity>[],
          ),
        ],
        child: MaterialApp(
          home: Stack(
            children: [
              Navigator(
                key: rootNavigatorKey,
                observers: [AppNavObserver()],
                onGenerateRoute: (settings) => MaterialPageRoute(
                  builder: (_) => const Scaffold(body: MeScreen()),
                  settings: settings,
                ),
              ),
              const PersistentAppNav(),
            ],
          ),
        ),
      ),
    );
    await tester.pumpAndSettle();

    await tester.scrollUntilVisible(find.text(_userId), 300);
    expect(find.text('User ID'), findsOneWidget);

    await tester.tap(find.byTooltip('Copy user ID'));
    await tester.pumpAndSettle();

    expect(copied, [_userId]);
    expect(find.text('User ID copied'), findsOneWidget);
  });
}

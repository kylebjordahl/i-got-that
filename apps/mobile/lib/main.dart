import 'dart:async';

import 'package:app_links/app_links.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/semantics.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'app_shell.dart';
import 'onboarding/join/join_flow.dart';
import 'onboarding/onboarding_entry.dart';
import 'onboarding/steps/welcome_step.dart';
import 'state/auth.dart';
import 'state/badge.dart';
import 'state/push_taps.dart';
import 'state/nav.dart';
import 'theme/app_theme.dart';
import 'widgets/app_bottom_nav.dart';
import 'widgets/env_ribbon.dart';

/// Held for the app's lifetime. Dropping it would let the framework turn the
/// semantics tree back off, so it is deliberately never released.
SemanticsHandle? webSemanticsHandle;

void main() {
  if (kIsWeb) {
    // Flutter web builds its accessibility (semantics) tree only once a user
    // asks for it, via the hidden "Enable accessibility" button. Turn it on
    // up front so the DOM always carries roles and labels: screen readers
    // need no extra step, and the automated Playwright smoke tests can find
    // elements by role/label instead of relying on that button.
    WidgetsFlutterBinding.ensureInitialized();
    webSemanticsHandle = SemanticsBinding.instance.ensureSemantics();
  }
  runApp(const ProviderScope(child: CaretakerApp()));
}

class CaretakerApp extends ConsumerStatefulWidget {
  const CaretakerApp({super.key});

  @override
  ConsumerState<CaretakerApp> createState() => _CaretakerAppState();
}

class _CaretakerAppState extends ConsumerState<CaretakerApp> {
  StreamSubscription<Uri>? _linkSub;
  final _messenger = GlobalKey<ScaffoldMessengerState>();

  @override
  void initState() {
    super.initState();
    // Native invite links (iOS Universal Links) arrive asynchronously — the web
    // launch URL is already read synchronously by activeInviteTokenProvider.
    if (!kIsWeb) _initDeepLinks();
  }

  Future<void> _initDeepLinks() async {
    final appLinks = AppLinks();
    // Cold start: the link that launched the app.
    try {
      final initial = await appLinks.getInitialLink();
      if (initial != null) _onLink(initial);
    } catch (_) {
      // No launch link (normal start) — nothing to route.
    }
    // Warm: links delivered while the app is already running.
    _linkSub = appLinks.uriLinkStream.listen(_onLink, onError: (_) {});
  }

  /// Route an incoming deep link: an emailed magic link finishes sign-in (or
  /// adds the address to the signed-in account); an invite link seeds the
  /// invite token provider (main.dart's build watches it). Anything else is
  /// ignored.
  void _onLink(Uri uri) {
    final magic = magicTokenFromUri(uri);
    if (magic != null) {
      ref
          .read(authControllerProvider.notifier)
          .completeMagicLink(magic.token, linkOnly: magic.linkOnly);
      return;
    }
    final token = inviteTokenFromUri(uri);
    if (token != null && mounted) {
      ref.read(activeInviteTokenProvider.notifier).state = token;
    }
  }

  @override
  void dispose() {
    _linkSub?.cancel();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final auth = ref.watch(authControllerProvider);
    // On sign-out, forget any latched onboarding decision so the next session
    // re-determines whether the first-run wizard is needed.
    ref.listen(authControllerProvider, (prev, next) {
      if (!next.isAuthed) {
        ref.read(onboardingActiveProvider.notifier).state = null;
      }
    });
    // Outcomes of a magic link opened while signed in (an address added, or
    // a link that had expired) have no screen of their own; say them here.
    ref.listen(authControllerProvider, (prev, next) {
      final message = next.notice ?? (next.isAuthed ? next.error : null);
      final previous =
          prev?.notice ?? (prev?.isAuthed ?? false ? prev?.error : null);
      if (message != null && message != previous) {
        _messenger.currentState?.showSnackBar(SnackBar(content: Text(message)));
      }
    });
    final inviteToken = ref.watch(activeInviteTokenProvider);
    return MaterialApp(
      scaffoldMessengerKey: _messenger,
      title: 'I Got That',
      debugShowCheckedModeBanner: false,
      theme: buildAppTheme(),
      themeMode: ThemeMode.dark,
      // Staging-only corner ribbon, above every route/sheet/dialog.
      builder: (context, child) => EnvRibbon(child: child ?? const SizedBox()),
      // While restoring (the one round trip to check the web session cookie —
      // see state/auth.dart), hold on a blank scaffold instead of flashing the
      // welcome screen for an already-authed user.
      home: auth.restoring
          ? const Scaffold()
          // An invite link (web URL or iOS Universal Link) drives the
          // second-parent join flow, whether or not the recipient is already
          // signed in — it owns the screen until it finishes and clears the token.
          : inviteToken != null
          ? JoinFlow(token: inviteToken)
          : auth.isAuthed
          // First-run wizard vs. the app, latched once (see OnboardingGate).
          ? OnboardingGate(appBuilder: (_) => const _AuthedRoot())
          : const WelcomeStep(),
    );
  }
}

/// Everything shown once signed in. [AppShell] and the screens pushed on top
/// of it (member detail, feed setup, task rules, connect-account) live in
/// their own nested Navigator here, with the floating nav stacked above it —
/// so page transitions between them never carry the nav along (see
/// PersistentAppNav). Bottom sheets/dialogs use `useRootNavigator: true` to
/// reach *past* this whole layer onto MaterialApp's own outer Navigator, so
/// they still render on top of the nav instead of being hidden behind it.
class _AuthedRoot extends StatelessWidget {
  const _AuthedRoot();

  @override
  Widget build(BuildContext context) {
    final mq = MediaQuery.of(context);
    // Only meaningful while signed in, so it mounts and unmounts with the
    // session — see [BadgeSyncScope] for what keeps the app-icon badge honest.
    return BadgeSyncScope(
      child: PushTapScope(
        child: Stack(
          children: [
            // Inflate the keyboard inset this Navigator's screens see by the
            // nav pill's own footprint, so their default scroll-into-view
            // behavior reserves room for it too — PersistentAppNav reads the
            // real, un-inflated MediaQuery below since it's a sibling, not a
            // descendant, of this MediaQuery override.
            MediaQuery(
              data: mq.viewInsets.bottom > 0
                  ? mq.copyWith(
                      viewInsets:
                          mq.viewInsets +
                          const EdgeInsets.only(bottom: kBottomNavClearance),
                    )
                  : mq,
              // Every toast under here floats above the nav pill by default.
              child: SnackBarsAboveNav(
                child: Navigator(
                  key: rootNavigatorKey,
                  observers: [AppNavObserver()],
                  onGenerateRoute: (settings) => MaterialPageRoute(
                    builder: (_) => const AppShell(),
                    settings: settings,
                  ),
                ),
              ),
            ),
            const PersistentAppNav(),
          ],
        ),
      ),
    );
  }
}

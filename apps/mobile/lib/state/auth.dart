import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:crypto/crypto.dart';
import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart'
    show defaultTargetPlatform, kIsWeb, TargetPlatform;
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:google_sign_in/google_sign_in.dart';
import 'package:sign_in_with_apple/sign_in_with_apple.dart';
import '../api/client.dart';
import '../util/web_auth.dart';

/// API base URL — override at build time with --dart-define=API_BASE_URL=...
/// Defaults to the local `wrangler dev` address.
const apiBaseUrl = String.fromEnvironment(
  'API_BASE_URL',
  defaultValue: 'http://localhost:8787',
);

/// The **Web** Google OAuth client id (GOOGLE_OAUTH_CLIENT_ID in the API's
/// wrangler.jsonc), passed to google_sign_in as `serverClientId` so native
/// sign-in also returns a `serverAuthCode` — redeemable server-side for a
/// refresh token, auto-connecting the user's Google Calendar the same way the
/// web redirect flow does. Empty ⇒ native Google sign-in still authenticates,
/// it just skips the calendar auto-connect. Override at build time with
/// --dart-define=GOOGLE_SERVER_CLIENT_ID=...
const _googleServerClientId = String.fromEnvironment('GOOGLE_SERVER_CLIENT_ID');

/// Must cover everything the API's Google provider uses (`SCOPE` in
/// apps/api/src/lib/google-oauth.ts): `calendar.readonly` is what lets the
/// "pick a calendar" list work, `calendar.freebusy` backs busy-mode feeds. The
/// `serverAuthCode` is only good for the scopes asked for here.
final _googleSignIn = GoogleSignIn(
  scopes: [
    'email',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar.readonly',
    'https://www.googleapis.com/auth/calendar.freebusy',
  ],
  serverClientId: _googleServerClientId.isEmpty ? null : _googleServerClientId,
);

/// Whether to offer Sign in with Apple at all on this platform.
///
/// True on iOS (the OS sheet) and on web (the redirect flow through
/// `/auth/apple/start`), false on Android. `sign_in_with_apple` can work on
/// Android, but only via `webAuthenticationOptions` — which needs an Apple
/// Services ID and a server callback that 302s to
/// `intent://callback?…#Intent;package=…;scheme=signinwithapple;end`. Neither
/// exists yet, and without them `getAppleIDCredential` throws. Google and
/// magic link both work on Android, and Play has no analogue of Apple's
/// "offer Apple too" rule, so hiding the button is the honest state rather
/// than a button that always fails.
bool get appleSignInAvailable =>
    kIsWeb || defaultTargetPlatform == TargetPlatform.iOS;

/// Native-only session persistence (iOS Keychain / Android Keystore). Web
/// deliberately never writes the token here — see docs/AUTH.md's note on
/// keeping it out of localStorage/sessionStorage — web restores via the
/// HttpOnly `igt_session` cookie instead.
const _sessionStorageKey = 'session_token';

/// The API base URL, stored beside the token for the iOS Siri intents
/// (`ios/Runner/AssistantIntents.swift`), which read both Keychain items
/// directly: `API_BASE_URL` is a dart-define, so native code can't see it.
const _apiBaseUrlStorageKey = 'api_base_url';
const _storage = FlutterSecureStorage();

final apiClientProvider = Provider<ApiClient>(
  (ref) => ApiClient(baseUrl: apiBaseUrl),
);

/// A cryptographically random nonce for Sign in with Apple: we send its
/// SHA-256 digest to Apple as the authorize-request `nonce` and keep the raw
/// value to send to our own server, which recomputes the digest to verify the
/// identity token wasn't captured from a different sign-in attempt.
String _generateNonce([int length = 32]) {
  const charset =
      '0123456789ABCDEFGHIJKLMNOPQRSTUVXYZabcdefghijklmnopqrstuvwxyz-._';
  final random = Random.secure();
  return List.generate(
    length,
    (_) => charset[random.nextInt(charset.length)],
  ).join();
}

/// The token from an emailed magic link, or null: `…/#magic=TOKEN`
/// (sign in) or `…/#link-email=TOKEN` (add a login method — only ever
/// attaches to the signed-in account). Web reads it from the launch fragment
/// in [AuthController]; native gets the same URL from `app_links` (iOS
/// Universal Links cover the app host).
({String token, bool linkOnly})? magicTokenFromUri(Uri uri) {
  if (uri.fragment.isEmpty) return null;
  final params = Uri.splitQueryString(uri.fragment);
  final link = params['link-email'];
  if (link != null && link.isNotEmpty) return (token: link, linkOnly: true);
  final magic = params['magic'];
  if (magic != null && magic.isNotEmpty) return (token: magic, linkOnly: false);
  return null;
}

class AuthState {
  const AuthState({
    this.sessionToken,
    this.user,
    this.error,
    this.notice,
    this.restoring = false,
  });
  final String? sessionToken;
  final Map<String, dynamic>? user;

  /// A login error to surface (e.g. an `auth_error` from the Apple callback).
  final String? error;

  /// A one-off success message from a completed link (e.g. an email added as
  /// a login method).
  final String? notice;

  /// True while startup restore (fragment, cookie, or Keychain) is in flight
  /// — lets the UI hold off rendering the login screen for the one round trip
  /// it takes to find out whether a previous session is still valid.
  final bool restoring;

  /// Web sessions restored from the `igt_session` cookie never populate
  /// [sessionToken] in JS (that's the point — see docs/AUTH.md); [user] is the
  /// authoritative "am I logged in" signal there, so check both.
  bool get isAuthed => sessionToken != null || user != null;
}

class AuthController extends StateNotifier<AuthState> {
  AuthController(this._api) : super(const AuthState(restoring: true)) {
    _restored = _restore();
  }
  final ApiClient _api;

  /// Completes once startup restore has settled [state]. An emailed magic link
  /// waits on it, so a cold-start link can't race the restore and be
  /// overwritten by it (or mistake a still-restoring user for signed out).
  late final Future<void> _restored;

  /// On startup: first pick up a session (or error) the Apple callback left in
  /// the URL fragment (web only); failing that, restore per platform — web
  /// asks the server whether the `igt_session` cookie (HttpOnly so JS never
  /// touches the raw token — see docs/AUTH.md) still identifies a valid
  /// session, native reads the token it persisted to the Keychain on a
  /// previous login — so neither a page refresh nor relaunching the app
  /// forces a re-login.
  Future<void> _restore() async {
    // `linked` (`#linked=apple`) and `connected` (`#connected=google`, the
    // web wizard's connect-a-Google-Calendar redirect) both leave the existing
    // session cookie in place, so we just let the fragment be stripped and fall
    // through to the cookie restore below — the freshly linked identity /
    // connected account is picked up on the reload.
    final (:session, :error, linked: _, connected: _, :magic, :linkEmail) =
        consumeWebAuthFragment();
    // An emailed link's token (`#magic=…`) is completed once restore has
    // settled whether someone is already signed in; see [completeMagicLink].
    // Deferred a microtask: this runs inside the constructor's call to
    // _restore, before [_restored] is assigned.
    if (magic != null || linkEmail != null) {
      unawaited(
        Future.microtask(
          () => completeMagicLink(
            (linkEmail ?? magic)!,
            linkOnly: linkEmail != null,
          ),
        ),
      );
    }
    if (session != null) {
      _api.setSession(session);
      try {
        final me = await _api.me();
        state = AuthState(
          sessionToken: session,
          user: me['user'] as Map<String, dynamic>?,
        );
      } catch (e) {
        _api.setSession(null);
        state = AuthState(error: '$e');
      }
      return;
    }
    if (error != null) {
      state = AuthState(error: error);
      return;
    }

    if (!kIsWeb) {
      String? stored;
      try {
        stored = await _storage.read(key: _sessionStorageKey);
      } catch (_) {
        // Keychain unavailable/unreadable — treat as no persisted session
        // rather than leaving the UI stuck on the restoring scaffold.
        stored = null;
      }
      if (stored == null) {
        state = const AuthState();
        return;
      }
      _api.setSession(stored);
      try {
        final me = await _api.me();
        state = AuthState(
          sessionToken: stored,
          user: me['user'] as Map<String, dynamic>?,
        );
        // A session from before the Siri intents existed never stored this.
        unawaited(
          _storage
              .write(key: _apiBaseUrlStorageKey, value: apiBaseUrl)
              .catchError((_) {}),
        );
      } catch (_) {
        // Stored token no longer valid (expired/revoked) — discard it and
        // fall through to the ordinary logged-out state.
        _api.setSession(null);
        await _storage.delete(key: _sessionStorageKey);
        state = const AuthState();
      }
      return;
    }

    try {
      final me = await _api.me();
      state = AuthState(user: me['user'] as Map<String, dynamic>?);
    } catch (_) {
      // No valid session cookie — the ordinary logged-out state, not an error
      // to surface.
      state = const AuthState();
    }
  }

  /// Web: begin Sign in with Apple by navigating to the API's redirect endpoint;
  /// Apple sends the browser back to `/#session=…`, picked up on reload by
  /// [_restore].
  void loginWithApple() => startWebRedirect('$apiBaseUrl/auth/apple/start');

  /// Web: link Sign in with Apple to the *current* user (rather than logging in
  /// afresh). The session cookie rides along on the redirect, so the callback
  /// threads Apple onto this account and sends the browser back to
  /// `/#linked=apple`. Native uses [linkWithAppleNative].
  void linkWithApple() =>
      startWebRedirect('$apiBaseUrl/auth/apple/start?link=1');

  /// Web: begin Sign in with Google by navigating to the API's redirect
  /// endpoint. Google sends the browser back to `/#session=…` (picked up on
  /// reload by [_restore]); the same consent grants calendar access, so the
  /// user's Google Calendar is connected automatically as part of logging in.
  void loginWithGoogle() => startWebRedirect('$apiBaseUrl/auth/google/start');

  /// Web: connect a Google Calendar to the *current* user (regardless of how
  /// they signed in). The `igt_session` cookie rides along on the redirect, so
  /// the callback threads Google onto this account and connects the calendar,
  /// then sends the browser back to `/#connected=google`.
  void connectGoogleCalendar() =>
      startWebRedirect('$apiBaseUrl/auth/google/start?link=1');

  /// Web: renew the grant of one existing Google account (its refresh token
  /// expired or was revoked). Same redirect as [connectGoogleCalendar], but
  /// `account` tells the callback which row to renew — older accounts have no
  /// email on record, so the consent alone can't identify them.
  void reconnectGoogleCalendar(String accountId) => startWebRedirect(
    '$apiBaseUrl/auth/google/start?link=1&account=${Uri.encodeQueryComponent(accountId)}',
  );

  /// Native (iOS): request an Apple ID credential from the OS sheet and post
  /// its identity token (+ the raw nonce behind the digest Apple echoed back)
  /// to `/auth/apple` to obtain a session.
  Future<void> loginWithAppleNative() async {
    final cred = await _requestAppleIdentityToken();
    if (cred == null) return; // user dismissed the sheet
    final res = await _api.signInWithApple(
      cred.identityToken,
      nonce: cred.rawNonce,
    );
    final token = res['sessionToken'] as String;
    state = AuthState(
      sessionToken: token,
      user: res['user'] as Map<String, dynamic>,
    );
    await _persistToken(token);
  }

  /// Native (iOS): link Sign in with Apple to the *current* user by posting a
  /// fresh identity token to `/auth/link/apple`. The session is unchanged; the
  /// caller refreshes the identity list.
  Future<void> linkWithAppleNative() async {
    final cred = await _requestAppleIdentityToken();
    if (cred == null) return; // user dismissed the sheet
    await _api.linkApple(cred.identityToken, nonce: cred.rawNonce);
  }

  /// Drive the native Apple OS sheet and return the identity token plus the
  /// raw nonce that produced the digest sent to Apple, or null if the user
  /// dismissed it. Apple never returns the raw nonce — it only echoes the
  /// digest into the identity token's `nonce` claim — so the server needs the
  /// raw value from us to recompute and verify it (replay protection; see
  /// apps/api/src/lib/apple.ts).
  Future<({String identityToken, String rawNonce})?>
  _requestAppleIdentityToken() async {
    final rawNonce = _generateNonce();
    final hashedNonce = sha256.convert(utf8.encode(rawNonce)).toString();
    AuthorizationCredentialAppleID cred;
    try {
      cred = await SignInWithApple.getAppleIDCredential(
        scopes: [
          AppleIDAuthorizationScopes.email,
          AppleIDAuthorizationScopes.fullName,
        ],
        nonce: hashedNonce,
      );
    } on SignInWithAppleAuthorizationException catch (e) {
      // User dismissed the OS sheet — not an error worth surfacing.
      if (e.code == AuthorizationErrorCode.canceled) return null;
      rethrow;
    }
    final identityToken = cred.identityToken;
    if (identityToken == null) {
      throw Exception('Apple did not return an identity token.');
    }
    return (identityToken: identityToken, rawNonce: rawNonce);
  }

  /// Native (iOS): drive Google's native sign-in sheet and post the ID token
  /// (+ a `serverAuthCode` when `GOOGLE_SERVER_CLIENT_ID` is configured) to
  /// `/auth/google` to obtain a session — the native counterpart of
  /// [loginWithGoogle]'s web redirect.
  Future<void> loginWithGoogleNative() async {
    final cred = await _requestGoogleIdentity();
    if (cred == null) return; // user dismissed the sheet
    final res = await _api.signInWithGoogle(
      cred.idToken,
      serverAuthCode: cred.serverAuthCode,
    );
    final token = res['sessionToken'] as String;
    state = AuthState(
      sessionToken: token,
      user: res['user'] as Map<String, dynamic>,
    );
    await _persistToken(token);
  }

  /// Native (iOS): link Sign in with Google to the *current* user by posting
  /// a fresh ID token to `/auth/link/google`. The session is unchanged; the
  /// caller refreshes the identity list.
  Future<void> linkWithGoogleNative() async {
    final cred = await _requestGoogleIdentity();
    if (cred == null) return; // user dismissed the sheet
    await _api.linkGoogle(cred.idToken, serverAuthCode: cred.serverAuthCode);
  }

  /// Drive the native Google sign-in sheet and return its ID token (+ an
  /// optional server auth code for the calendar auto-connect), or null if the
  /// user dismissed it.
  Future<({String idToken, String? serverAuthCode})?>
  _requestGoogleIdentity() async {
    // google_sign_in remembers the last account and, on Android, silently
    // reuses it — so without this the account chooser never appears again.
    await _forgetGoogleAccount();
    final account = await _googleSignIn.signIn();
    if (account == null) return null; // user dismissed the sheet
    final auth = await account.authentication;
    final idToken = auth.idToken;
    if (idToken == null) {
      throw Exception('Google did not return an ID token.');
    }
    return (idToken: idToken, serverAuthCode: account.serverAuthCode);
  }

  /// Request an add-a-login-method link for [email]: its token can only be
  /// attached to this account, never used to sign in. Returns the token when
  /// the API hands it straight back (local dev), else null — it was emailed.
  Future<String?> requestLinkEmail(String email) =>
      _api.requestMagicLink(email, purpose: 'link');

  /// Request a magic link for [email]. Returns true when that already signed
  /// the user in — only local dev, where the API hands the token straight back
  /// (`devToken`, gated on ALLOW_DEV_TOKENS) — and false when the link was
  /// emailed: the user finishes by opening it, which lands in
  /// [completeMagicLink].
  Future<bool> loginWithEmail(String email) async {
    final devToken = await _api.requestMagicLink(email);
    if (devToken == null) return false;
    await _signInWithMagicToken(devToken);
    return true;
  }

  /// Finish an emailed link — from the URL fragment on web, or the same URL
  /// handed to the app as a Universal Link on iOS. Already signed in, either
  /// kind adds the address as another way into this account, rather than
  /// silently switching to whichever account owns it. Signed out, a sign-in
  /// link signs in; a [linkOnly] one (from "Add a login method") can't — the
  /// API refuses it, which would otherwise create a second account — so it
  /// asks the user to sign in first, leaving the token usable.
  Future<void> completeMagicLink(String token, {bool linkOnly = false}) async {
    await _restored;
    if (linkOnly && !state.isAuthed) {
      state = const AuthState(
        error:
            'Sign in first, then open the link again to add that email to '
            'your account.',
      );
      return;
    }
    try {
      if (state.isAuthed) {
        await _api.linkMagicLink(token);
        state = AuthState(
          sessionToken: state.sessionToken,
          user: state.user,
          notice: 'Email added — you can now sign in with it.',
        );
      } else {
        await _signInWithMagicToken(token);
      }
    } on DioException catch (e) {
      final code = (e.response?.data as Map<String, dynamic>?)?['error'];
      state = AuthState(
        sessionToken: state.sessionToken,
        user: state.user,
        error: code == 'identity_linked_to_other_user'
            ? 'That email already signs in to a different account.'
            : 'That sign-in link has expired or was already used. Request a '
                  'new one.',
      );
    }
  }

  Future<void> _signInWithMagicToken(String token) async {
    final res = await _api.verifyMagicLink(token);
    final session = res['sessionToken'] as String;
    state = AuthState(
      sessionToken: session,
      user: res['user'] as Map<String, dynamic>,
    );
    await _persistToken(session);
  }

  /// Native-only: write the session token to the Keychain so it survives an
  /// app relaunch. Best-effort — a write failure leaves the session usable
  /// for this launch, it just won't be restored on the next one.
  Future<void> _persistToken(String token) async {
    if (kIsWeb) return;
    try {
      await _storage.write(key: _sessionStorageKey, value: token);
      await _storage.write(key: _apiBaseUrlStorageKey, value: apiBaseUrl);
    } catch (_) {
      // Best-effort persistence; the session is still usable this launch
      // even if the Keychain write failed.
    }
  }

  Future<void> logout() async {
    try {
      await _api.logout();
    } catch (_) {
      // Best-effort server-side invalidation; clear local state regardless.
    }
    await _clearLocalSession();
  }

  /// Delete the account server-side, then clear local session state exactly
  /// like [logout] (the server already invalidated the session as part of the
  /// deletion). Lets the `last_admin` 409 propagate so the caller can surface
  /// it — local state is untouched on failure.
  Future<void> deleteAccount() async {
    await _api.deleteMyAccount();
    await _clearLocalSession();
  }

  /// Clear google_sign_in's cached account (native only) so the next Google
  /// sign-in shows the account chooser. Best-effort.
  Future<void> _forgetGoogleAccount() async {
    if (kIsWeb) return;
    try {
      await _googleSignIn.signOut();
    } catch (_) {
      // Nothing cached or plugin unavailable — sign-in proceeds regardless.
    }
  }

  /// Drop the persisted session token (native only) and reset to signed-out.
  /// Best-effort — a Keychain delete failure still clears the in-memory state.
  Future<void> _clearLocalSession() async {
    if (!kIsWeb) {
      // Not awaited: nothing depends on it finishing, and a slow or absent
      // plugin must never hold up signing out.
      unawaited(_forgetGoogleAccount());
      try {
        await _storage.delete(key: _sessionStorageKey);
      } catch (_) {
        // Best-effort local cleanup; state is cleared regardless below.
      }
    }
    state = const AuthState();
  }
}

final authControllerProvider = StateNotifierProvider<AuthController, AuthState>(
  (ref) => AuthController(ref.watch(apiClientProvider)),
);

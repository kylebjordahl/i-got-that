import 'package:dio/dio.dart';
import '../models.dart';
import 'dio_credentials.dart';

/// Sentinel that distinguishes "omit this PATCH field" from "set to null".
/// Used by [ApiClient.updateLinkRule] for clearable nullable columns.
const Object _unset = Object();

/// Thrown when a feed refresh is rejected because one ran too recently. Not an
/// error condition for the user — the data is already fresh, they just pressed
/// the button again sooner than the backend's debounce window.
class FeedRefreshCooldown implements Exception {
  const FeedRefreshCooldown({required this.retryAfter});

  final Duration retryAfter;

  /// Snackbar-ready phrasing, e.g. "Already up to date — try again in 42s."
  String get message {
    final seconds = retryAfter.inSeconds;
    if (seconds <= 0) return 'Already up to date.';
    return 'Already up to date — try again in ${seconds}s.';
  }

  @override
  String toString() => message;
}

/// Thin typed wrapper over the backend HTTP API. Replaced by an OpenAPI-
/// generated client once the spec is emitted from libs/domain (see /tools).
class ApiClient {
  ApiClient({required this.baseUrl})
    : _dio = Dio(BaseOptions(baseUrl: baseUrl)) {
    enableSessionCookie(_dio);
  }

  final String baseUrl;
  final Dio _dio;
  String? _sessionToken;

  void setSession(String? token) => _sessionToken = token;

  Options get _auth => Options(
    headers: _sessionToken != null
        ? {'Authorization': 'Bearer $_sessionToken'}
        : null,
  );

  Map<String, dynamic> _obj(Response res) => res.data as Map<String, dynamic>;
  List<dynamic> _list(Response res, String key) =>
      (res.data as Map<String, dynamic>)[key] as List<dynamic>;

  // --- Auth --------------------------------------------------------------

  /// [purpose] `'link'` asks for an add-a-login-method link, whose token the
  /// API only accepts on `/auth/link/magic-link`.
  Future<String?> requestMagicLink(
    String email, {
    String purpose = 'sign_in',
  }) async {
    final res = await _dio.post(
      '/auth/magic-link/request',
      data: {'email': email, 'purpose': purpose},
    );
    return _obj(res)['devToken'] as String?;
  }

  Future<Map<String, dynamic>> verifyMagicLink(String token) async {
    final res = await _dio.post(
      '/auth/magic-link/verify',
      data: {'token': token},
    );
    final data = _obj(res);
    _sessionToken = data['sessionToken'] as String;
    return data;
  }

  /// Native Sign in with Apple: exchange the identity token from
  /// `SignInWithApple.getAppleIDCredential` for a session. `nonce` is the raw
  /// (unhashed) value whose SHA-256 digest was sent to Apple as the
  /// authorize-request nonce — the server recomputes the digest and checks it
  /// against the token's `nonce` claim.
  Future<Map<String, dynamic>> signInWithApple(
    String identityToken, {
    String? nonce,
  }) async {
    final res = await _dio.post(
      '/auth/apple',
      data: {'identityToken': identityToken, if (nonce != null) 'nonce': nonce},
    );
    final data = _obj(res);
    _sessionToken = data['sessionToken'] as String;
    return data;
  }

  /// Native Sign in with Google: exchange the ID token (+ an optional
  /// `serverAuthCode`, which auto-connects the user's Google Calendar the
  /// same way the web redirect flow does) for a session.
  Future<Map<String, dynamic>> signInWithGoogle(
    String idToken, {
    String? serverAuthCode,
  }) async {
    final res = await _dio.post(
      '/auth/google',
      data: {
        'idToken': idToken,
        if (serverAuthCode != null) 'serverAuthCode': serverAuthCode,
      },
    );
    final data = _obj(res);
    _sessionToken = data['sessionToken'] as String;
    return data;
  }

  Future<Map<String, dynamic>> me() async =>
      _obj(await _dio.get('/me', options: _auth));

  /// Invalidate the session server-side and clear the web session cookie.
  /// Safe to call even without a known token (web restores auth from the
  /// cookie alone, so [_sessionToken] may still be null at this point).
  Future<void> logout() async {
    await _dio.post('/auth/logout', data: <String, dynamic>{}, options: _auth);
    _sessionToken = null;
  }

  /// Delete the signed-in user's own account. In a family someone else can
  /// still log in to, their membership is kept but unlinked; a family nobody
  /// else can log in to is deleted with the account. The server 409s
  /// (`last_admin`) if this would leave a family with other members and no
  /// admin.
  Future<void> deleteMyAccount() async {
    await _dio.delete('/auth/me', options: _auth);
    _sessionToken = null;
  }

  /// Whether the signed-in user is currently free to delete their account —
  /// false while they're the sole admin of a family that has other members —
  /// and which families the deletion would remove vs. leave in place. Checked
  /// before opening the delete-account speedbump so a block (or the families
  /// about to go) shows immediately rather than as a toast behind a failed
  /// slide attempt.
  Future<AccountDeletionPlan> accountDeletionPlan() async =>
      AccountDeletionPlan.fromJson(
        _obj(await _dio.get('/auth/me/deletable', options: _auth)),
      );

  // --- Login methods (thread multiple identities into one account) --------

  /// The login methods threaded to the current user.
  Future<List<dynamic>> listIdentities() async =>
      _list(await _dio.get('/auth/identities', options: _auth), 'identities');

  /// Thread a magic-link email onto the current user: request a token for the
  /// new email, then link it (rather than starting a new account).
  Future<void> linkMagicLink(String token) async {
    await _dio.post(
      '/auth/link/magic-link',
      data: {'token': token},
      options: _auth,
    );
  }

  /// Thread a native Sign in with Apple identity onto the current user. See
  /// [signInWithApple] for what `nonce` is.
  Future<void> linkApple(String identityToken, {String? nonce}) async {
    await _dio.post(
      '/auth/link/apple',
      data: {'identityToken': identityToken, if (nonce != null) 'nonce': nonce},
      options: _auth,
    );
  }

  /// Thread a native Sign in with Google identity onto the current user (an
  /// optional `serverAuthCode` still auto-connects the calendar).
  Future<void> linkGoogle(String idToken, {String? serverAuthCode}) async {
    await _dio.post(
      '/auth/link/google',
      data: {
        'idToken': idToken,
        if (serverAuthCode != null) 'serverAuthCode': serverAuthCode,
      },
      options: _auth,
    );
  }

  /// Detach a login method (the server blocks removing the last one).
  Future<void> unlinkIdentity(String identityId) async {
    await _dio.delete('/auth/identities/$identityId', options: _auth);
  }

  /// Create a family. An optional [relationName] names the creator's own
  /// (admin) member in the same call — the first-run wizard's "create family +
  /// name yourself" step (the route creates that member either way).
  Future<Map<String, dynamic>> createFamily(
    String name, {
    String? relationName,
  }) async => _obj(
    await _dio.post(
      '/families',
      data: {
        'name': name,
        if (relationName != null) 'relationName': relationName,
      },
      options: _auth,
    ),
  );

  /// The family row (carries `threadingThresholdMinutes`).
  Future<Map<String, dynamic>> getFamily(String familyId) async =>
      _obj(await _dio.get('/families/$familyId', options: _auth));

  /// Update family settings (admin): name and/or threading threshold.
  Future<void> updateFamily(
    String familyId, {
    String? name,
    int? threadingThresholdMinutes,
  }) async {
    await _dio.patch(
      '/families/$familyId',
      data: {
        if (name != null) 'name': name,
        if (threadingThresholdMinutes != null)
          'threadingThresholdMinutes': threadingThresholdMinutes,
      },
      options: _auth,
    );
  }

  /// Delete the family (admin). 204 on success; members, feeds, tasks, and
  /// calendar data all go with it.
  Future<void> deleteFamily(String familyId) async {
    await _dio.delete('/families/$familyId', options: _auth);
  }

  /// Leave a family (self-service): unlinks the caller from their member row
  /// while keeping it (and its history) intact. 204 on success; the server
  /// blocks (409 `last_admin`) if this would leave the family adminless.
  Future<void> leaveFamily(String familyId) async {
    await _dio.post(
      '/families/$familyId/leave',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  // --- Family members ----------------------------------------------------

  Future<List<dynamic>> listMembers(String familyId) async => _list(
    await _dio.get('/families/$familyId/members', options: _auth),
    'members',
  );

  Future<Map<String, dynamic>> createMember(
    String familyId, {
    required String relationName,
    bool isCaretaker = false,
    bool isAdmin = false,
    bool requiresCaretaker = false,
  }) async {
    final res = await _dio.post(
      '/families/$familyId/members',
      data: {
        'relationName': relationName,
        'isCaretaker': isCaretaker,
        'isAdmin': isAdmin,
        'requiresCaretaker': requiresCaretaker,
      },
      options: _auth,
    );
    return _obj(res);
  }

  Future<void> updateMember(
    String familyId,
    String memberId, {
    String? relationName,
    bool? isCaretaker,
    bool? isAdmin,
    bool? requiresCaretaker,
    bool? generatesFamilyTasks,
    String? color,
    // Pass a value to set, or `null` to clear; omit to leave unchanged.
    Object? homeLocation = _unset,
    Object? homeLocationGeo = _unset,
  }) async {
    await _dio.patch(
      '/families/$familyId/members/$memberId',
      data: {
        if (relationName != null) 'relationName': relationName,
        if (isCaretaker != null) 'isCaretaker': isCaretaker,
        if (isAdmin != null) 'isAdmin': isAdmin,
        if (requiresCaretaker != null) 'requiresCaretaker': requiresCaretaker,
        if (generatesFamilyTasks != null)
          'generatesFamilyTasks': generatesFamilyTasks,
        if (color != null) 'color': color,
        if (!identical(homeLocation, _unset))
          'homeLocation': homeLocation as String?,
        if (!identical(homeLocationGeo, _unset))
          'homeLocationGeo': (homeLocationGeo as GeoLocation?)?.toJson(),
      },
      options: _auth,
    );
  }

  /// Remove a member from the family (admin). 204 on success.
  Future<void> deleteMember(String familyId, String memberId) async {
    await _dio.delete('/families/$familyId/members/$memberId', options: _auth);
  }

  /// Issue a member-claim invite (admin). Returns `{ id, token, expiresAt, url }`
  /// where `url` is the shareable deep link (null in local dev with no origin).
  Future<Map<String, dynamic>> issueMemberInvite(
    String familyId,
    String memberId,
  ) async => _obj(
    await _dio.post(
      '/families/$familyId/members/$memberId/invite',
      data: <String, dynamic>{},
      options: _auth,
    ),
  );

  /// Public preview of an invite token: `{ familyName, relationName, status }`.
  Future<Map<String, dynamic>> previewInvite(String token) async {
    final res = await _dio.get('/invites/$token');
    return (res.data as Map<String, dynamic>)['invite'] as Map<String, dynamic>;
  }

  /// Accept an invite (must be logged in) — links the current user to the member.
  Future<Map<String, dynamic>> acceptInvite(String token) async => _obj(
    await _dio.post(
      '/invites/$token/accept',
      data: <String, dynamic>{},
      options: _auth,
    ),
  );

  // --- External accounts (user-owned, reusable across families) ----------

  Future<List<dynamic>> listAccounts() async =>
      _list(await _dio.get('/accounts', options: _auth), 'accounts');

  /// Connect an external account. Google: `authCode` + `redirectUri`.
  /// iCloud/CalDAV: `username` + `password` (+ `serverUrl` for generic CalDAV).
  Future<Map<String, dynamic>> createExternalAccount({
    required String kind, // 'google' | 'icloud' | 'caldav'
    required String name,
    String? serverUrl,
    String? username,
    String? password,
    String? authCode,
    String? redirectUri,
  }) async {
    final res = await _dio.post(
      '/accounts',
      data: {
        'kind': kind,
        'name': name,
        if (serverUrl != null) 'serverUrl': serverUrl,
        if (username != null) 'username': username,
        if (password != null) 'password': password,
        if (authCode != null) 'authCode': authCode,
        if (redirectUri != null) 'redirectUri': redirectUri,
      },
      options: _auth,
    );
    return _obj(res);
  }

  /// What's currently linked to an account — the audit shown before a
  /// disconnect that would otherwise be blocked.
  Future<AccountUsage> accountUsage(String accountId) async {
    final res = await _dio.get('/accounts/$accountId/usage', options: _auth);
    return AccountUsage.fromJson(_obj(res));
  }

  /// Disconnect a connected calendar account. The server blocks (409
  /// `in_use`) while any feed or delivery target still points at it, unless
  /// [force] is set — which also pauses those feeds and turns off those
  /// delivery targets in the same request.
  Future<void> deleteAccount(String accountId, {bool force = false}) async {
    await _dio.delete(
      '/accounts/$accountId',
      queryParameters: force ? {'force': 'true'} : null,
      options: _auth,
    );
  }

  /// The calendars available in a connected account: a list of `{ id, name }`.
  Future<List<dynamic>> listAccountCalendars(String accountId) async => _list(
    await _dio.post(
      '/accounts/$accountId/calendars',
      data: <String, dynamic>{},
      options: _auth,
    ),
    'calendars',
  );

  /// Google OAuth consent URL for connecting a new account.
  /// Renew an existing Google account's grant with a fresh consent `authCode`.
  /// 409 `google_account_mismatch` when a different Google account consented.
  Future<Map<String, dynamic>> reconnectGoogleAccount(
    String accountId, {
    required String authCode,
    required String redirectUri,
  }) async {
    final res = await _dio.post(
      '/accounts/$accountId/reconnect',
      data: {'authCode': authCode, 'redirectUri': redirectUri},
      options: _auth,
    );
    return _obj(res);
  }

  Future<String> accountGoogleAuthorizeUrl(String redirectUri) async {
    final res = await _dio.post(
      '/accounts/google/authorize-url',
      data: {'redirectUri': redirectUri},
      options: _auth,
    );
    return (res.data as Map<String, dynamic>)['url'] as String;
  }

  // --- Feeds -------------------------------------------------------------

  Future<List<dynamic>> listFeeds(String familyId) async => _list(
    await _dio.get('/families/$familyId/feeds', options: _auth),
    'feeds',
  );

  /// Reorder one member's feed links by priority: every link id of that member
  /// exactly once, new order (index 0 = highest priority). Breaks conflict ties
  /// on that member's unified calendar; manual events always outrank feeds.
  Future<void> reorderMemberFeedLinks(
    String familyId,
    String memberId,
    List<String> linkIds,
  ) async {
    await _dio.put(
      '/families/$familyId/feeds/member-links/order',
      data: {'familyMemberId': memberId, 'linkIds': linkIds},
      options: _auth,
    );
  }

  /// Create an input feed: a public ICS URL (`kind: 'ics'`, pass `url`, with an
  /// optional `name` — blank ⇒ fetched from the feed) or a calendar from a
  /// connected account (`kind: 'caldav' | 'google'`, pass `externalAccountId` +
  /// `sourceCalendarId`).
  Future<Map<String, dynamic>> createFeed(
    String familyId, {
    required String mode, // 'standard' | 'exception'
    String kind = 'ics',
    String? url,
    String? name,
    String? externalAccountId,
    String? sourceCalendarId,
    String? sourceCalendarName,
    int refreshMinutes = 360,
  }) async {
    final res = await _dio.post(
      '/families/$familyId/feeds',
      data: {
        'kind': kind,
        'mode': mode,
        'refreshMinutes': refreshMinutes,
        if (url != null) 'url': url,
        if (name != null) 'name': name,
        if (externalAccountId != null) 'externalAccountId': externalAccountId,
        if (sourceCalendarId != null) 'sourceCalendarId': sourceCalendarId,
        if (sourceCalendarName != null)
          'sourceCalendarName': sourceCalendarName,
      },
      options: _auth,
    );
    return _obj(res);
  }

  Future<Map<String, dynamic>> createMemberLink(
    String familyId,
    String feedId, {
    required String familyMemberId,
    int? weekdayMask,
    String? dayStart,
    String? dayEnd,
    String? location,
    GeoLocation? locationGeo,
  }) async {
    final res = await _dio.post(
      '/families/$familyId/feeds/$feedId/member-links',
      data: {
        'familyMemberId': familyMemberId,
        if (weekdayMask != null) 'weekdayMask': weekdayMask,
        if (dayStart != null) 'dayStart': dayStart,
        if (dayEnd != null) 'dayEnd': dayEnd,
        if (location != null) 'location': location,
        if (locationGeo != null) 'locationGeo': locationGeo.toJson(),
      },
      options: _auth,
    );
    return _obj(res);
  }

  Future<List<dynamic>> listMemberLinks(String familyId, String feedId) async =>
      _list(
        await _dio.get(
          '/families/$familyId/feeds/$feedId/member-links',
          options: _auth,
        ),
        'links',
      );

  Future<void> updateMemberLink(
    String familyId,
    String feedId,
    String linkId, {
    int? weekdayMask,
    String? dayStart,
    String? dayEnd,
    String? location,
    // Pass a GeoLocation to set, or `null` to clear; omit to leave unchanged.
    Object? locationGeo = _unset,
    bool? active,
  }) async {
    await _dio.patch(
      '/families/$familyId/feeds/$feedId/member-links/$linkId',
      data: {
        if (weekdayMask != null) 'weekdayMask': weekdayMask,
        if (dayStart != null) 'dayStart': dayStart,
        if (dayEnd != null) 'dayEnd': dayEnd,
        if (location != null) 'location': location,
        if (!identical(locationGeo, _unset))
          'locationGeo': (locationGeo as GeoLocation?)?.toJson(),
        if (active != null) 'active': active,
      },
      options: _auth,
    );
  }

  Future<void> deleteMemberLink(
    String familyId,
    String feedId,
    String linkId,
  ) async {
    await _dio.delete(
      '/families/$familyId/feeds/$feedId/member-links/$linkId',
      options: _auth,
    );
  }

  /// Update a feed's mode ('standard' | 'exception'), its routing (shared
  /// family calendar, standard feeds only), or its display name (e.g. a busy
  /// feed's user-chosen block label). Any of these resynthesizes.
  Future<void> updateFeed(
    String familyId,
    String feedId, {
    String? mode,
    bool? routed,
    String? sourceCalendarName,
  }) async {
    await _dio.patch(
      '/families/$familyId/feeds/$feedId',
      data: {
        if (mode != null) 'mode': mode,
        if (routed != null) 'routed': routed,
        if (sourceCalendarName != null)
          'sourceCalendarName': sourceCalendarName,
      },
      options: _auth,
    );
  }

  /// Leave a busy feed's full-day blocks off the calendar (or put them back).
  /// [timezone] says whose midnight counts; without one the server uses the
  /// feed's or another family calendar's, and answers `timezone_required` when
  /// there is none. Returns the updated feed.
  Future<Map<String, dynamic>> setFeedIgnoreFullDays(
    String familyId,
    String feedId,
    bool ignore, {
    String? timezone,
  }) async {
    final res = await _dio.patch<Map<String, dynamic>>(
      '/families/$familyId/feeds/$feedId',
      data: {
        'ignoreFullDays': ignore,
        if (timezone != null) 'timezone': timezone,
      },
      options: _auth,
    );
    return res.data!['feed'] as Map<String, dynamic>;
  }

  // --- Dated baseline changes (exception links) ----------------------------

  String _baselineChangesBase(String familyId, String feedId, String linkId) =>
      '/families/$familyId/feeds/$feedId/member-links/$linkId/baseline-changes';

  Future<List<dynamic>> listBaselineChanges(
    String familyId,
    String feedId,
    String linkId,
  ) async => _list(
    await _dio.get(
      _baselineChangesBase(familyId, feedId, linkId),
      options: _auth,
    ),
    'changes',
  );

  /// Schedule new baseline hours from [effectiveFrom] (`YYYY-MM-DD`) on.
  Future<void> createBaselineChange(
    String familyId,
    String feedId,
    String linkId, {
    required String effectiveFrom,
    required String dayStart,
    required String dayEnd,
  }) async {
    await _dio.post(
      _baselineChangesBase(familyId, feedId, linkId),
      data: {
        'effectiveFrom': effectiveFrom,
        'dayStart': dayStart,
        'dayEnd': dayEnd,
      },
      options: _auth,
    );
  }

  Future<void> updateBaselineChange(
    String familyId,
    String feedId,
    String linkId,
    String changeId, {
    String? effectiveFrom,
    String? dayStart,
    String? dayEnd,
  }) async {
    await _dio.patch(
      '${_baselineChangesBase(familyId, feedId, linkId)}/$changeId',
      data: {
        if (effectiveFrom != null) 'effectiveFrom': effectiveFrom,
        if (dayStart != null) 'dayStart': dayStart,
        if (dayEnd != null) 'dayEnd': dayEnd,
      },
      options: _auth,
    );
  }

  Future<void> deleteBaselineChange(
    String familyId,
    String feedId,
    String linkId,
    String changeId,
  ) async {
    await _dio.delete(
      '${_baselineChangesBase(familyId, feedId, linkId)}/$changeId',
      options: _auth,
    );
  }

  // --- Override rules (the link's event pipeline) --------------------------

  String _rulesBase(String familyId, String feedId, String linkId) =>
      '/families/$familyId/feeds/$feedId/member-links/$linkId/rules';

  Future<List<dynamic>> listLinkRules(
    String familyId,
    String feedId,
    String linkId,
  ) async => _list(
    await _dio.get(_rulesBase(familyId, feedId, linkId), options: _auth),
    'rules',
  );

  /// Insert an override rule into the pipeline; omitted [position] appends.
  Future<Map<String, dynamic>> createLinkRule(
    String familyId,
    String feedId,
    String linkId, {
    required String matchField,
    required String matchOp,
    required String outcome,
    String? matchValue,
    int? position,
    Map<String, dynamic>? params,
  }) async {
    final res = await _dio.post(
      _rulesBase(familyId, feedId, linkId),
      data: {
        'matchField': matchField,
        'matchOp': matchOp,
        'outcome': outcome,
        if (matchValue != null) 'matchValue': matchValue,
        if (position != null) 'position': position,
        if (params != null) 'params': params,
      },
      options: _auth,
    );
    return _obj(res);
  }

  /// Update an override rule. Clearable params (`matchValue`, `params`) accept
  /// an explicit `null` to clear the column; omitting them leaves it unchanged.
  Future<void> updateLinkRule(
    String familyId,
    String feedId,
    String linkId,
    String ruleId, {
    String? matchField,
    String? matchOp,
    String? outcome,
    Object? matchValue = _unset,
    Object? params = _unset,
  }) async {
    await _dio.patch(
      '${_rulesBase(familyId, feedId, linkId)}/$ruleId',
      data: {
        if (matchField != null) 'matchField': matchField,
        if (matchOp != null) 'matchOp': matchOp,
        if (outcome != null) 'outcome': outcome,
        if (matchValue != _unset) 'matchValue': matchValue,
        if (params != _unset) 'params': params,
      },
      options: _auth,
    );
  }

  Future<void> deleteLinkRule(
    String familyId,
    String feedId,
    String linkId,
    String ruleId,
  ) async {
    await _dio.delete(
      '${_rulesBase(familyId, feedId, linkId)}/$ruleId',
      options: _auth,
    );
  }

  /// Reorder the whole pipeline: every rule id exactly once, new order.
  Future<void> reorderLinkRules(
    String familyId,
    String feedId,
    String linkId,
    List<String> ruleIds,
  ) async {
    await _dio.put(
      '${_rulesBase(familyId, feedId, linkId)}/order',
      data: {'ruleIds': ruleIds},
      options: _auth,
    );
  }

  Future<Map<String, dynamic>> refreshFeed(
    String familyId,
    String feedId,
  ) async => _refresh('/families/$familyId/feeds/$feedId/refresh');

  Future<Map<String, dynamic>> refreshAllFeeds(String familyId) async =>
      _refresh('/families/$familyId/feeds/refresh-all');

  /// POSTs a refresh endpoint, translating the backend's `refresh_cooldown`
  /// 429 into [FeedRefreshCooldown] so callers can treat a too-soon re-press
  /// as "already up to date" rather than as a failure.
  Future<Map<String, dynamic>> _refresh(String path) async {
    try {
      return _obj(
        await _dio.post(path, data: <String, dynamic>{}, options: _auth),
      );
    } on DioException catch (e) {
      final data = e.response?.data;
      if (e.response?.statusCode == 429 &&
          data is Map &&
          data['error'] == 'refresh_cooldown') {
        final seconds = data['retryAfterSeconds'];
        throw FeedRefreshCooldown(
          retryAfter: Duration(seconds: seconds is int ? seconds : 0),
        );
      }
      rethrow;
    }
  }

  // --- Tasks -------------------------------------------------------------

  Future<List<dynamic>> listTasks(String familyId, {String? status}) async {
    final res = await _dio.get(
      '/families/$familyId/tasks',
      queryParameters: status != null ? {'status': status} : null,
      options: _auth,
    );
    return _list(res, 'tasks');
  }

  /// Set who is covering a task. [memberIds] names the whole set at once —
  /// several caretakers are allowed on an attendance task, one on a drop-off or
  /// pickup — [memberId] is the single-caretaker form, and with neither the
  /// signed-in member claims it.
  Future<void> assignTask(
    String familyId,
    String taskId, {
    String? memberId,
    List<String>? memberIds,
  }) async {
    await _dio.post(
      '/families/$familyId/tasks/$taskId/assign',
      data: {
        if (memberIds != null) 'memberIds': memberIds,
        if (memberIds == null && memberId != null) 'memberId': memberId,
      },
      options: _auth,
    );
  }

  /// Release a task: [memberId] steps just that caretaker off (the others keep
  /// covering it), omitted releases the whole set back to the queue.
  Future<void> unassignTask(
    String familyId,
    String taskId, {
    String? memberId,
  }) async {
    await _dio.post(
      '/families/$familyId/tasks/$taskId/unassign',
      data: memberId != null ? {'memberId': memberId} : <String, dynamic>{},
      options: _auth,
    );
  }

  /// Mark a task unneeded (drops it from the queue + the owner's calendar).
  Future<void> dismissTask(String familyId, String taskId) async {
    await _dio.post(
      '/families/$familyId/tasks/$taskId/dismiss',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  /// Restore a dismissed task back to the unowned pool.
  Future<void> restoreTask(String familyId, String taskId) async {
    await _dio.post(
      '/families/$familyId/tasks/$taskId/restore',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  /// Rebuild a calendar event's claimable tasks — restores any marked "not
  /// needed" and re-runs task generation over the event, so an event sitting on
  /// the calendar with nothing to claim becomes claimable again.
  Future<void> rebuildEventTasks(String familyId, String eventId) async {
    await _dio.post(
      '/families/$familyId/calendar-events/$eventId/tasks',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  /// Set how much travel time an event carries out to the target calendar
  /// (Apple's travel block). An explicit value beats the backend's estimate,
  /// `0` means no travel time on this one, and `null` hands it back to the
  /// estimate.
  Future<void> setEventTravelTime(
    String familyId,
    String eventId,
    int? travelMinutes,
  ) async {
    await _dio.post(
      '/families/$familyId/calendar-events/$eventId/travel-time',
      data: {'travelMinutes': travelMinutes},
      options: _auth,
    );
  }

  /// Set one baseline day's hours for that date only — an early pickup on a
  /// school day, without a calendar event to conflict with. `"HH:MM"` in the
  /// feed's timezone ([BaselineDay]); replaces any earlier one-off for the day.
  /// [eventId] is the day's event, or a segment cut from it.
  Future<void> setBaselineDayHours(
    String familyId,
    String eventId, {
    required String dayStart,
    required String dayEnd,
  }) async {
    await _dio.put(
      '/families/$familyId/calendar-events/$eventId/day-hours',
      data: {'dayStart': dayStart, 'dayEnd': dayEnd},
      options: _auth,
    );
  }

  /// Put a baseline day back on its usual hours (drop its one-off).
  Future<void> resetBaselineDayHours(String familyId, String eventId) async {
    await _dio.delete(
      '/families/$familyId/calendar-events/$eventId/day-hours',
      options: _auth,
    );
  }

  /// Convert a feed-generated task into a chosen set of types (attendance /
  /// pickup / dropoff). The event's tasks for that dependent become exactly
  /// these types.
  Future<void> convertTask(
    String familyId,
    String taskId,
    List<String> types,
  ) async {
    await _dio.post(
      '/families/$familyId/tasks/$taskId/convert',
      data: {'types': types},
      options: _auth,
    );
  }

  /// Set a transition task's (pickup / drop-off) window length in minutes,
  /// measured from its anchor (the parent event's start for a drop-off, its end
  /// for a pickup). Positive extends the window forward from the anchor;
  /// negative reverses it to sit before the anchor; 0 collapses it to a point.
  Future<void> setTaskDuration(
    String familyId,
    String taskId,
    int durationMinutes,
  ) async {
    await _dio.post(
      '/families/$familyId/tasks/$taskId/duration',
      data: {'durationMinutes': durationMinutes},
      options: _auth,
    );
  }

  /// The raw feed events behind the tasks (for the oversight view).
  Future<List<dynamic>> listSourceEvents(String familyId) async => _list(
    await _dio.get('/families/$familyId/source-events', options: _auth),
    'events',
  );

  /// Mark a feed event unneeded (admin) — e.g. an erroneous closure.
  Future<void> dismissEvent(
    String familyId,
    String feedId,
    String eventId,
  ) async {
    await _dio.post(
      '/families/$familyId/feeds/$feedId/events/$eventId/dismiss',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  /// Restore a previously-dismissed feed event (admin).
  Future<void> restoreEvent(
    String familyId,
    String feedId,
    String eventId,
  ) async {
    await _dio.post(
      '/families/$familyId/feeds/$feedId/events/$eventId/restore',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  /// Re-mirror every member's unified calendar to their target. Returns
  /// `{ targets, created, updated, removed, errors }`.
  Future<Map<String, dynamic>> resyncMirror(String familyId) async => _obj(
    await _dio.post(
      '/families/$familyId/mirror/resync',
      data: <String, dynamic>{},
      options: _auth,
    ),
  );

  // --- Pending decisions ----------------------------------------------------

  Future<List<dynamic>> listPendingDecisions(String familyId) async => _list(
    await _dio.get('/families/$familyId/pending-decisions', options: _auth),
    'decisions',
  );

  /// Resolve a pending decision: accept the unmatched event onto the calendar
  /// as a normal day (task typing then flows through the member's task rules).
  /// Optional start/end override the source event's own times.
  ///
  /// For a routing decision (a shared family calendar), [routeToLinkIds] says
  /// whose the event is — the sibling questions asked of the other members are
  /// answered by the same call. Pass [ruleMatchOp] + [ruleMatchValue] to also
  /// leave a `keep` rule behind, so events like it route themselves from now on
  /// (admin only, and the rule has to match this event).
  Future<void> resolvePendingDecision(
    String familyId,
    String decisionId, {
    String? startTime,
    String? endTime,
    List<String>? routeToLinkIds,
    String? ruleMatchOp,
    String? ruleMatchValue,
  }) async {
    await _dio.post(
      '/families/$familyId/pending-decisions/$decisionId/resolve',
      data: {
        if (startTime != null) 'startTime': startTime,
        if (endTime != null) 'endTime': endTime,
        if (routeToLinkIds != null) 'routeToLinkIds': routeToLinkIds,
        if (ruleMatchOp != null && ruleMatchValue != null)
          'rule': {
            'matchField': 'summary',
            'matchOp': ruleMatchOp,
            'matchValue': ruleMatchValue,
          },
      },
      options: _auth,
    );
  }

  Future<void> dismissPendingDecision(
    String familyId,
    String decisionId,
  ) async {
    await _dio.post(
      '/families/$familyId/pending-decisions/$decisionId/dismiss',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  // --- Conflicts (agenda overlaps) ------------------------------------------

  /// Agenda conflicts. Defaults to the open ('pending') decision queue; pass
  /// `status: 'resolved'` to list overrides currently in effect, optionally
  /// scoped to one member.
  Future<List<dynamic>> listConflicts(
    String familyId, {
    String? status,
    String? memberId,
  }) async => _list(
    await _dio.get(
      '/families/$familyId/conflicts',
      queryParameters: {
        if (status != null) 'status': status,
        if (memberId != null) 'memberId': memberId,
      },
      options: _auth,
    ),
    'conflicts',
  );

  /// Resolve a conflict: split/trim the lower-priority event around the
  /// higher-priority one (task-gen then spawns the drop-off/pickup at the split).
  ///
  /// The optional parameters (design §8b) shape the split: [travelBeforeMin] /
  /// [travelAfterMin] widen the cut around the winner so the trimmed halves pull
  /// back, leaving a gap the pick-up / drop-off sits in; [beforeNeeded] /
  /// [afterNeeded] drop the leading / trailing half entirely. Omitting them all
  /// is the plain split.
  Future<void> resolveConflict(
    String familyId,
    String conflictId, {
    int travelBeforeMin = 0,
    int travelAfterMin = 0,
    bool beforeNeeded = true,
    bool afterNeeded = true,
  }) async {
    await _dio.post(
      '/families/$familyId/conflicts/$conflictId/resolve',
      data: <String, dynamic>{
        'travelBeforeMin': travelBeforeMin,
        'travelAfterMin': travelAfterMin,
        'beforeNeeded': beforeNeeded,
        'afterNeeded': afterNeeded,
      },
      options: _auth,
    );
  }

  /// Dismiss a conflict: acknowledge the double-book and leave both events as-is.
  Future<void> dismissConflict(String familyId, String conflictId) async {
    await _dio.post(
      '/families/$familyId/conflicts/$conflictId/dismiss',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  /// Revert a resolved conflict: undo a prior "split around it" decision,
  /// unmasking the event and putting the overlap back up for a fresh decision.
  Future<void> revertConflict(String familyId, String conflictId) async {
    await _dio.post(
      '/families/$familyId/conflicts/$conflictId/revert',
      data: <String, dynamic>{},
      options: _auth,
    );
  }

  // --- Absence email notices ("Email school") --------------------------------

  /// The composed notice for a calendar event (the appointment, the school day
  /// or one of its trimmed segments), or null when the event has none — not a
  /// resolved school-day conflict, or no recipients are configured.
  Future<AbsenceNotice?> getAbsenceNotice(
    String familyId,
    String eventId,
  ) async {
    final res = await _dio.get(
      '/families/$familyId/calendar-events/$eventId/absence-notice',
      options: _auth,
    );
    final body = _obj(res);
    if (body['available'] != true) return null;
    return AbsenceNotice.fromJson(body);
  }

  /// Notices still to send (unsent or changed since sent, school day not over).
  Future<List<AbsenceNotice>> listAbsenceNotices(String familyId) async => [
    for (final n in _list(
      await _dio.get('/families/$familyId/absence-notices', options: _auth),
      'notices',
    ))
      AbsenceNotice.fromJson(n as Map<String, dynamic>),
  ];

  /// Record that this member sent the notice. [gapStamp] is the composition's
  /// snapshot; the server refuses (409) if the times moved since.
  Future<void> markAbsenceNoticeSent(
    String familyId,
    String eventId, {
    String? gapStamp,
  }) async {
    await _dio.post(
      '/families/$familyId/calendar-events/$eventId/absence-notice/sent',
      data: <String, dynamic>{if (gapStamp != null) 'gapStamp': gapStamp},
      options: _auth,
    );
  }

  String _absenceSettingsPath(String familyId, String feedId, String linkId) =>
      '/families/$familyId/feeds/$feedId/member-links/$linkId/absence-notice-settings';

  Future<AbsenceNoticeSettings> getAbsenceNoticeSettings(
    String familyId,
    String feedId,
    String linkId,
  ) async {
    final res = await _dio.get(
      _absenceSettingsPath(familyId, feedId, linkId),
      options: _auth,
    );
    return AbsenceNoticeSettings.fromJson(
      _obj(res)['settings'] as Map<String, dynamic>,
    );
  }

  Future<AbsenceNoticeSettings> saveAbsenceNoticeSettings(
    String familyId,
    String feedId,
    String linkId, {
    required List<String> to,
    required List<String> cc,
    required String subjectTemplate,
    required String bodyTemplate,
    required bool includeReason,
  }) async {
    final res = await _dio.put(
      _absenceSettingsPath(familyId, feedId, linkId),
      data: <String, dynamic>{
        'to': to,
        'cc': cc,
        'subjectTemplate': subjectTemplate,
        'bodyTemplate': bodyTemplate,
        'includeReason': includeReason,
      },
      options: _auth,
    );
    return AbsenceNoticeSettings.fromJson(
      _obj(res)['settings'] as Map<String, dynamic>,
    );
  }

  // --- Unified-calendar events -----------------------------------------------

  /// Events on unified calendars (family-wide, or one member's), optionally
  /// windowed by ISO timestamps.
  Future<List<dynamic>> listCalendarEvents(
    String familyId, {
    String? memberId,
    DateTime? from,
    DateTime? to,
  }) async {
    final res = await _dio.get(
      '/families/$familyId/calendar-events',
      queryParameters: {
        if (memberId != null) 'memberId': memberId,
        if (from != null) 'from': from.toUtc().toIso8601String(),
        if (to != null) 'to': to.toUtc().toIso8601String(),
      },
      options: _auth,
    );
    return _list(res, 'events');
  }

  // --- Member calendar target (the unified calendar's mirror) -----------------

  /// The member's target config, or null when none is designated.
  Future<Map<String, dynamic>?> getMemberCalendarTarget(
    String familyId,
    String memberId,
  ) async {
    final res = await _dio.get(
      '/families/$familyId/members/$memberId/calendar-target',
      options: _auth,
    );
    return _obj(res)['target'] as Map<String, dynamic>?;
  }

  /// Designate (or replace) the member's target calendar, drawn from one of the
  /// caller's connected accounts.
  Future<Map<String, dynamic>> setMemberCalendarTarget(
    String familyId,
    String memberId, {
    required String externalAccountId,
    required String targetCalendarId,
    String? targetCalendarName,
    List<int>? alertMinutes,
  }) async {
    final res = await _dio.put(
      '/families/$familyId/members/$memberId/calendar-target',
      data: {
        'externalAccountId': externalAccountId,
        'targetCalendarId': targetCalendarId,
        if (targetCalendarName != null)
          'targetCalendarName': targetCalendarName,
        if (alertMinutes != null) 'alertMinutes': alertMinutes,
      },
      options: _auth,
    );
    return _obj(res);
  }

  Future<void> clearMemberCalendarTarget(
    String familyId,
    String memberId,
  ) async {
    await _dio.delete(
      '/families/$familyId/members/$memberId/calendar-target',
      options: _auth,
    );
  }

  // --- Email invite outputs -------------------------------------------------

  String _emailOutputsBase(String familyId, String memberId) =>
      '/families/$familyId/members/$memberId/email-outputs';

  /// The member's email invite outputs: `{ outputs: [...], emailEnabled }`.
  Future<Map<String, dynamic>> listEmailOutputs(
    String familyId,
    String memberId,
  ) async {
    final res = await _dio.get(
      _emailOutputsBase(familyId, memberId),
      options: _auth,
    );
    return _obj(res);
  }

  /// Add an output; a verification mail goes to [email] unless the caller
  /// already verified it. Returns `{ output, verificationSent, devToken? }`.
  Future<Map<String, dynamic>> createEmailOutput(
    String familyId,
    String memberId, {
    required String email,
    String? label,
    required Map<String, dynamic> filters,
    bool padTravelTime = false,
    String? maskTitle,
  }) async {
    final res = await _dio.post(
      _emailOutputsBase(familyId, memberId),
      data: {
        'email': email,
        if (label != null && label.isNotEmpty) 'label': label,
        'filters': filters,
        'padTravelTime': padTravelTime,
        if (maskTitle != null && maskTitle.isNotEmpty) 'maskTitle': maskTitle,
      },
      options: _auth,
    );
    return _obj(res);
  }

  Future<Map<String, dynamic>> updateEmailOutput(
    String familyId,
    String memberId,
    String outputId, {
    String? label,
    bool clearLabel = false,
    Map<String, dynamic>? filters,
    bool? padTravelTime,
    String? maskTitle,
    bool clearMaskTitle = false,
    bool? active,
  }) async {
    final res = await _dio.patch(
      '${_emailOutputsBase(familyId, memberId)}/$outputId',
      data: {
        if (clearLabel) 'label': null else if (label != null) 'label': label,
        if (filters != null) 'filters': filters,
        if (padTravelTime != null) 'padTravelTime': padTravelTime,
        if (clearMaskTitle)
          'maskTitle': null
        else if (maskTitle != null)
          'maskTitle': maskTitle,
        if (active != null) 'active': active,
      },
      options: _auth,
    );
    return _obj(res);
  }

  Future<void> resendEmailOutputVerification(
    String familyId,
    String memberId,
    String outputId,
  ) async {
    await _dio.post(
      '${_emailOutputsBase(familyId, memberId)}/$outputId/resend-verification',
      options: _auth,
    );
  }

  Future<void> deleteEmailOutput(
    String familyId,
    String memberId,
    String outputId,
  ) async {
    await _dio.delete(
      '${_emailOutputsBase(familyId, memberId)}/$outputId',
      options: _auth,
    );
  }

  // --- Task rules (per member; 6k/6n) ----------------------------------------

  String _taskRulesBase(String familyId, String memberId) =>
      '/families/$familyId/members/$memberId/task-rules';

  /// The member's whole task-rule pipeline + every calendar's default:
  /// `{ rules: [...], defaults: { unified, links } }`.
  Future<Map<String, dynamic>> getTaskRules(
    String familyId,
    String memberId,
  ) async =>
      _obj(await _dio.get(_taskRulesBase(familyId, memberId), options: _auth));

  Future<Map<String, dynamic>> createTaskRule(
    String familyId,
    String memberId, {
    String? linkId,
    required String scope, // 'this_calendar' | 'all_calendars'
    required String resultType, // 'transition' | 'attendance' | 'none'
    String matchField = 'summary',
    String matchOp = 'regex',
    String? matchValue,
    int? position,
    int? dropoffWindowMin,
    int? pickupWindowMin,
  }) async {
    final res = await _dio.post(
      _taskRulesBase(familyId, memberId),
      data: {
        if (linkId != null) 'linkId': linkId,
        'scope': scope,
        'resultType': resultType,
        'matchField': matchField,
        'matchOp': matchOp,
        if (matchValue != null) 'matchValue': matchValue,
        if (position != null) 'position': position,
        if (dropoffWindowMin != null) 'dropoffWindowMin': dropoffWindowMin,
        if (pickupWindowMin != null) 'pickupWindowMin': pickupWindowMin,
      },
      options: _auth,
    );
    return _obj(res);
  }

  Future<void> updateTaskRule(
    String familyId,
    String memberId,
    String ruleId, {
    String? scope,
    String? resultType,
    String? matchField,
    String? matchOp,
    Object? matchValue = _unset,
    Object? dropoffWindowMin = _unset,
    Object? pickupWindowMin = _unset,
  }) async {
    await _dio.patch(
      '${_taskRulesBase(familyId, memberId)}/$ruleId',
      data: {
        if (scope != null) 'scope': scope,
        if (resultType != null) 'resultType': resultType,
        if (matchField != null) 'matchField': matchField,
        if (matchOp != null) 'matchOp': matchOp,
        if (matchValue != _unset) 'matchValue': matchValue,
        if (dropoffWindowMin != _unset) 'dropoffWindowMin': dropoffWindowMin,
        if (pickupWindowMin != _unset) 'pickupWindowMin': pickupWindowMin,
      },
      options: _auth,
    );
  }

  Future<void> deleteTaskRule(
    String familyId,
    String memberId,
    String ruleId,
  ) async {
    await _dio.delete(
      '${_taskRulesBase(familyId, memberId)}/$ruleId',
      options: _auth,
    );
  }

  /// What a task rule catches in the window (default: the past and next 30
  /// days): `{ from, to, generatesFamilyTasks, matches: [...] }`.
  Future<Map<String, dynamic>> getTaskRuleMatches(
    String familyId,
    String memberId,
    String ruleId,
  ) async => _obj(
    await _dio.get(
      '${_taskRulesBase(familyId, memberId)}/$ruleId/matches',
      options: _auth,
    ),
  );

  /// Dry-run an unsaved rule: `{ from, to, matches: [...] }`. [ruleId] names
  /// the rule being edited (the draft takes its place); without it the draft is
  /// a new rule at [position] (appended when null).
  Future<Map<String, dynamic>> previewTaskRule(
    String familyId,
    String memberId, {
    String? ruleId,
    String? linkId,
    required String scope,
    required String resultType,
    required String matchValue,
    String matchField = 'summary',
    String matchOp = 'regex',
    int? position,
  }) async => _obj(
    await _dio.post(
      '${_taskRulesBase(familyId, memberId)}/preview',
      data: {
        if (ruleId != null) 'ruleId': ruleId,
        'rule': {
          if (linkId != null) 'linkId': linkId,
          'scope': scope,
          'resultType': resultType,
          'matchField': matchField,
          'matchOp': matchOp,
          'matchValue': matchValue,
          if (position != null) 'position': position,
        },
      },
      options: _auth,
    ),
  );

  /// Omit one calendar event from a task rule (a one-off exception).
  Future<void> omitTaskRuleEvent(
    String familyId,
    String memberId,
    String ruleId,
    String calendarEventId,
  ) async {
    await _dio.post(
      '${_taskRulesBase(familyId, memberId)}/$ruleId/exceptions',
      data: {'calendarEventId': calendarEventId},
      options: _auth,
    );
  }

  /// Put an omitted event back under its task rule.
  Future<void> restoreTaskRuleEvent(
    String familyId,
    String memberId,
    String ruleId,
    String calendarEventId,
  ) async {
    await _dio.delete(
      '${_taskRulesBase(familyId, memberId)}/$ruleId/exceptions/$calendarEventId',
      options: _auth,
    );
  }

  /// Reorder the rules visible in one calendar's pipeline (new order of visible ids).
  Future<void> reorderTaskRules(
    String familyId,
    String memberId,
    List<String> ruleIds,
  ) async {
    await _dio.put(
      '${_taskRulesBase(familyId, memberId)}/order',
      data: {'ruleIds': ruleIds},
      options: _auth,
    );
  }

  // --- Assignment rules (per family; issue #24) ------------------------------

  String _assignmentRulesBase(String familyId) =>
      '/families/$familyId/assignment-rules';

  /// The family's assignment pipeline + feed↔member links: `{ rules, links }`.
  Future<Map<String, dynamic>> getAssignmentRules(String familyId) async =>
      _obj(await _dio.get(_assignmentRulesBase(familyId), options: _auth));

  Future<Map<String, dynamic>> createAssignmentRule(
    String familyId, {
    required String ownerMemberId,
    String? aboutMemberId,
    String? linkId,
    String? taskType,
    int weekdayMask = 0,
    int cadenceWeeks = 1,
    int? anchorDate,
    int? position,
  }) async {
    final res = await _dio.post(
      _assignmentRulesBase(familyId),
      data: {
        'ownerMemberId': ownerMemberId,
        if (aboutMemberId != null) 'aboutMemberId': aboutMemberId,
        if (linkId != null) 'linkId': linkId,
        if (taskType != null) 'taskType': taskType,
        'weekdayMask': weekdayMask,
        'cadenceWeeks': cadenceWeeks,
        if (anchorDate != null) 'anchorDate': anchorDate,
        if (position != null) 'position': position,
      },
      options: _auth,
    );
    return _obj(res);
  }

  /// Patch a rule. Nullable filters clear by passing an explicit `null`; omit
  /// (leave `_unset`) to leave a field untouched.
  Future<void> updateAssignmentRule(
    String familyId,
    String ruleId, {
    String? ownerMemberId,
    Object? aboutMemberId = _unset,
    Object? linkId = _unset,
    Object? taskType = _unset,
    int? weekdayMask,
    int? cadenceWeeks,
    Object? anchorDate = _unset,
  }) async {
    await _dio.patch(
      '${_assignmentRulesBase(familyId)}/$ruleId',
      data: {
        if (ownerMemberId != null) 'ownerMemberId': ownerMemberId,
        if (aboutMemberId != _unset) 'aboutMemberId': aboutMemberId,
        if (linkId != _unset) 'linkId': linkId,
        if (taskType != _unset) 'taskType': taskType,
        if (weekdayMask != null) 'weekdayMask': weekdayMask,
        if (cadenceWeeks != null) 'cadenceWeeks': cadenceWeeks,
        if (anchorDate != _unset) 'anchorDate': anchorDate,
      },
      options: _auth,
    );
  }

  Future<void> deleteAssignmentRule(String familyId, String ruleId) async {
    await _dio.delete(
      '${_assignmentRulesBase(familyId)}/$ruleId',
      options: _auth,
    );
  }

  /// The tasks an assignment rule's filters match in the past and next 30
  /// days: `{ from, to, matches: [...] }`.
  Future<Map<String, dynamic>> getAssignmentRuleMatches(
    String familyId,
    String ruleId,
  ) async => _obj(
    await _dio.get(
      '${_assignmentRulesBase(familyId)}/$ruleId/matches',
      options: _auth,
    ),
  );

  /// Dry-run an unsaved assignment rule: `{ from, to, matches: [...] }`.
  /// [ruleId] names the rule being edited (the draft takes its place);
  /// without it the draft is appended, as a create would be.
  Future<Map<String, dynamic>> previewAssignmentRule(
    String familyId, {
    String? ruleId,
    required String ownerMemberId,
    String? aboutMemberId,
    String? linkId,
    String? taskType,
    int weekdayMask = 0,
    int cadenceWeeks = 1,
    int? anchorDate,
  }) async => _obj(
    await _dio.post(
      '${_assignmentRulesBase(familyId)}/preview',
      data: {
        if (ruleId != null) 'ruleId': ruleId,
        'rule': {
          'ownerMemberId': ownerMemberId,
          if (aboutMemberId != null) 'aboutMemberId': aboutMemberId,
          if (linkId != null) 'linkId': linkId,
          if (taskType != null) 'taskType': taskType,
          'weekdayMask': weekdayMask,
          'cadenceWeeks': cadenceWeeks,
          if (anchorDate != null) 'anchorDate': anchorDate,
        },
      },
      options: _auth,
    ),
  );

  /// Omit one event's [taskType] task from an assignment rule (a one-off).
  Future<void> omitAssignmentRuleTask(
    String familyId,
    String ruleId,
    String calendarEventId,
    String taskType,
  ) async {
    await _dio.post(
      '${_assignmentRulesBase(familyId)}/$ruleId/exceptions',
      data: {'calendarEventId': calendarEventId, 'taskType': taskType},
      options: _auth,
    );
  }

  /// Put an omitted task back under its assignment rule.
  Future<void> restoreAssignmentRuleTask(
    String familyId,
    String ruleId,
    String calendarEventId,
    String taskType,
  ) async {
    await _dio.delete(
      '${_assignmentRulesBase(familyId)}/$ruleId/exceptions/$calendarEventId/$taskType',
      options: _auth,
    );
  }

  Future<void> reorderAssignmentRules(
    String familyId,
    List<String> ruleIds,
  ) async {
    await _dio.put(
      '${_assignmentRulesBase(familyId)}/order',
      data: {'ruleIds': ruleIds},
      options: _auth,
    );
  }

  /// Set a calendar's terminal default; `linkId` null = the unified calendar.
  Future<void> setTaskDefault(
    String familyId,
    String memberId, {
    String? linkId,
    required String defaultResultType,
    int? dropoffWindowMin,
    int? pickupWindowMin,
  }) async {
    await _dio.put(
      '/families/$familyId/members/$memberId/task-default',
      data: {
        if (linkId != null) 'linkId': linkId,
        'defaultResultType': defaultResultType,
        if (dropoffWindowMin != null) 'dropoffWindowMin': dropoffWindowMin,
        if (pickupWindowMin != null) 'pickupWindowMin': pickupWindowMin,
      },
      options: _auth,
    );
  }

  // --- Push notifications (user-owned, not family-scoped) --------------------

  /// Register or refresh this device's APNs token. Idempotent on the token —
  /// re-posting under a different account moves the device rather than
  /// duplicating it.
  Future<void> registerPushDevice({
    required String deviceToken,
    required String bundleId,
    required String environment, // 'development' | 'production'
    String? timezone,
  }) async {
    await _dio.post(
      '/notifications/devices',
      data: {
        'deviceToken': deviceToken,
        'bundleId': bundleId,
        'environment': environment,
        if (timezone != null) 'timezone': timezone,
      },
      options: _auth,
    );
  }

  /// Drop this device's registration — on sign-out, or when push is turned off.
  Future<void> unregisterPushDevice(String deviceToken) async {
    await _dio.delete(
      '/notifications/devices',
      data: {'deviceToken': deviceToken},
      options: _auth,
    );
  }

  Future<List<dynamic>> listPushDevices() async => _list(
    await _dio.get('/notifications/devices', options: _auth),
    'devices',
  );

  /// How many things still need a human right now — the number the app-icon
  /// badge should be showing. Server-computed over the windows this user's
  /// enabled digests watch, so it agrees with whatever the last push said.
  Future<int> fetchBadgeCount() async {
    final res = await _dio.get('/notifications/badge', options: _auth);
    return (_obj(res)['count'] as num?)?.toInt() ?? 0;
  }

  /// Notification switches beyond the digests (`reauthAlerts`: push when a
  /// calendar account needs reconnecting).
  Future<bool> fetchReauthAlertsEnabled() async {
    final res = await _dio.get('/notifications/settings', options: _auth);
    final settings = _obj(res)['settings'] as Map<String, dynamic>?;
    return settings?['reauthAlerts'] as bool? ?? true;
  }

  Future<void> setReauthAlertsEnabled(bool enabled) async {
    await _dio.patch(
      '/notifications/settings',
      data: {'reauthAlerts': enabled},
      options: _auth,
    );
  }

  Future<List<dynamic>> listNotificationSchedules() async => _list(
    await _dio.get('/notifications/schedules', options: _auth),
    'schedules',
  );

  Future<Map<String, dynamic>> createNotificationSchedule({
    required String label,
    required String sendAt,
    required String timezone,
    required int weekdayMask,
    required int startOffsetDays,
    required int horizonDays,
    required List<String> categories,
    required bool skipWhenEmpty,
  }) async {
    final res = await _dio.post(
      '/notifications/schedules',
      data: {
        'label': label,
        'sendAt': sendAt,
        'timezone': timezone,
        'weekdayMask': weekdayMask,
        'startOffsetDays': startOffsetDays,
        'horizonDays': horizonDays,
        'categories': categories,
        'skipWhenEmpty': skipWhenEmpty,
      },
      options: _auth,
    );
    return _obj(res)['schedule'] as Map<String, dynamic>;
  }

  /// Partial update; omitted fields keep their current value.
  Future<Map<String, dynamic>> updateNotificationSchedule(
    String scheduleId, {
    String? label,
    bool? enabled,
    String? sendAt,
    String? timezone,
    int? weekdayMask,
    int? startOffsetDays,
    int? horizonDays,
    List<String>? categories,
    bool? skipWhenEmpty,
  }) async {
    final res = await _dio.patch(
      '/notifications/schedules/$scheduleId',
      data: {
        if (label != null) 'label': label,
        if (enabled != null) 'enabled': enabled,
        if (sendAt != null) 'sendAt': sendAt,
        if (timezone != null) 'timezone': timezone,
        if (weekdayMask != null) 'weekdayMask': weekdayMask,
        if (startOffsetDays != null) 'startOffsetDays': startOffsetDays,
        if (horizonDays != null) 'horizonDays': horizonDays,
        if (categories != null) 'categories': categories,
        if (skipWhenEmpty != null) 'skipWhenEmpty': skipWhenEmpty,
      },
      options: _auth,
    );
    return _obj(res)['schedule'] as Map<String, dynamic>;
  }

  Future<void> deleteNotificationSchedule(String scheduleId) async {
    await _dio.delete('/notifications/schedules/$scheduleId', options: _auth);
  }

  /// Send this schedule's digest now. Returns the computed digest as well as
  /// the delivery outcome, so the UI can preview what the notification would
  /// say even where the push itself can't be verified (web, simulator, or a
  /// deployment without the APNs secrets set).
  Future<Map<String, dynamic>> testNotificationSchedule(
    String scheduleId,
  ) async => _obj(
    await _dio.post(
      '/notifications/schedules/$scheduleId/test',
      data: <String, dynamic>{},
      options: _auth,
    ),
  );
}

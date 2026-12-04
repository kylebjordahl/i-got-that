import 'dart:async';

import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart' show Clipboard, ClipboardData;
import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:package_info_plus/package_info_plus.dart';
import '../models.dart';
import '../services/push.dart';
import '../state/auth.dart';
import '../state/badge.dart';
import '../state/family.dart';
import '../state/nav.dart';
import '../state/notifications.dart';
import '../state/push_taps.dart';
import '../theme/app_colors.dart';
import '../theme/app_text.dart';
import '../theme/person_colors.dart';
import '../util/notification_text.dart';
import '../widgets/app_bottom_nav.dart';
import '../widgets/primitives.dart';
import '../widgets/settings.dart';
import '../widgets/slide_to_confirm.dart';
import '../util/google_reconnect.dart';
import 'connect_account_wizard.dart';
import 'dialogs.dart';
import 'notification_schedule_screen.dart';

/// Me — the signed-in user's own account (a 4th nav tab). Account-level calendar
/// connections live here and are reused as delivery targets by every family.
class MeScreen extends ConsumerWidget {
  const MeScreen({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final me = ref.watch(currentMemberProvider).valueOrNull;
    final user = ref.watch(authControllerProvider).user;
    final email = user?['email'] as String? ?? 'you@example.com';
    final userId = user?['id'] as String?;
    final familyCount = ref.watch(familyInfoProvider).valueOrNull?.count ?? 1;
    final families =
        ref.watch(familiesListProvider).valueOrNull ??
        const <({String id, String name})>[];
    final defaultFamilyId = ref.watch(defaultFamilyIdProvider).valueOrNull;
    final accounts =
        ref.watch(accountsProvider).valueOrNull ?? const <ExternalAccount>[];
    final identities =
        ref.watch(loginIdentitiesProvider).valueOrNull ??
        const <LoginIdentity>[];
    final name = me?.relationName ?? 'Me';
    final color = me == null ? AppColors.indigo : personColor(me);
    final push =
        ref.watch(pushControllerProvider).valueOrNull ??
        const PushState(
          authorization: PushAuthorization.notDetermined,
          registered: false,
        );

    return ListView(
      padding: const EdgeInsets.fromLTRB(22, 14, 22, 130),
      children: [
        Text('Me', style: AppText.screenTitle),
        const SizedBox(height: 18),
        DetailProfileCard(
          avatar: PersonAvatar(
            initial: initialFor(name),
            color: color,
            size: 54,
          ),
          name: name,
          subtitle: email,
          onEdit: me == null
              ? null
              : () => showEditNameDialog(context, ref, me),
          extra: Padding(
            padding: const EdgeInsets.only(top: 3),
            child: Text(
              'Member of $familyCount famil${familyCount == 1 ? 'y' : 'ies'}',
              style: font(kBodyFont, 13, 600, color: AppColors.indigo),
            ),
          ),
        ),
        const SizedBox(height: 24),
        const SectionEyebrow('Calendar accounts', color: AppColors.green),
        const SizedBox(height: 8),
        Text(
          'Connect once here; every family reuses them as delivery targets — not '
          'configured on Family itself.',
          style: AppText.subtitle,
        ),
        const SizedBox(height: 12),
        AppCard(
          child: Column(
            children: [
              if (accounts.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Text(
                    'No accounts connected yet',
                    style: AppText.subtitle,
                  ),
                )
              else
                for (final a in accounts) ...[
                  _AccountFocusTarget(
                    accountId: a.id,
                    child: SettingRow(
                      icon: _accountIcon(a.kind),
                      iconColor: _accountColor(a.kind),
                      title: a.kindLabel,
                      subtitle: a.username ?? a.name,
                      trailing: _ConnectedPill(
                        needsReconnect: a.needsReconnect,
                      ),
                      onTap: () => a.kind == 'google'
                          ? _googleAccountActions(context, ref, a)
                          : _disconnect(context, ref, a),
                    ),
                  ),
                  const Divider(height: 20),
                ],
              SettingRow(
                icon: Icons.add_rounded,
                iconColor: AppColors.indigo,
                title: 'Connect an account',
                onTap: () async {
                  await Navigator.of(context).push<void>(
                    MaterialPageRoute(
                      builder: (_) => const ConnectAccountWizard(),
                    ),
                  );
                  ref.invalidate(accountsProvider);
                },
              ),
            ],
          ),
        ),
        const SizedBox(height: 24),
        const SectionEyebrow('Login methods', color: AppColors.purple),
        const SizedBox(height: 8),
        Text(
          'Sign in with any of these and land on this same account — link a new '
          'one on each device you use.',
          style: AppText.subtitle,
        ),
        const SizedBox(height: 12),
        AppCard(
          child: Column(
            children: [
              if (identities.isEmpty)
                Padding(
                  padding: const EdgeInsets.symmetric(vertical: 8),
                  child: Text('No login methods yet', style: AppText.subtitle),
                )
              else
                for (final id in identities) ...[
                  SettingRow(
                    icon: _identityIcon(id.provider),
                    iconColor: _identityColor(id.provider),
                    title: id.kindLabel,
                    subtitle: id.label,
                    // The last method can't be removed (it would lock you out).
                    trailing: identities.length > 1
                        ? const Icon(
                            Icons.close_rounded,
                            color: AppColors.textMuted,
                            size: 20,
                          )
                        : null,
                    onTap: identities.length > 1
                        ? () => _unlinkIdentity(context, ref, id)
                        : null,
                  ),
                  const Divider(height: 20),
                ],
              SettingRow(
                icon: Icons.alternate_email_rounded,
                iconColor: AppColors.indigo,
                title: 'Add an email login',
                onTap: () => showAddLoginMethodDialog(context, ref),
              ),
              // Offer Apple until one is linked (web redirects; native uses the
              // OS sheet) — and only where it's offered at all: see
              // [appleSignInAvailable], which is false on Android.
              if (appleSignInAvailable &&
                  !identities.any((i) => i.provider == 'apple')) ...[
                const Divider(height: 20),
                SettingRow(
                  icon: Icons.apple,
                  iconColor: AppColors.textPrimary,
                  title: 'Link Sign in with Apple',
                  onTap: () => _linkApple(context, ref),
                ),
              ],
              // Offer Google until one is linked; the same consent also
              // connects the user's Google Calendar (web redirects; native
              // uses the OS sheet).
              if (!identities.any((i) => i.provider == 'google')) ...[
                const Divider(height: 20),
                SettingRow(
                  icon: Icons.g_mobiledata_rounded,
                  iconColor: AppColors.blue,
                  title: 'Link Sign in with Google',
                  onTap: () => _linkGoogle(context, ref),
                ),
              ],
            ],
          ),
        ),
        const SizedBox(height: 24),
        const SectionEyebrow('Preferences'),
        const SizedBox(height: 12),
        AppCard(
          child: Column(
            children: [
              SettingRow(
                icon: Icons.vpn_key_outlined,
                iconColor: AppColors.purple,
                title: 'Redeem invite code',
                onTap: () => showRedeemInviteDialog(context, ref),
              ),
              if (families.length > 1) ...[
                const Divider(height: 20),
                SettingRow(
                  icon: Icons.home_filled,
                  iconColor: AppColors.indigo,
                  title: 'Default family',
                  subtitle:
                      '${families.where((f) => f.id == defaultFamilyId).map((f) => f.name).firstOrNull ?? "Account default"} '
                      '· only affects this device',
                  onTap: () => _openDefaultFamilyPicker(
                    context,
                    ref,
                    families,
                    defaultFamilyId,
                  ),
                ),
              ],
              const Divider(height: 20),
              SettingRow(
                icon: Icons.help_outline_rounded,
                iconColor: AppColors.textMuted,
                title: 'Help & about',
                onTap: () => _showAbout(context),
              ),
            ],
          ),
        ),
        if (push.supported) ...[
          const SizedBox(height: 24),
          const SectionEyebrow('Notifications', color: AppColors.blue),
          const SizedBox(height: 8),
          Text(
            'A push when there is something outstanding for the day ahead — '
            'across every family you are in.',
            style: AppText.subtitle,
          ),
          const SizedBox(height: 12),
          const _NotificationsCard(),
        ],
        if (me?.isAdmin ?? false) ...[
          const SizedBox(height: 24),
          const SectionEyebrow('Family logistics', color: AppColors.coral),
          const SizedBox(height: 12),
          _ThreadingCard(),
        ],
        if (userId != null) ...[
          const SizedBox(height: 24),
          _UserIdRow(userId: userId),
        ],
        const SizedBox(height: 28),
        _SignOutButton(onTap: () => _signOut(context, ref)),
        const SizedBox(height: 14),
        Center(
          child: TextButton(
            onPressed: () => _confirmDeleteAccount(context, ref),
            child: Text(
              'Delete account',
              style: font(
                kBodyFont,
                13,
                700,
                color: AppColors.coral.withValues(alpha: 0.75),
              ),
            ),
          ),
        ),
      ],
    );
  }

  void _openDefaultFamilyPicker(
    BuildContext context,
    WidgetRef ref,
    List<({String id, String name})> families,
    String? current,
  ) {
    showModalBottomSheet<void>(
      context: context,
      useSafeArea: true,
      useRootNavigator: true,
      showDragHandle: true,
      // `sheetCtx`, not the outer `context`: `context` here is the Me screen's
      // own build context, which lives on the *inner* content Navigator
      // (`rootNavigatorKey`, AppShell's only route — see `_AuthedRoot` in
      // main.dart). This sheet was raised with `useRootNavigator: true`, i.e.
      // on MaterialApp's outer Navigator, so popping via `Navigator.of(context)`
      // would instead pop AppShell off the inner Navigator — leaving it empty
      // (a blank screen) while the sheet itself never closes.
      builder: (sheetCtx) => Padding(
        padding: const EdgeInsets.fromLTRB(22, 4, 22, 28),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text('Default family', style: AppText.subPageTitle),
            const SizedBox(height: 6),
            Text(
              'Which family this app opens to by default. This only affects this '
              'device — other devices and family members are unaffected.',
              style: AppText.subtitle,
            ),
            const SizedBox(height: 12),
            SettingRow(
              icon: Icons.auto_awesome_rounded,
              iconColor: current == null
                  ? AppColors.indigo
                  : AppColors.textMuted,
              title: 'Account default',
              subtitle: 'Whichever family is first on your account',
              trailing: current == null
                  ? const Icon(Icons.check_rounded, color: AppColors.indigo)
                  : null,
              onTap: () {
                ref.read(defaultFamilyIdProvider.notifier).set(null);
                Navigator.of(sheetCtx).pop();
              },
            ),
            for (final f in families) ...[
              const Divider(height: 20),
              SettingRow(
                icon: Icons.home_rounded,
                iconColor: f.id == current
                    ? AppColors.indigo
                    : AppColors.textMuted,
                title: f.name,
                trailing: f.id == current
                    ? const Icon(Icons.check_rounded, color: AppColors.indigo)
                    : null,
                onTap: () {
                  ref.read(defaultFamilyIdProvider.notifier).set(f.id);
                  Navigator.of(sheetCtx).pop();
                },
              ),
            ],
          ],
        ),
      ),
    );
  }

  /// A Google account's grant can lapse (Google expires refresh tokens, or the
  /// person revokes access), after which every feed on it fails with
  /// `invalid_grant`. Reconnecting renews *this* row — its feeds and targets
  /// keep pointing at it — rather than adding a second account beside it.
  Future<void> _googleAccountActions(
    BuildContext context,
    WidgetRef ref,
    ExternalAccount a,
  ) async {
    final choice = await showModalBottomSheet<String>(
      context: context,
      useSafeArea: true,
      useRootNavigator: true,
      showDragHandle: true,
      builder: (sheetContext) => Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          ListTile(
            leading: const Icon(Icons.refresh_rounded),
            title: const Text('Reconnect'),
            subtitle: const Text(
              'Sign in to Google again if calendars from this account stopped updating.',
            ),
            onTap: () => Navigator.of(sheetContext).pop('reconnect'),
          ),
          ListTile(
            leading: const Icon(Icons.link_off_rounded),
            title: const Text('Disconnect'),
            onTap: () => Navigator.of(sheetContext).pop('disconnect'),
          ),
          const SizedBox(height: 12),
        ],
      ),
    );
    if (!context.mounted || choice == null) return;
    if (choice == 'disconnect') return _disconnect(context, ref, a);
    return reconnectGoogleAccount(context, ref, a);
  }

  /// Audits what's linked to the account up front (like
  /// [_confirmDeleteAccount]'s precomputed block) so a disconnect that would
  /// otherwise 409 instead shows exactly what's attached — by name, not just
  /// "a feed or delivery method" — and offers to turn all of it off in the
  /// same slide, rather than sending the user off to unlink each one first.
  Future<void> _disconnect(
    BuildContext context,
    WidgetRef ref,
    ExternalAccount a,
  ) async {
    final usage = await ref.read(apiClientProvider).accountUsage(a.id);
    if (!context.mounted) return;
    final label = '${a.kindLabel} (${a.username ?? a.name})';
    return showSlideToConfirmSheet(
      context,
      title: 'Disconnect account?',
      description: usage.isEmpty
          ? "Remove $label? This can't be undone."
          : '$label is still linked to:\n${_usageBullets(usage)}\n\n'
                "Disconnecting will turn all of these off. This can't be undone.",
      slideLabel: usage.isEmpty
          ? 'Slide to disconnect'
          : 'Slide to disconnect & turn off ${usage.itemCount}',
      onConfirmed: () async {
        await ref
            .read(apiClientProvider)
            .deleteAccount(a.id, force: !usage.isEmpty);
        ref.invalidate(accountsProvider);
      },
      errorMessage: (e) => 'Failed: $e',
    );
  }

  String _usageBullets(AccountUsage usage) {
    final lines = <String>[
      for (final f in usage.feeds)
        '• ${f.name ?? 'An input feed'} — feeds '
            '${f.members.isEmpty ? 'no one yet' : f.members.join(', ')}',
      for (final t in usage.targets)
        '• ${t.name ?? 'A delivery calendar'} — for ${t.member}',
    ];
    return lines.join('\n');
  }

  Future<void> _unlinkIdentity(
    BuildContext context,
    WidgetRef ref,
    LoginIdentity id,
  ) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Remove login method?'),
        content: Text(
          "You'll no longer be able to sign in with ${id.kindLabel} "
          '(${id.label}). Your other methods keep working.',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          PillButton(
            label: 'Remove',
            variant: PillVariant.white,
            onPressed: () => Navigator.of(dialogContext).pop(true),
          ),
        ],
      ),
    );
    if (ok != true) return;
    try {
      await ref.read(apiClientProvider).unlinkIdentity(id.id);
      ref.invalidate(loginIdentitiesProvider);
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Failed: $e'),
            margin: snackBarMarginAboveNav(context),
          ),
        );
      }
    }
  }

  Future<void> _linkApple(BuildContext context, WidgetRef ref) async {
    final auth = ref.read(authControllerProvider.notifier);
    // Web can't get a token in-page — a full-page redirect links Apple and the
    // reload refreshes the list. Native drives the OS sheet inline.
    if (kIsWeb) {
      auth.linkWithApple();
      return;
    }
    try {
      await auth.linkWithAppleNative();
      ref.invalidate(loginIdentitiesProvider);
    } on DioException catch (e) {
      final code = (e.response?.data as Map<String, dynamic>?)?['error'];
      final msg = code == 'identity_linked_to_other_user'
          ? 'That Apple ID is already linked to a different account.'
          : 'Failed: $e';
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(content: Text(msg), margin: snackBarMarginAboveNav(context)),
        );
      }
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Failed: $e'),
            margin: snackBarMarginAboveNav(context),
          ),
        );
      }
    }
  }

  Future<void> _linkGoogle(BuildContext context, WidgetRef ref) async {
    final auth = ref.read(authControllerProvider.notifier);
    // Web can't get a token in-page — a full-page redirect links Google (and
    // connects the calendar) and the reload refreshes the list. Native drives
    // the OS sheet inline.
    if (kIsWeb) {
      auth.connectGoogleCalendar();
      return;
    }
    try {
      await auth.linkWithGoogleNative();
      ref.invalidate(loginIdentitiesProvider);
      ref.invalidate(accountsProvider);
    } on DioException catch (e) {
      final code = (e.response?.data as Map<String, dynamic>?)?['error'];
      final msg = code == 'identity_linked_to_other_user'
          ? 'That Google account is already linked to a different account.'
          : 'Failed: $e';
      if (context.mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text(msg)));
      }
    } catch (e) {
      if (context.mounted) {
        ScaffoldMessenger.of(
          context,
        ).showSnackBar(SnackBar(content: Text('Failed: $e')));
      }
    }
  }

  IconData _identityIcon(String provider) => switch (provider) {
    'apple' => Icons.apple,
    'google' => Icons.g_mobiledata_rounded,
    _ => Icons.alternate_email_rounded,
  };

  Color _identityColor(String provider) => switch (provider) {
    'apple' => AppColors.textPrimary,
    'google' => AppColors.blue,
    _ => AppColors.indigo,
  };

  Future<void> _showAbout(BuildContext context) async {
    final info = await PackageInfo.fromPlatform();
    if (!context.mounted) return;
    showAboutDialog(
      context: context,
      applicationName: 'I Got That',
      applicationVersion: '${info.version} (${info.buildNumber})',
      children: const [
        Padding(
          padding: EdgeInsets.only(top: 8),
          child: Text('Share the family handoffs — claim what you can.'),
        ),
      ],
    );
  }

  Future<void> _signOut(BuildContext context, WidgetRef ref) async {
    final ok = await showDialog<bool>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Sign out?'),
        content: const Text(
          "You'll need to sign in again to manage your families.",
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          PillButton(
            label: 'Sign out',
            variant: PillVariant.white,
            onPressed: () => Navigator.of(dialogContext).pop(true),
          ),
        ],
      ),
    );
    if (ok == true) {
      // Drop this device's push registration first — otherwise the next user
      // to sign in on the same phone keeps receiving the previous one's
      // digests until they enable push themselves. API-only (see
      // [PushController.unregisterDevice]) so a platform-channel round trip
      // can never hold up signing out.
      await ref.read(pushControllerProvider.notifier).unregisterDevice();
      // The badge counts the departing account's outstanding work; nothing
      // that could take it back down survives the sign-out.
      unawaited(ref.read(badgeSyncProvider).clear());
      ref.read(navIndexProvider.notifier).state = 0;
      ref.read(authControllerProvider.notifier).logout();
    }
  }

  Future<void> _confirmDeleteAccount(
    BuildContext context,
    WidgetRef ref,
  ) async {
    // Checked up front (rather than letting the slide fail) so a block reads
    // as the sheet's own message, not a toast that lands behind the sheet and
    // the floating nav.
    // Refreshed each time: joining, leaving, or deleting a family since the
    // last open changes both the block and which families this would delete.
    final plan = await ref.refresh(accountDeletionPlanProvider.future);
    final blocked = !plan.deletable;
    if (!context.mounted) return;
    return showSlideToConfirmSheet(
      context,
      title: blocked ? "Can't delete account yet" : 'Delete account?',
      description: blocked
          ? 'Before you can delete your account, you must either leave or '
                'delete all the families you are involved in.'
          : 'This permanently deletes your login and connected calendar '
                'accounts. Feeds and calendar targets that use those accounts '
                "are removed from every family. This can't be undone.",
      details: blocked ? null : _DeletionOutcomes(plan: plan),
      slideLabel: 'Slide to delete account',
      blocked: blocked,
      onConfirmed: () =>
          ref.read(authControllerProvider.notifier).deleteAccount(),
      errorMessage: (e) {
        final data = e is DioException ? e.response?.data : null;
        final code = (data as Map<String, dynamic>?)?['error'];
        return code == 'last_admin'
            ? "You're the only admin of a family with other members — "
                  'promote a co-admin or delete the family first.'
            : 'Failed: $e';
      },
    );
  }

  IconData _accountIcon(String kind) => switch (kind) {
    'google' => Icons.calendar_month_rounded,
    'icloud' => Icons.cloud_rounded,
    _ => Icons.dns_rounded,
  };

  Color _accountColor(String kind) => switch (kind) {
    'google' => AppColors.blue,
    'icloud' => AppColors.indigo,
    _ => AppColors.purple,
  };
}

/// The delete-account sheet's per-family consequences: which families are
/// deleted outright (nobody else can log in to them) and which stay, with the
/// user's role kept but no longer tied to a login.
class _DeletionOutcomes extends StatelessWidget {
  const _DeletionOutcomes({required this.plan});

  final AccountDeletionPlan plan;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (plan.deletesFamilies.isNotEmpty)
          _section(
            icon: Icons.delete_forever_rounded,
            color: AppColors.coral,
            heading: plan.deletesFamilies.length == 1
                ? 'This family will be deleted'
                : 'These families will be deleted',
            note:
                'No one else can log in to them, so their feeds, events and '
                'tasks go too.',
            lines: [for (final f in plan.deletesFamilies) f.name],
          ),
        if (plan.deletesFamilies.isNotEmpty && plan.keepsFamilies.isNotEmpty)
          const SizedBox(height: 14),
        if (plan.keepsFamilies.isNotEmpty)
          _section(
            icon: Icons.person_off_rounded,
            color: AppColors.textSecondary,
            heading: plan.keepsFamilies.length == 1
                ? 'This family stays'
                : 'These families stay',
            note:
                'Your role stays on the roster, but no longer has a login '
                'attached.',
            lines: [
              for (final f in plan.keepsFamilies)
                f.relationName == null
                    ? f.name
                    : '${f.name} — you stay listed as ${f.relationName}',
            ],
          ),
      ],
    );
  }

  Widget _section({
    required IconData icon,
    required Color color,
    required String heading,
    required String note,
    required List<String> lines,
  }) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Row(
          children: [
            Icon(icon, size: 18, color: color),
            const SizedBox(width: 8),
            Flexible(
              child: Text(
                heading,
                style: font(kBodyFont, 14, 700, color: color),
              ),
            ),
          ],
        ),
        const SizedBox(height: 4),
        Text(note, style: AppText.subtitle),
        const SizedBox(height: 4),
        for (final line in lines)
          Padding(
            padding: const EdgeInsets.only(top: 2),
            child: Text('• $line', style: font(kBodyFont, 14, 600)),
          ),
      ],
    );
  }
}

/// Push notifications: the device-level master switch, then the user's digest
/// schedules. Hidden entirely on web, where there's no APNs to register with.
class _NotificationsCard extends ConsumerWidget {
  const _NotificationsCard();

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final pushAsync = ref.watch(pushControllerProvider);
    final push = pushAsync.valueOrNull;
    final busy = pushAsync.isLoading;
    final schedules =
        ref.watch(notificationSchedulesProvider).valueOrNull ??
        const <NotificationSchedule>[];
    final on = push?.isOn ?? false;
    final reauthAlerts =
        ref.watch(reauthAlertsEnabledProvider).valueOrNull ?? true;

    return AppCard(
      child: Column(
        children: [
          SwitchRow(
            icon: Icons.notifications_none_rounded,
            iconColor: AppColors.blue,
            title: 'Push notifications',
            subtitle: busy ? 'Working…' : null,
            value: on,
            onChanged: busy
                ? null
                : (v) async {
                    final controller = ref.read(
                      pushControllerProvider.notifier,
                    );
                    if (v) {
                      await controller.enable();
                    } else {
                      await controller.disable();
                    }
                  },
          ),
          // iOS only ever prompts once, so a denial can't be undone in-app.
          if (push?.needsSettings ?? false) ...[
            const Divider(height: 20),
            SettingRow(
              icon: Icons.settings_rounded,
              iconColor: AppColors.coral,
              title: 'Enable in iOS Settings',
              subtitle: 'Notifications are turned off for this app',
              onTap: () =>
                  ref.read(pushControllerProvider.notifier).openSettings(),
            ),
          ],
          if (push?.error != null) ...[
            const Divider(height: 20),
            Text(
              push!.error!,
              style: font(kBodyFont, 12, 500, color: AppColors.coral),
            ),
          ],
          if (on) ...[
            const Divider(height: 20),
            SwitchRow(
              icon: Icons.sync_problem_rounded,
              iconColor: AppColors.coral,
              title: 'Calendar connection alerts',
              subtitle:
                  'When a connected account needs reconnecting. Never overnight.',
              value: reauthAlerts,
              onChanged: (v) async {
                await ref.read(apiClientProvider).setReauthAlertsEnabled(v);
                ref.invalidate(reauthAlertsEnabledProvider);
              },
            ),
            for (final schedule in schedules) ...[
              const Divider(height: 20),
              SettingRow(
                icon: Icons.schedule_rounded,
                iconColor: schedule.enabled
                    ? AppColors.indigo
                    : AppColors.textMuted,
                title: schedule.label,
                subtitle: describeSchedule(context, schedule),
                onTap: () => _openEditor(context, ref, schedule),
              ),
            ],
            const Divider(height: 20),
            SettingRow(
              icon: Icons.add_rounded,
              iconColor: AppColors.indigo,
              title: schedules.isEmpty
                  ? 'Add your first notification'
                  : 'Add a notification',
              onTap: () => _openEditor(context, ref, null),
            ),
          ],
        ],
      ),
    );
  }

  Future<void> _openEditor(
    BuildContext context,
    WidgetRef ref,
    NotificationSchedule? schedule,
  ) async {
    final timezone = await ref.read(pushServiceProvider).timezone();
    if (!context.mounted) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute(
        builder: (_) =>
            NotificationScheduleScreen(schedule: schedule, timezone: timezone),
      ),
    );
    ref.invalidate(notificationSchedulesProvider);
  }
}

/// The family task-threading window (moved here from the removed Family
/// settings). Tasks within this gap render as one threaded trip on Home/Plan.
class _ThreadingCard extends ConsumerStatefulWidget {
  @override
  ConsumerState<_ThreadingCard> createState() => _ThreadingCardState();
}

class _ThreadingCardState extends ConsumerState<_ThreadingCard> {
  double? _value;

  @override
  Widget build(BuildContext context) {
    final threshold = ref.watch(threadingThresholdProvider).valueOrNull ?? 30;
    final value = (_value ?? threshold.toDouble()).clamp(0, 120).toDouble();
    return AppCard(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          SettingRow(
            icon: Icons.linear_scale_rounded,
            iconColor: AppColors.coral,
            title: 'Stitch tasks into a trip',
            subtitle: 'Tasks within ${value.round()} min render as one chain',
          ),
          Slider(
            value: value,
            min: 0,
            max: 120,
            divisions: 24,
            label: '${value.round()} min',
            onChanged: (v) => setState(() => _value = v),
            onChangeEnd: (v) => _save(v.round()),
          ),
          Text(
            'A pickup followed by an appointment within this window shows as one '
            'threaded trip — each leg stays independently claimable.',
            style: AppText.subtitle,
          ),
        ],
      ),
    );
  }

  Future<void> _save(int minutes) async {
    final familyId = await ref.read(familyProvider.future);
    await ref
        .read(apiClientProvider)
        .updateFamily(familyId, threadingThresholdMinutes: minutes);
    ref.invalidate(threadingThresholdProvider);
  }
}

/// An account row a tapped reauth push can point at: when it's the
/// [focusedAccountIdProvider] account, it scrolls itself into view and glows
/// briefly so it's obvious which one the alert meant, then clears the request.
class _AccountFocusTarget extends ConsumerStatefulWidget {
  const _AccountFocusTarget({required this.accountId, required this.child});

  final String accountId;
  final Widget child;

  @override
  ConsumerState<_AccountFocusTarget> createState() =>
      _AccountFocusTargetState();
}

class _AccountFocusTargetState extends ConsumerState<_AccountFocusTarget> {
  bool _highlight = false;

  void _focus() {
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      // A rebuild before this frame lands queues a second callback; only the
      // first one still finds the request pending.
      if (!mounted || ref.read(focusedAccountIdProvider) != widget.accountId) {
        return;
      }
      ref.read(focusedAccountIdProvider.notifier).state = null;
      setState(() => _highlight = true);
      await Scrollable.ensureVisible(
        context,
        alignment: 0.3,
        duration: const Duration(milliseconds: 350),
        curve: Curves.easeOut,
      );
      await Future<void>.delayed(const Duration(seconds: 2));
      if (mounted) setState(() => _highlight = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    // A push can land before the accounts have loaded, so the row also
    // checks on first build, not only when the request changes.
    ref.listen<String?>(focusedAccountIdProvider, (_, id) {
      if (id == widget.accountId) _focus();
    });
    if (ref.read(focusedAccountIdProvider) == widget.accountId) _focus();
    return AnimatedContainer(
      duration: const Duration(milliseconds: 300),
      decoration: BoxDecoration(
        color: _highlight
            ? AppColors.tint(AppColors.coral, 0.12)
            : Colors.transparent,
        borderRadius: BorderRadius.circular(12),
      ),
      child: widget.child,
    );
  }
}

class _ConnectedPill extends StatelessWidget {
  const _ConnectedPill({this.needsReconnect = false});

  /// Syncs through this account are failing until it's reconnected.
  final bool needsReconnect;

  @override
  Widget build(BuildContext context) {
    final color = needsReconnect ? AppColors.coral : AppColors.green;
    return Container(
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
      decoration: BoxDecoration(
        color: AppColors.tint(color, 0.16),
        borderRadius: BorderRadius.circular(999),
      ),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Container(
            width: 6,
            height: 6,
            decoration: BoxDecoration(color: color, shape: BoxShape.circle),
          ),
          const SizedBox(width: 6),
          Text(
            needsReconnect ? 'Needs reconnect' : 'Connected',
            style: font(kBodyFont, 11, 700, color: color),
          ),
        ],
      ),
    );
  }
}

class _SignOutButton extends StatelessWidget {
  const _SignOutButton({required this.onTap});
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Material(
      color: AppColors.tint(AppColors.coral, 0.10),
      borderRadius: BorderRadius.circular(16),
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(16),
        child: Container(
          height: 52,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: AppColors.coral.withValues(alpha: 0.5)),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(
                Icons.logout_rounded,
                color: AppColors.coral,
                size: 19,
              ),
              const SizedBox(width: 8),
              Text(
                'Sign out',
                style: font(kBodyFont, 14, 700, color: AppColors.coral),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

/// The account's id (`users.id`), selectable and copyable. Low-key on purpose:
/// operators need it for `OPS_OPERATOR_USER_IDS`, and a Sign in with Apple
/// (hidden email) user has no other way to find it.
class _UserIdRow extends StatelessWidget {
  const _UserIdRow({required this.userId});

  final String userId;

  @override
  Widget build(BuildContext context) {
    return AppCard(
      child: Row(
        children: [
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text('User ID', style: AppText.subtitle),
                const SizedBox(height: 2),
                SelectableText(
                  userId,
                  style: font(
                    kBodyFont,
                    12,
                    600,
                    color: AppColors.textMuted,
                  ).copyWith(fontFamily: 'monospace'),
                ),
              ],
            ),
          ),
          IconButton(
            tooltip: 'Copy user ID',
            icon: const Icon(Icons.copy_rounded, size: 20),
            color: AppColors.textMuted,
            onPressed: () async {
              final messenger = ScaffoldMessenger.of(context);
              await Clipboard.setData(ClipboardData(text: userId));
              messenger.showSnackBar(
                const SnackBar(content: Text('User ID copied')),
              );
            },
          ),
        ],
      ),
    );
  }
}

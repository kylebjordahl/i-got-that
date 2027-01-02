import 'package:dio/dio.dart';
import 'package:material_ui/material_ui.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../models.dart';
import '../services/geocoding.dart';
import '../state/auth.dart';
import '../state/family.dart';
import '../state/notifications.dart';
import '../theme/app_colors.dart';
import '../theme/app_text.dart';
import '../util/format.dart';
import 'absence_notice_settings.dart';
import '../widgets/app_bottom_nav.dart';
import '../widgets/location_picker.dart';
import '../widgets/primitives.dart';
import '../widgets/settings.dart';
import '../widgets/time_fields.dart';

const _weekdayLabels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/// Feed setup (6g): how one source calendar shapes a member's SCHEDULE. Feed
/// type (standard / exception-only), the baseline for normal days on exception
/// feeds, and the rule pipeline — cancel/modify/ignore on an exception feed,
/// or `keep` on a routed shared family calendar (one calendar for the whole
/// family, split per person). First match wins; anything unmatched becomes a
/// pending decision. Task typing lives separately in Task rules (6k).
class FeedBaselineScreen extends ConsumerStatefulWidget {
  const FeedBaselineScreen({
    super.key,
    required this.member,
    required this.feed,
    required this.existingLink,
  });

  final Member member;
  final FeedItem feed;
  final FeedLink existingLink;

  @override
  ConsumerState<FeedBaselineScreen> createState() => _FeedBaselineScreenState();
}

class _FeedBaselineScreenState extends ConsumerState<FeedBaselineScreen> {
  late FeedItem _feed = widget.feed;
  final Set<int> _weekdays = {0, 1, 2, 3, 4};
  final _location = TextEditingController();
  TimeOfDay _dayStart = const TimeOfDay(hour: 8, minute: 30);
  TimeOfDay _dayEnd = const TimeOfDay(hour: 14, minute: 45);
  GeoLocation? _locationGeo;
  bool _busy = false;

  /// Only [_save] in flight — the save bar's spinner. [_busy] also covers
  /// rename, mode and routing, which the bar has nothing to do with.
  bool _saving = false;
  String? _error;

  bool get _isException => _feed.isException;

  /// The fields "Save" writes are only the baseline (exception feeds) and the
  /// location (exception and busy feeds). Everything else on this screen —
  /// mode, routing, rename, rules, baseline changes, absence notices — saves
  /// the moment it's changed, so a standard feed has nothing to save at all.
  bool get _hasSaveableFields => _isException || _feed.isBusy;

  /// Unsaved edits to the fields above, compared with what the link stores.
  /// An exception feed whose baseline was never stored counts as unsaved: a
  /// null weekday mask synthesizes no baseline days.
  bool get _dirty {
    if (!_hasSaveableFields) return false;
    final ex = widget.existingLink;
    final location = _location.text.trim();
    if (location != (ex.location ?? '').trim()) return true;
    if (location.isNotEmpty && !_sameGeo(_locationGeo, ex.locationGeo)) {
      return true;
    }
    if (!_isException) return false;
    return _weekdayMask != ex.weekdayMask ||
        _dayStart != parseClockTime(ex.dayStart) ||
        _dayEnd != parseClockTime(ex.dayEnd);
  }

  static bool _sameGeo(GeoLocation? a, GeoLocation? b) => a == null || b == null
      ? a == b
      : a.lat == b.lat &&
            a.lon == b.lon &&
            a.title == b.title &&
            a.address == b.address &&
            a.radius == b.radius;

  /// What Save covers, for the save bar and the discard prompt: a busy feed
  /// has no baseline, only its location.
  String get _saveSubject => _isException ? 'baseline' : 'location';

  @override
  void initState() {
    super.initState();
    final ex = widget.existingLink;
    final mask = ex.weekdayMask ?? 31;
    _weekdays
      ..clear()
      ..addAll([
        for (var i = 0; i < 7; i++)
          if ((mask & (1 << i)) != 0) i,
      ]);
    _location.text = ex.location ?? '';
    _locationGeo = ex.locationGeo;
    _dayStart = parseClockTime(ex.dayStart) ?? _dayStart;
    _dayEnd = parseClockTime(ex.dayEnd) ?? _dayEnd;
  }

  @override
  void dispose() {
    _location.dispose();
    super.dispose();
  }

  int get _weekdayMask => _weekdays.fold(0, (m, b) => m | (1 << b));

  void _refresh() {
    ref.invalidate(feedsProvider);
    ref.invalidate(feedLinksProvider(_feed.id));
    ref.invalidate(calendarEventsProvider);
    ref.invalidate(pendingDecisionsProvider);
    ref.invalidate(unownedTasksProvider);
    ref.invalidate(allTasksProvider);
  }

  Future<void> _setMode(String mode) async {
    if (_feed.mode == mode) return;
    setState(() => _busy = true);
    try {
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .updateFeed(familyId, _feed.id, mode: mode);
      // The server clears routing when a feed stops being a standard one.
      setState(
        () => _feed = _feed.copyWith(
          mode: mode,
          routed: mode == 'standard' && _feed.routed,
        ),
      );
      _refresh();
    } catch (e) {
      setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Rename the feed's display name (e.g. a busy feed's user-chosen block
  /// label). Renaming belongs to the FEED, so it's shared by every member
  /// linked to it, and relabels already-generated events immediately.
  Future<void> _renameFeed() async {
    final controller = TextEditingController(text: _feed.displayName);
    final name = await showDialog<String>(
      context: context,
      builder: (dialogContext) => AlertDialog(
        title: const Text('Rename feed'),
        content: TextField(
          controller: controller,
          autofocus: true,
          decoration: const InputDecoration(labelText: 'Name'),
          onSubmitted: (v) => Navigator.of(dialogContext).pop(v.trim()),
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(),
            child: const Text('Cancel'),
          ),
          PillButton(
            label: 'Save',
            variant: PillVariant.indigo,
            onPressed: () =>
                Navigator.of(dialogContext).pop(controller.text.trim()),
          ),
        ],
      ),
    );
    controller.dispose();
    if (name == null || name.isEmpty || name == _feed.displayName) return;

    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .updateFeed(familyId, _feed.id, sourceCalendarName: name);
      setState(() => _feed = _feed.copyWith(sourceCalendarName: name));
      _refresh();
    } catch (e) {
      setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Turn the feed into a shared family calendar (or back). Routing belongs to
  /// the FEED, so this is the same switch every member linked to the calendar
  /// sees — the copy says so, because flipping it here changes their setup too.
  Future<void> _setRouted(bool routed) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .updateFeed(familyId, _feed.id, routed: routed);
      setState(() => _feed = _feed.copyWith(routed: routed));
      _refresh();
    } catch (e) {
      setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  /// Which of two zones the calendar's days run in. Null when dismissed.
  Future<String?> _pickTimezone({
    required String stored,
    required String phone,
  }) => showDialog<String>(
    context: context,
    // `dialogContext`: see [_unlink] for why this screen's context won't do.
    builder: (dialogContext) => SimpleDialog(
      title: const Text('Which time zone is this calendar in?'),
      children: [
        for (final (zone, note) in [
          (stored, 'Used for this calendar so far'),
          (phone, 'This phone, right now'),
        ])
          SimpleDialogOption(
            onPressed: () => Navigator.of(dialogContext).pop(zone),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(zone),
                Text(note, style: AppText.subtitle),
              ],
            ),
          ),
      ],
    ),
  );

  /// Leave a busy feed's full-day blocks out (or put them back). Like routing,
  /// this belongs to the FEED, so it applies to everyone linked to it.
  Future<void> _setIgnoreFullDays(bool ignore) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final familyId = await ref.read(familyProvider.future);
      // Only turning it on needs to know whose midnight. The phone's zone is
      // the best first answer, where the platform can give it, but it mustn't
      // silently replace one the feed already has (the phone may be travelling).
      var timezone = ignore
          ? await ref.read(pushServiceProvider).timezone()
          : null;
      final stored = _feed.timezone;
      if (timezone != null && stored != null && timezone != stored) {
        if (!mounted) return;
        timezone = await _pickTimezone(stored: stored, phone: timezone);
        if (timezone == null) return; // dismissed: leave the switch off
      }
      final updated = await ref
          .read(apiClientProvider)
          .setFeedIgnoreFullDays(
            familyId,
            _feed.id,
            ignore,
            timezone: timezone,
          );
      _refresh();
      if (!mounted) return;
      setState(
        () => _feed = _feed.copyWith(
          ignoreFullDays: ignore,
          timezone: updated['timezone'] as String?,
        ),
      );
    } on DioException catch (e) {
      if (!mounted) return;
      final data = e.response?.data;
      setState(
        () => _error = data is Map && data['error'] == 'timezone_required'
            ? 'None of your calendars say which time zone they\'re in, so '
                  'there\'s no way to tell a full day. Turn this on from the '
                  'iPhone app, which can use the phone\'s time zone.'
            : '$e',
      );
    } catch (e) {
      if (mounted) setState(() => _error = '$e');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _save() async {
    setState(() {
      _busy = true;
      _saving = true;
      _error = null;
    });
    try {
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .updateMemberLink(
            familyId,
            _feed.id,
            widget.existingLink.id,
            weekdayMask: _isException ? _weekdayMask : null,
            dayStart: _isException ? formatClockTime(_dayStart) : null,
            dayEnd: _isException ? formatClockTime(_dayEnd) : null,
            location: _location.text.trim().isEmpty
                ? null
                : _location.text.trim(),
            // Only keep the geocode when the text still matches the picked place;
            // an empty field clears both. `null` is a real value here (clear).
            locationGeo: _location.text.trim().isEmpty ? null : _locationGeo,
          );
      _refresh();
      if (mounted) Navigator.of(context).pop(true);
    } catch (e) {
      setState(() => _error = '$e');
    } finally {
      if (mounted) {
        setState(() {
          _busy = false;
          _saving = false;
        });
      }
    }
  }

  Future<void> _unlink() async {
    final ok = await showDialog<bool>(
      context: context,
      // `dialogContext`, not this screen's `context`: the dialog is raised on
      // MaterialApp's outer Navigator (showDialog's default), while `context`
      // resolves to the inner content Navigator this screen was pushed onto
      // (see `_AuthedRoot` in main.dart). Popping through it would pop *this
      // screen* — back to the member detail — while the dialog stayed stuck on
      // top and the awaited future never completed, so the unlink never ran.
      builder: (dialogContext) => AlertDialog(
        title: const Text('Unlink feed?'),
        content: Text(
          'Stop synthesizing ${widget.member.relationName}\'s events '
          'from this feed? Its events, rules, and generated tasks are removed. '
          "If no one else is linked to it, the feed itself is deleted.",
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Cancel'),
          ),
          PillButton(
            label: 'Unlink',
            variant: PillVariant.white,
            onPressed: () => Navigator.of(dialogContext).pop(true),
          ),
        ],
      ),
    );
    if (ok != true) return;
    try {
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .deleteMemberLink(familyId, _feed.id, widget.existingLink.id);
      _refresh();
      if (mounted) Navigator.of(context).pop(true);
    } catch (e) {
      if (mounted) {
        ScaffoldMessenger.of(context).showSnackBar(
          SnackBar(
            content: Text('Unlink failed: $e'),
            margin: snackBarMarginAboveNav(context),
          ),
        );
      }
    }
  }

  /// The header's back button with unsaved edits asks first, so leaving
  /// can't silently drop them. Only `maybePop` reaches this: on iOS the swipe
  /// back is just disabled while dirty, and Android's system back goes to the
  /// outer Navigator, which has no `NavigatorPopHandler` for the inner one this
  /// screen is on — nor do the nav pill's tabs, which `popUntil`. The
  /// `Navigator.pop` below (and [_save]/[_unlink]'s) bypasses [PopScope].
  Future<void> _confirmDiscard() async {
    final discard = await showDialog<bool>(
      context: context,
      // `dialogContext`: see [_unlink] for why this screen's context won't do.
      builder: (dialogContext) => AlertDialog(
        title: const Text('Discard changes?'),
        content: Text(
          "Your $_saveSubject edits haven't been saved. "
          'Leave without saving them?',
        ),
        actions: [
          TextButton(
            onPressed: () => Navigator.of(dialogContext).pop(false),
            child: const Text('Keep editing'),
          ),
          PillButton(
            label: 'Discard',
            variant: PillVariant.white,
            onPressed: () => Navigator.of(dialogContext).pop(true),
          ),
        ],
      ),
    );
    if (discard == true && mounted) Navigator.of(context).pop();
  }

  @override
  Widget build(BuildContext context) {
    final dirty = _dirty;
    // Hidden while the keyboard is up: the body has already shrunk to above
    // the nav pill then, so the bar would float mid-screen over the very
    // field being typed in. It's back as soon as the keyboard closes.
    final showSaveBar =
        _hasSaveableFields && MediaQuery.viewInsetsOf(context).bottom == 0;
    return PopScope(
      canPop: !dirty,
      onPopInvokedWithResult: (didPop, _) {
        // A save in flight pops the screen itself when it lands.
        if (!didPop && !_saving) _confirmDiscard();
      },
      child: Scaffold(
        body: SafeArea(
          child: Stack(
            children: [
              Column(
                children: [
                  const Padding(
                    padding: EdgeInsets.fromLTRB(22, 12, 22, 18),
                    child: SubPageHeader(title: 'Feed setup'),
                  ),
                  Expanded(child: _buildForm(showSaveBar)),
                ],
              ),
              if (showSaveBar)
                Positioned(
                  left: 22,
                  right: 22,
                  // Just above the floating nav pill (it's outside this
                  // Scaffold, so the SafeArea above already covers its inset).
                  bottom: kBottomNavClearance + 10,
                  child: _SaveBar(
                    subject: _saveSubject,
                    dirty: dirty,
                    saving: _saving,
                    onSave: _busy ? null : _save,
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _buildForm(bool showSaveBar) {
    return ListView(
      // Clear the nav pill, plus the pinned save bar when shown.
      padding: EdgeInsets.fromLTRB(22, 0, 22, showSaveBar ? 220 : 150),
      children: [
        const SectionEyebrow('Feed source'),
        const SizedBox(height: 12),
        AppCard(
          child: SettingRow(
            icon: _feed.kind == 'ics'
                ? Icons.rss_feed_rounded
                : Icons.calendar_month_rounded,
            iconColor: AppColors.feedBlue,
            title: _feed.displayName,
            subtitle: _feed.sourceLabel,
            trailing: const Icon(
              Icons.edit_rounded,
              size: 18,
              color: AppColors.textMuted,
            ),
            onTap: _busy ? null : _renameFeed,
          ),
        ),
        const SizedBox(height: 24),
        const SectionEyebrow('Feed type'),
        const SizedBox(height: 8),
        if (_feed.isBusy) ...[
          // Busy feeds can't change mode (the server refuses:
          // interval-keyed data is incompatible with the other
          // pipelines) — recreate the feed instead.
          Text(
            'Busy-only: opaque availability blocks read via Google '
            'free/busy — event details never leave the source '
            'calendar. The type is fixed; to change it, remove this '
            'feed and set up a new one.',
            style: AppText.subtitle,
          ),
          const SizedBox(height: 24),
          const SectionEyebrow('Full days', color: AppColors.amber),
          const SizedBox(height: 12),
          AppCard(
            child: SwitchRow(
              icon: Icons.event_busy_rounded,
              iconColor: AppColors.amber,
              title: 'Ignore full-day blocks',
              subtitle:
                  'Leaves out all-day events and anything else that runs '
                  'midnight to midnight'
                  '${_feed.ignoreFullDays && _feed.timezone != null ? ' (${_feed.timezone})' : ''}. '
                  'Applies to everyone linked to this calendar.',
              value: _feed.ignoreFullDays,
              onChanged: _busy ? null : _setIgnoreFullDays,
            ),
          ),
          const SizedBox(height: 24),
          const SectionEyebrow(
            'Where this time is spent',
            color: AppColors.purple,
          ),
          const SizedBox(height: 8),
          Text(
            'Optional, and yours to state — nothing about place ever '
            'comes out of the source calendar. Pick a place and these '
            'blocks show it, and a drop-off or pickup that follows one '
            'gets its travel time measured from here.',
            style: AppText.subtitle,
          ),
          const SizedBox(height: 12),
          AppCard(
            child: LocationPickerField(
              controller: _location,
              geo: _locationGeo,
              geocoder: ref.watch(geocoderProvider),
              onChanged: (_, geo) => setState(() => _locationGeo = geo),
              label: 'Location',
              hint: 'e.g. the office',
            ),
          ),
        ] else ...[
          Text(
            'Exception-only feeds are empty on normal days and carry only '
            'deviations; normal days come from the baseline below.',
            style: AppText.subtitle,
          ),
          const SizedBox(height: 12),
          _Segmented(
            options: const [
              ('standard', 'Standard'),
              ('exception', 'Exception-only'),
            ],
            value: _feed.mode,
            activeColor: _isException ? AppColors.amber : AppColors.indigo,
            onChanged: _busy ? null : _setMode,
          ),
        ],
        if (_isException) ...[
          const SizedBox(height: 24),
          const SectionEyebrow(
            'Baseline — the normal school day',
            color: AppColors.amber,
          ),
          const SizedBox(height: 12),
          AppCard(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: [
                    for (var i = 0; i < 7; i++)
                      _DayChip(
                        label: _weekdayLabels[i],
                        selected: _weekdays.contains(i),
                        onTap: () => setState(
                          () => _weekdays.contains(i)
                              ? _weekdays.remove(i)
                              : _weekdays.add(i),
                        ),
                      ),
                  ],
                ),
                const SizedBox(height: 16),
                Row(
                  children: [
                    Expanded(
                      child: ClockTimePickerField(
                        label: 'Day starts',
                        value: _dayStart,
                        onChanged: (t) => setState(() => _dayStart = t),
                      ),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: ClockTimePickerField(
                        label: 'Day ends',
                        value: _dayEnd,
                        onChanged: (t) => setState(() => _dayEnd = t),
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),
                LocationPickerField(
                  controller: _location,
                  geo: _locationGeo,
                  geocoder: ref.watch(geocoderProvider),
                  onChanged: (_, geo) => setState(() => _locationGeo = geo),
                ),
              ],
            ),
          ),
          const SizedBox(height: 16),
          _BaselineChanges(feed: _feed, link: widget.existingLink),
          AbsenceNoticeSettingsCard(
            feed: _feed,
            link: widget.existingLink,
            member: widget.member,
          ),
          const SizedBox(height: 24),
          _OverridePipeline(
            feed: _feed,
            link: widget.existingLink,
            member: widget.member,
          ),
        ] else if (!_feed.isBusy) ...[
          const SizedBox(height: 24),
          const SectionEyebrow(
            'Shared family calendar',
            color: AppColors.green,
          ),
          const SizedBox(height: 12),
          AppCard(
            child: SwitchRow(
              icon: Icons.call_split_rounded,
              iconColor: AppColors.green,
              title: 'Route events per person',
              subtitle:
                  'One calendar for the whole family — each person keeps '
                  'only the events that are theirs. It’s a setting on the '
                  'calendar itself, so it applies to everyone linked to it.',
              value: _feed.isRouted,
              onChanged: _busy ? null : _setRouted,
            ),
          ),
          if (_feed.isRouted) ...[
            const SizedBox(height: 24),
            _OverridePipeline(
              feed: _feed,
              link: widget.existingLink,
              member: widget.member,
            ),
          ] else ...[
            const SizedBox(height: 16),
            Text(
              'Off, this feed passes every event through to '
              '${widget.member.relationName} as-is. What tasks they generate '
              'is set in Task rules (Family logistics).',
              style: AppText.subtitle,
            ),
          ],
        ],
        if (_error != null) ...[
          const SizedBox(height: 16),
          Text(
            _error!,
            style: font(kBodyFont, 13, 500, color: AppColors.coral),
          ),
        ],
        const SizedBox(height: 28),
        _RemoveButton(label: 'Unlink feed', onTap: _unlink),
      ],
    );
  }
}

/// The "Save linked feed" bar, pinned above the floating nav pill so it stays
/// in reach however long the rule list below the baseline grows. It says
/// whether anything is waiting to be saved, since the rest of the screen
/// saves as you go and only the baseline/location fields don't.
class _SaveBar extends StatelessWidget {
  const _SaveBar({
    required this.subject,
    required this.dirty,
    required this.saving,
    required this.onSave,
  });

  /// What Save covers: "baseline" or "location".
  final String subject;
  final bool dirty;
  final bool saving;

  /// Null while another request on the screen is running.
  final VoidCallback? onSave;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.fromLTRB(16, 10, 10, 10),
      decoration: BoxDecoration(
        color: AppColors.card,
        borderRadius: BorderRadius.circular(999),
        border: Border.all(
          color: dirty
              ? AppColors.amber.withValues(alpha: 0.6)
              : AppColors.border,
        ),
        boxShadow: const [
          BoxShadow(
            color: Color(0x66000000),
            blurRadius: 18,
            offset: Offset(0, 6),
          ),
        ],
      ),
      child: Row(
        children: [
          Icon(
            dirty ? Icons.circle : Icons.check_circle_rounded,
            size: dirty ? 9 : 16,
            color: dirty ? AppColors.amber : AppColors.textMuted,
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              dirty
                  ? 'Unsaved $subject changes'
                  : '${subject[0].toUpperCase()}${subject.substring(1)} saved',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: font(
                kBodyFont,
                13,
                600,
                color: dirty ? AppColors.textPrimary : AppColors.textMuted,
              ),
            ),
          ),
          const SizedBox(width: 8),
          SizedBox(
            width: 108,
            child: _PrimaryButton(
              label: 'Save',
              busy: saving,
              height: 40,
              onPressed: dirty && !saving ? onSave : null,
            ),
          ),
        ],
      ),
    );
  }
}

/// Upcoming changes to the baseline hours ("from Oct 1, 8:30–5:00"), so a
/// known shift can be planned across rather than edited in on the day. Each
/// change holds until the next. Once one starts, the server folds its hours
/// into the baseline above and drops it from this list. Changes save straight
/// away, like rules — not with "Save linked feed".
class _BaselineChanges extends ConsumerWidget {
  const _BaselineChanges({required this.feed, required this.link});
  final FeedItem feed;
  final FeedLink link;

  ({String feedId, String linkId}) get _key =>
      (feedId: feed.id, linkId: link.id);

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final changes =
        ref.watch(baselineChangesProvider(_key)).valueOrNull ??
        const <BaselineChange>[];
    final now = DateTime.now();

    String hours(BaselineChange c) {
      final start = parseClockTime(c.dayStart);
      final end = parseClockTime(c.dayEnd);
      if (start == null || end == null) return '${c.dayStart} – ${c.dayEnd}';
      return '${formatClockTimeForDisplay(context, start)} – '
          '${formatClockTimeForDisplay(context, end)}';
    }

    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text('UPCOMING CHANGES', style: AppText.eyebrow()),
        const SizedBox(height: 6),
        Text(
          'New hours from a date on — e.g. after-care starting. When a change '
          'starts, its hours become the baseline above.',
          style: AppText.subtitle,
        ),
        const SizedBox(height: 10),
        for (final c in changes) ...[
          AppCard(
            child: SettingRow(
              icon: Icons.event_repeat_rounded,
              iconColor: AppColors.amber,
              title: 'From ${dayHeading(c.date, now)}',
              subtitle: hours(c),
              trailing: const Icon(
                Icons.edit_rounded,
                size: 18,
                color: AppColors.textMuted,
              ),
              onTap: () => showBaselineChangeSheet(
                context,
                feed: feed,
                link: link,
                existing: c,
              ),
            ),
          ),
          const SizedBox(height: 10),
        ],
        Center(
          child: TextButton.icon(
            onPressed: () =>
                showBaselineChangeSheet(context, feed: feed, link: link),
            icon: const Icon(
              Icons.add_rounded,
              size: 18,
              color: AppColors.amber,
            ),
            label: Text(
              'Schedule a change',
              style: font(kBodyFont, 13, 700, color: AppColors.amber),
            ),
          ),
        ),
      ],
    );
  }
}

/// Add or edit one scheduled baseline change: a start date and the new hours.
Future<void> showBaselineChangeSheet(
  BuildContext context, {
  required FeedItem feed,
  required FeedLink link,
  BaselineChange? existing,
}) {
  return showModalBottomSheet<void>(
    context: context,
    useSafeArea: true,
    useRootNavigator: true,
    showDragHandle: true,
    isScrollControlled: true,
    builder: (_) =>
        _BaselineChangeSheet(feed: feed, link: link, existing: existing),
  );
}

class _BaselineChangeSheet extends ConsumerStatefulWidget {
  const _BaselineChangeSheet({
    required this.feed,
    required this.link,
    this.existing,
  });
  final FeedItem feed;
  final FeedLink link;
  final BaselineChange? existing;

  @override
  ConsumerState<_BaselineChangeSheet> createState() =>
      _BaselineChangeSheetState();
}

class _BaselineChangeSheetState extends ConsumerState<_BaselineChangeSheet> {
  late DateTime _from;
  late TimeOfDay _dayStart;
  late TimeOfDay _dayEnd;
  bool _busy = false;
  String? _error;

  bool get _editing => widget.existing != null;

  @override
  void initState() {
    super.initState();
    final ex = widget.existing;
    final now = DateTime.now();
    // A new change defaults to the first of next month — the usual shape of a
    // school schedule change — on the link's current hours.
    _from = ex?.date ?? DateTime(now.year, now.month + 1, 1);
    _dayStart =
        parseClockTime(ex?.dayStart ?? widget.link.dayStart) ??
        const TimeOfDay(hour: 8, minute: 30);
    _dayEnd =
        parseClockTime(ex?.dayEnd ?? widget.link.dayEnd) ??
        const TimeOfDay(hour: 14, minute: 45);
  }

  void _invalidate() {
    ref.invalidate(
      baselineChangesProvider((feedId: widget.feed.id, linkId: widget.link.id)),
    );
    ref.invalidate(feedLinksProvider(widget.feed.id));
    ref.invalidate(calendarEventsProvider);
    ref.invalidate(unownedTasksProvider);
    ref.invalidate(allTasksProvider);
  }

  Future<void> _pickDate() async {
    final now = DateTime.now();
    final today = DateTime(now.year, now.month, now.day);
    final picked = await showDatePicker(
      context: context,
      initialDate: _from,
      // A change is for planning ahead; past dates would fold straight away.
      firstDate: _from.isBefore(today) ? _from : today,
      lastDate: DateTime(now.year + 2),
    );
    if (picked != null) setState(() => _from = picked);
  }

  String _describe(Object e) {
    if (e is DioException) {
      final body = e.response?.data;
      final code = body is Map ? body['error'] : null;
      if (code == 'date_taken') {
        return 'There’s already a change on that date — edit that one instead.';
      }
      return 'Failed: ${e.response?.statusCode ?? e.message}';
    }
    return 'Failed: $e';
  }

  Future<void> _save() async {
    if (formatClockTime(_dayEnd).compareTo(formatClockTime(_dayStart)) <= 0) {
      setState(() => _error = 'The day has to end after it starts.');
      return;
    }
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final familyId = await ref.read(familyProvider.future);
      final api = ref.read(apiClientProvider);
      if (_editing) {
        await api.updateBaselineChange(
          familyId,
          widget.feed.id,
          widget.link.id,
          widget.existing!.id,
          effectiveFrom: formatLocalDate(_from),
          dayStart: formatClockTime(_dayStart),
          dayEnd: formatClockTime(_dayEnd),
        );
      } else {
        await api.createBaselineChange(
          familyId,
          widget.feed.id,
          widget.link.id,
          effectiveFrom: formatLocalDate(_from),
          dayStart: formatClockTime(_dayStart),
          dayEnd: formatClockTime(_dayEnd),
        );
      }
      _invalidate();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      setState(() {
        _busy = false;
        _error = _describe(e);
      });
    }
  }

  Future<void> _delete() async {
    setState(() => _busy = true);
    try {
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .deleteBaselineChange(
            familyId,
            widget.feed.id,
            widget.link.id,
            widget.existing!.id,
          );
      _invalidate();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      setState(() {
        _busy = false;
        _error = _describe(e);
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: SingleChildScrollView(
        padding: EdgeInsets.fromLTRB(
          22,
          4,
          22,
          28 + MediaQuery.of(context).viewInsets.bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Expanded(
                  child: Text(
                    _editing ? 'Edit scheduled change' : 'Schedule a change',
                    style: AppText.subPageTitle,
                  ),
                ),
                if (_editing)
                  IconButton(
                    tooltip: 'Delete change',
                    onPressed: _busy ? null : _delete,
                    icon: const Icon(
                      Icons.delete_outline_rounded,
                      color: AppColors.coral,
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              'From this date on, normal days use these hours until the next '
              'change. Rules that modify a day still override them.',
              style: AppText.subtitle,
            ),
            const SizedBox(height: 16),
            AppCard(
              child: SettingRow(
                icon: Icons.calendar_today_rounded,
                iconColor: AppColors.amber,
                title: 'Starts on',
                subtitle: dayHeading(_from, DateTime.now()),
                trailing: const Icon(
                  Icons.edit_rounded,
                  size: 18,
                  color: AppColors.textMuted,
                ),
                onTap: _busy ? null : _pickDate,
              ),
            ),
            const SizedBox(height: 16),
            Row(
              children: [
                Expanded(
                  child: ClockTimePickerField(
                    label: 'Day starts',
                    value: _dayStart,
                    onChanged: (t) => setState(() => _dayStart = t),
                  ),
                ),
                const SizedBox(width: 12),
                Expanded(
                  child: ClockTimePickerField(
                    label: 'Day ends',
                    value: _dayEnd,
                    onChanged: (t) => setState(() => _dayEnd = t),
                  ),
                ),
              ],
            ),
            if (_error != null) ...[
              const SizedBox(height: 12),
              Text(
                _error!,
                style: font(kBodyFont, 13, 500, color: AppColors.coral),
              ),
            ],
            const SizedBox(height: 20),
            SizedBox(
              width: double.infinity,
              child: PillButton(
                label: 'Save change',
                variant: PillVariant.indigo,
                onPressed: _busy ? null : _save,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

/// The link's rule pipeline (schedule only; first match wins): incoming event →
/// rules in order → the unmatched terminal (a pending decision). On an
/// exception feed the rules override the baseline day; on a routed shared
/// family calendar they pick out the events that are this member's. Rules edit
/// via the 6m bottom sheet.
class _OverridePipeline extends ConsumerWidget {
  const _OverridePipeline({
    required this.feed,
    required this.link,
    required this.member,
  });
  final FeedItem feed;
  final FeedLink link;
  final Member member;

  ({String feedId, String linkId}) get _key =>
      (feedId: feed.id, linkId: link.id);

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final rules =
        ref.watch(linkRulesProvider(_key)).valueOrNull ??
        const <OverrideRule>[];

    Future<void> reorder(int oldIndex, int newIndex) async {
      final ids = rules.map((r) => r.id).toList();
      final moved = ids.removeAt(oldIndex);
      ids.insert(newIndex, moved);
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .reorderLinkRules(familyId, feed.id, link.id, ids);
      ref.invalidate(linkRulesProvider(_key));
      ref.invalidate(calendarEventsProvider);
      ref.invalidate(pendingDecisionsProvider);
    }

    final routed = feed.isRouted;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        SectionEyebrow(
          routed ? 'Routing rules' : 'Override pipeline',
          color: AppColors.purple,
        ),
        const SizedBox(height: 8),
        Text(
          routed
              ? 'Which of this calendar’s events are ${member.relationName}’s. '
                    'Drag to reorder · first match wins.'
              : 'How feed exceptions change the baseline. Drag to reorder · first match wins.',
          style: AppText.subtitle,
        ),
        const SizedBox(height: 12),
        AppCard(
          child: SettingRow(
            icon: Icons.input_rounded,
            iconColor: AppColors.feedBlue,
            title: 'Incoming event',
            subtitle: feed.displayName,
          ),
        ),
        const SizedBox(height: 10),
        if (rules.isNotEmpty)
          ReorderableListView(
            shrinkWrap: true,
            physics: const NeverScrollableScrollPhysics(),
            buildDefaultDragHandles: false,
            onReorderItem: reorder,
            children: [
              for (var i = 0; i < rules.length; i++)
                Padding(
                  key: ValueKey(rules[i].id),
                  padding: const EdgeInsets.only(bottom: 10),
                  child: _RuleCard(
                    index: i,
                    rule: rules[i],
                    onTap: () => showOverrideRuleSheet(
                      context,
                      ref,
                      feed: feed,
                      link: link,
                      memberLabel: member.relationName,
                      existing: rules[i],
                    ),
                  ),
                ),
            ],
          ),
        Center(
          child: TextButton.icon(
            onPressed: () => showOverrideRuleSheet(
              context,
              ref,
              feed: feed,
              link: link,
              memberLabel: member.relationName,
            ),
            icon: const Icon(
              Icons.add_rounded,
              size: 18,
              color: AppColors.purple,
            ),
            label: Text(
              'Add rule',
              style: font(kBodyFont, 13, 700, color: AppColors.purple),
            ),
          ),
        ),
        const SizedBox(height: 4),
        Container(
          padding: const EdgeInsets.all(14),
          decoration: BoxDecoration(
            color: AppColors.tint(AppColors.amber, 0.07),
            borderRadius: BorderRadius.circular(14),
            border: Border.all(color: AppColors.amber.withValues(alpha: 0.35)),
          ),
          child: Row(
            children: [
              const Icon(
                Icons.help_outline_rounded,
                color: AppColors.amber,
                size: 18,
              ),
              const SizedBox(width: 10),
              Expanded(
                child: Text(
                  routed
                      ? 'Everything else — no rule here matched: the event stays off '
                            '${member.relationName}’s calendar. If nobody’s rules match '
                            'it, it becomes a decision: whose is this?'
                      : 'Everything else — unmatched: not on the baseline and no rule '
                            'matched → pending decision. The system won’t guess.',
                  style: font(kBodyFont, 12, 500, color: AppColors.amber),
                ),
              ),
            ],
          ),
        ),
      ],
    );
  }
}

class _RuleCard extends StatelessWidget {
  const _RuleCard({
    required this.index,
    required this.rule,
    required this.onTap,
  });
  final int index;
  final OverrideRule rule;
  final VoidCallback onTap;

  Color get _outcomeColor => switch (rule.outcome) {
    'cancel_day' => AppColors.coral,
    'modify_day' => AppColors.amber,
    'add_event' => AppColors.green,
    'keep' => AppColors.green,
    _ => AppColors.textMuted,
  };

  @override
  Widget build(BuildContext context) {
    return AppCard(
      padding: EdgeInsets.zero,
      child: InkWell(
        onTap: onTap,
        borderRadius: BorderRadius.circular(18),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(10, 12, 14, 12),
          child: Row(
            children: [
              ReorderableDragStartListener(
                index: index,
                child: const Padding(
                  padding: EdgeInsets.all(6),
                  child: Icon(
                    Icons.drag_indicator_rounded,
                    color: AppColors.textMuted,
                    size: 20,
                  ),
                ),
              ),
              const SizedBox(width: 4),
              Expanded(
                child: Text(
                  rule.matcher,
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: AppText.sectionItemTitle,
                ),
              ),
              const SizedBox(width: 8),
              TintBadge(rule.outcomeLabel, color: _outcomeColor),
            ],
          ),
        ),
      ),
    );
  }
}

/// Rule editor bottom sheet (6m): match + Then (cancel/modify/ignore) on an
/// exception feed. On a routed shared family calendar there is only one Then —
/// keep the event here — so the sheet states it instead of offering a choice.
/// [prefillMatchValue] seeds a new rule's match value (e.g. from an unmatched
/// event's title) — ignored when editing an [existing] rule.
Future<void> showOverrideRuleSheet(
  BuildContext context,
  WidgetRef ref, {
  required FeedItem feed,
  required FeedLink link,
  OverrideRule? existing,
  String? prefillMatchValue,
  String? memberLabel,
}) {
  return showModalBottomSheet<void>(
    context: context,
    useSafeArea: true,
    useRootNavigator: true,
    showDragHandle: true,
    isScrollControlled: true,
    builder: (_) => _OverrideRuleSheet(
      feed: feed,
      link: link,
      existing: existing,
      prefillMatchValue: prefillMatchValue,
      memberLabel: memberLabel,
    ),
  );
}

class _OverrideRuleSheet extends ConsumerStatefulWidget {
  const _OverrideRuleSheet({
    required this.feed,
    required this.link,
    this.existing,
    this.prefillMatchValue,
    this.memberLabel,
  });
  final FeedItem feed;
  final FeedLink link;
  final OverrideRule? existing;
  final String? prefillMatchValue;

  /// Whose calendar this link feeds — names the one outcome a routing rule has.
  final String? memberLabel;

  @override
  ConsumerState<_OverrideRuleSheet> createState() => _OverrideRuleSheetState();
}

class _OverrideRuleSheetState extends ConsumerState<_OverrideRuleSheet> {
  late String _matchOp; // contains | regex
  late String _outcome; // cancel_day | modify_day | add_event | ignore
  final _value = TextEditingController();
  TimeOfDay? _newStart;
  TimeOfDay? _newEnd;
  bool _busy = false;
  String? _error;

  bool get _editing => widget.existing != null;
  bool get _routing => widget.feed.isRouted;

  @override
  void initState() {
    super.initState();
    final ex = widget.existing;
    _matchOp = ex?.matchOp == 'regex' ? 'regex' : 'contains';
    _outcome = ex?.outcome ?? (_routing ? 'keep' : 'cancel_day');
    _value.text = ex?.matchValue ?? widget.prefillMatchValue ?? '';
    _newStart = parseClockTime(ex?.params?['dayStart'] as String?);
    _newEnd = parseClockTime(ex?.params?['dayEnd'] as String?);
  }

  @override
  void dispose() {
    _value.dispose();
    super.dispose();
  }

  Map<String, dynamic>? get _params {
    if (_outcome != 'modify_day') return null;
    return {
      if (_newStart != null) 'dayStart': formatClockTime(_newStart!),
      if (_newEnd != null) 'dayEnd': formatClockTime(_newEnd!),
    };
  }

  void _invalidate() {
    ref.invalidate(
      linkRulesProvider((feedId: widget.feed.id, linkId: widget.link.id)),
    );
    ref.invalidate(calendarEventsProvider);
    ref.invalidate(pendingDecisionsProvider);
    ref.invalidate(unownedTasksProvider);
    ref.invalidate(allTasksProvider);
  }

  Future<void> _save() async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final familyId = await ref.read(familyProvider.future);
      final api = ref.read(apiClientProvider);
      final matchValue = _value.text.trim().isEmpty ? null : _value.text.trim();
      if (_editing) {
        await api.updateLinkRule(
          familyId,
          widget.feed.id,
          widget.link.id,
          widget.existing!.id,
          matchField: 'summary',
          matchOp: _matchOp,
          outcome: _outcome,
          matchValue: matchValue,
          params: _params,
        );
      } else {
        await api.createLinkRule(
          familyId,
          widget.feed.id,
          widget.link.id,
          matchField: 'summary',
          matchOp: _matchOp,
          outcome: _outcome,
          matchValue: matchValue,
          params: _params,
        );
      }
      _invalidate();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      setState(() {
        _busy = false;
        _error = '$e';
      });
    }
  }

  Future<void> _delete() async {
    setState(() => _busy = true);
    try {
      final familyId = await ref.read(familyProvider.future);
      await ref
          .read(apiClientProvider)
          .deleteLinkRule(
            familyId,
            widget.feed.id,
            widget.link.id,
            widget.existing!.id,
          );
      _invalidate();
      if (mounted) Navigator.of(context).pop();
    } catch (e) {
      setState(() {
        _busy = false;
        _error = '$e';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    return SafeArea(
      child: SingleChildScrollView(
        padding: EdgeInsets.fromLTRB(
          22,
          4,
          22,
          28 + MediaQuery.of(context).viewInsets.bottom,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Row(
              children: [
                Text(
                  _routing
                      ? (_editing ? 'Edit routing rule' : 'New routing rule')
                      : (_editing ? 'Edit override rule' : 'New override rule'),
                  style: AppText.subPageTitle,
                ),
                const Spacer(),
                if (_editing)
                  IconButton(
                    onPressed: _busy ? null : _delete,
                    icon: const Icon(
                      Icons.delete_outline_rounded,
                      color: AppColors.coral,
                    ),
                  ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              '${widget.feed.displayName} · '
              '${_routing ? 'shared family calendar' : 'exception feed'}',
              style: AppText.subtitle,
            ),
            const SizedBox(height: 16),
            Text('MATCH', style: AppText.eyebrow()),
            const SizedBox(height: 8),
            _Segmented(
              options: const [('contains', 'Contains'), ('regex', 'Regex')],
              value: _matchOp,
              activeColor: AppColors.indigo,
              onChanged: (v) => setState(() => _matchOp = v),
            ),
            const SizedBox(height: 12),
            TextField(
              controller: _value,
              decoration: InputDecoration(
                labelText: 'Title ${_matchOp == 'regex' ? 'pattern' : 'value'}',
                hintText: _matchOp == 'regex'
                    ? '/no school|closed/i'
                    : 'No School',
              ),
            ),
            const SizedBox(height: 20),
            Text('THEN', style: AppText.eyebrow()),
            const SizedBox(height: 8),
            if (_routing) ...[
              // One outcome only — a routing rule's whole job is "this one's
              // theirs" — so this states it rather than pretending to choose.
              Row(
                children: [
                  const Icon(
                    Icons.call_split_rounded,
                    color: AppColors.green,
                    size: 18,
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      widget.memberLabel == null
                          ? 'Keep it on this calendar'
                          : 'Keep it on ${widget.memberLabel}’s calendar',
                      style: font(kBodyFont, 13, 700, color: AppColors.green),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 10),
              Text(
                'Everyone else on this shared calendar decides for themselves; an '
                'event nobody keeps becomes a “whose is this?” decision.',
                style: AppText.subtitle,
              ),
            ] else
              _Segmented(
                options: const [
                  ('cancel_day', 'Cancel day'),
                  ('modify_day', 'Modify day'),
                  ('add_event', 'Add event'),
                  ('ignore', 'Ignore'),
                ],
                value: _outcome,
                activeColor: AppColors.purple,
                onChanged: (v) => setState(() => _outcome = v),
              ),
            // The per-outcome extras below are exception-feed only — a routing
            // rule's outcome is always `keep`, so none of them match.
            if (_outcome == 'cancel_day') ...[
              const SizedBox(height: 12),
              Text(
                'A matched day is dropped from the baseline entirely — nothing generates.',
                style: AppText.subtitle,
              ),
            ] else if (_outcome == 'add_event') ...[
              const SizedBox(height: 12),
              Text(
                'The event itself joins the calendar (e.g. a community dinner), with its own '
                'times — the baseline day is untouched. What it generates is up to this '
                'calendar’s task rules.',
                style: AppText.subtitle,
              ),
            ] else if (_outcome == 'modify_day') ...[
              const SizedBox(height: 12),
              Text(
                'Overrides the baseline’s hours for matched days.',
                style: AppText.subtitle,
              ),
              const SizedBox(height: 10),
              Row(
                children: [
                  Expanded(
                    child: ClockTimePickerField(
                      label: 'New day starts',
                      value: _newStart,
                      // Either end can be left alone: a late start on a normal
                      // finish is a `dayStart`-only override.
                      emptyLabel: 'Unchanged',
                      fallback:
                          parseClockTime(widget.link.dayStart) ??
                          const TimeOfDay(hour: 8, minute: 30),
                      onChanged: (t) => setState(() => _newStart = t),
                      onCleared: () => setState(() => _newStart = null),
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: ClockTimePickerField(
                      label: 'New day ends',
                      value: _newEnd,
                      emptyLabel: 'Unchanged',
                      fallback:
                          parseClockTime(widget.link.dayEnd) ??
                          const TimeOfDay(hour: 14, minute: 45),
                      onChanged: (t) => setState(() => _newEnd = t),
                      onCleared: () => setState(() => _newEnd = null),
                    ),
                  ),
                ],
              ),
            ],
            if (_error != null) ...[
              const SizedBox(height: 12),
              Text(
                _error!,
                style: font(kBodyFont, 13, 500, color: AppColors.coral),
              ),
            ],
            const SizedBox(height: 20),
            SizedBox(
              width: double.infinity,
              child: PillButton(
                label: 'Save rule',
                variant: PillVariant.indigo,
                onPressed: _busy ? null : _save,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Segmented extends StatelessWidget {
  const _Segmented({
    required this.options,
    required this.value,
    required this.activeColor,
    required this.onChanged,
  });
  final List<(String, String)> options;
  final String value;
  final Color activeColor;
  final ValueChanged<String>? onChanged;

  @override
  Widget build(BuildContext context) {
    return Container(
      padding: const EdgeInsets.all(4),
      decoration: BoxDecoration(
        color: AppColors.bg,
        borderRadius: BorderRadius.circular(13),
        border: Border.all(color: AppColors.border),
      ),
      child: Row(
        children: [
          for (final (v, label) in options)
            Expanded(
              child: GestureDetector(
                onTap: onChanged == null ? null : () => onChanged!(v),
                child: Container(
                  padding: const EdgeInsets.symmetric(vertical: 9),
                  alignment: Alignment.center,
                  decoration: BoxDecoration(
                    color: v == value ? activeColor : Colors.transparent,
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: font(
                      kBodyFont,
                      12,
                      700,
                      color: v == value
                          ? const Color(0xFF17162B)
                          : AppColors.textSecondary,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class _DayChip extends StatelessWidget {
  const _DayChip({
    required this.label,
    required this.selected,
    required this.onTap,
  });
  final String label;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return GestureDetector(
      onTap: onTap,
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 15, vertical: 9),
        decoration: BoxDecoration(
          color: selected ? AppColors.amber : AppColors.bg,
          borderRadius: BorderRadius.circular(999),
          border: Border.all(
            color: selected ? AppColors.amber : AppColors.border,
          ),
        ),
        child: Text(
          label,
          style: font(
            kBodyFont,
            13,
            600,
            color: selected ? const Color(0xFF2A1E05) : AppColors.textSecondary,
          ),
        ),
      ),
    );
  }
}

class _PrimaryButton extends StatelessWidget {
  const _PrimaryButton({
    required this.label,
    required this.busy,
    required this.onPressed,
    this.height = 50,
  });
  final String label;
  final bool busy;
  final VoidCallback? onPressed;
  final double height;

  @override
  Widget build(BuildContext context) {
    final enabled = onPressed != null || busy;
    return Material(
      color: enabled
          ? AppColors.indigo
          : AppColors.indigo.withValues(alpha: 0.28),
      borderRadius: BorderRadius.circular(999),
      child: InkWell(
        onTap: onPressed,
        borderRadius: BorderRadius.circular(999),
        child: Container(
          height: height,
          alignment: Alignment.center,
          child: busy
              ? const SizedBox(
                  height: 20,
                  width: 20,
                  child: CircularProgressIndicator(
                    strokeWidth: 2,
                    color: Color(0xFF17162B),
                  ),
                )
              : Text(
                  label,
                  style: font(
                    kBodyFont,
                    14.5,
                    700,
                    color: const Color(0xFF17162B),
                  ),
                ),
        ),
      ),
    );
  }
}

class _RemoveButton extends StatelessWidget {
  const _RemoveButton({required this.label, required this.onTap});
  final String label;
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
          height: 50,
          alignment: Alignment.center,
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(16),
            border: Border.all(color: AppColors.coral.withValues(alpha: 0.5)),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              const Icon(
                Icons.link_off_rounded,
                color: AppColors.coral,
                size: 19,
              ),
              const SizedBox(width: 8),
              Text(
                label,
                style: font(kBodyFont, 14, 700, color: AppColors.coral),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

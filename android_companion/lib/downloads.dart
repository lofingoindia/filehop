import 'dart:async';

import 'package:flutter/material.dart';

import 'widgets.dart';
import 'protocol.dart';

class DownloadsScreen extends StatefulWidget {
  const DownloadsScreen({super.key, required this.api});
  final FileHop api;

  @override
  State<DownloadsScreen> createState() => _DownloadsScreenState();
}

class _DownloadsScreenState extends State<DownloadsScreen>
    with WidgetsBindingObserver {
  List<Download> items = [];
  final busy = <int>{};
  bool loading = true, inFlight = false, visible = true;
  Timer? timer;
  String? error;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    unawaited(refresh());
  }

  @override
  void dispose() {
    timer?.cancel();
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    visible = state == AppLifecycleState.resumed;
    if (visible) {
      unawaited(refresh());
    } else {
      timer?.cancel();
    }
  }

  Future<void> refresh() async {
    if (inFlight) return;
    inFlight = true;
    timer?.cancel();
    try {
      final result = await widget.api.downloads();
      if (mounted) {
        setState(() {
          items = result;
          error = null;
        });
      }
    } catch (err) {
      if (mounted) setState(() => error = failure(err));
    } finally {
      inFlight = false;
      if (mounted) {
        setState(() => loading = false);
        if (visible && items.any((item) => item.active)) {
          timer = Timer(const Duration(seconds: 1), refresh);
        }
      }
    }
  }

  Future<void> action(Download item, String action) async {
    if (busy.contains(item.id)) return;
    if (action == 'delete' &&
        !await confirm(
          context,
          'Delete ${item.name}?',
          'This removes the managed copy and its download history.',
          action: 'Delete',
        )) {
      return;
    }
    if (!mounted) return;
    if (action == 'cancel' &&
        !await confirm(
          context,
          'Cancel download?',
          'The partial copy will be deleted.',
          action: 'Cancel download',
        )) {
      return;
    }
    if (!mounted) return;
    setState(() => busy.add(item.id));
    try {
      if (['open', 'share', 'export'].contains(action)) {
        final exported = await widget.api.downloadOutput(item.id, action);
        if (mounted && exported == true) {
          ScaffoldMessenger.of(context)
              .showSnackBar(const SnackBar(content: Text('File exported')));
        }
      } else {
        await widget.api.downloadAction(item.id, action);
      }
    } catch (err) {
      if (mounted) {
        ScaffoldMessenger.of(context)
            .showSnackBar(SnackBar(content: Text(failure(err))));
      }
    } finally {
      if (mounted) {
        setState(() => busy.remove(item.id));
        await refresh();
      }
    }
  }

  Tone toneOf(Download item) => switch (item.status) {
    'completed' => Tone.good,
    'failed' || 'missing' => Tone.bad,
    'paused' || 'interrupted' || 'cancelled' => Tone.warn,
    _ => Tone.busy,
  };

  /// Short badge text so the badge fits beside the file name.
  String badge(Download item) => switch (item.status) {
    'queued' => 'Waiting',
    'downloading' => '${(item.fraction * 100).round()}%',
    'verifying' => 'Verifying',
    'publishing' => 'Saving',
    'completed' => item.isApk ? 'Install' : 'Done',
    'paused' => 'Paused',
    'interrupted' => 'Interrupted',
    'cancelled' => 'Cancelled',
    'missing' => 'Missing',
    _ => 'Failed',
  };

  IconData iconOf(Download item) {
    if (item.isApk) return Icons.android;
    return switch (item.status) {
      'completed' => Icons.insert_drive_file_outlined,
      'failed' || 'missing' => Icons.error_outline,
      'paused' || 'interrupted' || 'cancelled' => Icons.pause_circle_outline,
      _ => Icons.downloading_outlined,
    };
  }

  String subtitle(Download item) {
    if (item.status == 'downloading') {
      final speed = item.speed > 0 ? ' · ${fileSize(item.speed)}/s' : '';
      return '${fileSize(item.bytes)} of ${fileSize(item.size)}$speed';
    }
    if (item.status == 'failed' && item.error != null) return item.error!;
    return '${item.source} · ${fileSize(item.size)}';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    return RefreshIndicator(
      onRefresh: refresh,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
        children: [
          if (loading) const SkeletonList(count: 4, download: true),
          if (error != null) Notice(error!, onRetry: refresh),
          if (!loading && items.isEmpty)
            const EmptyState(
              icon: Icons.download_for_offline_outlined,
              title: 'No downloads yet',
              message: 'Files you download from a computer or file link appear here.',
            ),
          for (final item in items)
            Card(
              clipBehavior: Clip.antiAlias,
              child: InkWell(
                // A finished download opens on tap; an APK goes straight to the installer.
                onTap: item.completed && !busy.contains(item.id)
                    ? () => unawaited(action(item, 'open'))
                    : null,
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(14, 12, 2, 12),
                  child: Row(
                    children: [
                      IconBadge(
                        iconOf(item),
                        color: toneColor(context, toneOf(item)),
                      ),
                      const SizedBox(width: 12),
                      Expanded(
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.start,
                          children: [
                            Row(
                              children: [
                                Expanded(
                                  child: Text(
                                    item.name,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: theme.textTheme.titleSmall?.copyWith(
                                      fontWeight: FontWeight.w700,
                                      fontSize: 15,
                                    ),
                                  ),
                                ),
                                const SizedBox(width: 8),
                                StatusPill(badge(item), toneOf(item)),
                              ],
                            ),
                            const SizedBox(height: 3),
                            Text(
                              subtitle(item),
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: theme.textTheme.bodySmall?.copyWith(
                                color: item.status == 'failed'
                                    ? scheme.error
                                    : scheme.onSurfaceVariant,
                              ),
                            ),
                            if (item.active)
                              Padding(
                                padding: const EdgeInsets.only(top: 8),
                                child: LinearProgressIndicator(
                                  value: item.status == 'queued'
                                      ? null
                                      : item.fraction,
                                ),
                              ),
                          ],
                        ),
                      ),
                      PopupMenuButton<String>(
                        tooltip: 'Actions for ${item.name}',
                        enabled: !busy.contains(item.id),
                        onSelected: (choice) => unawaited(action(item, choice)),
                        itemBuilder: (_) => [
                          if (item.active)
                            const PopupMenuItem(
                              value: 'pause',
                              child: Text('Pause'),
                            ),
                          if (item.resumable)
                            PopupMenuItem(
                              value: 'resume',
                              child: Text(
                                item.status == 'failed' ? 'Retry' : 'Resume',
                              ),
                            ),
                          if (item.active || item.resumable)
                            const PopupMenuItem(
                              value: 'cancel',
                              child: Text('Cancel transfer'),
                            ),
                          if (item.completed) ...[
                            PopupMenuItem(
                              value: 'open',
                              child: Text(item.isApk ? 'Install' : 'Open'),
                            ),
                            const PopupMenuItem(
                              value: 'share',
                              child: Text('Share'),
                            ),
                            const PopupMenuItem(
                              value: 'export',
                              child: Text('Export to…'),
                            ),
                          ],
                          if (!item.active)
                            const PopupMenuItem(
                              value: 'delete',
                              child: Text('Delete'),
                            ),
                        ],
                      ),
                    ],
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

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

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final muted = TextStyle(color: theme.colorScheme.onSurfaceVariant);
    return RefreshIndicator(
      onRefresh: refresh,
      child: ListView(
        physics: const AlwaysScrollableScrollPhysics(),
        padding: const EdgeInsets.fromLTRB(16, 8, 16, 24),
        children: [
          const ScreenHeader(
            'Downloads',
            subtitle: 'Completed files are saved in Downloads / FileHop.',
          ),
          if (loading)
            const Padding(
              padding: EdgeInsets.only(bottom: 12),
              child: LinearProgressIndicator(),
            ),
          if (error != null) Notice(error!, onRetry: refresh),
          if (!loading && items.isEmpty)
            const EmptyState(
              icon: Icons.download_for_offline_outlined,
              title: 'No downloads yet',
              message: 'Files you download from a computer or file link appear here.',
            ),
          for (final item in items)
            Card(
              child: Padding(
                padding: const EdgeInsets.fromLTRB(16, 14, 4, 14),
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: [
                    IconBadge(
                      item.completed
                          ? Icons.check_circle_outline
                          : Icons.downloading_outlined,
                      color: toneColor(context, toneOf(item)),
                    ),
                    const SizedBox(width: 14),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            item.name,
                            maxLines: 2,
                            overflow: TextOverflow.ellipsis,
                            style: theme.textTheme.titleSmall?.copyWith(
                              fontWeight: FontWeight.w700,
                              fontSize: 15,
                            ),
                          ),
                          const SizedBox(height: 2),
                          Text(item.source, style: muted),
                          const SizedBox(height: 8),
                          StatusPill(label(item.status), toneOf(item)),
                          const SizedBox(height: 8),
                          Text(
                            '${fileSize(item.bytes)} / ${fileSize(item.size)} · ${(item.fraction * 100).round()}%',
                            style: theme.textTheme.bodySmall,
                          ),
                          if (item.active)
                            Padding(
                              padding: const EdgeInsets.symmetric(vertical: 8),
                              child: LinearProgressIndicator(
                                value: item.status == 'queued'
                                    ? null
                                    : item.fraction,
                              ),
                            ),
                          if (item.speed > 0)
                            Text(
                              '${fileSize(item.speed)}/s',
                              style: theme.textTheme.bodySmall,
                            ),
                          Text(
                            'Started ${dateTime(item.startedAt)}',
                            style: theme.textTheme.bodySmall?.merge(muted),
                          ),
                          if (item.completedAt case final completed?)
                            Text(
                              'Finished ${dateTime(completed)} · Downloads / FileHop',
                              style: theme.textTheme.bodySmall?.merge(muted),
                            ),
                          if (item.error != null)
                            Padding(
                              padding: const EdgeInsets.only(top: 6),
                              child: Text(
                                item.error!,
                                style: TextStyle(
                                  color: theme.colorScheme.error,
                                ),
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
                        if (item.completed) ...const [
                          PopupMenuItem(value: 'open', child: Text('Open')),
                          PopupMenuItem(value: 'share', child: Text('Share')),
                          PopupMenuItem(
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
        ],
      ),
    );
  }

  String label(String status) => switch (status) {
    'queued' => 'Waiting to start',
    'downloading' => 'Downloading',
    'verifying' => 'Verifying integrity',
    'publishing' => 'Saving file',
    'completed' => 'Completed',
    'paused' => 'Paused',
    'interrupted' => 'Interrupted',
    'cancelled' => 'Cancelled',
    'missing' => 'Missing',
    _ => 'Failed',
  };
}

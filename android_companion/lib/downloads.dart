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

  @override
  Widget build(BuildContext context) => RefreshIndicator(
    onRefresh: refresh,
    child: ListView(
      physics: const AlwaysScrollableScrollPhysics(),
      padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
      children: [
        Text('Downloads', style: Theme.of(context).textTheme.headlineMedium),
        const SizedBox(height: 8),
        const Text('Completed files are saved in Downloads / FileHop.'),
        const SizedBox(height: 12),
        if (loading) const LinearProgressIndicator(),
        if (error != null)
          ListTile(
            title: Text(error!),
            trailing: TextButton(
              onPressed: refresh,
              child: const Text('Retry'),
            ),
          ),
        if (!loading && items.isEmpty)
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 24),
            child: Text(
              'Files you download from a computer or file link appear here.',
            ),
          ),
        for (final item in items)
          Card(
            child: Padding(
              padding: const EdgeInsets.fromLTRB(16, 12, 4, 12),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          item.name,
                          style: Theme.of(context).textTheme.titleMedium,
                        ),
                        Text(item.source),
                        Text(
                          '${label(item.status)} · ${fileSize(item.bytes)} / ${fileSize(item.size)} · ${(item.fraction * 100).round()}%',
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
                        if (item.speed > 0) Text('${fileSize(item.speed)}/s'),
                        Text('Started ${dateTime(item.startedAt)}'),
                        if (item.completedAt case final completed?)
                          Text(
                            'Finished ${dateTime(completed)} · Downloads / FileHop',
                          ),
                        if (item.error != null)
                          Text(
                            item.error!,
                            style: TextStyle(
                              color: Theme.of(context).colorScheme.error,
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

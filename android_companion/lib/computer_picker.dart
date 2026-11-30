import 'package:flutter/material.dart';

import 'protocol.dart';
import 'widgets.dart';

/// The app-bar dropdown: shows the active computer and lets the user switch,
/// connect by address or forget it.
class ComputerPicker extends StatelessWidget {
  const ComputerPicker({
    super.key,
    required this.computers,
    required this.selected,
    required this.statusLabel,
    required this.statusTone,
    required this.onSelect,
    required this.onPairByCode,
    required this.onAddress,
    required this.onRemove,
  });

  final List<Computer> computers;
  final Computer selected;
  final String Function(String status) statusLabel;
  final Tone Function(String status) statusTone;
  final ValueChanged<Computer> onSelect;
  final VoidCallback onPairByCode, onRemove;
  final VoidCallback? onAddress;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final itemShape = WidgetStatePropertyAll<OutlinedBorder>(
      RoundedRectangleBorder(borderRadius: BorderRadius.circular(12)),
    );
    return Align(
      alignment: Alignment.centerLeft,
      child: MenuAnchor(
        alignmentOffset: const Offset(0, 8),
        style: MenuStyle(
          backgroundColor: WidgetStatePropertyAll(scheme.surfaceContainerHigh),
          surfaceTintColor: const WidgetStatePropertyAll(Colors.transparent),
          elevation: const WidgetStatePropertyAll(8),
          padding: const WidgetStatePropertyAll(EdgeInsets.all(8)),
          shape: WidgetStatePropertyAll(
            RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(18),
              side: BorderSide(color: scheme.outlineVariant),
            ),
          ),
        ),
        menuChildren: [
          Padding(
            padding: const EdgeInsets.fromLTRB(12, 6, 12, 6),
            child: Text(
              'YOUR COMPUTERS',
              style: TextStyle(
                fontSize: 11,
                fontWeight: FontWeight.w700,
                letterSpacing: 0.8,
                color: scheme.onSurfaceVariant,
              ),
            ),
          ),
          for (final computer in computers)
            MenuItemButton(
              style: ButtonStyle(
                shape: itemShape,
                minimumSize: const WidgetStatePropertyAll(Size(260, 52)),
                backgroundColor: WidgetStatePropertyAll(
                  computer.id == selected.id
                      ? scheme.primaryContainer.withValues(alpha: 0.6)
                      : Colors.transparent,
                ),
              ),
              onPressed: () => onSelect(computer),
              child: ConstrainedBox(
                constraints: const BoxConstraints(minWidth: 240, maxWidth: 300),
                child: Row(
                  children: [
                    IconBadge(
                      Icons.computer_outlined,
                      size: 34,
                      color: toneColor(context, statusTone(computer.status)),
                    ),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: [
                          Text(
                            computer.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(fontWeight: FontWeight.w700),
                          ),
                          Text(
                            statusLabel(computer.status),
                            style: TextStyle(
                              fontSize: 12,
                              color: scheme.onSurfaceVariant,
                            ),
                          ),
                        ],
                      ),
                    ),
                    if (computer.id == selected.id)
                      Icon(Icons.check_circle, color: scheme.primary, size: 20),
                  ],
                ),
              ),
            ),
          const Padding(
            padding: EdgeInsets.symmetric(vertical: 4),
            child: Divider(height: 1),
          ),
          MenuItemButton(
            style: ButtonStyle(shape: itemShape),
            leadingIcon: const Icon(Icons.pin_outlined),
            onPressed: onPairByCode,
            child: const Text('Enter pairing code'),
          ),
          MenuItemButton(
            style: ButtonStyle(shape: itemShape),
            leadingIcon: const Icon(Icons.lan_outlined),
            onPressed: onAddress,
            child: const Text('Connect by address'),
          ),
          MenuItemButton(
            style: ButtonStyle(
              shape: itemShape,
              foregroundColor: WidgetStatePropertyAll(scheme.error),
              iconColor: WidgetStatePropertyAll(scheme.error),
            ),
            leadingIcon: const Icon(Icons.link_off),
            onPressed: onRemove,
            child: const Text('Remove this computer'),
          ),
        ],
        builder: (context, controller, _) => Material(
          color: scheme.surfaceContainerHigh,
          borderRadius: BorderRadius.circular(16),
          child: InkWell(
            borderRadius: BorderRadius.circular(16),
            onTap: () =>
                controller.isOpen ? controller.close() : controller.open(),
            child: SizedBox(
              height: headerControl,
              child: Padding(
                padding: const EdgeInsets.fromLTRB(6, 0, 6, 0),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    IconBadge(Icons.computer_outlined, size: 32),
                    const SizedBox(width: 10),
                    Flexible(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Text(
                            selected.name,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                            style: const TextStyle(
                              fontSize: 15,
                              fontWeight: FontWeight.w700,
                              height: 1.2,
                            ),
                          ),
                          Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              Container(
                                width: 6,
                                height: 6,
                                decoration: BoxDecoration(
                                  shape: BoxShape.circle,
                                  color: toneColor(
                                    context,
                                    statusTone(selected.status),
                                  ),
                                ),
                              ),
                              const SizedBox(width: 5),
                              Flexible(
                                child: Text(
                                  statusLabel(selected.status),
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    fontSize: 11,
                                    height: 1.2,
                                    color: scheme.onSurfaceVariant,
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ],
                      ),
                    ),
                    const SizedBox(width: 4),
                    Icon(
                      Icons.keyboard_arrow_down,
                      color: scheme.onSurfaceVariant,
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

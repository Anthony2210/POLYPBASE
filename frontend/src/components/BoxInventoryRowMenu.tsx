import type { Translator } from '../i18n';
import type { BoxInventoryItem } from '../types';
import { RowActionMenu } from './RowActionMenu';

type RowAction = 'qualify' | 'deactivate' | 'reactivate';

function rowActions(
  status: string,
  t: Translator,
): Array<{ action: RowAction; label: string; danger?: boolean }> {
  switch (status) {
    case 'active':
      return [
        { action: 'deactivate', label: t('boxArchiveAction'), danger: true },
      ];
    case 'inactive':
      return [{ action: 'reactivate', label: t('boxActivateAction') }];
    case 'pending_review':
      return [{ action: 'qualify', label: t('boxLifecycleQualifyTitle') }];
    default:
      return [];
  }
}

export default function BoxInventoryRowMenu({
  box,
  disabled,
  onAction,
  t,
}: {
  box: Pick<BoxInventoryItem, 'global_code' | 'status'>;
  disabled: boolean;
  onAction: (action: RowAction) => void;
  t: Translator;
}) {
  const actions = rowActions(box.status, t);
  // A transferred or unknown status offers no lifecycle action.
  if (actions.length === 0) return null;

  return (
    <RowActionMenu<RowAction>
      disabled={disabled}
      ariaLabel={`${t('boxInventoryActions')} ${box.global_code}`}
      actions={actions}
      onAction={onAction}
    />
  );
}

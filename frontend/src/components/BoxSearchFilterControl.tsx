import type { Translator } from '../i18n';
import type { BoxSearchFilter } from '../utils/boxLookup';
import SegmentedControl from './SegmentedControl';
import './BoxSearch.css';

export default function BoxSearchFilterControl({
  value,
  onChange,
  t,
}: {
  value: BoxSearchFilter;
  onChange: (value: BoxSearchFilter) => void;
  t: Translator;
}) {
  return (
    <SegmentedControl<BoxSearchFilter>
      label={t('searchFilterStatus')}
      options={[
        { value: 'active', label: t('commonActiveBoxFilter') },
        { value: 'inactive', label: t('commonInactiveBoxFilter') },
        { value: 'all', label: t('commonAllBoxStatuses') },
      ]}
      value={value}
      onChange={onChange}
      variant="embedded"
    />
  );
}

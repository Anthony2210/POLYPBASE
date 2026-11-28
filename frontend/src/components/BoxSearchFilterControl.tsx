import type { Translator } from '../i18n';
import type { BoxSearchFilter } from '../utils/boxLookup';
import SegmentedControl from './SegmentedControl';
import './BoxSearch.module.css';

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
        { value: 'active', label: t('searchFilterActive') },
        { value: 'inactive', label: t('searchFilterInactive') },
        { value: 'all', label: t('searchFilterAll') },
      ]}
      value={value}
      onChange={onChange}
    />
  );
}

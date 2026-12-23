import { useEffect, useMemo, useRef, useState } from 'react';

import { ChevronDown, ChevronRight, Printer } from 'lucide-react';

import { apiPost } from '../api/client';
import type { Language, Translator } from '../i18n';
import type { LabelBoxItem, UserProfile } from '../types';
import {
  DEFAULT_QR_LABEL_PRINT_SETTINGS,
  buildQrLabelItem,
  getQrLabelPreparationMessage,
  printQrLabels,
  type QrLabelItem,
  type QrLabelPreparationLabels,
  type QrLabelPreparationResult,
} from '../utils/qrLabels';
import { EmptyState } from './states/EmptyState';
import BoxTrackingPreview from './BoxTrackingPreview';
import ExpandCollapseAll from './ExpandCollapseAll';
import FilterBar from './FilterBar';
import LabelPrintConfirmationDialog from './LabelPrintConfirmationDialog';
import styles from './LabelsView.module.css';
import PageLoader from './PageLoader';
import SegmentedControl from './SegmentedControl';

type LabelsViewLabels = QrLabelPreparationLabels & {
  allZones: string;

  noZone: string;
  qrLabelAddResults: (count: number) => string;
  qrLabelAddResultsCompact: (count: number) => string;
  qrLabelAllUpToDate: string;
  qrLabelClearSelection: string;
  qrLabelCollapseAll: string;
  qrLabelExpandAll: string;
  qrLabelNoEligibleBoxes: string;
  qrLabelNoMatches: string;
  qrLabelNoResultsToAdd: string;
  qrLabelToPrintFilter: (count: number) => string;
  qrLabelReasonCodeChanged: string;
  qrLabelReasonNeverPrinted: string;
  qrLabelReasonSpeciesChanged: string;
  qrLabelReasonStrainNameChanged: string;
  labelPrintConfirmation: () => {
    question: string;
    listTitle: string;
    confirmAll: string;
    confirmExceptions: string;
    no: string;
    search: string;
    confirmSelected: string;
    noMatches: string;
    saveError: string;
  };

  qrLabelPrintCount: (count: number) => string;

  qrLabelSearchTitle: string;
  qrLabelSelected: (count: number) => string;
  qrLabelSpeciesGroups: string;

  pageTitle: string;
  qrLabelSearchPlaceholder: string;
  qrLabelSpeciesCount: (count: number) => string;
  qrLabelSpeciesSelected: (count: number) => string;
  qrLabelSpeciesSelectedCompact: (count: number) => string;
  qrLabelSelectSpecies: (count: number, species: string) => string;
  qrLabelDeselectSpecies: (count: number, species: string) => string;

  selectBox: string;
  zoneLabel: string;
};

type SpeciesGroup = { key: number; name: string; boxes: LabelBoxItem[] };

export default function LabelsView({
  boxes,
  isLoading,
  labels,
  language,
  onAddQrLabel,
  onClearQrLabelSelection,
  onRemoveQrLabel,
  onOpenBox,
  onRefreshLabels,
  profile,
  qrLabelSelection,
  t,
}: {
  boxes: LabelBoxItem[];
  isLoading: boolean;
  labels: LabelsViewLabels;
  language: Language;
  onAddQrLabel: (label: QrLabelItem) => void;
  onClearQrLabelSelection: () => void;
  onRemoveQrLabel: (labelId: number) => void;
  onOpenBox: (boxId: number, code: string) => void;
  onRefreshLabels: () => void;
  profile: UserProfile | null;
  qrLabelSelection: QrLabelItem[];
  t: Translator;
}) {
  const [isPreparing, setIsPreparing] = useState(false);
  const preparingRef = useRef(false);
  const [printFailure, setPrintFailure] = useState<
    | (Extract<QrLabelPreparationResult, { status: 'failed' }> & {
        batch: boolean;
      })
    | null
  >(null);
  const [pendingPrintLabels, setPendingPrintLabels] = useState<
    QrLabelItem[] | null
  >(null);
  const [isConfirmingPrinted, setIsConfirmingPrinted] = useState(false);
  const [printConfirmationError, setPrintConfirmationError] = useState(false);
  const [locallyPrintedBoxIds, setLocallyPrintedBoxIds] = useState<Set<number>>(
    () => new Set(),
  );
  const printRequestRef = useRef<{
    signature: string;
    requestId: string;
  } | null>(null);
  const previousBoxesRef = useRef(boxes);
  const [labelSearch, setLabelSearch] = useState('');
  const [zoneFilter, setZoneFilter] = useState('all');
  const [toPrintOnly, setToPrintOnly] = useState(false);
  const [expandedSpecies, setExpandedSpecies] = useState<Set<number>>(
    () => new Set(),
  );
  const printSettings = DEFAULT_QR_LABEL_PRINT_SETTINGS;

  const canManageQrLabels = profile ? userCanManageQrLabels(profile) : false;
  const labelOrganizationIds = useMemo(
    () => (profile ? getQrLabelOrganizationIds(profile) : new Set<number>()),
    [profile],
  );
  const normalizedLabelSearch = labelSearch.trim().toLocaleLowerCase();
  const authorizedBoxes = useMemo(() => {
    if (!profile || !canManageQrLabels) return [];
    return boxes.filter(
      (box) =>
        !labelOrganizationIds || labelOrganizationIds.has(box.organization.id),
    );
  }, [boxes, canManageQrLabels, labelOrganizationIds, profile]);
  const authorizedBoxIds = useMemo(
    () => new Set(authorizedBoxes.map((box) => box.id)),
    [authorizedBoxes],
  );
  const boxById = useMemo(
    () => new Map(authorizedBoxes.map((box) => [box.id, box])),
    [authorizedBoxes],
  );
  const eligibleLabelBoxes = useMemo(
    () => authorizedBoxes.filter((box) => box.status === 'active'),
    [authorizedBoxes],
  );
  const toPrintCount = useMemo(
    () =>
      eligibleLabelBoxes.filter(
        (box) => box.to_print && !locallyPrintedBoxIds.has(box.id),
      ).length,
    [eligibleLabelBoxes, locallyPrintedBoxIds],
  );
  const zoneOptions = useMemo(
    () => getLabelZoneOptions(eligibleLabelBoxes, labels.noZone),
    [eligibleLabelBoxes, labels.noZone],
  );
  const selectedLabels = useMemo(
    () =>
      qrLabelSelection
        .filter((label) => authorizedBoxIds.has(label.id))
        .map((label) => {
          const box = boxById.get(label.id);
          return box ? buildQrLabelItem(box, label.qrImageUrl) : label;
        })
        .sort((first, second) => compareLabelItems(first, second, boxById)),
    [authorizedBoxIds, boxById, qrLabelSelection],
  );
  const selectedLabelIds = useMemo(
    () => new Set(selectedLabels.map((label) => label.id)),
    [selectedLabels],
  );
  const labelBoxes = useMemo(
    () =>
      filterLabelBoxes(
        toPrintOnly
          ? eligibleLabelBoxes.filter(
              (box) => box.to_print && !locallyPrintedBoxIds.has(box.id),
            )
          : eligibleLabelBoxes,
        zoneFilter,
        normalizedLabelSearch,
      ),
    [
      eligibleLabelBoxes,
      locallyPrintedBoxIds,
      normalizedLabelSearch,
      toPrintOnly,
      zoneFilter,
    ],
  );
  const labelGroups = useMemo(() => groupLabelBoxes(labelBoxes), [labelBoxes]);

  const labelBoxesToAdd = useMemo(
    () => labelBoxes.filter((box) => !selectedLabelIds.has(box.id)),
    [labelBoxes, selectedLabelIds],
  );
  // With nothing left to add, the button explains itself instead of offering
  // a zero-count action.
  const addResultsLabel = labelBoxesToAdd.length
    ? labels.qrLabelAddResults(labelBoxesToAdd.length)
    : labels.qrLabelNoResultsToAdd;
  const hasActiveFilters = Boolean(
    normalizedLabelSearch || zoneFilter !== 'all' || toPrintOnly,
  );

  function resetFilters() {
    setLabelSearch('');
    setZoneFilter('all');
    setToPrintOnly(false);
  }

  useEffect(() => {
    if (previousBoxesRef.current === boxes) return;
    previousBoxesRef.current = boxes;
    setLocallyPrintedBoxIds(new Set());
  }, [boxes]);

  if (isLoading)
    return <PageLoader variant="labels" label={labels.pageTitle} />;
  if (!profile || !canManageQrLabels) return null;

  async function handlePrint() {
    if (preparingRef.current || !selectedLabels.length) return;
    preparingRef.current = true;
    setIsPreparing(true);
    setPrintFailure(null);
    setPendingPrintLabels(null);
    try {
      const result = await printQrLabels(selectedLabels, printSettings);
      setPrintFailure(
        result.status === 'failed'
          ? { ...result, batch: selectedLabels.length > 1 }
          : null,
      );
      if (result.status === 'prepared')
        setPendingPrintLabels([...selectedLabels]);
    } catch {
      setPrintFailure({
        status: 'failed',
        reason: 'preparation',
        batch: selectedLabels.length > 1,
      });
    } finally {
      preparingRef.current = false;
      setIsPreparing(false);
    }
  }

  async function confirmPrintedLabels(boxIds: number[]) {
    const uniqueBoxIds = [...new Set(boxIds)];
    const signature = JSON.stringify([...uniqueBoxIds].sort((a, b) => a - b));
    if (printRequestRef.current?.signature !== signature) {
      printRequestRef.current = {
        signature,
        requestId: window.crypto.randomUUID(),
      };
    }
    setIsConfirmingPrinted(true);
    setPrintConfirmationError(false);
    try {
      if (!uniqueBoxIds.length) {
        closePrintConfirmation();
        return true;
      }
      await apiPost<{ count: number; idempotent: boolean }>(
        '/api/boxes/labels/printed/',
        {
          request_id: printRequestRef.current.requestId,
          box_ids: uniqueBoxIds,
        },
      );
      setLocallyPrintedBoxIds(
        (current) => new Set([...current, ...uniqueBoxIds]),
      );
      for (const boxId of uniqueBoxIds) onRemoveQrLabel(boxId);
      setPendingPrintLabels(null);
      setPrintConfirmationError(false);
      printRequestRef.current = null;
      onRefreshLabels();
      return true;
    } catch {
      setPrintConfirmationError(true);
      return false;
    } finally {
      setIsConfirmingPrinted(false);
    }
  }

  function closePrintConfirmation() {
    setPendingPrintLabels(null);
    setPrintConfirmationError(false);
    printRequestRef.current = null;
  }

  function toggleQrLabel(box: LabelBoxItem) {
    if (selectedLabelIds.has(box.id)) onRemoveQrLabel(box.id);
    else onAddQrLabel(buildQrLabelItem(box));
  }

  return (
    <section className={`profile-page labels-page ${styles.root}`}>
      <section className="profile-block profile-label-section">
        <section className="label-step-card label-selection-card">
          <FilterBar
            ariaLabel={t('overviewFilters')}
            title={t('overviewRefineList')}
            shown={labelBoxes.length}
            total={eligibleLabelBoxes.length}
            showingLabel={t('overviewShowing')}
            onReset={resetFilters}
            resetDisabled={!hasActiveFilters}
            resetLabel={t('overviewResetFilters')}
            className="label-filter-bar"
            fieldsClassName="label-filter-fields"
          >
            <label>
              <span>{labels.qrLabelSearchTitle}</span>
              <input
                type="search"
                value={labelSearch}
                placeholder={labels.qrLabelSearchPlaceholder}
                onChange={(event) => setLabelSearch(event.target.value)}
              />
            </label>
            <label>
              <span>{labels.zoneLabel}</span>
              <select
                value={zoneFilter}
                onChange={(event) => setZoneFilter(event.target.value)}
              >
                <option value="all">{labels.allZones}</option>
                {zoneOptions.map((zone) => (
                  <option value={zone.key} key={zone.key}>
                    {zone.name}
                  </option>
                ))}
              </select>
            </label>
            <div className="label-to-print-control">
              <SegmentedControl<'all' | 'to-print'>
                label={t('commonStatus')}
                value={toPrintOnly ? 'to-print' : 'all'}
                options={[
                  { value: 'all', label: t('commonAllBoxStatuses') },
                  {
                    value: 'to-print',
                    label: labels.qrLabelToPrintFilter(toPrintCount),
                  },
                ]}
                onChange={(value) => setToPrintOnly(value === 'to-print')}
              />
            </div>
          </FilterBar>

          <div className="label-selection-dock">
            {/* biome-ignore lint/a11y/useSemanticElements: The dock groups actions, not form fields. */}
            <div
              className="label-selection-bar"
              role="group"
              aria-label={labels.pageTitle}
            >
              <div className="label-selection-summary" role="status">
                <strong>
                  <b>{selectedLabels.length}</b>{' '}
                  {labels.qrLabelSelected(selectedLabels.length)}
                </strong>
              </div>
              <div className="label-selection-actions">
                <button
                  className="primary-button label-selection-print"
                  type="button"
                  disabled={isPreparing || !selectedLabels.length}
                  onClick={() => void handlePrint()}
                >
                  <Printer size={17} aria-hidden="true" />
                  {labels.qrLabelPrintCount(selectedLabels.length)}
                </button>
              </div>
            </div>
          </div>
          <div role="status">{isPreparing ? labels.qrLabelPreparing : ''}</div>
          {printFailure ? (
            <div>
              <p className="inline-error" role="alert">
                {getQrLabelPreparationMessage(
                  printFailure,
                  labels,
                  printFailure.batch,
                )}
                {printFailure.reason !== 'text-overflow' &&
                printFailure.boxCode ? (
                  <>
                    {' '}
                    <strong>{printFailure.boxCode}</strong>
                  </>
                ) : null}
              </p>
              {printFailure.reason !== 'text-overflow' ? (
                <button
                  className="secondary-button"
                  type="button"
                  disabled={isPreparing || !selectedLabels.length}
                  onClick={() => void handlePrint()}
                >
                  {labels.retryLabels}
                </button>
              ) : null}
            </div>
          ) : null}

          <div className="label-list-section">
            <div className="label-list-header">
              <ExpandCollapseAll
                label={labels.qrLabelSpeciesGroups}
                expandLabel={labels.qrLabelExpandAll}
                collapseLabel={labels.qrLabelCollapseAll}
                disabled={Boolean(normalizedLabelSearch) || !labelGroups.length}
                allExpanded={
                  labelGroups.length > 0 &&
                  labelGroups.every((group) => expandedSpecies.has(group.key))
                }
                anyExpanded={labelGroups.some((group) =>
                  expandedSpecies.has(group.key),
                )}
                onExpandAll={() =>
                  setExpandedSpecies(
                    new Set(labelGroups.map((group) => group.key)),
                  )
                }
                onCollapseAll={() => setExpandedSpecies(new Set())}
              />
              <div className="label-list-actions">
                <button
                  className="label-list-ghost-button label-add-results"
                  type="button"
                  aria-label={addResultsLabel}
                  disabled={!labelBoxesToAdd.length}
                  onClick={() => {
                    for (const box of labelBoxesToAdd)
                      onAddQrLabel(buildQrLabelItem(box));
                  }}
                >
                  <span className="label-add-results-full">
                    {addResultsLabel}
                  </span>
                  <span
                    className="label-add-results-compact"
                    aria-hidden="true"
                  >
                    {labelBoxesToAdd.length
                      ? labels.qrLabelAddResultsCompact(labelBoxesToAdd.length)
                      : labels.qrLabelNoResultsToAdd}
                  </span>
                </button>
                <button
                  className="label-list-ghost-button label-selection-clear"
                  type="button"
                  aria-label={labels.qrLabelClearSelection}
                  disabled={!selectedLabels.length}
                  onClick={onClearQrLabelSelection}
                >
                  {labels.qrLabelClearSelection}
                </button>
              </div>
            </div>

            <div className="profile-label-selector">
              {labelGroups.map((group) => {
                const isExpanded =
                  Boolean(normalizedLabelSearch) ||
                  expandedSpecies.has(group.key);
                const { selectedCount, allSelected, unselectedBoxes } =
                  getSpeciesSelectionState(group.boxes, selectedLabelIds);
                return (
                  <section className="label-species-group" key={group.key}>
                    <h3>
                      <button
                        type="button"
                        aria-expanded={isExpanded}
                        aria-controls={`label-species-${group.key}`}
                        disabled={Boolean(normalizedLabelSearch)}
                        onClick={() =>
                          setExpandedSpecies((current) => {
                            const next = new Set(current);
                            if (next.has(group.key)) next.delete(group.key);
                            else next.add(group.key);
                            return next;
                          })
                        }
                      >
                        <span
                          className="label-species-chevron"
                          aria-hidden="true"
                        >
                          {isExpanded ? (
                            <ChevronDown size={18} />
                          ) : (
                            <ChevronRight size={18} />
                          )}
                        </span>
                        <span className="label-species-heading-copy">
                          <strong>{group.name}</strong>
                        </span>
                        <span
                          className={`label-species-meta${selectedCount > 0 ? ' has-selection' : ''}`}
                        >
                          <span className="label-species-total">
                            {labels.qrLabelSpeciesCount(group.boxes.length)}
                          </span>
                          {selectedCount > 0 ? (
                            <small>
                              <span className="label-species-selected-full">
                                {labels.qrLabelSpeciesSelected(selectedCount)}
                              </span>
                              <span
                                className="label-species-selected-compact"
                                role="img"
                                aria-label={labels.qrLabelSpeciesSelected(
                                  selectedCount,
                                )}
                              >
                                {labels.qrLabelSpeciesSelectedCompact(
                                  selectedCount,
                                )}
                              </span>
                            </small>
                          ) : null}
                        </span>
                      </button>
                      <label className="label-species-toggle">
                        <input
                          type="checkbox"
                          checked={allSelected}
                          aria-checked={
                            selectedCount && !allSelected
                              ? 'mixed'
                              : allSelected
                          }
                          aria-label={
                            allSelected
                              ? labels.qrLabelDeselectSpecies(
                                  group.boxes.length,
                                  group.name,
                                )
                              : labels.qrLabelSelectSpecies(
                                  group.boxes.length,
                                  group.name,
                                )
                          }
                          ref={(input) => {
                            if (input)
                              input.indeterminate =
                                selectedCount > 0 && !allSelected;
                          }}
                          onChange={() => {
                            if (allSelected) {
                              for (const box of group.boxes)
                                onRemoveQrLabel(box.id);
                            } else {
                              for (const box of unselectedBoxes)
                                onAddQrLabel(buildQrLabelItem(box));
                            }
                          }}
                        />
                      </label>
                    </h3>
                    <div
                      className="label-species-rows"
                      id={`label-species-${group.key}`}
                      hidden={!isExpanded}
                    >
                      {group.boxes.map((box) => (
                        // biome-ignore lint/a11y/noStaticElementInteractions: Clicking the row forwards the pointer action to its checkbox.
                        // biome-ignore lint/a11y/useKeyWithClickEvents: The checkbox provides the keyboard action without an extra tab stop.
                        <div
                          className={`label-box-row${selectedLabelIds.has(box.id) ? ' is-selected' : ''}`}
                          key={box.id}
                          onClick={(event) => {
                            if (
                              (event.target as HTMLElement).closest(
                                'a, input, button',
                              )
                            )
                              return;
                            toggleQrLabel(box);
                          }}
                        >
                          <label className="label-box-toggle">
                            <input
                              type="checkbox"
                              checked={selectedLabelIds.has(box.id)}
                              aria-label={`${labels.selectBox} ${box.global_code}`}
                              onChange={() => toggleQrLabel(box)}
                            />
                          </label>
                          <span className="box-inventory-cell box-inventory-identity label-box-copy">
                            <BoxTrackingPreview
                              boxId={box.id}
                              code={box.global_code}
                              speciesName={box.species.scientific_name}
                              language={language}
                              onOpenBox={onOpenBox}
                              t={t}
                            />
                            {box.strain.name ? (
                              <small className="label-box-strain">
                                {box.strain.name}
                              </small>
                            ) : null}
                            <small>
                              {box.thermal_zone?.name ?? labels.noZone}
                            </small>
                            {box.to_print &&
                            box.to_print_reason &&
                            !locallyPrintedBoxIds.has(box.id) ? (
                              <small className="label-box-print-reason">
                                {getLabelPrintReason(
                                  box.to_print_reason,
                                  labels,
                                )}
                              </small>
                            ) : null}
                          </span>
                        </div>
                      ))}
                    </div>
                  </section>
                );
              })}
              {!labelBoxes.length ? (
                <EmptyState
                  compact
                  className={`labels-empty${toPrintOnly && toPrintCount === 0 ? ' is-up-to-date' : ''}`}
                  title={
                    toPrintOnly && toPrintCount === 0
                      ? labels.qrLabelAllUpToDate
                      : eligibleLabelBoxes.length
                        ? labels.qrLabelNoMatches
                        : labels.qrLabelNoEligibleBoxes
                  }
                />
              ) : null}
            </div>
          </div>
        </section>
      </section>
      {pendingPrintLabels ? (
        <LabelPrintConfirmationDialog
          labels={pendingPrintLabels}
          copy={labels.labelPrintConfirmation()}
          error={
            printConfirmationError
              ? labels.labelPrintConfirmation().saveError
              : null
          }
          isSaving={isConfirmingPrinted}
          onClose={closePrintConfirmation}
          onConfirm={confirmPrintedLabels}
        />
      ) : null}
    </section>
  );
}

function getLabelPrintReason(
  reason: LabelBoxItem['to_print_reason'],
  labels: LabelsViewLabels,
) {
  switch (reason) {
    case 'new_box':
      return labels.qrLabelReasonNeverPrinted;
    case 'code_changed':
      return labels.qrLabelReasonCodeChanged;
    case 'species_changed':
      return labels.qrLabelReasonSpeciesChanged;
    case 'strain_name_changed':
      return labels.qrLabelReasonStrainNameChanged;
    default:
      return '';
  }
}

function userCanManageQrLabels(profile: UserProfile) {
  if (profile.is_superuser) return true;
  return profile.memberships.some(
    (membership) =>
      membership.role === 'admin' || membership.role === 'lab_technician',
  );
}

function getQrLabelOrganizationIds(profile: UserProfile) {
  if (profile.is_superuser) return null;
  return new Set(
    profile.memberships
      .filter(
        (membership) =>
          membership.role === 'admin' || membership.role === 'lab_technician',
      )
      .map((membership) => membership.organization.id),
  );
}

function compareLabelItems(
  first: QrLabelItem,
  second: QrLabelItem,
  boxById: Map<number, LabelBoxItem>,
) {
  const firstBox = boxById.get(first.id);
  const secondBox = boxById.get(second.id);
  if (firstBox && secondBox) return compareLabelBoxes(firstBox, secondBox);
  return (
    compareLabelValue(first.speciesName, second.speciesName) ||
    compareLabelValue(first.globalCode, second.globalCode) ||
    first.id - second.id
  );
}

function compareLabelBoxes(first: LabelBoxItem, second: LabelBoxItem) {
  return (
    compareLabelValue(
      first.species.scientific_name,
      second.species.scientific_name,
    ) ||
    first.species.id - second.species.id ||
    compareLabelValue(first.global_code, second.global_code) ||
    first.id - second.id
  );
}

function compareLabelValue(first: string, second: string) {
  return first.localeCompare(second, 'fr', {
    numeric: true,
    sensitivity: 'base',
  });
}

function filterLabelBoxes(
  boxes: LabelBoxItem[],
  zoneFilter: string,
  normalizedLabelSearch: string,
) {
  return boxes.filter((box) => {
    if (zoneFilter !== 'all' && getLabelZoneKey(box) !== zoneFilter)
      return false;
    if (!normalizedLabelSearch) return true;
    return [
      box.global_code,
      box.local_code,
      box.species.scientific_name,
      box.strain.code,
      box.strain.name,
    ].some((value) =>
      value?.toLocaleLowerCase().includes(normalizedLabelSearch),
    );
  });
}

function getSpeciesSelectionState(
  boxes: LabelBoxItem[],
  selectedIds: Set<number>,
) {
  const unselectedBoxes = boxes.filter((box) => !selectedIds.has(box.id));
  return {
    selectedCount: boxes.length - unselectedBoxes.length,
    allSelected: unselectedBoxes.length === 0,
    unselectedBoxes,
  };
}

function groupLabelBoxes(boxes: LabelBoxItem[]): SpeciesGroup[] {
  const groups = new Map<number, SpeciesGroup>();
  boxes.forEach((box) => {
    const key = box.species.id;
    const group = groups.get(key) ?? {
      key,
      name: box.species.scientific_name,
      boxes: [],
    };
    group.boxes.push(box);
    groups.set(key, group);
  });
  return Array.from(groups.values())
    .map((group) => ({
      ...group,
      boxes: group.boxes.sort(
        (first, second) =>
          compareLabelValue(first.global_code, second.global_code) ||
          first.id - second.id,
      ),
    }))
    .sort(
      (first, second) =>
        compareLabelValue(first.name, second.name) || first.key - second.key,
    );
}

function getLabelZoneOptions(boxes: LabelBoxItem[], noZoneLabel: string) {
  const zones = new Map<string, { name: string; count: number }>();
  boxes.forEach((box) => {
    const key = getLabelZoneKey(box);
    const zone = zones.get(key);
    zones.set(key, {
      name: box.thermal_zone?.name ?? noZoneLabel,
      count: (zone?.count ?? 0) + 1,
    });
  });
  return Array.from(zones, ([key, zone]) => ({ key, ...zone })).sort(
    (first, second) => compareLabelValue(first.name, second.name),
  );
}

function getLabelZoneKey(box: LabelBoxItem) {
  return box.thermal_zone ? `zone-${box.thermal_zone.id}` : 'zone-none';
}

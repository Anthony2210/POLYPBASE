import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
} from 'react';

import type { BoxDetail, BoxItem } from '../types';

import {
  buildQrLabelItem,
  buildQrLabelSvg,
  checkQrLabelTextFit,
  DEFAULT_QR_LABEL_PRINT_SETTINGS,
  getQrLabelPreparationMessage,
  getQrLabelPreviewCssVariables,
  printQrLabels,
  type QrLabelItem,
  type QrLabelPreparationLabels,
  type QrLabelPreparationResult,
} from '../utils/qrLabels';

import ModalPortal from './ModalPortal';

import PolypbaseIcon from './PolypbaseIcon';

import QrLabel from './QrLabel';
import qrLabelStyles from './QrLabel.module.css';
import LabelPrintConfirmationDialog, {
  type LabelPrintConfirmationCopy,
} from './LabelPrintConfirmationDialog';

import './DialogSurface.module.css';
import styles from './QrLabelModal.module.css';

type QrLabelModalLabels = QrLabelPreparationLabels & {
  addToSelection: string;
  alreadySelected: string;
  close: string;
  physicalPreview: string;
  print: string;
  printConfirmation: LabelPrintConfirmationCopy;
  qrCode: string;
  selectionCount: (count: number) => string;
  title: string;
  viewSelection: string;
};

const FOCUSABLE_SELECTOR =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

export default function QrLabelModal({
  box,
  labels,
  onAddToSelection,
  onClose,
  onViewSelection,
  onConfirmPrintedLabels,
  qrImageUrl,
  selectedLabels,
}: {
  box: BoxItem | BoxDetail;
  labels: QrLabelModalLabels;
  onAddToSelection: (label: QrLabelItem) => void;
  onClose: () => void;
  onViewSelection: () => void;
  onConfirmPrintedLabels: (
    boxIds: number[],
    requestId: string,
  ) => Promise<boolean>;
  qrImageUrl: string;
  selectedLabels: QrLabelItem[];
}) {
  const dialogRef = useRef<HTMLElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const preparingRef = useRef(false);
  const [isPreparing, setIsPreparing] = useState(false);
  const [failure, setFailure] = useState<Extract<
    QrLabelPreparationResult,
    { status: 'failed' }
  > | null>(null);
  const [isPrintConfirmationOpen, setIsPrintConfirmationOpen] = useState(false);
  const [isConfirmingPrinted, setIsConfirmingPrinted] = useState(false);
  const [printConfirmationError, setPrintConfirmationError] = useState(false);
  const printRequestIdRef = useRef<string | null>(null);
  const titleId = useId();

  const label = buildQrLabelItem(box, qrImageUrl);
  const isSelected = selectedLabels.some((item) => item.id === label.id);
  // The fit check runs when the dialog opens: a strain name that overflows the
  // physical stock blocks printing before any preparation attempt.
  const [fitFailure] = useState(() => checkQrLabelTextFit(label));
  const fitBlocked =
    fitFailure.status === 'failed' && fitFailure.reason === 'text-overflow'
      ? fitFailure
      : null;
  const previewStyle = getQrLabelPreviewCssVariables(
    DEFAULT_QR_LABEL_PRINT_SETTINGS,
  ) as CSSProperties;

  useLayoutEffect(() => {
    const active = document.activeElement;
    const returnFocus = active instanceof HTMLElement ? active : null;
    closeRef.current?.focus();
    return () => {
      if (returnFocus?.isConnected) returnFocus.focus();
    };
  }, []);

  useLayoutEffect(() => {
    if (isPreparing) dialogRef.current?.focus();
    else if (document.activeElement === dialogRef.current)
      closeRef.current?.focus();
  }, [isPreparing]);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      const dialog = dialogRef.current;
      const dialogs = document.querySelectorAll(
        '[role="dialog"][aria-modal="true"]',
      );
      if (!dialog || dialogs[dialogs.length - 1] !== dialog) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (!preparingRef.current) onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const controls = Array.from(
        dialog.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR),
      );
      const first = controls[0];
      const last = controls[controls.length - 1];
      const active = document.activeElement;
      if (!first || !last) {
        event.preventDefault();
        dialog.focus();
      } else if (
        event.shiftKey &&
        (active === first || active === dialog || !dialog.contains(active))
      ) {
        event.preventDefault();
        last.focus();
      } else if (
        !event.shiftKey &&
        (active === last || active === dialog || !dialog.contains(active))
      ) {
        event.preventDefault();
        first.focus();
      }
    }
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  async function handlePrint() {
    if (preparingRef.current || fitBlocked) return;
    preparingRef.current = true;
    setIsPreparing(true);
    setFailure(null);
    try {
      const result = await printQrLabels([label]);
      setFailure(result.status === 'failed' ? result : null);
      if (result.status === 'prepared') {
        setIsPrintConfirmationOpen(true);
        setPrintConfirmationError(false);
        printRequestIdRef.current = null;
      }
    } catch {
      setFailure({ status: 'failed', reason: 'preparation' });
    } finally {
      preparingRef.current = false;
      setIsPreparing(false);
    }
  }

  async function confirmPrintedLabels(boxIds: number[]) {
    const requestId = printRequestIdRef.current ?? window.crypto.randomUUID();
    printRequestIdRef.current = requestId;
    setIsConfirmingPrinted(true);
    setPrintConfirmationError(false);
    try {
      const confirmed = await onConfirmPrintedLabels(boxIds, requestId);
      if (confirmed) {
        printRequestIdRef.current = null;
        return true;
      }
    } catch {
      // Keep the confirmation open so the user can retry the same request.
    } finally {
      setIsConfirmingPrinted(false);
    }
    setPrintConfirmationError(true);
    return false;
  }

  function closePrintConfirmation() {
    setIsPrintConfirmationOpen(false);
    setPrintConfirmationError(false);
    printRequestIdRef.current = null;
  }

  return (
    <ModalPortal>
      <div
        className="modal-backdrop qr-print-backdrop box-dialog-backdrop"
        role="presentation"
        onPointerDown={(event) => {
          if (event.target === event.currentTarget && !preparingRef.current)
            onClose();
        }}
      >
        <section
          ref={dialogRef}
          tabIndex={-1}
          className={`${styles.dialog} qr-label-modal box-dialog box-dialog--qr`}
          role="dialog"
          aria-modal="true"
          aria-busy={isPreparing}
          aria-labelledby={titleId}
        >
          <header className="modal-heading qr-label-modal-heading box-dialog-heading">
            <div>
              <h2 id={titleId}>{labels.title}</h2>
            </div>
            <button
              ref={closeRef}
              className="icon-button box-dialog-close"
              type="button"
              aria-label={labels.close}
              title={labels.close}
              disabled={isPreparing}
              onClick={onClose}
            >
              <PolypbaseIcon name="close" size={19} aria-hidden="true" />
            </button>
          </header>

          <div className="box-dialog-body">
            <p className="utility-dialog-identity">
              <strong>{box.global_code}</strong>
              <small>
                {label.speciesName}
                {label.strainName ? (
                  <>
                    {' '}
                    <span
                      className={`qr-label__strain ${qrLabelStyles.strain}`}
                    >
                      {label.strainName}
                    </span>
                  </>
                ) : null}
              </small>
            </p>
            {/* The screen preview shares the print frame: the CSS variables
                keep the on-screen label at the physical 41 x 28 mm geometry.
                The wrapper rotates it for reading (text horizontal, QR upright)
                on screen only; printing keeps the unrotated stock layout. */}
            <div className="qr-label-modal-preview">
              <div
                className="qr-label-print-frame"
                style={previewStyle}
                role="img"
                aria-label={labels.physicalPreview}
              >
                <QrLabel
                  altLabel={labels.qrCode}
                  item={label}
                  variant="label"
                />
              </div>
            </div>

            {/* Keep the legacy browser-print path separate from the screen QR. */}
            <div className="utility-qr-physical" aria-hidden="true">
              <QrLabel
                altLabel={labels.qrCode}
                className="qr-label-print-sheet"
                buildPrintSvg={
                  label.strainName
                    ? (qrSvg) =>
                        buildQrLabelSvg(
                          label,
                          `data:image/svg+xml,${encodeURIComponent(qrSvg)}`,
                        )
                    : undefined
                }
                item={label}
                printFailureLabel={labels.qrLabelPreparationFailed}
                variant="label"
              />
            </div>

            <section className="qr-label-selection-panel">
              <div>
                <strong>{selectedLabels.length}</strong>
                <span>{labels.selectionCount(selectedLabels.length)}</span>
              </div>
              <div className="qr-label-selection-actions">
                <button
                  type="button"
                  className={
                    isSelected
                      ? 'secondary-button is-secondary is-selected'
                      : 'secondary-button is-secondary'
                  }
                  disabled={isSelected || isPreparing}
                  onClick={() => onAddToSelection(label)}
                >
                  {isSelected ? labels.alreadySelected : labels.addToSelection}
                </button>
                <button
                  className="secondary-button is-secondary"
                  type="button"
                  disabled={!selectedLabels.length || isPreparing}
                  onClick={onViewSelection}
                >
                  {labels.viewSelection}
                </button>
              </div>
            </section>

            <div className="qr-label-modal-status" role="status">
              {isPreparing ? labels.qrLabelPreparing : ''}
            </div>
            {fitBlocked ? (
              <div className="utility-qr-error">
                <p className="inline-error" role="alert">
                  {getQrLabelPreparationMessage(fitBlocked, labels)}
                </p>
              </div>
            ) : null}
            {failure ? (
              <div className="utility-qr-error">
                <p className="inline-error" role="alert">
                  {getQrLabelPreparationMessage(failure, labels)}
                  {failure.reason !== 'text-overflow' && failure.boxCode ? (
                    <>
                      {' '}
                      <strong>{failure.boxCode}</strong>
                    </>
                  ) : null}
                </p>
                {failure.reason !== 'text-overflow' ? (
                  <button
                    className="secondary-button"
                    type="button"
                    disabled={isPreparing}
                    onClick={() => void handlePrint()}
                  >
                    {labels.retryLabels}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>

          <footer className="qr-label-modal-actions box-dialog-actions">
            <button
              type="button"
              className="secondary-button is-secondary"
              disabled={isPreparing || Boolean(fitBlocked)}
              onClick={() => void handlePrint()}
            >
              <span className="button-icon-label">
                <PolypbaseIcon name="print" size={17} aria-hidden="true" />
                {labels.print}
              </span>
            </button>
          </footer>
        </section>
      </div>
      {isPrintConfirmationOpen ? (
        <LabelPrintConfirmationDialog
          labels={[label]}
          copy={labels.printConfirmation}
          error={
            printConfirmationError ? labels.printConfirmation.saveError : null
          }
          isSaving={isConfirmingPrinted}
          onClose={closePrintConfirmation}
          onConfirm={confirmPrintedLabels}
        />
      ) : null}
    </ModalPortal>
  );
}

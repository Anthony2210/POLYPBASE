import {
  type CSSProperties,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';

import styles from './ExpandableText.module.css';

type ExpandableTextProps = {
  text: string;
  /** Lines shown before the "Show more" control appears. */
  lines: number;
  showMoreLabel: string;
  showLessLabel: string;
  className?: string;
  textClassName?: string;
};

/**
 * Text clamped to a number of lines, with a "Show more" / "Show less" toggle
 * that only appears when the text overflows. Line breaks are kept and the text
 * is rendered as plain text. Give the owner a `key` on the text so a changed
 * text starts collapsed again.
 */
export default function ExpandableText({
  text,
  lines,
  showMoreLabel,
  showLessLabel,
  className,
  textClassName,
}: ExpandableTextProps) {
  const textRef = useRef<HTMLParagraphElement>(null);
  const textId = useId();
  const [isExpanded, setIsExpanded] = useState(false);
  const [isLong, setIsLong] = useState(false);
  useLayoutEffect(() => {
    const element = textRef.current;
    // An expanded text keeps its toggle so it can be collapsed again.
    if (!element || isExpanded) return;
    const measure = () =>
      setIsLong(element.scrollHeight > element.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [isExpanded]);
  return (
    <div className={className ? `${styles.root} ${className}` : styles.root}>
      <p
        ref={textRef}
        id={textId}
        className={
          textClassName ? `${styles.text} ${textClassName}` : styles.text
        }
        style={{ '--expandable-text-lines': lines } as CSSProperties}
        data-expanded={isExpanded || undefined}
      >
        {text}
      </p>
      {isLong ? (
        <button
          className={`text-button ${styles.toggle}`}
          type="button"
          aria-expanded={isExpanded}
          aria-controls={textId}
          onClick={() => setIsExpanded((value) => !value)}
        >
          {isExpanded ? showLessLabel : showMoreLabel}
        </button>
      ) : null}
    </div>
  );
}
